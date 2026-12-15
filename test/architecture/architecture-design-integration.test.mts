import type { CandidateDraft } from "../../src/contracts/architecture-stages.mjs";
import { fixtureChatRequest, fixtureString } from "../helpers/http-model.mjs";
import type { FixtureChatRequest, FixtureChatMessage } from "../helpers/http-model.mjs";
import { recordArray } from "../helpers/m7-test-boundaries.mjs";
import type { FixtureModelRequest } from "../helpers/m7-test-boundaries.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import { listeningAddress } from "../helpers/m7-test-boundaries.mjs";
import type { TestFailure } from "../helpers/m7-test-boundaries.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { GoogleAuth } from "google-auth-library";
import type { ModelConfig } from "../../src/contracts/model.mjs";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchitectureDesigner, ArchitectureError } from "../../src/architecture/architecture.mjs";
import { designSubmissionCounts, readDesignSubmissionPolicy } from "../../src/architecture/architecture-design-rejections.mjs";
import { PrototypeAgents } from "../../src/agents/agent-prototype.mjs";
import { createPlatformSnapshot, validatePlatformMetadata } from "../../src/architecture/platform-contract.mjs";
import { networkAllowed } from "../../src/runtime/web-capabilities.mjs";
import { HOSTED_PAGE_GUIDE, HOSTED_PAGE_ROUTE, PLATFORM_BOUNDARIES, platformTaskBrief } from "../../src/runtime/platform-boundaries.mjs";
import { scopeAllowsNewDelivery } from "../../src/architecture/architecture-storage-boundary.mjs";
import { authorizeConfirmedRequirement, evaluateConsultation, issueConfirmation, newConsultation } from "../../src/requirements/consultation.mjs";
import { sufficientPreflight } from "../helpers/consultation.mjs";
import { readReviewTaskCheckpoint } from "../../src/runtime/repair-scheduler.mjs";
import { createExecutionSession } from "../../src/runtime/execution-runtime.mjs";
import { DESIGN_PROMPT } from "../../src/architecture/architecture-prompts.mjs";
import { designHash, requirementItems, validateDesign } from "../../src/architecture/architecture-contract.mjs";
import { tryInstructionRevision } from "../../src/architecture/architecture-instruction-revision.mjs";
import { createReviewProgressCheckpoint } from "../../src/architecture/architecture-review-progress.mjs";
import { readMainReviewCheckpoint } from "../../src/architecture/architecture-main-review-checkpoint.mjs";
import { architectureReviewEvidenceContext } from "../../src/architecture/architecture-review-evidence.mjs";
import { judgeArchitectureFidelity } from "../../src/architecture/architecture-fidelity-judgment.mjs";
import type { FidelityReport } from "../../src/contracts/architecture.mjs";
import { createArchitectureReviewRetry, createArchitectureReviewTestRetry } from "../../src/architecture/architecture-review-revision.mjs";
import { validDraft, validDesign, passingReview } from "../helpers/architecture.mjs";
import { architectureStageSubmission } from "../helpers/architecture-stages.mjs";
import { fidelityResult } from "../helpers/fidelity.mjs";
import { failureFields } from "../helpers/failure-fields.mjs";
import { fixtureMaterialSources, readModelContextSection } from "../helpers/model-context.mjs";
import type { RuntimeSession } from "../../src/runtime/execution-runtime.mjs";
import type { ExecutionOptions } from "../../src/runtime/execution-port.mjs";
import type { ArchitectureBase } from "../../src/contracts/architecture.mjs";

interface NativePayload extends Record<string, unknown> {
  repairAssignment?: { baseHash: string; issues: { id: string }[]; allowedPaths: string[] };
  pipelineStage?: string; requirements?: { id: string; text: string }[]; assignment?: unknown; baseCandidate?: unknown;
  rejectedSubmission?: { submissionHash: string }; baseHash?: string; candidateHash?: string;
  design?: Parameters<typeof passingReview>[1] & { components: { purpose: string }[] }; priorFindings?: Parameters<typeof passingReview>[2];
  reviewEvidenceIndex?: { acceptanceScope: { acceptanceId: string; adapterId: string }[]; adapterRules: Record<string, string[]>; priorFindings: { findingId: string; findingRef: string }[] };
  contextHash?: string; candidate?: unknown; modelBudget?: { used: number; limit: number };
  evidenceCatalog?: { id: string }[]; stageRepair?: { additionalCalls: number }; reviewParts?: { saved?: unknown; missing: { acceptanceScopeChecks: unknown[] } };
}
const text = (content: unknown): string => typeof content === "string" ? content : recordArray(content ?? []).filter(part => part.type === "text").map(part => part.text).join("\n");
const users = (body: FixtureChatRequest, readFiles = true): NativePayload[] => body.messages.filter(message => message.role === "user").map(message => {
  try { const value: unknown = JSON.parse(text(message.content)); return value && typeof value === "object" && !Array.isArray(value) ? (readFiles ? fixtureMaterialSources(value as NativePayload) : value) as NativePayload : null; } catch { return null; }
}).filter((value): value is NativePayload => value !== null);
interface NativeStage { result: unknown; resultHash: unknown; modelCalls: number; sessionRef: { file: string } }
interface NativeCheckpoint { blueprint: NativeStage; modules: NativeStage[]; integration: NativeStage; modelCalls: number }
function nativeCheckpoint(value: unknown): NativeCheckpoint {
  const fields = objectFields(value); assert.ok(fields.blueprint && Array.isArray(fields.modules) && fields.integration);
  return value as NativeCheckpoint;
}
function fixtureNumber(value: unknown): number { assert.ok(typeof value === "number"); return value; }
const stageNames = { blueprint: "submit_architecture_blueprint", module: "submit_architecture_module", integration: "submit_architecture_integration" };

async function fixture(t: test.TestContext, { failModule = false, rejectReview = false, researchBeforeBlueprint = false, rejectModuleCalls = 0, formatModuleCalls = 0, rejectIntegrationCalls = 0,
  failRevisionCalls = 0, failRevisedReview = 0, failRepairCalls = 0, programBlocker = false, useFindingSelectors = false,
  consultBeforeBlueprint = false, failConsultation = false, omitBlueprintRequirement = false, stallModule = false,
  acceptanceCount = 0, failReviewSlice = false, malformedReviewSlice = false, autoCorrectSlice = false, mixedFormatSlice = false,
  readReviewPages = false, rejectSlice = false, reviewSliceJson = false, legacyModuleContext = false, compactHandoffs = false, malformedCoverage = false,
  interruptIntegration = false, truncateBlueprint = false, encodedIntegrationValue = false, mixedScopeReferences = false,
  scopeRejections = 0, scopeVariants = Infinity, scopeUnproven = false, concreteGroupIssue = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "neuma-design-native-")), requests: { kind: string; body: FixtureChatRequest }[] = [], errors: ((unknown))[] = [], sessions: ({ "session": (RuntimeSession); "options": (ExecutionOptions); })[] = [], researchCalls: ((unknown))[] = [];
  const state = { directCandidate: null as CandidateDraft | null, sampleDropsEvidence: false, invalidSample: false, scopeReports: 0, failModule, rejectReview, researchBeforeBlueprint, rejectModuleCalls, formatModuleCalls, rejectIntegrationCalls, failRevisionCalls, failRevisedReview,
    programBlocker, researchIssued: false, consultationIssued: false, reviewRejected: false, malformedSliceSubmitted: false, malformedSliceInterrupted: false, formatSliceCalls: 0,
    blueprintDraft: null as Record<string, unknown> | null, blueprintAllocation: null as Record<string, unknown> | null, blueprintPatched: false,
    blueprintRawRejected: false, blueprintRawFeedback: "",
    cancelStage: null as "blueprint" | "module" | "integration" | "research" | null, controller: null as AbortController | null }, dataDir = join(root, "data");
  let designer: ArchitectureDesigner, candidate: CandidateDraft;
  let rejectedSlice: Record<string, unknown> | undefined;
  const guideReference = { source: "acceptanceAdapterGuide", path: "/adapters/action/executionRule" };
  const draft = validDraft();
  draft.taskSpec = { version: 1, items: [{ id: "all_records", dimension: "processing", content: "完整核对全部工作记录", applicability: "applies", critical: true,
    source: { kind: "user", evidence: [{ messageId: "confirmed", quote: "完整核对全部工作记录" }] } }] };
  const definition = { id: "native_stages", name: "阶段化架构原生恢复", fingerprint: "same-confirmed-input", draft };
  const model = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
      const body = fixtureChatRequest(Buffer.concat(chunks).toString()), names = (body.tools ?? []).map(tool => tool.function.name), payloads = users(body);
      const localInput = payloads.find(row => Array.isArray(row.changes) && typeof row.previousInstructions === "string");
      const sample = text(body.messages.findLast(row => row.role === "user")?.content);
      if (!names.length && (localInput || sample.includes("虚构青禾周报"))) {
        const kind = localInput ? localInput.success ? "sample_review" : "sample_scope" : "sample_execution";
        requests.push({ kind, body });
        const content = localInput ? localInput.success
          ? objectFields(localInput.missing).output === "未提供的工作已全部完成。" ? { passed: false }
            : { passed: true, reason: "结果保留试读及其来源，缺材料向用户索要。", successQuote: "完成试读", missingQuote: "请提供记录" }
          : { route: "local", points: 0, language: "unchanged", layout: JSON.stringify(localInput.changes).includes("编号列表") ? "ordered" : "table", successInput: "虚构青禾周报：周二完成试读，周三安排复核。请汇总。",
              missingInput: "虚构青禾周报：这周没有提供任何工作记录。请汇总。" }
          : sample.includes("没有提供") ? state.sampleDropsEvidence ? "未提供的工作已全部完成。" : "请提供记录，再整理周报。" : state.invalidSample
            ? "完成试读，安排复核。" : "| 时间 | 进展 |\n| --- | --- |\n| 周二 | 完成试读 |\n| 周三 | 安排复核 |";
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end("data: " + JSON.stringify({ id: "local-instruction", choices: [{ index: 0,
          delta: { role: "assistant", content: typeof content === "string" ? content : JSON.stringify(content) }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n");
        return;
      }
      const stage = (Object.keys(stageNames) as (keyof typeof stageNames)[]).find(key => names.includes(stageNames[key]));
      const kind = stage ?? (names.includes("submit_architecture_review_slice") ? "review_slice" : names.includes("submit_blueprint_analysis") ? "consultation" : names.includes("submit_repair_patch") ? "repair" : names.includes("submit_architecture_review_revision") ? "review_revision"
        : names.includes("submit_requirement_fidelity") ? "fidelity" : names.includes("submit_architecture") ? "designer" : "reviewer");
      const firstSlice = kind === "review_slice" && objectFields(payloads.findLast(row => row.pipelineStage === "review_slice")?.assignment).id === "review_checks_0";
      requests.push({ kind, body });
      if (firstSlice && mixedFormatSlice) assert.ok(++state.formatSliceCalls <= 4, "首次读错不占正式提交次数，三次正式格式失败后不能再请求模型");
      if (stage === "module" && stallModule) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ id: "native-stalled-stream", choices: [{ index: 0,
          delta: { role: "assistant", content: "固定的未完成模块" }, finish_reason: null }] })}\n\n`);
        return;
      }
      let name, args;
      if (stage === "integration" && interruptIntegration || firstSlice && failReviewSlice && rejectedSlice || kind === "consultation" && failConsultation
        || firstSlice && malformedReviewSlice && !autoCorrectSlice && state.malformedSliceSubmitted && !state.malformedSliceInterrupted
        || kind === "review_revision" && state.failRevisionCalls-- > 0
        || kind === "repair" && failRepairCalls-- > 0
        || kind === "reviewer" && state.reviewRejected && state.failRevisedReview-- > 0) {
        if (stage === "integration") interruptIntegration = false;
        if (kind === "consultation") failConsultation = false;
        if (firstSlice && failReviewSlice) {
          assert.match(text(body.messages.findLast(message => message.role === "tool")!.content), /invalid_receipt/u);
          failReviewSlice = false;
        }
        if (firstSlice && malformedReviewSlice) {
          state.malformedSliceInterrupted = true;
          const feedback = objectFields(JSON.parse(text(body.messages.findLast(message => message.role === "tool")!.content).split("\n")[0]!));
          const diagnostics = recordArray(feedback.issues);
          assert.deepEqual(diagnostics.map(row => row.path).sort(), ["review_slice.checks", "review_slice.issues"]);
          for (const issue of diagnostics) {
            assert.equal(issue.reason, "invalid_type");
            const location = objectFields(issue.location);
            assert.equal(location.line, 1); assert.ok(fixtureNumber(location.offset) > 0);
            assert.equal(location.column, fixtureNumber(location.offset) + 1);
            assert.ok(fixtureString(issue.remedy).includes(`第 ${location.line} 行、第 ${location.column} 列`));
            assert.match(fixtureString(issue.remedy), /无法解析/u);
          }
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`data: ${JSON.stringify({ id: "revision-length", choices: [{ index: 0, delta: { role: "assistant", content: "固定修订阶段截断" }, finish_reason: "length" }] })}\n\ndata: [DONE]\n\n`);
        return;
      }
      if (stage === "blueprint" && truncateBlueprint || stage === "module" && state.failModule) {
        if (stage === "blueprint") truncateBlueprint = false;
        else state.failModule = false;
        response.writeHead(200, { "content-type": "text/event-stream" });
        const completion = stage === "blueprint" ? 3999 : fixtureNumber(body.max_tokens);
        response.write(`data: ${JSON.stringify({ id: "native-length", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: "length" }] })}\n\n`);
        response.end(`data: ${JSON.stringify({ id: "native-length", choices: [], usage: { prompt_tokens: 100, completion_tokens: completion,
          total_tokens: 100 + completion, ...(stage === "blueprint" ? { completion_tokens_details: { reasoning_tokens: 3800 } } : {}) } })}\n\ndata: [DONE]\n\n`);
        return;
      }
      if (kind === "designer") {
        assert.ok(state.directCandidate);
        name = "submit_architecture"; args = state.directCandidate;
      } else if (stage) {
        const payload = payloads.find((row) => row.pipelineStage === stage && (stage === "blueprint" ? row.requirements : stage === "module" ? row.assignment : row.baseCandidate));
        assert.ok(payload, "恢复的原生历史应保留首次完整节点材料");
        if (stage === "blueprint" && consultBeforeBlueprint && !state.consultationIssued) {
          assert.ok(names.includes("consult_architecture")); state.consultationIssued = true;
          name = "consult_architecture"; args = { assignments: [{ topic: "platform", handoffText: "核对本需求的实现路径", requirementIds: [payload.requirements![0]!.id] }] };
        } else if (stage === "blueprint" && state.researchBeforeBlueprint && !state.researchIssued) {
          state.researchIssued = true;
          name = "search_technical_sources"; args = { query: "固定技术依据，无真实检索", topics: ["sdk"] };
        } else {
          const page = draft.interaction?.page === true;
          if (stage === "blueprint") candidate = validDesign(payload.requirements!, { schemaVersion: 3, connections: [], profile: page ? "custom" : "light",
            interaction: { defaultEntry: page ? "application" : "conversation", page, operations: page, inputs: "已确认记录", results: "完整摘要", persistentData: "无跨任务状态" },
            execution: page ? { language: "python", hosting: "managed", reason: "按操作核对数据" }
              : { language: "none", hosting: "builtin", reason: "复用已有对话能力" },
            selectionBasis: { capacity: "已确认记录集合", process: "逐项核对", quality: "保留原文事实", requirementIds: payload.requirements!.map((item) => item.id), assumptions: [] } });
          if (stage === "blueprint" && state.programBlocker) candidate.unknowns = [{ question: "固定尚未核实的业务效果",
            blocking: true, resolution: "保留独立程序阻断，用于检验评审恢复不能绕过未完成核实" }];
          if (stage === "blueprint" && acceptanceCount) candidate.acceptance = Array.from({ length: acceptanceCount }, (_, i) => ({
            ...candidate.acceptance[i % candidate.acceptance.length]!, id: `case_${i}` }));
          if (stage === "module" && state.reviewRejected) candidate.components[0]!.purpose = "完整逐条归纳已确认工作记录并标记缺失项";
          if (stage === "module" && scopeRejections)
            candidate.acceptance[0]!.expected = `保留全部记录并标出缺失项，核对第 ${state.scopeReports % scopeVariants + 1} 处交付约束。`;
          const submission = compactHandoffs && stage === "integration"
            ? { name: stageNames.integration, args: { baseHash: payload.baseHash, path: "/instructions", value: candidate.instructions } }
            : architectureStageSubmission({ tools: Object.fromEntries(names.map((toolName) => [toolName, { name: toolName }])), payload, candidate });
          name = submission!.name!; args = submission!.args!;
          if (stage === "integration" && encodedIntegrationValue)
            args = { baseHash: payload.baseHash, path: "/acceptance/0", value: JSON.stringify(recordArray(objectFields(payload.baseCandidate).acceptance)[0]) };
          if (stage === "blueprint" && omitBlueprintRequirement) {
            if (!state.blueprintRawRejected) {
              Reflect.set(recordArray(objectFields(args).modules)[0]!, "requirementIds", [
                ...payload.requirements!.slice(0, -1).map(row => row.id), payload.requirements![0]!.id, "unknown_requirement",
              ]);
              state.blueprintRawRejected = true;
            } else if (!state.blueprintDraft) {
              state.blueprintRawFeedback = body.messages.filter(row => row.role === "tool").map(row => text(row.content))
                .findLast(value => value.includes('"blueprintAllocation"')) ?? "";
              assert.ok(state.blueprintRawFeedback, "蓝图工具执行前拒绝参数时也必须返回具体分配诊断");
              Reflect.set(recordArray(objectFields(args).modules)[0]!, "requirementIds", payload.requirements!.slice(0, -1).map(row => row.id));
              state.blueprintDraft = objectFields(structuredClone(args));
            } else if (!state.blueprintPatched) {
              const feedback = body.messages.filter(row => row.role === "tool").map(row => text(row.content))
                .findLast(value => value.includes("蓝图需求分工诊断："));
              assert.ok(feedback, "原生工具回填必须携带具体分配诊断");
              const report = /蓝图需求分工诊断：(\{.*\})；只修正/.exec(feedback);
              const reference = /"rejectedSubmission":\{"submissionHash":"([a-f0-9]{64})"\}/.exec(feedback);
              assert.ok(report); assert.ok(reference);
              state.blueprintAllocation = objectFields(JSON.parse(report[1]!));
              name = "revise_architecture_submission";
              args = { submissionHash: reference[1], path: "/modules/0/requirementIds", value: payload.requirements!.map(row => row.id) };
              state.blueprintPatched = true;
            }
          }
          if (stage === "integration" && state.rejectIntegrationCalls > 0) {
            state.rejectIntegrationCalls--;
            args = { baseHash: objectFields(args).baseHash, updates: [{ path: "/acceptance/0/expected", value: "删除原有验收义务，只检查部分结果" }] };
          }
          if (stage === "module" && state.rejectModuleCalls > 0) {
            state.rejectModuleCalls--; recordArray(objectFields(args).steps)[0]!.componentId = "fixture_missing_component";
          } else if (stage === "module" && state.formatModuleCalls > 0) {
            state.formatModuleCalls--; args = {};
          } else if (stage === "module" && payloads.at(-1)?.rejectedSubmission) {
            name = "revise_architecture_submission";
            args = { submissionHash: payloads.at(-1)!.rejectedSubmission!.submissionHash,
              updates: [{ path: "/steps/0/componentId", value: recordArray(objectFields(args).steps)[0]!.componentId }] };
          }
        }
      } else if (kind === "consultation") {
        const payload = payloads.find(row => row.pipelineStage === "consultation");
        assert.ok(payload); assert.equal(payload.requirements!.length, 1);
        assert.equal(names.includes("consult_architecture"), false);
        assert.equal(objectFields(payload.assignment).handoffText, "核对本需求的实现路径");
        name = "submit_blueprint_analysis"; args = { handoffText: "建议保留需求并使用已有能力，实际效果仍待验收。", references: [{ section: "requirements", pointer: "/0" }] };
      } else if (kind === "review_slice") {
        const payload = payloads.findLast(row => row.pipelineStage === "review_slice")!;
        const assignment = objectFields(payload.assignment), ids = assignment.ids as string[];
        const reviewed = passingReview(payload.candidateHash!, payload.design, payload.priorFindings);
        name = "submit_architecture_review_slice";
        const published = objectFields(body.tools!.find(tool => tool.function.name === "submit_architecture_review_slice")!.function).parameters;
        assert.deepEqual(Object.keys(objectFields(objectFields(published).properties)).sort(), ["summary", "issues", assignment.field].sort());
        args = { summary: "原生模拟模型独立核对本组原文", factClaims: reviewSliceJson ? [] : " [\n ] ",
          issues: assignment.field === "priorFindingDecisions" ? reviewed.issues.filter(issue => issue.id !== undefined && ids.includes(issue.id)) : [],
          checks: assignment.field === "checks" ? reviewed.checks.filter(row => ids.includes(row.id)) : [],
          acceptanceScopeChecks: assignment.field === "acceptanceScopeChecks" ? reviewed.acceptanceScopeChecks!.filter(row => "acceptanceId" in row && ids.includes(row.acceptanceId)) : [],
          priorFindingDecisions: assignment.field === "priorFindingDecisions" ? reviewed.priorFindingDecisions!.filter(row => "findingId" in row && ids.includes(row.findingId)) : [] };
        if (mixedScopeReferences && assignment.field === "acceptanceScopeChecks")
          args.acceptanceScopeChecks = args.acceptanceScopeChecks.map(row => ({ ...row, adapterRulePath: `/adapters/${objectFields(row).adapterId}/proves` }));
        if (rejectReview && !state.reviewRejected && ids.includes("verification")) {
          args.checks.find(row => row.id === "verification")!.passed = false;
          args = { ...args, issues: concreteGroupIssue ? [{ id: "review_scope", blocking: true, kind: "design", checkId: "verification",
            description: "已确认周报的核对职责缺少逐条核对说明。", remedy: "核对该职责的业务结果。",
            candidatePaths: ["/components/0/purpose"], references: [{ source: "candidate", path: "/components/0/purpose" },
              { source: "requirements", path: "/0/text" }] }] : [{ id: "review_scope", blocking: false, kind: "context", checkId: "verification",
            description: "本组认为职责说明需进一步核对，交主评审裁决。", remedy: "核对并完善职责说明。",
            candidatePaths: ["/components/0/purpose"], references: [{ source: "candidate", path: "/components/0/purpose" }] }] };
        }
        if (firstSlice && failReviewSlice) {
          const read = body.messages.findLast(message => message.role === "tool");
          if (!read) {
            name = "read_architecture_evidence"; args = { source: guideReference.source, pointer: guideReference.path };
          } else {
            const page = objectFields(JSON.parse(text(read.content).split("\n")[0]!));
            assert.ok(typeof page.receiptId === "string");
            const issue = { id: "verify_action", kind: "context", checkId: ids[0], blocking: false, description: "研发时核对动作的测试范围。",
              remedy: "对照实际验收结果。", candidatePaths: [{ receiptId: page.receiptId }, "candidate /acceptance/0/expected"], references: [guideReference] };
            args = { ...args, issues: [issue] }; rejectedSlice = args;
          }
        } else if (firstSlice && rejectedSlice) {
          const recovery = objectFields(payload.reviewReferenceRecovery), draft = objectFields(recovery.draft);
          const recoveredIssue = recordArray(draft.issues)[0]!;
          assert.deepEqual(recovery.reselect, []);
          assert.deepEqual(recovery.designLocations, ["/acceptance/0/expected"]);
          assert.deepEqual(recoveredIssue.candidatePaths, recovery.designLocations);
          assert.deepEqual(recoveredIssue.references, [guideReference]);
          args = rejectedSlice;
        }
        if (firstSlice && malformedReviewSlice) {
          const checks = recordArray(objectFields(args).checks).map(row => ({ ...row, evidence: '核对"引号"格式并保留本组判断' }));
          const issues = [{ id: "format_note", blocking: false, kind: "context", checkId: ids[0], description: '核对"引号"格式',
            remedy: "保留本组判断", candidatePaths: ["/components/0/purpose"], references: [{ source: "candidate", path: "/components/0/purpose" }] }];
          if (!state.malformedSliceSubmitted) {
            state.malformedSliceSubmitted = true;
            args = { ...args, checks: JSON.stringify(checks).replaceAll('\\"', '"'), issues: JSON.stringify(issues).replaceAll('\\"', '"') };
          } else {
            args = { ...args, checks, issues };
          }
        }
        if (firstSlice && mixedFormatSlice) {
          if (state.formatSliceCalls === 1) { name = "read_architecture_file"; args = { requests: "列表不能写成普通文字" }; }
          if (state.formatSliceCalls === 2) args = { ...args, issues: '[{"description":"缺少括号"}' };
          if (state.formatSliceCalls === 3) args = { ...args, checks: false };
          if (state.formatSliceCalls === 4) args = { ...args, issues: false };
        }
      } else if (kind === "repair") {
        const assignment = payloads.findLast(row => row.repairAssignment)!.repairAssignment!;
        name = "submit_repair_patch";
        args = { baseHash: assignment.baseHash, issueIds: assignment.issues.map(issue => issue.id),
          summary: "固定模型只补职责，其他程序阻断保留以检验评审恢复", updates: assignment.allowedPaths.some(path => path.startsWith("/components"))
            ? [{ path: "/components/0/purpose", value: "完整逐条归纳已确认工作记录并标记缺失项" }] : [] };
      } else if (kind === "review_revision") {
        const payload = payloads.findLast((row) => row.pipelineStage === "review_revision" && row.baseCandidate);
        assert.ok(payload); name = "submit_architecture_review_revision";
        args = state.scopeReports ? { baseHash: payload.baseHash, path: "/acceptance/0/expected", value: "完整交付全部记录，缺失项单列。" }
          : { baseHash: payload.baseHash, path: "/components/0/purpose", value: "完整逐条归纳已确认工作记录并标记缺失项" };
      } else if (kind === "reviewer") {
        const payload = payloads.findLast((row) => row.design && row.candidateHash);
        assert.ok(payload); name = "submit_architecture_review";
        args = passingReview(payload.candidateHash!, payload.design, payload.priorFindings);
        if (acceptanceCount > 10) Reflect.set(args, "factClaims", "[]");
        args.acceptanceScopeChecks = payload.reviewEvidenceIndex!.acceptanceScope.map((row) => ({ acceptanceId: row.acceptanceId,
          adapterRulePath: payload.reviewEvidenceIndex!.adapterRules[row.adapterId]![0]!, sufficient: true, reason: "固定模型核对本项冻结范围" }));
        if (state.rejectReview && !state.reviewRejected) {
          state.reviewRejected = true; args.verdict = "revise";
          args.checks!.find(row => row.id === "verification")!.passed = false;
          args.issues.push({ id: "module_scope", blocking: true, checkId: "verification", kind: "design",
            description: "模块职责尚未明确逐条核对及缺失项标记。", remedy: "仅修改该模块职责，保留原业务承诺。",
            candidatePaths: ["/components/0/purpose"], references: [{ source: "candidate", path: "/components/0/purpose", quote: payload.design!.components[0]!.purpose }], factClaims: [] });
        }
        if (useFindingSelectors && payload.priorFindings?.findings.length) {
          const refs = new Map(payload.reviewEvidenceIndex!.priorFindings.map((row) => [row.findingId, row.findingRef]));
          Reflect.set(args, "priorFindingDecisions", args.priorFindingDecisions!.map(({ findingId, ...row }) => {
            assert.ok(refs.has(findingId!)); return { ...row, findingRef: refs.get(findingId!) };
          }));
          Reflect.set(args, "issues", args.issues.map(({ id, references, ...row }) => ({ ...row,
            ...(refs.has(id!) ? { findingRef: refs.get(id!) } : { id }),
            references: references!.map!(item => { const { quote: _quote, ...reference } = objectFields(item); return reference; }) })));
        }
      } else {
        const payload = payloads.findLast((row) => row.contextHash && row.candidate);
        assert.ok(payload); name = "submit_requirement_fidelity";
        const narrowed = state.scopeReports < scopeRejections;
        if (narrowed) state.scopeReports++;
        args = fidelityResult(payload, narrowed ? "narrowed" : "preserved", { candidatePath: "/acceptance/0/expected" });
        if (scopeUnproven && narrowed) {
          args.verdict = "unproven";
          args.checks[1]!.deliveryPreserved = false;
        }
      }
      const reviewNode = ["review_slice", "reviewer", "fidelity"].includes(kind);
      if (kind === "fidelity" && autoCorrectSlice && !body.messages.some(row => row.role === "tool")) {
        name = "read_model_context"; args = { requests: [{ section: "candidate", cursor: "mc1.AA" }] };
      }
      if (reviewNode && readReviewPages && body.messages.filter(row => row.role === "tool").length < 4) {
        const page = body.messages.filter(row => row.role === "tool").length;
        const pointer = `/components/${candidate.components[0]!.id}/purpose`;
        if (page === 2) {
          name = "read_model_context"; args = { requests: [{ section: kind === "fidelity" ? "candidate" : "design", pointer }] };
        } else if (page === 3 && kind !== "fidelity") {
          name = "read_architecture_evidence"; args = { source: "candidate", pointer };
        } else {
          name = "read_architecture_file"; args = { requests: [page === 1 ? { file: "candidate.json", path: pointer } : { file: "requirements.json" }] };
        }
        assert.ok(names.includes(name));
      } else if (rejectSlice && kind === "review_slice" && payloads.some(row => objectFields(row.assignment).id === "review_checks_0")) {
        args = { ...objectFields(args), factClaims: [{ source: "runtimeCapabilities", path: "/version", expectedJson: "1" }] };
      }
      if (stage === "module" && malformedCoverage) {
        const rejection = body.messages.filter(m => m.role === "tool").map(m => text(m.content)).find(m => m.includes('"rejectedSubmission"'));
        if (rejection) {
          const hash = /"submissionHash":"([a-f0-9]{64})"/.exec(rejection);
          assert.ok(hash, "仅有容器类型错误的拒稿须取得当前修订编号");
          name = "revise_architecture_submission"; args = { submissionHash: hash[1], path: "/coverage", value: candidate.coverage };
        } else { Reflect.set(args, "coverage", '[{"requirementId": "first"'); }
      }
      if (compactHandoffs) {
        const fields = objectFields(args);
        if (name === stageNames.blueprint) {
          const { rationale, ...global } = objectFields(fields.global);
          args = { ...global, handoffText: rationale, modules: JSON.stringify(fields.modules) };
        } else if (name === stageNames.module) {
          const { coverage, ...rest } = fields;
          const components = recordArray(fields.components).map(component => ({ ...component, requirementIds: recordArray(coverage)
            .filter(row => (row.componentIds as string[]).includes(String(component.id))).map(row => row.requirementId) }));
          const decisions = recordArray(fields.decisions).map(({ uncertainties, ...decision }) =>
            Array.isArray(uncertainties) && !uncertainties.length ? decision : { ...decision, uncertainties });
          args = { ...rest, handoffText: "下游请核对逐条归纳的结果。", components, decisions, acceptance: JSON.stringify(fields.acceptance) };
        } else if (name === "submit_architecture_review") {
          const { issues, ...rest } = fields;
          args = { ...rest, ...(Array.isArray(issues) && issues.length ? { issue: issues[0] } : {}) };
        }
      }
      if (reviewSliceJson && name === "submit_architecture_review_slice") {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`data: ${JSON.stringify({ id: "native-slice-json", choices: [{ index: 0,
          delta: { role: "assistant", content: JSON.stringify(args) }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ id: "native-stage-fixture", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0,
        id: `stage_call_${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      errors.push(error); response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: objectFields(error).message } }));
    }
  });
  await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
  const config = { llmConfigured: true, model: "native-stage-model", apiKey: "fixed-local-fixture", chatUrl: `http://127.0.0.1:${listeningAddress(model).port}/v1/chat/completions`,
    ...(stallModule ? { llmIdleTimeoutMs: 150 } : {}) };
  const sessionFactory = async (options: ExecutionOptions) => {
    const session = await createExecutionSession({ ...options,
      ...(legacyModuleContext && objectFields(options.sessionStorage?.binding).stage === "module" ? {
        ...(!options.sessionStorage?.file ? { transformContext: (messages: Parameters<NonNullable<ExecutionOptions["transformContext"]>>[0]) => messages } : {}),
        preparePrompt: async (raw: string) => {
        const payload = JSON.parse(await options.preparePrompt?.(raw) ?? raw);
        if (payload.type !== "resume_architecture_stage") { delete payload.requirementScope; delete payload.moduleObligations; }
        return JSON.stringify(payload);
      } } : {}) });
    sessions.push({ session, options });
    session.setAutoRetryEnabled(false); session.setAutoCompactionEnabled(false);
    session.subscribe(event => {
      const name = state.cancelStage === "research" ? "search_technical_sources" : state.cancelStage ? stageNames[state.cancelStage] : undefined;
      if (name && event.type === "tool_execution_end" && event.toolName === name && !event.isError) {
        state.cancelStage = null; state.controller!.abort(new Error("固定阶段保存后的用户取消"));
      }
    });
    return session;
  };
  const research = { async search(query: unknown, { signal }: { signal?: AbortSignal } = {}) {
    signal?.throwIfAborted(); researchCalls.push(structuredClone(query));
    assert.equal((await designer.get(definition.id))!.designResearchCalls!, 1, "检索工具执行前必须已持久扣减本次额度");
    return { sources: [{ id: "fixed-sdk-source", url: "https://docs.example.test/fixed-sdk", title: "固定本地技术夹具",
      retrievedAt: "2026-10-22T00:00:00.000Z", versionScope: "只用于本机固定回放，不代表真实文档检索", excerpt: "固定接口边界证据。" }], gaps: [] };
  } };
  const create = async () => {
    designer = new ArchitectureDesigner({ config, cwd: root, dataDir, sessionFactory, fidelitySessionFactory: sessionFactory, research });
    await designer.ready;
  };
  await create();
  t.after(async () => { await designer.persistence; model.closeAllConnections(); await new Promise<void>(resolve => model.close(error => error ? assert.fail(error.message) : resolve())); await rm(root, { recursive: true, force: true }); });
  return { root, dataDir, config, definition, state, requests, errors, sessions, researchCalls,
    get designer() { return designer; },
    reload: async () => { await designer.persistence; await create(); },
    run: (options = {}) => designer.design(definition, { signal: state.controller?.signal, ...options }),
    sessionDirectory: () => sessions.find(row => row.options.sessionStorage)!.options.sessionStorage!.directory,
    sessionPath: (file: unknown) => join(sessions.find(row => row.options.sessionStorage)?.options.sessionStorage!.directory!, fixtureString(file)) };
}

async function normalBuild(t: test.TestContext, f: Awaited<ReturnType<typeof fixture>>) {
  const platform = createPlatformSnapshot({ allowNetwork: networkAllowed(f.definition.draft) });
  const source = newConsultation();
  source.evidenceMessages.push({ id: "confirmed", role: "user", content: "完整核对全部工作记录" });
  const consultation = await evaluateConsultation({ draft: f.definition.draft, consultation: source, platform, preflight: sufficientPreflight });
  const confirmationReceipt = authorizeConfirmedRequirement(f.definition.draft, issueConfirmation(f.definition.draft, consultation, { platform }));
  const agents = new PrototypeAgents({ config: f.config, cwd: f.root, dataDir: f.dataDir, architecture: f.designer });
  await agents.ready;
  await agents.library.saveRequirement(f.definition.id, f.definition, { consultation, confirmationReceipt });
  t.after(() => agents.close());
  return agents;
}

async function confirmReportChange(f: Awaited<ReturnType<typeof fixture>>, agents: PrototypeAgents, addCapability = false, format = "周报请使用 Markdown 表格") {
  const draft = structuredClone(f.definition.draft);
  draft.deliverable.value += "，" + format;
  draft.taskSpec!.items.push({ id: "report_format", dimension: "delivery", applicability: "applies", critical: true, content: format,
    source: { kind: "user", evidence: [{ messageId: "revision", quote: format }] } });
  if (addCapability) draft.capabilityDependencies.push("需要新增文件生成能力");
  const source = newConsultation();
  source.evidenceMessages.push({ id: "confirmed", role: "user", content: "完整核对全部工作记录" },
    { id: "revision", role: "user", content: format });
  const platform = createPlatformSnapshot({ allowNetwork: networkAllowed(draft) });
  const consultation = await evaluateConsultation({ draft, consultation: source, platform, preflight: sufficientPreflight });
  const next = { ...f.definition, draft };
  const confirmation = issueConfirmation(draft, consultation, { platform });
  await agents.saveRequirements(next.id, next, { consultation, confirmation });
  return next;
}

test("正式修改周报表格在原入口发布新指令，两份独立样例核对业务并持久保留原架构绑定", { timeout: 30000 }, async t => {
  const f = await fixture(t), agents = await normalBuild(t, f);
  const first = await agents.build(f.definition);
  const base = first.architecture!;
  const start = f.requests.length, next = await confirmReportChange(f, agents);
  const result = await agents.build(next), updated = result.architecture!;
  assert.equal(updated.status, "passed", updated.summary);
  assert.equal(updated.delivery, "ready");
  assert.equal(updated.version, base.version + 1);
  assert.equal(result.agent!.id, first.agent!.id);
  assert.match(result.agent!.instructions, /Markdown 表格/);
  assert.deepEqual(updated.design!.components, base.design!.components);
  assert.deepEqual(updated.design!.acceptance.slice(0, -1), base.design!.acceptance);
  assert.deepEqual(f.requests.slice(start).map(row => row.kind), ["sample_scope", "sample_execution", "sample_execution", "sample_review"]);
  assert.deepEqual(updated.instructionRevisionCalls, { scope: 1, success: 1, missing: 1, review: 1 });
  assert.throws(() => validatePlatformMetadata({ ...updated, instructionRevisionCalls: { scope: 1, success: 1, missing: 1, review: 0 } }), /局部指令验证/);
  assert.equal(updated.review, null);
  await f.reload();
  const saved = await f.designer.get(next.id);
  assert.equal(objectFields(saved!.instructionRevision).sourceCandidateHash, base.candidateHash);
  assert.equal(objectFields(saved!.instructionRevision).candidateHash, updated.candidateHash);
  assert.ok((await agents.getActiveRuntime(next.id)) !== null);

  const revisionStart = f.requests.length;
  const incompatible = await confirmReportChange(f, agents, false, "周报改用编号列表");
  const revised = await agents.build(incompatible);
  assert.equal(revised.architecture!.instructionRevision, undefined);
  assert.deepEqual(f.requests.slice(revisionStart, revisionStart + 2).map(row => row.kind), ["sample_scope", "blueprint"]);
  assert.ok(revised.architecture!.review?.verdict === "pass");
});

test("样例未达到新格式就回蓝图，新增能力从正式设计开始", { timeout: 30000 }, async t => {
  for (const scenario of ["新增能力", "原验收需要运行代码", "原范围未证实", "样例不符合格式", "格式符合但缺材料时编造事实"]) await t.test(scenario, async t => {
    const addCapability = scenario === "新增能力";
    const requiresCode = scenario === "原验收需要运行代码";
    const f = await fixture(t), agents = await normalBuild(t, f);
    const first = await agents.build(f.definition);
    const start = f.requests.length;
    f.state.invalidSample = scenario === "样例不符合格式";
    f.state.sampleDropsEvidence = scenario === "格式符合但缺材料时编造事实";
    const next = await confirmReportChange(f, agents, addCapability);
    if (requiresCode || scenario === "原范围未证实") {
      const previous = structuredClone(first.architecture!);
      if (requiresCode) previous.design!.acceptance[0]!.verification = { stage: "development", owner: "generated-code", adapterId: "action" };
      else previous.requirementFidelity!.verdict = "unproven";
      previous.review!.candidateHash = previous.candidateHash = designHash(previous.design);
      const current = { ...previous, version: previous.version + 1, draft: next.draft, sourceFingerprint: "new-format", requirements: requirementItems(next.draft) };
      const unexpected = () => assert.fail(scenario + "，不能启动局部指令修改或样例");
      assert.equal(await tryInstructionRevision(previous, current, { requirements: current.requirements },
        { version: previous.version, candidateHash: previous.candidateHash }, unexpected, { config: f.config, cwd: f.root, dataDir: f.dataDir,
          sessionFactory: unexpected, charge: unexpected, saveSample: unexpected }), null);
      return;
    }
    const result = await agents.build(next);
    const requests = f.requests.slice(start).map(row => row.kind), record = result.architecture!;
    assert.equal(record.status, "passed", record.summary);
    assert.equal(record.instructionRevision, undefined);
    assert.ok(record.review?.verdict === "pass" && requests.includes("blueprint"));
    if (addCapability) assert.equal(requests.includes("sample_scope"), false);
    else {
      const expected = f.state.sampleDropsEvidence
        ? ["sample_scope", "sample_execution", "sample_execution", "sample_review", "blueprint"] : ["sample_scope", "sample_execution", "blueprint"];
      assert.deepEqual(requests.slice(0, expected.length), expected);
      assert.match(String(record.instructionRevisionFallback), /样例/);
      assert.match(String(objectFields(objectFields(record.instructionRevisionSamples).success).output), /完成试读/);
    }
  });
});

test("新蓝图独立评审相同候选时按本轮配置分派，旧版已完成分组留在原记录", { timeout: 30000 }, async t => {
  const f = await fixture(t);
  f.designer.config.jevApiKey = "fixture-only";
  const previous = await f.run();
  assert.equal(previous.status, "passed"); assert.ok(previous.reviewDispatchCheckpoint); assert.ok(previous.reviewJudgmentCheckpoint);
  delete f.designer.config.jevApiKey;
  const start = f.requests.length;
  const next = await f.run();
  assert.equal(next.status, "passed");
  assert.equal(next.candidateHash, previous.candidateHash);
  assert.notEqual(next.designProgressCheckpoint?.pipelineId, previous.designProgressCheckpoint?.pipelineId);
  assert.ok(f.requests.slice(start).some(request => request.kind === "reviewer"));
  assert.equal(next.reviewDispatchCheckpoint, undefined); assert.equal(next.reviewJudgmentCheckpoint, undefined);
  await f.reload();
  assert.equal((await f.designer.get(f.definition.id))?.designRecovery, undefined);
  assert.deepEqual((await f.designer.getVersion(f.definition.id, previous.version))?.reviewDispatchCheckpoint, previous.reviewDispatchCheckpoint);
});

test("NEUMA 运行时把扁平蓝图、模块正文和编码用例装配为正式候选，整合按目标类型还原并持久保存", { timeout: 30000 }, async t => {
  const f = await fixture(t, { compactHandoffs: true, encodedIntegrationValue: true });
  const built = await f.run();
  assert.equal(built.status, "passed", built.summary);
  assert.deepEqual(f.errors, []);
  const checkpoint = nativeCheckpoint(built.designProgressCheckpoint);
  assert.equal(checkpoint.blueprint.modelCalls, 1);
  const result = objectFields(checkpoint.modules[0]!.result);
  assert.equal(checkpoint.modules[0]!.modelCalls, 1);
  assert.equal(result.handoffText, "下游请核对逐条归纳的结果。");
  assert.doesNotMatch(built.design!.instructions, /下游请核对/u);
  assert.deepEqual(built.design!.decisions[0]!.uncertainties, []);
  assert.deepEqual(built.design!.coverage.map(row => row.requirementId), built.requirements.map(row => row.id));
  assert.ok(built.design!.coverage.every(row => row.componentIds.length > 0 && built.design!.acceptance.some(item => item.requirementIds.includes(row.requirementId))));
  const boundary = objectFields(users(f.requests.find(row => row.kind === "integration")!.body)[0]!.blueprintBoundary);
  assert.equal(recordArray(boundary.moduleHandoffs)[0]!.handoffText, result.handoffText);
  assert.deepEqual(built.review!.issues, []);
  assert.equal(checkpoint.integration.modelCalls, 1);
  assert.deepEqual(recordArray(objectFields(checkpoint.integration.result).updates)[0]!.value, built.design!.acceptance[0]);
  assert.deepEqual(designSubmissionCounts(readDesignSubmissionPolicy(built.designProgressCheckpoint!.submissionPolicy), "integration"), { content: 0, format: 0 });
  await f.reload(); assert.equal((await f.designer.get(f.definition.id))!.candidateHash, built.candidateHash);
});

test("真实子组收到唯一位置写法示例，兼容一致摘录后主评审和范围复核仍实际执行", { timeout: 30000 }, async t => {
  const f = await fixture(t, { acceptanceCount: 13, mixedScopeReferences: true }), built = await f.run();
  assert.equal(built.status, "passed", built.summary); assert.deepEqual(f.errors, []);
  const request = f.requests.find(row => row.kind === "review_slice" && users(row.body).some(value => objectFields(value.assignment).field === "acceptanceScopeChecks"))!;
  const prompt = text(request.body.messages.find(row => ["developer", "system"].includes(row.role))!.content);
  assert.match(prompt, /acceptanceScopeChecks每项填acceptanceId、adapterRulePath、sufficient、reason/);
  assert.match(prompt, /结构示例/); assert.doesNotMatch(prompt, /选择旧详细格式时|不能混填/);
  const dispatch = objectFields(objectFields(built.reviewDispatchCheckpoint).dispatch);
  for (const group of recordArray(dispatch.groups)) {
    assert.equal(group.calls, 1); assert.equal(group.rejection, undefined);
    const parts = objectFields(objectFields(recordArray(objectFields(group.result).updates)[0]!.value).parts);
    for (const row of recordArray(parts.acceptanceScopeChecks)) {
      assert.equal(typeof row.adapterRulePath, "string"); assert.equal(Object.hasOwn(row, "criterionQuote"), false); assert.equal(Object.hasOwn(row, "adapterQuote"), false);
    }
  }
  assert.ok(f.requests.some(row => row.kind === "reviewer")); assert.ok(f.requests.some(row => row.kind === "fidelity"));
});

test("整合首次派发和原会话恢复都给出本轮验收修改范围与空补丁写法", { timeout: 30000 }, async t => {
  const f = await fixture(t, { interruptIntegration: true });
  await assert.rejects(f.run(), error => objectFields(objectFields(error).diagnostic).reason === "output_limit");
  await f.reload();
  const passed = await f.run();
  assert.equal(passed.status, "passed");
  assert.deepEqual(f.errors, []);
  const requests = f.requests.filter(row => row.kind === "integration");
  assert.equal(requests.length, 2);
  const packets = requests.map(({ body }) => users(body).at(-1)!);
  assert.equal(packets[1]!.type, "resume_architecture_stage");
  const integrated = objectFields(nativeCheckpoint(passed.designProgressCheckpoint).integration.result);
  for (const packet of packets) {
    assert.deepEqual(packet.conflicts, []);
    assert.equal(packet.baseHash, integrated.baseHash);
    const policy = fixtureString(objectFields(packet.integrationPolicy).instruction);
    assert.match(policy, /conflicts/);
    assert.match(policy, /verification/);
    assert.match(policy, /追加/);
    assert.match(policy, /updates\s*:\s*\[\]/);
  }
  assert.equal(designHash(packets[1]!.baseCandidate), integrated.baseHash);
  assert.equal(users(requests[1]!.body).length, 1, "恢复只投递当前完整材料包，不再重复携带旧首包");
  const prompt = requests[1]!.body.messages.filter(row => ["system", "developer"].includes(row.role)).map(row => text(row.content)).join("\n");
  assert.match(prompt, /verification/);
  assert.doesNotMatch(prompt, /正式重查可修正技术验收与证据分工/);
});

test("结构损坏的覆盖清单先被拒，原生会话只补该字段即可完整复验", { timeout: 30000 }, async t => {
  const f = await fixture(t, { malformedCoverage: true });
  const built = await f.run();
  assert.deepEqual(f.errors, []); assert.equal(built.status, "passed");
  const checkpoint = nativeCheckpoint(built.designProgressCheckpoint);
  assert.equal(checkpoint.blueprint.modelCalls, 1); assert.equal(checkpoint.modules[0]!.modelCalls, 2);
  assert.equal(built.design!.coverage.length, built.requirements.length);
});

test("原生子组续接从冻结材料恢复出处，旧的重复错填不阻断主评审和范围复核", { timeout: 30000 }, async t => {
  const f = await fixture(t, { acceptanceCount: 13, failReviewSlice: true });
  await assert.rejects(f.run(), error => objectFields(objectFields(error).diagnostic).reason === "review_slice_incomplete");
  const before = (await f.designer.get(f.definition.id))!;
  const saved = readReviewTaskCheckpoint(objectFields(before.reviewDispatchCheckpoint).dispatch);
  assert.equal(saved.groups.length, 7); assert.equal(saved.calls, 5);
  assert.equal(saved.groups.filter(group => group.result).length, 2);
  assert.equal(saved.groups[0]!.rejection?.count, 1);
  assert.equal(before.reviewProgressCheckpoint!.modelCalls, 0);
  assert.equal(before.designRecovery!.kind, "review_specialists");
  const start = f.requests.length;
  await f.reload(); const result = await f.run();
  assert.equal(result.status, "passed");
  assert.equal(f.requests.slice(start).some(request => ["blueprint", "module", "integration"].includes(request.kind)), false);
  const completed = readReviewTaskCheckpoint(objectFields(result.reviewDispatchCheckpoint).dispatch);
  assert.equal(completed.calls, 10);
  for (const group of saved.groups.filter(group => group.result))
    assert.deepEqual(completed.groups.find(item => item.id === group.id), group);
  assert.equal(result.reviewProgressCheckpoint!.modelCalls, 2);
  assert.ok(f.requests.slice(start).some(request => request.kind === "fidelity"));
  assert.deepEqual(f.errors, []);
});

test("原生评审列表文字损坏后逐字段回填诊断，重启原会话重交且保留同因计数", { timeout: 30000 }, async t => {
  const f = await fixture(t, { acceptanceCount: 13, malformedReviewSlice: true });
  await assert.rejects(f.run(), error => objectFields(objectFields(error).diagnostic).reason === "review_slice_incomplete");
  assert.deepEqual(f.errors, []);
  const before = (await f.designer.get(f.definition.id))!, saved = readReviewTaskCheckpoint(objectFields(before.reviewDispatchCheckpoint).dispatch);
  const stopped = saved.groups[0]!;
  assert.equal(stopped.calls, 2); assert.equal(stopped.rejection!.count, 1); assert.equal(stopped.result, null);
  const start = f.requests.length;
  await f.reload();
  const result = await f.run();
  assert.deepEqual(f.errors, []); assert.equal(result.status, "passed");
  const completed = readReviewTaskCheckpoint(objectFields(result.reviewDispatchCheckpoint).dispatch), resumed = completed.groups[0]!;
  assert.equal(resumed.sessionFile, stopped.sessionFile); assert.equal(resumed.calls, 3);
  assert.deepEqual(resumed.rejection, stopped.rejection);
  for (const group of saved.groups.filter(row => row.result)) assert.deepEqual(completed.groups.find(row => row.id === group.id), group);
  const request = f.requests.slice(start).find(row => row.kind === "review_slice")!, packet = users(request.body).at(-1)!;
  assert.equal(packet.modelBudget!.used, stopped.calls);
  const recovery = objectFields(packet.reviewReferenceRecovery), diagnostics = recordArray(recovery.submissionIssues);
  assert.deepEqual(diagnostics.map(row => row.path).sort(), ["review_slice.checks", "review_slice.issues"]);
  for (const issue of diagnostics) {
    assert.equal(issue.reason, "invalid_type");
    const location = objectFields(issue.location);
    assert.equal(location.line, 1); assert.ok(fixtureNumber(location.offset) > 0);
    assert.equal(location.column, fixtureNumber(location.offset) + 1);
    assert.ok(fixtureString(issue.remedy).includes(`第 ${location.line} 行、第 ${location.column} 列`));
    assert.match(fixtureString(issue.remedy), /无法解析/u);
  }
  assert.equal(typeof objectFields(recovery.draft).checks, "string");
  const prompt = request.body.messages.filter(row => ["system", "developer"].includes(row.role)).map(row => text(row.content)).join("\n");
  assert.match(prompt, /列表直接提交原生数组/);
  assert.deepEqual(result.designProgressCheckpoint, before.designProgressCheckpoint);
});

test("格式错误在原会话自动重交，第二轮修好后继续主评审和范围复核", { timeout: 30000 }, async t => {
  const f = await fixture(t, { acceptanceCount: 13, malformedReviewSlice: true, autoCorrectSlice: true });
  const result = await f.run();
  assert.equal(result.status, "passed"); assert.deepEqual(f.errors, []);
  const first = readReviewTaskCheckpoint(objectFields(result.reviewDispatchCheckpoint).dispatch).groups[0]!;
  assert.equal(first.calls, 2); assert.equal(first.rejection?.count, 1); assert.ok(first.result);
  const fidelity = objectFields(objectFields(result.requirementFidelityProgress!.state).diagnostic);
  assert.equal(fidelity.schemaRejections, 1); assert.equal(fidelity.submissionAttempts, 1);
  const feedback = f.requests.flatMap(entry => entry.body.messages.filter(row => row.role === "tool")
    .flatMap(row => text(row.content).split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } })));
  assert.ok(feedback.some(row => row.formatRecovery?.attempt === 1 && row.formatRecovery?.retry === true));
});

test("首次读错单独反馈，正式提交换字段错误仍累计三次并在重启后锁定", { timeout: 30000 }, async t => {
  const f = await fixture(t, { acceptanceCount: 13, mixedFormatSlice: true });
  await assert.rejects(f.run());
  await f.reload();
  const record = (await f.designer.get(f.definition.id))!;
  const first = readReviewTaskCheckpoint(objectFields(record.reviewDispatchCheckpoint).dispatch).groups[0]!;
  assert.equal(first.calls, 4); assert.equal(first.rejection?.count, 3); assert.equal(first.result, null);
  const readFeedback = f.requests.flatMap(entry => entry.body.messages.filter(row => row.role === "tool")
    .flatMap(row => text(row.content).split("\n").flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } })))
    .find(row => row.formatRecovery?.counting === "corrections_after_feedback");
  assert.equal(readFeedback?.formatRecovery.attempt, 0); assert.equal(readFeedback?.formatRecovery.retry, true);
  assert.deepEqual(f.errors, []);
  const requests = f.requests.length;
  await assert.rejects(f.run(), /连续三次/);
  assert.equal(f.requests.length, requests);
});

test("离线分工对照只替换派单，三种路径核对同一完整候选与原范围，直接稿不绕过阻断", { timeout: 30000 }, async t => {
  const grouped = await fixture(t);
  grouped.designer.config.jevApiKey = "fixture-only";
  const local = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(input instanceof Request ? input.url : String(input)).hostname !== "127.0.0.1") return Promise.reject(new Error("离线分工对照禁止外部请求"));
    return local(input, init);
  });
  const reference = await grouped.run();
  assert.equal(reference.status, "passed");
  assert.ok(reference.design && reference.design.schemaVersion === 3);
  const frozen = reference.design;
  assert.equal(nativeCheckpoint(reference.designProgressCheckpoint).modules.length, 1);
  assert.ok(frozen.acceptance.length <= 6);
  const main = await fixture(t), reviewed = await main.run();
  assert.equal(reviewed.candidateHash, reference.candidateHash);
  assert.equal(reviewed.status, "passed");
  assert.equal(main.requests.some(row => row.kind === "review_slice"), false);

  // No public switch: only this isolated model fixture can substitute a complete design for the staged proposal.
  async function direct(rejectScope = false, blocked = false) {
    const f = await fixture(t, { scopeRejections: Number(rejectScope) });
    f.state.directCandidate = structuredClone(frozen);
    if (blocked) f.state.directCandidate.unknowns = [{ question: "依赖未核实", blocking: true, resolution: "留在技术复核" }];
    f.designer.stagedDesign = ({ record, context, platformRules, signal, onProgress }) => f.designer.role({
      role: "designer", agentId: record.agentId, platformSource: record, payload: { ...context },
      systemPrompt: DESIGN_PROMPT + "\n" + platformRules, submitName: "submit_architecture", parameters: context.candidateSchema,
      validate(value) {
        const candidate = validateDesign(value, context);
        assert.equal(candidate.schemaVersion, 3, "对照仅适用 v3");
        return candidate;
      }, signal, onProgress, allowHandoff: true,
    });
    return f;
  }
  const full = await direct(), result = await full.run();
  assert.equal(result.candidateHash, reference.candidateHash);
  assert.equal(result.status, "passed");
  assert.deepEqual(full.requests.map(row => row.kind), ["designer", "reviewer", "fidelity"]);
  for (const item of [reference, reviewed, result]) {
    assert.equal(item.review?.checks.length, 8);
    assert.equal(item.review?.acceptanceScopeChecks?.length, frozen.acceptance.length);
    assert.equal(item.requirementFidelity?.verdict, "preserved");
  }
  t.diagnostic(`单模块模拟请求数，分组 ${grouped.requests.length}，单主审 ${main.requests.length}，直接稿 ${full.requests.length}`);
  const negative = await direct(true);
  await assert.rejects(negative.run(), error => failureFields(error).diagnostic?.reason === "scope_not_preserved");
  const hard = await direct(false, true);
  const stopped = await hard.run();
  assert.notEqual(stopped.status, "passed");
  assert.ok(stopped.issues.some(row => row.blocking));
});

function checkBoundaryConsistency(prompt: string) {
  assert.doesNotMatch(prompt, /托管页面(?:必须使用 node-action|只能使用内置动作)|交互留给 runtime\/conversation/u);
  assert.doesNotMatch(prompt, /文件可自动删除|关闭页面即清除任务记录/u);
}

test("在正确段落之外另写相反的路由或旧建议，检测仍应失败", () => {
  const common = platformTaskBrief(createPlatformSnapshot(), undefined) + PLATFORM_BOUNDARIES.storage;
  checkBoundaryConsistency(common);
  for (const wrong of ["托管页面只能使用内置动作", "文件可自动删除"])
    assert.throws(() => checkBoundaryConsistency(common + "\n" + wrong), assert.AssertionError);
});

for (const page of [false, true]) test(`${page ? "受管 Python 托管页面" : "无页面任务"}各节点共享平台边界，只给有权执行的角色对应工具`, { timeout: 30000 }, async t => {
  const f = await fixture(t, { consultBeforeBlueprint: true, acceptanceCount: 13, readReviewPages: true });
  f.definition.draft.interaction = { defaultEntry: page ? "application" : "conversation", page, operations: page ? ["核对数据"] : [],
    inputs: "工作记录", results: "摘要", persistentData: "无" };
  const result = await f.run();
  assert.equal(result.status, "passed");
  assert.equal(result.design!.execution!.hosting, page ? "managed" : "builtin");
  const observed = new Set<string>();
  const common = platformTaskBrief(createPlatformSnapshot({ allowNetwork: networkAllowed(f.definition.draft) }), f.definition.draft.interaction);
  for (const { kind, body } of f.requests) {
    const prompt = body.messages.filter(row => row.role === "system").map(row => text(row.content)).join("\n");
    observed.add(kind);
    checkBoundaryConsistency(prompt);
    assert.equal(prompt.split(common).length, 2, kind + " 按本轮选择投递同一段且不重复");
    assert.equal(prompt.split(HOSTED_PAGE_ROUTE).length, 2, kind + " 正确保留两条托管路径及前提");
    assert.equal(prompt.includes(PLATFORM_BOUNDARIES.storage), true, kind + " 应有文件与状态边界");
    assert.equal(prompt.includes(HOSTED_PAGE_GUIDE), page && kind !== "fidelity", kind + " 按实际交付方式分配页面指南");
    if (page) assert.match(prompt, /host-browser/, kind);
    assert.equal(prompt.includes("只有需求本身仍不清楚且改变业务承诺才允许返需"), false, kind + " 不应排除超出平台的业务取舍");
    if (kind === "review_slice") {
      assert.equal(prompt.includes("本组打回意见交给JEV后只产生"), false);
      assert.equal(body.tools?.some(tool => ["check_platform_contract", "request_requirements", "web_fetch"].includes(tool.function.name)), false);
    }
  }
  for (const role of ["blueprint", "consultation", "module", "integration", "review_slice", "reviewer", "fidelity"]) assert.ok(observed.has(role), role);
});

test("子组、主评审和范围复核都能在四次读取后提交，累计用量可重新载入", { timeout: 30000 }, async t => {
  const f = await fixture(t, { acceptanceCount: 13, readReviewPages: true, reviewSliceJson: true });
  assert.equal((await f.run()).status, "passed");
  await f.reload();
  const record = (await f.designer.get(f.definition.id))!;
  const dispatch = readReviewTaskCheckpoint(objectFields(record.reviewDispatchCheckpoint).dispatch);
  assert.ok(dispatch.groups.every(group => group.calls === 5 && group.result && !group.rejection));
  assert.equal(dispatch.callLimit, null);
  assert.equal(record.reviewProgressCheckpoint!.modelCalls, 10);
  assert.equal(objectFields(record.requirementFidelityProgress!.state).calls, 5);
  assert.equal(record.designProgressCheckpoint!.modelCalls, 3);
  for (const entry of f.requests.filter(item => ["review_slice", "reviewer", "fidelity"].includes(item.kind))) {
    const packets = entry.body.messages.filter(message => message.role === "user").map(message => { try { return JSON.parse(text(message.content)); } catch { return null; } }).filter(Boolean);
    assert.ok(packets.some(packet => packet.materialFiles));
    assert.ok(packets.every(packet => !packet.design && !packet.candidate && !packet.requirements && !packet.acceptanceAdapterGuide));
    if (entry.kind === "review_slice") assert.ok(packets.some(packet => packet.reviewEvidenceIndex?.candidate?.components?.some(
      (row: { id?: string; path: string }) => row.id === "summarize" && row.path === "/components/0")));
  }
  const componentReads = f.requests.flatMap(entry => entry.body.messages.filter(message => message.role === "tool")
    .flatMap(message => text(message.content).split("\n").flatMap(part => { try { return [JSON.parse(part)]; } catch { return []; } })));
  assert.ok(componentReads.some(row => row.reference?.path === "/components/0/purpose" && row.found));
  assert.ok(componentReads.some(row => row.results?.some((page: { section?: string; pointer?: string }) => page.section === "design" && page.pointer === "/components/0/purpose")));
  assert.ok(componentReads.some(row => row.results?.some((page: { file?: string; path?: string }) => page.file === "candidate.json" && page.path === "/components/0/purpose")));
  const reads = f.requests.flatMap(entry => entry.body.messages.filter(message => message.role === "tool" && text(message.content).includes('"file":"requirements.json"')));
  assert.ok(reads.length); assert.ok(reads.some(message => text(message.content).includes("完整核对全部工作记录")));
  assert.deepEqual(f.errors, []);
});

test("子组连续三次把有内容的证据放在报告外层会锁住原任务，恢复不再发请求", { timeout: 30000 }, async t => {
  const f = await fixture(t, { acceptanceCount: 13, rejectSlice: true });
  await assert.rejects(f.run(), error => objectFields(objectFields(error).diagnostic).reason === "review_slice_incomplete");
  await f.reload();
  const record = (await f.designer.get(f.definition.id))!;
  const group = readReviewTaskCheckpoint(objectFields(record.reviewDispatchCheckpoint).dispatch).groups[0]!;
  assert.equal(group.calls, 3); assert.equal(group.rejection?.count, 3);
  assert.equal(record.diagnostic?.lastSubmissionIssue?.path, "review_slice.factClaims");
  assert.equal(record.diagnostic?.lastSubmissionIssue?.reason, "unknown_field");
  assert.equal(record.designRecovery!.status, "blocked");
  const requests = f.requests.length;
  await assert.rejects(f.run(), /连续三次/);
  assert.equal(f.requests.length, requests);
});

test("原生模块响应停滞保留超时收包诊断与蓝图检查点，重读仍为失败且不续调", { timeout: 30000 }, async t => {
  const f = await fixture(t, { stallModule: true });
  let diagnostic: Record<string, unknown> = {};
  await assert.rejects(f.run(), error => {
    diagnostic = objectFields(objectFields(error).diagnostic);
    assert.equal(diagnostic.reason, "api_idle_timeout");
    const transport = objectFields(diagnostic.modelTransport);
    assert.equal(transport.phase, "body");
    assert.equal(transport.idleTimeoutMs, 150);
    assert.ok(fixtureNumber(transport.receivedBytes) > 0);
    assert.ok(fixtureNumber(transport.chunkCount) >= 1);
    assert.ok(fixtureNumber(transport.firstResponseMs) <= fixtureNumber(transport.lastDataMs));
    assert.ok(fixtureNumber(transport.elapsedMs) >= fixtureNumber(transport.lastDataMs));
    return true;
  });
  assert.deepEqual(f.requests.map(row => row.kind), ["blueprint", "module"]);
  await f.reload();
  const saved = (await f.designer.get(f.definition.id))!;
  assert.equal(saved.status, "failed");
  assert.deepEqual(saved.diagnostic, diagnostic);
  const checkpoint = nativeCheckpoint(saved.designProgressCheckpoint);
  assert.ok(checkpoint.blueprint.result);
  assert.equal(checkpoint.modules[0]!.modelCalls, 1);
  assert.equal(checkpoint.modules[0]!.result, null);
  assert.equal(checkpoint.modelCalls, 2);
  assert.deepEqual(f.errors, []);
});

test("蓝图必读提示与工具说明页面助手和模块主责，原生反馈能指导只补编号清单", { timeout: 30000 }, async t => {
  const f = await fixture(t, { omitBlueprintRequirement: true });
  const result = await f.run();
  assert.equal(result.status, "passed");
  assert.equal(f.state.blueprintPatched, true);
  const allocation = f.state.blueprintAllocation!;
  assert.deepEqual(allocation.totals, { missing: 1, duplicates: 0, unknown: 0 });
  assert.equal(recordArray(allocation.missing)[0]!.referencedGlobally, true);
  const saved = objectFields(nativeCheckpoint(result.designProgressCheckpoint).blueprint.result);
  assert.deepEqual(saved.global, f.state.blueprintDraft!.global);
  const beforeModule = recordArray(f.state.blueprintDraft!.modules)[0]!, afterModule = recordArray(saved.modules)[0]!;
  const { requirementIds: beforeIds, ...beforeBody } = beforeModule;
  const { requirementIds: afterIds, ...afterBody } = afterModule;
  assert.deepEqual(afterBody, beforeBody);
  assert.equal((afterIds as string[]).length, (beforeIds as string[]).length + 1);
  assert.equal(nativeCheckpoint(result.designProgressCheckpoint).blueprint.modelCalls, 3);
  assert.match(f.state.blueprintRawFeedback, /"totals":\{"missing":1,"duplicates":1,"unknown":1\}/);
  assert.match(f.state.blueprintRawFeedback, /"id":"unknown_requirement"/);
  const request = f.requests.find(row => row.kind === "blueprint")!.body;
  const system = request.messages.filter(row => row.role === "system").map(row => text(row.content)).join("\n");
  assert.match(system, /每个id.*恰好出现一次/);
  assert.match(system, /selectionBasis\.requirementIds.*不能替代/);
  const parameters = objectFields(objectFields(request.tools!.find(tool => tool.function.name === "submit_architecture_blueprint")!.function).parameters);
  const properties = objectFields(parameters.properties);
  const moduleFields = objectFields(objectFields(objectFields(properties.modules).items).properties);
  assert.match(String(objectFields(moduleFields.requirementIds).description), /恰好出现一次/);
  const globalFields = objectFields(objectFields(properties.global).properties);
  const assistantGuides = [properties, globalFields].map(fields =>
    objectFields(objectFields(objectFields(fields.interaction).properties).assistant).description);
  for (const guide of [system, ...assistantGuides]) assert.match(String(guide), /省略[^。]*\{enabled:\s*false,\s*purpose:\s*""\}/);
  const basisFields = objectFields(objectFields(globalFields.selectionBasis).properties);
  assert.match(String(objectFields(basisFields.requirementIds).description), /不算模块覆盖/);
  assert.deepEqual(f.errors, []);
});

test("蓝图专项分析使用独立原生会话，截断恢复保留子会话及已用总额", { timeout: 30000 }, async t => {
  const f = await fixture(t, { consultBeforeBlueprint: true, failConsultation: true });
  await assert.rejects(f.run(), /模型输出额度已用完/);
  const first = await f.designer.get(f.definition.id);
  assert.equal(first!.status, "failed");
  const before = objectFields(first!.designProgressCheckpoint), advice = recordArray(before.consultations)[0]!;
  assert.equal(advice.modelCalls, 1); assert.equal(advice.result, null);
  assert.equal(before.modelCalls, 2);
  const savedSession = objectFields(advice.sessionRef).file;
  await f.reload();
  const result = await f.run();
  assert.equal(result.status, "passed");
  const after = objectFields(result.designProgressCheckpoint);
  assert.equal(recordArray(after.consultations)[0]!.modelCalls, 2);
  assert.equal(after.modelCalls, 6);
  for (const [stage, budget] of Object.entries({ blueprint: 8192, consultation: 4096, module: 4096, integration: 4096 })) {
    assert.deepEqual(new Set(f.requests.filter(row => row.kind === stage).map(row => row.body.max_tokens)), new Set([budget]), stage);
  }
  const children = f.sessions.filter(row => objectFields(row.options.sessionStorage?.binding).stage === "consultation");
  assert.equal(children.length, 2);
  assert.equal(children[1]!.options.sessionStorage!.file, savedSession);
  assert.deepEqual(children[0]!.options.sessionStorage!.binding, children[1]!.options.sessionStorage!.binding);
  assert.equal(f.requests.filter(row => row.kind === "consultation").length, 2);
  const resumedBlueprint = users(f.requests.filter(row => row.kind === "blueprint").at(-1)!.body).at(-1)!;
  assert.equal(recordArray(resumedBlueprint.consultations).length, 1);
  assert.equal(recordArray(resumedBlueprint.consultations)[0]!.trust, "advisory-not-verified");
  assert.deepEqual(recordArray(resumedBlueprint.consultations)[0]!.result, {
    handoffText: "建议保留需求并使用已有能力，实际效果仍待验收。", references: [{ section: "requirements", pointer: "/0" }],
  });
  const modulePacket = users(f.requests.find(row => row.kind === "module")!.body).find(row => row.assignment)!;
  const assignment = objectFields(modulePacket.assignment);
  assert.deepEqual(Object.keys(assignment).sort(), ["dependsOn", "handoffText", "id", "requirementIds"]);
  assert.ok(typeof assignment.handoffText === "string" && assignment.handoffText.includes("完整摘要"));
  assert.equal(JSON.stringify(modulePacket).split(assignment.handoffText).length, 2, "本节点正文只内联一次");
  assert.deepEqual(f.errors, []);
});

test("Vertex 蓝图截断后升级能力，原检查点与原生会话续用新额度", { timeout: 30000 }, async t => {
  const f = await fixture(t, { truncateBlueprint: true });
  const config: ModelConfig = f.config, localUrl = f.config.chatUrl;
  const target = { model: "google/gemini-4-hydrogen",
    chatUrl: "https://aiplatform.googleapis.com/v1/projects/office-demo-123/locations/global/endpoints/openapi/chat/completions" };
  t.mock.method(GoogleAuth.prototype, "getAccessToken", async () => "fixture");
  const transport = createRequire(import.meta.url)("undici") as { fetch: typeof fetch };
  t.mock.method(transport, "fetch", async (url: Parameters<typeof fetch>[0], init: RequestInit) => {
    assert.equal(String(url), target.chatUrl);
    return fetch(localUrl, { method: "POST", headers: { "content-type": "application/json" }, body: init.body! });
  });
  // Reproduce the old blueprint request on the same ADC endpoint through a matching explicit profile.
  Object.assign(config, target, { modelAuthType: "vertex-adc", modelProfile: { schemaVersion: 1, target, api: "openai-completions",
    contextWindow: 32768, maxOutputTokens: 4096, reasoning: false, input: ["text"], compat: { maxTokensField: "max_tokens" } } });
  await assert.rejects(f.run(), (error: TestFailure) => error.diagnostic?.reason === "output_limit");
  const failed = (await f.designer.get(f.definition.id))!;
  const before = failed.designProgressCheckpoint!, previous = f.sessions[0]!.session;
  const originalBlueprint = nativeCheckpoint(before).blueprint;
  assert.equal(originalBlueprint.result, null);
  assert.equal(originalBlueprint.modelCalls, 1);
  assert.equal(f.requests[0]!.body.max_tokens, 4096);
  assert.equal(failed.diagnostic!.requestedMaxOutputTokens, 4096);
  assert.equal(failed.diagnostic!.providerOutputTokens, 3999);
  assert.equal(failed.diagnostic!.reasoningTokens, 3800);
  assert.equal(failed.diagnostic!.modelStopReason, "length");

  delete config.modelProfile;
  await f.reload();
  const passed = await f.run(), after = passed.designProgressCheckpoint!;
  assert.equal(passed.status, "passed");
  assert.equal(users(f.requests[1]!.body).at(-1)!.type, "resume_architecture_stage");
  assert.equal(f.requests[1]!.body.max_tokens, 65_536);
  assert.equal(f.requests[1]!.body.reasoning_effort, "medium");
  assert.equal(f.requests.find(row => row.kind === "integration")!.body.reasoning_effort, "low");
  assert.equal(after.pipelineId, before.pipelineId);
  assert.equal(after.bindingHash, before.bindingHash);
  assert.equal(after.schemaHash, before.schemaHash);
  const resumedBlueprint = nativeCheckpoint(after).blueprint;
  assert.deepEqual(resumedBlueprint.sessionRef, originalBlueprint.sessionRef);
  assert.equal(resumedBlueprint.modelCalls, 2);
  const resumed = f.sessions[1]!.session;
  assert.ok(previous.sessionBindingHash);
  assert.equal(resumed.sessionBindingHash, previous.sessionBindingHash);
  assert.notEqual(resumed.modelProfileHash, previous.modelProfileHash);
  assert.deepEqual((await f.designer.getVersion(f.definition.id, failed.version))!.designProgressCheckpoint, before);
  assert.deepEqual(f.errors, []);
});

test("显式重开只准备待启动记录，手动运行从新蓝图开始且中断恢复不会取回旧方案", { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectReview: true });
  const rejected = await f.run();
  assert.equal(rejected.status, "needs_changes");
  const original = await f.designer.getVersion(f.definition.id, rejected.version);
  const history = structuredClone([...f.designer.records.values()]);
  const requestCount = f.requests.length;
  const grant = { expectedVersion: original!.version!, expectedHash: designHash(original), authorization: "用户要求保留旧结果，从架构起点手动测试。" };
  await assert.rejects(f.designer.prepareRestart(f.definition.id, { ...grant, expectedHash: "stale" }), /原始版本已变化/u);
  await assert.rejects(f.designer.prepareRestart(f.definition.id, { ...grant, authorization: "" }), /明确请求/u);
  const pending = await f.designer.prepareRestart(f.definition.id, grant);
  assert.equal(pending.status, "pending");
  assert.equal(pending.design, null); assert.equal(pending.review, null);
  assert.equal(pending.designProgressCheckpoint, undefined);
  assert.equal(f.requests.length, requestCount, "准备不请求模型");
  await assert.rejects(f.designer.prepareRestart(f.definition.id, grant), /原始版本已变化/u);
  await assert.rejects(f.designer.prepareRestart(f.definition.id, { ...grant,
    expectedVersion: pending.version, expectedHash: designHash(pending) }), /已停止且未通过/u);
  await f.reload();
  assert.equal((await f.designer.get(f.definition.id))!.designRecovery!, undefined);
  assert.equal((await f.designer.get(f.definition.id))!.status!, "pending");
  assert.equal(f.requests.length, requestCount, "重启不自动执行");
  f.state.controller = new AbortController(); f.state.cancelStage = "blueprint";
  await assert.rejects(f.run());
  const stopped = await f.designer.get(f.definition.id);
  assert.deepEqual(f.requests.slice(requestCount).map(row => row.kind), ["blueprint"]);
  assert.notEqual(stopped!.designProgressCheckpoint!.pipelineId, original!.designProgressCheckpoint!.pipelineId);
  assert.equal(stopped!.designProgressCheckpoint!.modelCalls, 1);
  assert.equal(stopped!.reviewRevisionCheckpoint!, undefined);
  assert.equal(stopped!.revisionSource!, undefined);
  assert.equal(stopped!.restartSource!.preparedVersion, pending.version);
  f.state.controller = null;
  await f.reload();
  const resumed = await f.run();
  assert.equal(resumed.status, "passed");
  assert.deepEqual(f.requests.slice(requestCount).map(row => row.kind), ["blueprint", "module", "integration", "reviewer", "fidelity"]);
  assert.equal(resumed.designProgressCheckpoint!.pipelineId, stopped!.designProgressCheckpoint!.pipelineId);
  assert.equal(resumed.designProgressCheckpoint!.modelCalls, 3);
  assert.equal(resumed.revisionSource, undefined);
  for (const record of history) assert.deepEqual(await f.designer.getVersion(record.agentId, record.version), record);
  assert.deepEqual(f.errors, []);
});

test("整合正式提交退回五轮后停止，不能用程序空补丁冒充完成或继续评审", { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectIntegrationCalls: 5 });
  await assert.rejects(f.run(), (error: TestFailure) => error.diagnostic?.reason === "design_repair_stalled");
  const failed = await f.designer.get(f.definition.id), start = f.requests.length;
  assert.equal(objectFields(failed!.designProgressCheckpoint!.integration).modelCalls, 5);
  assert.equal(failed!.designRecovery!.status, "blocked");
  assert.equal(objectFields(failed!.designProgressCheckpoint!.integration).result, null);
  assert.equal(failed!.review, null);
  assert.deepEqual(designSubmissionCounts(readDesignSubmissionPolicy(failed!.designProgressCheckpoint!.submissionPolicy), "integration"), { content: 5, format: 0 });
  await f.reload(); await assert.rejects(f.run(), /五轮/u);
  assert.equal(f.requests.length, start);
  assert.deepEqual((await f.designer.get(f.definition.id))!.designProgressCheckpoint, failed!.designProgressCheckpoint);
  assert.deepEqual(f.errors, []);
});

for (const damage of ["missing", "invalid"]) test(`旧设计升级计数前核验原生历史，${damage}会话不能当作零次退回`, { timeout: 30000 }, async t => {
  const f = await fixture(t, { interruptIntegration: true }); await assert.rejects(f.run());
  const failed = await f.designer.get(f.definition.id), start = f.requests.length;
  // The original format had the same native bindings and counters, without this policy field.
  const { hash: _hash, submissionPolicy: _policy, ...body } = failed!.designProgressCheckpoint!;
  failed!.designProgressCheckpoint = { ...body, hash: designHash(body) };
  await f.designer.save(failed!);
  const path = f.sessionPath(objectFields(objectFields(failed!.designProgressCheckpoint!.integration).sessionRef).file);
  if (damage === "missing") await rm(path);
  else await writeFile(path, "invalid native history\n", { mode: 0o600 });
  await f.reload(); await assert.rejects(f.run());
  assert.equal(f.requests.length, start);
  const saved = await f.designer.get(f.definition.id);
  assert.equal(objectFields(saved!.designProgressCheckpoint!.integration).result, null);
  assert.equal(saved!.designProgressCheckpoint!.modelCalls, failed!.designProgressCheckpoint!.modelCalls);
});

test("旧记录混合五次但两类均未达上限时，真实原会话继续而不被旧总数再次拦住", { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectModuleCalls: 4, formatModuleCalls: 1 });
  f.state.controller = new AbortController();
  const factory = f.designer.sessionFactory;
  f.designer.sessionFactory = async options => {
    const session = await factory(options);
    if (objectFields(options.sessionStorage?.binding).stage === "module") {
      let rejected = 0;
      session.subscribe?.(event => {
        if (event.type === "message_end" && event.message?.role === "toolResult" && event.message.isError && ++rejected === 5)
          f.state.controller!.abort(new Error("保留五次混合回执的旧停点"));
      });
    }
    return session;
  };
  await assert.rejects(f.run());
  const stopped = (await f.designer.get(f.definition.id))!, cp = stopped.designProgressCheckpoint!;
  const policy = readDesignSubmissionPolicy(cp.submissionPolicy);
  assert.deepEqual(designSubmissionCounts(policy, "core"), { content: 4, format: 1 });
  assert.equal(policy.version, 2);
  if (policy.version !== 2) assert.fail("需要新分类记录");
  const receipts = Object.fromEntries(Object.entries(policy.events).map(([key, events]) => [key, events.filter(e => e.kind !== "accepted").map(e => e.id)]));
  cp.submissionPolicy = { version: 1, limit: 5, receipts };
  const { hash: _hash, ...body } = cp; cp.hash = designHash(body);
  await f.designer.save(stopped); await f.reload(); f.state.controller = null;
  assert.equal((await f.designer.get(f.definition.id))!.designRecovery!.status, "continuing");
  const passed = await f.run();
  assert.equal(passed.status, "passed");
  assert.deepEqual(designSubmissionCounts(readDesignSubmissionPolicy(passed.designProgressCheckpoint!.submissionPolicy), "core"), { content: 4, format: 0 });
  assert.equal(objectFields(objectFields(recordArray(passed.designProgressCheckpoint!.modules)[0]).sessionRef).file,
    objectFields(objectFields(recordArray(cp.modules)[0]).sessionRef).file);
  assert.deepEqual(f.errors, []);
});

test("原生模块正式退回第五轮后保留会话和计数，不能再申请两次调用来绕过", { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectModuleCalls: 5 });
  await assert.rejects(f.run(), (error: TestFailure) => error.diagnostic?.reason === "design_repair_stalled");
  const failed = (await f.designer.get(f.definition.id))!, before = f.requests.length;
  const cp = failed.designProgressCheckpoint!, module = recordArray(cp.modules)[0]!;
  assert.equal(failed.designRecovery!.status, "blocked");
  assert.equal(module.modelCalls, 5);
  assert.deepEqual(designSubmissionCounts(readDesignSubmissionPolicy(cp.submissionPolicy), "core"), { content: 5, format: 0 });
  assert.ok(objectFields(module.sessionRef).file);
  await f.reload(); f.state.rejectModuleCalls = 0;
  await assert.rejects(f.run({ architectureRepair: { version: failed.version, checkpointHash: cp.hash, stageKey: "core" } }), /授权/u);
  await assert.rejects(f.run(), /五轮/u);
  assert.equal(f.requests.length, before);
  assert.deepEqual((await f.designer.get(f.definition.id))!.designProgressCheckpoint, cp);
  assert.deepEqual(f.errors, []);
});

test("真实原生节点length后重建控制器，仅恢复模块与整合并完成原独立评审和范围复核", { timeout: 30000 }, async t => {
  const f = await fixture(t, { failModule: true, legacyModuleContext: true });
  await assert.rejects(f.run());
  assert.deepEqual(f.errors, []);
  const failed = await f.designer.get(f.definition.id), checkpoint = nativeCheckpoint(failed!.designProgressCheckpoint);
  assert.equal(failed!.status!, "failed"); assert.equal(failed!.delivery!, "blocked");
  assert.equal(failed!.design!, null); assert.equal(failed!.review!, null);
  assert.equal(failed!.diagnostic!.providerOutputTokens, 4096);
  assert.equal(Object.hasOwn(failed!.diagnostic!, "reasoningTokens"), false, "服务端未分列思考用量");
  assert.ok(checkpoint.blueprint!.result); assert.equal(checkpoint.modules![0]!.result, null);
  assert.equal(checkpoint.modelCalls!, 2); assert.equal(checkpoint.modules![0]!.modelCalls, 1);
  const moduleFile = checkpoint.modules![0]!.sessionRef.file, start = f.requests.length;
  for (const entry of [checkpoint.blueprint!, checkpoint.modules![0]])
    assert.equal((await stat(f.sessionPath(entry!.sessionRef.file))).mode & 0o777, 0o600);
  assert.equal((await stat(f.sessionDirectory())).mode & 0o777, 0o700);
  await f.reload(); const passed = await f.run();
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.requests.slice(start).map(row => row.kind), ["module", "integration", "reviewer", "fidelity"]);
  assert.equal(passed.status, "passed"); assert.equal(passed.review!.verdict, "pass");
  assert.equal(passed.designProgressCheckpoint!.modelCalls, 4);
  assert.equal(objectFields(objectFields(passed.designProgressCheckpoint!.modules)[0]).modelCalls, 2);
  assert.equal(objectFields(objectFields(objectFields(passed.designProgressCheckpoint!.modules)[0]).sessionRef).file, moduleFile);
  const resumed = users(f.requests[start]!.body).at(-1);
  assert.equal(resumed!.type, "resume_architecture_stage");
  const assignment = recordArray(objectFields(checkpoint.blueprint.result).modules)[0]!;
  assert.equal(users(f.requests[1]!.body).at(-1)!.requirementScope, undefined, "旧会话首包尚未标明主责与参考范围");
  assert.deepEqual(objectFields(resumed!.requirementScope).ownedRequirementIds, assignment.requirementIds,
    "恢复必须用新消息提供当前冻结分工，不能因旧首包缺少范围标记而继续含糊交接");
  assert.equal(objectFields(resumed!.requirementScope).moduleId, assignment.id);
  assert.deepEqual(objectFields(resumed!.requirementScope).referenceOnly, []);
  assert.equal(users(f.requests[1]!.body).at(-1)!.moduleObligations, undefined);
  assert.equal(objectFields(resumed!.moduleObligations).moduleId, assignment.id);
  assert.deepEqual(objectFields(resumed!.moduleObligations).acceptanceKinds, ["success", "missing_input", "boundary"]);
  assert.deepEqual(objectFields(resumed!.moduleObligations).conditionalAcceptanceKinds, ["tool_failure"]);
  assert.deepEqual(recordArray(resumed!.requirements).map(row => row.id), assignment.requirementIds);
  assert.equal(users(f.requests[start]!.body).length, 1);
  assert.equal(Object.hasOwn(resumed!, "draft"), false);
  assert.ok(text(recordArray(objectFields(f.requests[start]!.body).messages).find((message) => message.role === "user")!.content).includes('"assignment"'));
});

for (const stage of ["blueprint", "module"] as const) test(`真实${stage}正常保存后取消，重启跳过完成节点且不丢累计额度`, { timeout: 30000 }, async t => {
  const f = await fixture(t); f.state.controller = new AbortController(); f.state.cancelStage = stage;
  await assert.rejects(f.run());
  const cancelled = await f.designer.get(f.definition.id), checkpoint = nativeCheckpoint(cancelled!.designProgressCheckpoint);
  assert.equal(cancelled!.status!, "cancelled");
  assert.ok(stage === "blueprint" ? checkpoint.blueprint!.result : checkpoint.modules![0]!.result);
  assert.equal(cancelled!.design!, null); assert.equal(cancelled!.review!, null);
  const start = f.requests.length; f.state.controller = null;
  await f.reload(); const passed = await f.run();
  assert.equal(passed.status, "passed"); assert.deepEqual(f.errors, []);
  assert.deepEqual(f.requests.slice(start).map(row => row.kind), stage === "blueprint"
    ? ["module", "integration", "reviewer", "fidelity"] : ["integration", "reviewer", "fidelity"]);
  assert.equal(passed.designProgressCheckpoint!.modelCalls, 3);
});

for (const corruption of ["checkpoint", "session_missing", "session_header"]) test(`已知${corruption}损坏在恢复请求前失败，不能创建替代会话或刷新预算`, { timeout: 30000 }, async t => {
  const f = await fixture(t, { failModule: true }); await assert.rejects(f.run());
  const failed = await f.designer.get(f.definition.id), before = f.requests.length;
  if (corruption === "checkpoint") {
    failed!.designProgressCheckpoint!.hash = "0".repeat(64); await f.designer.save(failed!);
  } else {
    const file = f.sessionPath(objectFields(objectFields(objectFields(failed!.designProgressCheckpoint!.modules)[0]).sessionRef).file);
    if (corruption === "session_missing") await rm(file);
    else await writeFile(file, "malformed native session fixture\n", { mode: 0o600 });
  }
  await f.reload(); await assert.rejects(f.run());
  assert.equal(f.requests.length, before); assert.deepEqual(f.errors, []);
  const latest = await f.designer.get(f.definition.id);
  assert.equal(latest!.status!, "failed"); assert.equal(latest!.designProgressCheckpoint!.modelCalls, 2);
  assert.equal(objectFields(objectFields(latest!.designProgressCheckpoint!.modules)[0]).modelCalls, 1);
  assert.equal(designHash(objectFields(latest!.designProgressCheckpoint!.blueprint).result), objectFields(failed!.designProgressCheckpoint!.blueprint).resultHash);
});

async function exhaustedReviewFixture(t: test.TestContext) {
  const f = await fixture(t, { rejectReview: true, failRevisedReview: 1 });
  await f.run(); const source = await f.designer.get(f.definition.id);
  await assert.rejects(f.run({ architectureRepair: source!.designRecovery!.request }));
  const failed = await f.designer.get(f.definition.id);
  delete failed!.reviewRequestPolicy;
  // Replay a persisted five-call failure with saved scope rows, without making real model requests.
  failed!.diagnostic! = { stage: "architecture", role: "reviewer", phase: "evaluating", reason: "turn_limit", modelCalls: 5,
    lastSubmissionIssue: { path: "review.issues[0].candidatePaths[1]", reason: "candidate_path_missing" } };
  failed!.reviewProgressCheckpoint! = createReviewProgressCheckpoint(failed, null, 5, {
    diagnostic: { lastSubmissionIssue: failed!.diagnostic!.lastSubmissionIssue },
    parts: { candidateHash: failed!.candidateHash!, checks: [], issues: [], priorFindingDecisions: [],
      acceptanceScopeChecks: passingReview(failed!.candidateHash!, failed!.design!).acceptanceScopeChecks } })!;
  assert.ok(failed!.reviewProgressCheckpoint!);
  await f.designer.save(failed!); await f.reload();
  return f;
}

test("旧五次主评审通过普通继续恢复分项与累计用量，保存失败不派发", { timeout: 30000 }, async t => {
  const f = await exhaustedReviewFixture(t), source = (await f.designer.get(f.definition.id))!, before = f.requests.length;
  assert.equal(source.designRecovery!.status, "continuing");
  assert.equal(source.designRecovery!.request, undefined);
  const save = f.designer.storage.writeJson.bind(f.designer.storage);
  f.designer.storage.writeJson = async (id, file, data) => {
    if (file === "architecture.json") throw new Error("固定保存失败");
    return save(id, file, data);
  };
  await assert.rejects(f.run(), /固定保存失败/);
  assert.equal(f.requests.length, before);
  f.designer.storage.writeJson = save;
  const passed = await f.run();
  assert.equal(passed.status, "passed");
  assert.deepEqual(passed.designProgressCheckpoint, source.designProgressCheckpoint);
  assert.deepEqual(f.requests.slice(before).map(row => row.kind), ["reviewer", "fidelity"]);
  const payload = users(f.requests[before]!.body).find(row => row.candidateHash)!;
  assert.deepEqual(payload.modelBudget, { policy: "task_rejections", limit: null, used: 5 });
  assert.deepEqual(payload.reviewParts!.missing.acceptanceScopeChecks, []);
  assert.equal(passed.reviewProgressCheckpoint!.modelCalls, 7);
  assert.equal(passed.reviewRetryCheckpoint, undefined);
  assert.deepEqual((await f.designer.getVersion(f.definition.id, source.version))!.reviewProgressCheckpoint, source.reviewProgressCheckpoint);
});

test("修复后显式测试续评核对两级授权，保存后等待手动运行，保留7次及已保存检查", { timeout: 30000 }, async t => {
  const f = await exhaustedReviewFixture(t), initial = await f.designer.get(f.definition.id);
  // Restore the two authorized historical versions as written by the old policy.
  const source = { ...initial!, version: initial!.version + 1, reviewRetryCheckpoint: createArchitectureReviewRetry(initial) };
  const saved = initial!.reviewProgressCheckpoint!;
  source.reviewProgressCheckpoint = createReviewProgressCheckpoint(source, null, 7, { diagnostic: saved.diagnostic, parts: saved.parts });
  await f.designer.save(source); await f.reload();
  const before = f.requests.length;
  const authorization = { kind: "user_requested_test", authorizedAt: "2026-10-22T14:00:00.000Z", reason: "用户明确要求保留材料恢复测试" };
  const grant = createArchitectureReviewTestRetry(source, authorization);
  const restored = structuredClone({ ...source!, version: source!.version! + 1, reviewRetryCheckpoint: grant });
  Reflect.deleteProperty(restored, "designRecovery");
  const progress = source!.reviewProgressCheckpoint!;
  restored.reviewProgressCheckpoint = createReviewProgressCheckpoint(restored, progress.review!, progress.modelCalls!,
    { origin: progress.origin!, diagnostic: progress.diagnostic!, parts: progress.parts! });
  await f.designer.save(restored); await f.reload();
  assert.equal(f.requests.length, before);
  assert.equal((await f.designer.get(f.definition.id))!.designRecovery!.status, "continuing");
  const invalid = structuredClone(restored), { hash: _hash, ...body } = grant;
  body.previousCheckpointHash = "0".repeat(64);
  invalid.reviewRetryCheckpoint = { ...body, hash: designHash(body) };
  await f.designer.save(invalid);
  await assert.rejects(f.run(), /原始方案或检查点已变化/u);
  assert.equal(f.requests.length, before);
  await f.designer.save(restored); await f.reload();
  f.state.failRevisedReview = 6;
  for (let used = 8; used <= 13; used++) {
    await assert.rejects(f.run());
    await f.reload();
    const current = (await f.designer.get(f.definition.id))!;
    assert.equal(current.reviewProgressCheckpoint!.modelCalls, used);
    assert.equal(current.designRecovery!.status, "continuing");
    assert.equal(current.designRecovery!.request, undefined);
    assert.deepEqual(current.reviewRetryCheckpoint, grant);
  }
  const passed = await f.run();
  assert.deepEqual(f.errors, []);
  assert.equal(passed.status, "passed"); assert.equal(passed.candidateHash, source!.candidateHash!);
  assert.deepEqual(passed.design, source!.design!);
  assert.deepEqual(passed.designProgressCheckpoint, source!.designProgressCheckpoint!);
  assert.deepEqual(passed.reviewRevisionCheckpoint, source!.reviewRevisionCheckpoint!);
  assert.deepEqual(f.requests.slice(before).map(row => row.kind), [...Array(7).fill("reviewer"), "fidelity"]);
  const payload = users(f.requests[before]!.body).find((row) => row.candidateHash);
  assert.deepEqual(payload!.modelBudget, { policy: "task_rejections", limit: null, used: 7 });
  assert.equal(users(f.requests[before]!.body, false).find(row => row.candidateHash)!.reviewParts!.saved, undefined);
  const reader = f.sessions.findLast(row => row.options.customTools!.some((tool: { name: string; }) => tool.name === "submit_architecture_review"))!.options;
  assert.deepEqual(await readModelContextSection(reader, "reviewParts", "/saved/acceptanceScopeChecks"), objectFields(progress.parts).acceptanceScopeChecks);
  assert.equal(passed.reviewProgressCheckpoint!.modelCalls, 15);
  assert.deepEqual(passed.reviewRetryCheckpoint, grant);
  assert.deepEqual((await f.designer.getVersion(f.definition.id, source!.version!))!.reviewProgressCheckpoint!, progress);
  assert.throws(() => createArchitectureReviewTestRetry(passed, authorization));
});

test("原生评审以短历史编号和原文路径提交，落盘完整编号且仍执行独立范围复核", { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectReview: true, useFindingSelectors: true, compactHandoffs: true });
  await f.run(); const source = await f.designer.get(f.definition.id), before = f.requests.length;
  const passed = await f.run({ architectureRepair: source!.designRecovery!.request });
  assert.deepEqual(f.errors, []); assert.equal(passed.status, "passed");
  assert.deepEqual(f.requests.slice(before).map(row => row.kind), ["review_revision", "reviewer", "fidelity"]);
  assert.ok(passed.review!.priorFindingDecisions!.length);
  assert.ok(passed.review!.priorFindingDecisions!.every((row) => row.findingId.startsWith("finding_") && !Object.hasOwn(row, "findingRef")));
  assert.ok(passed.review!.issues.every((row) => row.id && !Object.hasOwn(row, "findingRef") && row.references!.every(ref => ref.source && typeof ref.path === "string" && !Object.hasOwn(ref, "quote"))));
  assert.ok(passed.requirementFidelity);
});

for (const programBlocker of [false, true]) test(`架构${programBlocker ? "已有程序硬阻断" : "只有主题负评没有具体缺陷"}时跳过评分，保留独立评审与修订依据`, { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectReview: true, programBlocker, concreteGroupIssue: programBlocker });
  f.designer.config.jevApiKey = "fixture-only";
  let external = 0;
  const local = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(input instanceof Request ? input.url : String(input)).hostname === "127.0.0.1") return local(input, init);
    external++;
    const score = { type: "score", score: 0, confidence: 1, probabilities: { 0: 1, 1: 0, 2: 0, 3: 0, 4: 0 } };
    return Promise.resolve(Response.json({ answers: { necessity: score, strictness: score,
      basis: { type: "choice", choice: "unproven", probabilities: { supported: 0, contradicted: 0, unproven: 1 } } } }));
  });
  const result = await f.run();
  assert.equal(external, 0);
  assert.ok(f.requests.some(row => row.kind === "reviewer"));
  assert.equal(result.reviewJudgmentCheckpoint, undefined);
  assert.equal(result.status, "needs_changes");
  assert.equal(result.review?.verdict, "revise");
  assert.ok(result.issues.some(issue => issue.blocking));
  assert.equal(f.requests.some(row => row.kind === "fidelity"), false);
  assert.deepEqual(f.errors, []);
});

test("已完结的本组 JEV 打回直接进入原候选局部修订，零重复评分", { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectReview: true, failRevisionCalls: 1, concreteGroupIssue: true });
  f.designer.config.jevApiKey = "fixture-only";
  const fetchLocal = globalThis.fetch;
  let votes = 0;
  t.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return fetchLocal(input, init);
    assert.equal(url.href, "https://api.typesafe.ai/v1/systemone"); votes++;
    const score = (level: number) => ({ type: "score", score: level, confidence: 1,
      probabilities: Object.fromEntries([0, 1, 2, 3, 4].map(n => [n, Number(n === level)])) });
    return Promise.resolve(Response.json({ answers: { necessity: score(4), strictness: score(0),
      basis: { type: "choice", choice: "supported", probabilities: { supported: 1, contradicted: 0, unproven: 0 } } } }));
  });
  await f.run();
  const source = (await f.designer.get(f.definition.id))!;
  assert.equal(source.status, "needs_changes");
  assert.equal(objectFields(source.reviewJudgmentCheckpoint).completedReviewHash, designHash(source.review));
  assert.equal(votes, 1);
  const start = f.requests.length;
  await assert.rejects(f.run({ architectureRepair: source.designRecovery!.request }));
  assert.deepEqual(f.requests.slice(start).map(row => row.kind), ["review_revision"]);
  const stopped = (await f.designer.get(f.definition.id))!;
  assert.equal(stopped.reviewRevisionCheckpoint!.modelCalls, 1);
  assert.equal(votes, 1); assert.equal(stopped.reviewRevisionJudgment, undefined);
  assert.deepEqual((await f.designer.getVersion(f.definition.id, source.version))!.reviewJudgmentCheckpoint, source.reviewJudgmentCheckpoint);
});

for (const scopeUnproven of [false, true]) test(`新任务的独立范围${scopeUnproven ? "未证" : "缩水"}不能由 JEV 覆盖`, { timeout: 30000 }, async t => {
  const f = await fixture(t, { scopeRejections: 1, scopeUnproven });
  f.designer.config.jevApiKey = "fixture-only";
  const localFetch = globalThis.fetch;
  let external = 0;
  t.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(input instanceof Request ? input.url : String(input)).hostname === "127.0.0.1") return localFetch(input, init);
    external++;
    const score = { type: "score", score: 0, confidence: 1, probabilities: { 0: 1, 1: 0, 2: 0, 3: 0, 4: 0 } };
    return Promise.resolve(Response.json({ answers: { necessity: score, strictness: score } }));
  });
  await assert.rejects(f.run(), error => failureFields(error).diagnostic?.reason === "scope_not_preserved");
  await f.reload();
  const record = (await f.designer.get(f.definition.id))!;
  assert.equal(external, 0);
  assert.equal(record.fidelityJudgmentCheckpoint, undefined);
  assert.equal(record.mainReviewCheckpoint?.fidelityStatus, "not_preserved");
  assert.equal(record.requirementFidelity?.verdict, scopeUnproven ? "unproven" : "narrowed");
  assert.equal(recordArray(record.requirementFidelity?.checks)[1]?.deliveryPreserved, !scopeUnproven);
  assert.equal(recordArray(record.requirementFidelity?.restrictions).length, 1);
});

test("历史范围 JEV 中断后从落盘原报告续判，重启不重复请求或丢失次数", { timeout: 30000 }, async t => {
  const f = await fixture(t, { scopeRejections: 1 }), agents = await normalBuild(t, f);
  f.designer.config.jevApiKey = "fixture-only";
  const localFetch = globalThis.fetch;
  let requests = 0;
  t.mock.method(globalThis, "fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "127.0.0.1") return localFetch(input, init);
    assert.equal(url.href, "https://api.typesafe.ai/v1/systemone");
    assert.equal(JSON.parse(String(init?.body)).state.objection.candidatePath, "/acceptance/0/expected");
    if (++requests === 1) return Promise.resolve(Response.json({ answers: {} }));
    if (requests === 2) return Promise.resolve(Response.json({}, { status: 400 }));
    const score = { type: "score", score: 2, confidence: 1, probabilities: { 0: 0, 1: 0, 2: 1, 3: 0, 4: 0 } };
    return Promise.resolve(Response.json({ answers: { necessity: score, strictness: score } }));
  });
  // Recreate a v1 interruption at the old boundary, without allowing new builds to opt back into it.
  const persist = f.designer.save.bind(f.designer);
  let pending: ReturnType<typeof readMainReviewCheckpoint> = null;
  t.mock.method(f.designer, "save", async (record: Parameters<typeof persist>[0]) => {
    if (record.mainReviewCheckpoint?.fidelityStatus === "pending") pending = readMainReviewCheckpoint(record);
    if (record.requirementFidelity?.verdict === "narrowed" && pending) {
      const original = record.requirementFidelity as FidelityReport;
      delete record.requirementFidelity;
      record.mainReviewCheckpoint = { ...pending };
      await judgeArchitectureFidelity({ config: f.designer.config, original, parent: pending,
        context: architectureReviewEvidenceContext({ design: record.design, requirements: record.requirements,
          runtimeCapabilities: record.runtimeCapabilities, evidence: record.evidence,
          confirmedRequirementContext: record.confirmedRequirementContext, deferredVerifications: record.deferredVerifications }),
        save: async checkpoint => { record.fidelityJudgmentCheckpoint = checkpoint; await persist(record); } });
    }
    await persist(record);
  });
  await assert.rejects(agents.build(f.definition), error => failureFields(error).diagnostic?.reason === "fidelity_judgment_request");
  const first = (await f.designer.get(f.definition.id))!;
  assert.equal(first.mainReviewCheckpoint?.fidelityStatus, "pending");
  const count = f.requests.length, original = first.fidelityJudgmentCheckpoint!;
  assert.equal(original.original.verdict, "narrowed"); assert.equal(original.receipts[0]!.attempts, 2);
  await agents.close(); await f.reload();
  const atRestart = new PrototypeAgents({ config: f.config, cwd: f.root, dataDir: f.dataDir, architecture: f.designer });
  await atRestart.ready;
  const save = f.designer.save.bind(f.designer);
  t.mock.method(f.designer, "save", async (record: Parameters<typeof save>[0]) => {
    await save(record);
    throw new Error("模拟续判版本首次落盘后退出");
  });
  await assert.rejects(atRestart.build(f.definition));
  const interrupted = (await f.designer.getVersion(f.definition.id, first.version + 1))!;
  assert.deepEqual(interrupted.fidelityJudgmentCheckpoint, original);
  assert.equal(interrupted.mainReviewCheckpoint?.modelCalls, first.mainReviewCheckpoint?.modelCalls);
  await atRestart.close(); await f.reload();
  delete f.designer.config.jevApiKey;
  const restarted = new PrototypeAgents({ config: f.config, cwd: f.root, dataDir: f.dataDir, architecture: f.designer });
  await restarted.ready; t.after(() => restarted.close());
  await assert.rejects(restarted.build(f.definition), error => failureFields(error).diagnostic?.providerReason === "not_configured");
  f.designer.config.jevApiKey = "fixture-only";
  const result = await restarted.build(f.definition), record = result.architecture!;
  assert.equal(record.status, "passed"); assert.equal(result.agent?.status, "ready");
  assert.equal(record.candidateHash, first.candidateHash); assert.equal(record.requirementFidelity?.verdict, "preserved");
  assert.equal(scopeAllowsNewDelivery(record), true);
  const settled = record.fidelityJudgmentCheckpoint!;
  assert.deepEqual(settled.original, original.original); assert.equal(settled.receipts[0]!.formatFailures, 1);
  assert.deepEqual(settled.receipts[0]!.responses.map(row => row.attempt), [1, 3]);
  assert.deepEqual(settled.receipts[0]!.transportFailures, [{ attempt: 2, reason: "http", httpStatus: 400 }]);
  assert.deepEqual((await f.designer.getVersion(f.definition.id, first.version))?.fidelityJudgmentCheckpoint, original);
  assert.equal(f.requests.length, count, "主评审和原范围模型均无需重新请求");
});

test("普通制作汇总子组负评后自动局部修订，重新评审及范围复核通过才交付", { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectReview: true, acceptanceCount: 13 });
  const agents = await normalBuild(t, f), progress: unknown[] = [];
  const built = await agents.build(f.definition, { onProgress: event => progress.push(event) });
  const architecture = objectFields(built.architecture);
  assert.equal(architecture.status, "passed");
  assert.equal(objectFields(built.agent).status, "ready");
  const reviewed = await f.designer.getVersion(f.definition.id, 1);
  assert.equal(reviewed!.status, "needs_changes");
  assert.notEqual(reviewed!.candidateHash, architecture.candidateHash);
  assert.deepEqual(architecture.designProgressCheckpoint, reviewed!.designProgressCheckpoint);
  assert.equal(objectFields(architecture.reviewRevisionCheckpoint).modelCalls, 1);
  const slices = readReviewTaskCheckpoint(objectFields(reviewed!.reviewDispatchCheckpoint).dispatch).groups;
  assert.ok(slices.some(group => group.result!.updates.some(update => recordArray(objectFields(objectFields(update.value).parts).checks)
    .some(check => check.id === "verification" && check.passed === false))));
  assert.ok(progress.some(event => /主评审.*1\/3/.test(String(objectFields(event).label))));
  for (const kind of ["blueprint", "module", "integration", "review_revision"])
    assert.equal(f.requests.filter(request => request.kind === kind).length, 1);
  assert.equal(f.requests.filter(request => request.kind === "reviewer").length, 2);
  assert.equal(f.requests.filter(request => request.kind === "fidelity").length, 1);
  assert.deepEqual(f.errors, []);
});

test("普通制作从范围否定修复到轻量激活，保留每版来源及实际阶段用量", async t => {
  for (const rejectReview of [false, true]) await t.test(rejectReview ? "主评审补丁后再修范围" : "范围退回责任模块", async t => {
    const f = await fixture(t, { rejectReview, scopeRejections: 1 }), agents = await normalBuild(t, f), labels: string[] = [];
    const built = await agents.build(f.definition, { onProgress: event => labels.push(String(objectFields(event).label)) });
    assert.equal(built.agent?.status, "ready"); assert.equal(built.architecture?.delivery, "ready");
    const version = rejectReview ? 3 : 2;
    assert.equal(built.architecture?.version, version);
    const stopped = (await f.designer.getVersion(f.definition.id, version - 1))!;
    assert.equal(stopped.diagnostic?.reason, "scope_not_preserved");
    assert.notEqual(stopped.candidateHash, built.architecture.candidateHash);
    assert.equal(f.requests.filter(row => row.kind === "fidelity").length, 2);
    assert.ok(labels.some(label => label.includes("范围复核") && label.includes((version - 1) + "/3")));
    if (rejectReview) {
      assert.equal((await f.designer.getVersion(f.definition.id, 1))?.status, "needs_changes");
      assert.deepEqual(built.architecture.design!.components, stopped.design!.components);
      assert.deepEqual(built.architecture.designProgressCheckpoint, stopped.designProgressCheckpoint);
      assert.match(built.architecture.design!.acceptance[0]!.expected, /缺失项单列/);
    } else {
      assert.equal(f.requests.filter(row => row.kind === "module").length, 2);
      assert.equal(f.requests.filter(row => row.kind === "blueprint").length, 1);
      assert.ok(Number(built.architecture.designProgressCheckpoint!.modelCalls) > Number(stopped.designProgressCheckpoint!.modelCalls));
    }
    assert.deepEqual(f.errors, []);
  });
});

test("范围修订达到三轮、交回相同候选或用户停止时保留真实停点", async t => {
  for (const mode of ["cap", "unchanged", "cycle", "cancel"] as const) await t.test(mode, async t => {
    const f = await fixture(t, { scopeRejections: 5, scopeVariants: mode === "unchanged" ? 1 : mode === "cycle" ? 2 : Infinity });
    const agents = await normalBuild(t, f), controller = new AbortController(), rounds: string[] = [];
    await assert.rejects(agents.build(f.definition, { signal: controller.signal, onProgress: event => {
      const label = String(objectFields(event).label);
      if (label.includes("自动修订")) { rounds.push(label); if (mode === "cancel") controller.abort(); }
    } }), error => failureFields(error).diagnostic?.reason === (mode === "cancel" ? "cancelled" : "scope_not_preserved"));
    const latest = (await f.designer.get(f.definition.id))!;
    const versions = { cap: 4, cancel: 1, cycle: 3, unchanged: 2 };
    assert.equal(latest.version, versions[mode]);
    assert.equal(rounds.length, mode === "cancel" ? 1 : latest.version - 1);
    assert.equal(f.requests.filter(row => row.kind === "fidelity").length, mode === "unchanged" ? 1 : latest.version);
    assert.equal(latest.status, "failed"); assert.equal(latest.diagnostic?.reason, "scope_not_preserved");
    assert.equal(await agents.get(f.definition.id), null);
  });
});

test("制作原样返回返需、不可行和缺证据，保留未核验范围否定与连接错误", async t => {
  const f = await fixture(t), agents = await normalBuild(t, f);
  const base = await f.run();
  for (const status of ["needs_input", "infeasible", "needs_evidence", "cancelled", "scope_not_preserved", "api_connection", "review_revision_unchanged"]) {
    const stopped = { ...base, status, delivery: "blocked", version: base.version + 1 };
    const failure = new ArchitectureError("固定的架构诊断", { stage: "architecture", reason: status });
    const throws = ["scope_not_preserved", "api_connection", "review_revision_unchanged"].includes(status);
    const design = t.mock.method(f.designer, "design", async () => {
      if (throws) throw failure;
      return stopped;
    });
    const labels: string[] = [];
    const build = agents.build(f.definition, { onProgress: event => labels.push(String(objectFields(event).label)) });
    if (throws) await assert.rejects(build, error => error === failure);
    else assert.equal((await build).architecture?.status, status);
    assert.equal(design.mock.callCount(), 1, status);
    assert.ok(!labels.some(label => label.includes("自动修订")), status);
    design.mock.restore();
  }
  assert.equal(await agents.get(f.definition.id), null);
});

test("自动修订中断保留原负评，重启续用原会话及额度，仍有阻断时停止", { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectReview: true, failRepairCalls: 1, programBlocker: true });
  const agents = await normalBuild(t, f);
  await assert.rejects(agents.build(f.definition));
  const reviewed = await f.designer.getVersion(f.definition.id, 1), stopped = await f.designer.get(f.definition.id);
  assert.equal(reviewed!.status, "needs_changes");
  assert.equal(stopped!.status, "failed");
  assert.equal(stopped!.reviewRevisionCheckpoint!.modelCalls, 2);
  const groups = recordArray(objectFields(stopped!.reviewRevisionCheckpoint!.dispatch).groups);
  assert.equal(groups.filter(group => group.result).length, 1);
  await agents.close(); await f.reload();
  const restarted = new PrototypeAgents({ config: f.config, cwd: f.root, dataDir: f.dataDir, architecture: f.designer });
  await restarted.ready; t.after(() => restarted.close());
  const result = await restarted.build(f.definition);
  assert.equal(result.architecture!.status, "needs_changes");
  assert.equal(result.agent, null);
  assert.equal(result.architecture!.reviewRevisionCheckpoint!.modelCalls, 3);
  const resumedGroups = recordArray(objectFields(result.architecture!.reviewRevisionCheckpoint!.dispatch).groups);
  for (const group of groups) {
    const resumed = resumedGroups.find(row => row.id === group.id)!;
    assert.equal(resumed.sessionFile, group.sessionFile);
    if (group.result) assert.deepEqual(resumed, group);
  }
  const start = f.requests.length;
  await assert.rejects(restarted.build(f.definition));
  assert.equal(f.requests.length, start);
  assert.equal((await f.designer.getVersion(f.definition.id, 1))!.status, "needs_changes");
  assert.deepEqual(f.errors, []);
});

test("真实独立评审完成后显式局部修订，不重跑原节点，候选变化后重新评审及范围复核", { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectReview: true });
  const reviewed = await f.run();
  assert.equal(reviewed.status, "needs_changes");
  const failed = await f.designer.get(f.definition.id), before = f.requests.length;
  const saved = structuredClone(failed!.designProgressCheckpoint!);
  assert.equal(failed!.designRecovery!.actionLabel, "按评审修订（最多3轮）");
  await assert.rejects(f.run(), /局部修订/u);
  assert.equal(f.requests.length, before);
  await f.reload();
  const passed = await f.run({ architectureRepair: failed!.designRecovery!.request });
  assert.deepEqual(f.errors, []);
  assert.equal(passed.status, "passed"); assert.equal(passed.attempts.length, 1);
  assert.deepEqual(f.requests.slice(before).map(row => row.kind), ["review_revision", "reviewer", "fidelity"]);
  for (const kind of ["blueprint", "module", "integration", "review_revision", "reviewer"]) {
    const request = f.requests.find(row => row.kind === kind);
    assert.ok(request, `实际调用应覆盖${kind}`);
    const prompt = recordArray(objectFields(request.body).messages).filter((message) => ["system", "developer"].includes(fixtureString(message.role)))
      .map((message) => text(message.content)).join("\n");
    assert.match(prompt, /单纯待验收的效果保留在unknowns及适用的acceptance或后续验证义务中/, `${kind}应收到分类规则`);
    assert.match(prompt, /真实缺失的必需引擎、浏览器自动执行工具、接口或权限仍须阻断/);
  }
  assert.notEqual(reviewed.candidateHash, passed.candidateHash);
  assert.deepEqual(passed.designProgressCheckpoint, saved);
  assert.equal(passed.reviewRevisionCheckpoint!.modelCalls, 1);
  await assert.rejects(f.run({ architectureRepair: failed!.designRecovery!.request }), /授权已过期/u);
});

test("评审修订截断后原生会话与三轮总账续接，三次耗尽拒绝重复授权", { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectReview: true, failRevisionCalls: 3 });
  await f.run(); const source = await f.designer.get(f.definition.id), request = source!.designRecovery!.request;
  let file;
  for (let used = 1; used <= 3; used++) {
    await assert.rejects(f.run(used === 1 ? { architectureRepair: request } : {}));
    const stopped = await f.designer.get(f.definition.id);
    const checkpoint = stopped!.reviewRevisionCheckpoint!;
    file ??= objectFields(checkpoint.sessionRef).file;
    assert.equal(objectFields(checkpoint.sessionRef).file, file); assert.equal(checkpoint.modelCalls!, used);
    assert.deepEqual(stopped!.designProgressCheckpoint!, source!.designProgressCheckpoint!);
    await f.reload();
  }
  const start = f.requests.length;
  await assert.rejects(f.run()); await assert.rejects(f.run({ architectureRepair: request }));
  assert.equal(f.requests.length, start);
  assert.equal((await f.designer.get(f.definition.id))!.designRecovery!.status, "blocked");
  assert.deepEqual(f.errors, []);
});

test("修订候选仍有程序阻断时评审中断，重启保留该候选的实际评审用量", { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectReview: true, failRevisedReview: 1, programBlocker: true });
  await f.run(); const source = await f.designer.get(f.definition.id);
  await assert.rejects(f.run({ architectureRepair: source!.designRecovery!.request }));
  const stopped = await f.designer.get(f.definition.id), before = f.requests.length;
  assert.ok(stopped!.issues!.some(item => item.blocking));
  assert.equal(stopped!.reviewProgressCheckpoint!.modelCalls, 1);
  await f.reload(); const result = await f.run();
  const payload = users(f.requests[before]!.body).find((row) => row.design);
  assert.equal(payload!.modelBudget!.used, stopped!.reviewProgressCheckpoint!.modelCalls, "原生请求发送前的提示保留已用次数");
  assert.equal(result.reviewProgressCheckpoint!.modelCalls, stopped!.reviewProgressCheckpoint!.modelCalls + 2, "续接的一次评审和一次范围复核追加到原计数");
  assert.equal(result.reviewRevisionCheckpoint!.modelCalls, stopped!.reviewRevisionCheckpoint!.modelCalls, "恢复独立评审不得重跑已保存的修复子组");
  assert.equal(result.status, "needs_changes", "程序阻断不能被独立评审pass绕过");
  assert.equal((await f.designer.get(f.definition.id))!.designRecovery!.status, "blocked");
  assert.deepEqual(f.requests.slice(before).map(row => row.kind), ["reviewer", "fidelity"]);
  assert.deepEqual(f.errors, []);
});

test("首次评审修订授权保存失败不产生无入口的失败版本，可按原授权重试", { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectReview: true }); await f.run();
  const source = await f.designer.get(f.definition.id), originalSave = f.designer.save.bind(f.designer), before = f.requests.length;
  let failed = false;
  f.designer.save = async record => {
    if (!failed && record.reviewRevisionCheckpoint) { failed = true; throw new Error("首次授权保存失败"); }
    return originalSave(record);
  };
  await assert.rejects(f.run({ architectureRepair: source!.designRecovery!.request }), /首次授权保存失败/u);
  assert.equal((await f.designer.get(f.definition.id))!.version!, source!.version!);
  assert.equal(f.requests.length, before);
  const passed = await f.run({ architectureRepair: source!.designRecovery!.request });
  assert.equal(passed.status, "passed"); assert.equal(passed.reviewRevisionCheckpoint!.modelCalls, 1);
});

test("真实修复子会话截断后只续接未完成组，已提交组及原调用账本保留", { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectReview: true, programBlocker: true, failRepairCalls: 1 });
  await f.run(); const source = await f.designer.get(f.definition.id);
  await assert.rejects(f.run({ architectureRepair: source!.designRecovery!.request }));
  const stopped = await f.designer.get(f.definition.id), checkpoint = stopped!.reviewRevisionCheckpoint!;
  assert.equal(checkpoint.schemaVersion, 2);
  const dispatch = objectFields(checkpoint.dispatch), groups = recordArray(dispatch.groups);
  assert.equal(groups.filter(group => group.result).length, 1);
  assert.equal(checkpoint.modelCalls, 2);
  const before = f.requests.filter(request => request.kind === "repair").length;
  await f.reload(); const resumed = await f.run();
  assert.equal(f.requests.filter(request => request.kind === "repair").length, before + 1);
  assert.equal(resumed.reviewRevisionCheckpoint!.modelCalls, 3);
  assert.equal(resumed.status, "needs_changes", "原程序阻断仍须真实处理，不能因子组已提交而通过");
  assert.deepEqual(f.errors, []);
});

for (const legacy of [false, true]) test(`评审后追加检索资料仍能完整修订和复评，${legacy ? "旧记录按精确历史目录恢复" : "新记录使用冻结目录"}`, { timeout: 30000 }, async t => {
  const f = await fixture(t, { rejectReview: true });
  if (legacy) {
    f.state.controller = new AbortController(); f.state.cancelStage = "blueprint";
    await assert.rejects(f.run()); await f.reload(); f.state.controller = null;
  }
  await f.run();
  const source = await f.designer.get(f.definition.id), frozen = structuredClone(source!.evidence!);
  assert.deepEqual(source!.reviewEvidence!.frozenEvidence, frozen);
  if (legacy) {
    Reflect.deleteProperty(source!.reviewEvidence!, "frozenEvidence");
    Reflect.deleteProperty(objectFields(source!.attempts!.at(-1)!.reviewEvidence), "frozenEvidence");
  }
  source!.evidence!.push({ id: "later-research", title: "评审后保存的固定检索资料", url: "https://example.test/late-source",
    versionScope: "本地模拟，非真实联网结果", excerpt: "新增资料只用于新修订，不改变旧评审来源。" });
  source!.researchGaps!.push("保留评审后的检索缺口"); source!.designResearchCalls! = 2;
  source!.designProgressEvidenceHash! = designHash({ evidence: source!.evidence!, researchGaps: source!.researchGaps!, designResearchCalls: 2 });
  await f.designer.save(source!); await f.reload();
  const current = await f.designer.get(f.definition.id), before = f.requests.length;
  const originalHash = designHash(await f.designer.getVersion(f.definition.id, source!.version!));
  const passed = await f.run({ architectureRepair: current!.designRecovery!.request });
  assert.equal(passed.status, "passed");
  assert.deepEqual(f.requests.slice(before).map(row => row.kind), ["review_revision", "reviewer", "fidelity"]);
  const payload = users(f.requests[before]!.body).find((row) => row.pipelineStage === "review_revision");
  const wire = users(f.requests[before]!.body, false).find(row => row.pipelineStage === "review_revision")!;
  assert.equal(wire.evidence, undefined);
  assert.ok(recordArray(wire.materialFiles).some(row => row.file === "evidence.json"));
  assert.deepEqual(payload!.evidence, source!.evidence);
  const reader = f.sessions.findLast(row => row.options.customTools!.some((tool: { name: string; }) => tool.name === "submit_architecture_review"))!.options;
  assert.deepEqual(await readModelContextSection(reader, "evidence"), source!.evidence!);
  assert.deepEqual(passed.evidence, source!.evidence!); assert.deepEqual(passed.researchGaps, source!.researchGaps!);
  assert.equal(passed.designResearchCalls, 2); assert.equal(passed.reviewRevisionCheckpoint!.modelCalls, 1);
  assert.deepEqual(passed.designProgressCheckpoint, source!.designProgressCheckpoint!);
  assert.deepEqual(passed.reviewEvidence!.frozenEvidence, source!.evidence!);
  assert.equal(designHash(await f.designer.getVersion(f.definition.id, source!.version!)), originalHash);
  assert.deepEqual(f.errors, []);
});

test("阶段成果首次落盘瞬时失败，失败兜底不能补存未接受成果且恢复沿原会话计数", { timeout: 30000 }, async t => {
  const f = await fixture(t), save = f.designer.save.bind(f.designer); let rejected = false;
  f.designer.save = async record => {
    if (!rejected && Array.isArray(record.designProgressCheckpoint?.modules) && recordArray(record.designProgressCheckpoint.modules).some((entry) => entry.result !== null)) {
      rejected = true; throw new Error("固定模块成果第一次落盘失败");
    }
    return save(record);
  };
  await assert.rejects(f.run());
  assert.equal(rejected, true); assert.deepEqual(f.errors, []);
  assert.deepEqual(f.requests.map(row => row.kind), ["blueprint", "module"]);
  const failed = await f.designer.get(f.definition.id), checkpoint = nativeCheckpoint(failed!.designProgressCheckpoint);
  assert.equal(failed!.status!, "failed"); assert.equal(failed!.design!, null); assert.equal(failed!.review!, null);
  assert.ok(checkpoint.blueprint!.result); assert.equal(checkpoint.modules![0]!.result, null);
  assert.equal(checkpoint.modules![0]!.resultHash, null); assert.equal(checkpoint.integration!.result, null);
  assert.equal(checkpoint.modelCalls!, 2); assert.equal(checkpoint.modules![0]!.modelCalls, 1);
  const moduleFile = checkpoint.modules![0]!.sessionRef.file, start = f.requests.length;
  await f.reload(); const passed = await f.run();
  assert.equal(passed.status, "passed"); assert.deepEqual(f.errors, []);
  assert.deepEqual(f.requests.slice(start).map(row => row.kind), ["module", "integration", "reviewer", "fidelity"]);
  assert.equal(passed.designProgressCheckpoint!.modelCalls, 4);
  assert.equal(objectFields(objectFields(passed.designProgressCheckpoint!.modules)[0]).modelCalls, 2);
  assert.equal(objectFields(objectFields(objectFields(passed.designProgressCheckpoint!.modules)[0]).sessionRef).file, moduleFile);
  assert.equal(users(f.requests[start]!.body).at(-1)!.type, "resume_architecture_stage");
});

test("蓝图检索成功后取消，重启原阶段保留检索次数与证据摘要，不重开检索预算", { timeout: 30000 }, async t => {
  const f = await fixture(t, { researchBeforeBlueprint: true });
  f.state.controller = new AbortController(); f.state.cancelStage = "research";
  await assert.rejects(f.run());
  assert.deepEqual(f.errors, []); assert.equal(f.researchCalls.length, 1);
  const cancelled = await f.designer.get(f.definition.id), checkpoint = nativeCheckpoint(cancelled!.designProgressCheckpoint);
  assert.equal(cancelled!.status!, "cancelled"); assert.equal(cancelled!.designResearchCalls!, 1);
  assert.equal(checkpoint.blueprint!.result, null); assert.equal(checkpoint.blueprint!.modelCalls, 1);
  assert.equal(checkpoint.modelCalls!, 1); assert.equal(cancelled!.design!, null); assert.equal(cancelled!.review!, null);
  assert.ok(cancelled!.evidence!.some((source) => source.id === "fixed-sdk-source"));
  const expectedEvidenceHash = designHash({ evidence: cancelled!.evidence!, researchGaps: cancelled!.researchGaps!, designResearchCalls: 1 });
  assert.equal(cancelled!.designProgressEvidenceHash!, expectedEvidenceHash);
  const start = f.requests.length, file = checkpoint.blueprint!.sessionRef.file;
  f.state.controller = null; await f.reload(); const passed = await f.run();
  assert.equal(passed.status, "passed"); assert.deepEqual(f.errors, []);
  assert.deepEqual(f.requests.slice(start).map(row => row.kind), ["blueprint", "module", "integration", "reviewer", "fidelity"]);
  assert.equal(users(f.requests[start]!.body).at(-1)!.type, "resume_architecture_stage");
  assert.equal(objectFields(objectFields(passed.designProgressCheckpoint!.blueprint).sessionRef).file, file);
  assert.equal(objectFields(passed.designProgressCheckpoint!.blueprint).modelCalls, 2);
  assert.equal(passed.designProgressCheckpoint!.modelCalls, 4);
  assert.equal(passed.designResearchCalls, 1); assert.equal(f.researchCalls.length, 1);
  assert.equal(passed.designProgressEvidenceHash, expectedEvidenceHash);
  assert.deepEqual(passed.evidence, cancelled!.evidence!);
});
