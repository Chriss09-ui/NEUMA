import { Ajv } from "ajv";
import { readDevelopmentTaskCheckpoint } from "../runtime/repair-scheduler.mjs";
import { readDevelopmentWorkCheckpoint } from "./development-dispatch.mjs";
import { InputError } from "../requirements/core.mjs";
import { LEGACY_DESIGN_SCHEMA, DESIGN_V2_SCHEMA, DESIGN_V3_SCHEMA, reviewSubmissionSchema } from "../architecture/architecture-contract.mjs";
import { LEGACY_PLAN_SCHEMA, PLAN_V2_SCHEMA, PLAN_V3_SCHEMA, REVIEW_SCHEMA, WORK_SCHEMA, validateWork } from "./development-contract.mjs";
import { checkedStoredDraft } from "../requirements/consultation-storage.mjs";
import { validateApplicationManifest } from "../applications/application-contract.mjs";
import { PLANNING_BLOCKER_SCHEMA } from "./development-planning-blocker.mjs";
import type { ToolSchema } from "../contracts/tools.mjs";
import type { DevelopmentRunRecord, DevelopmentDeliveryRecord } from "./development-controller-types.mjs";
import { caseDecisionSchema } from "./development-case-arbitration.mjs";
import { selfTestSignature, TASK_ARBITRATION_LIMIT } from "./development-self-test.mjs";
import { readDevelopmentPolicy } from "./development-policy.mjs";
import { readDevelopmentJudgment } from "./development-review-judgment.mjs";
import { readReviewProbeCheckpoint } from "./development-review-probe.mjs";
import { readFormatRecovery } from "../runtime/format-recovery.mjs";
import { checkProbeLog } from "./page-probe-record.mjs";

const string = { type: "string" }, integer = { type: "integer" }, boolean = { type: "boolean" };
const array = (items: ToolSchema): ToolSchema => ({ type: "array", items });
const object = (properties: Record<string, ToolSchema>, required: string[] = []): ToolSchema => ({ type: "object", properties, required, additionalProperties: true });
const nullable = (schema: ToolSchema): ToolSchema => ({ anyOf: [schema, { type: "null" }] });
const transportCount = { ...integer, minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const modelTransport = { type: "object", additionalProperties: false, properties: {
  phase: { enum: ["auth", "headers", "body"] }, idleTimeoutMs: { ...transportCount, minimum: 1 }, elapsedMs: transportCount,
  firstResponseMs: nullable(transportCount), lastDataMs: nullable(transportCount), chunkCount: transportCount, receivedBytes: transportCount,
} };
const strings = array(string);
const reference = object({ version: integer, candidateHash: string }, ["version", "candidateHash"]);
const file = object({ path: string, hash: string, size: integer }, ["path", "hash", "size"]);
const snapshot = object({ agentId: string, path: string, hash: string, files: array(file) }, ["agentId", "path", "hash", "files"]);
const planningSnapshot = object({ ...snapshot.properties, runId: string, indexPath: string, version: integer, kind: string }, [...snapshot.required!, "runId", "indexPath"]);
// Both record shapes use the same large plan schema four times. Compile it once
// so startup does not expand eight copies into the generated validators.
const records = new Ajv({ strict: false, allErrors: false, inlineRefs: false });
const plan = { $ref: "urn:neuma:development-plan" };
records.addSchema({ anyOf: [LEGACY_PLAN_SCHEMA, PLAN_V2_SCHEMA, PLAN_V3_SCHEMA] }, plan.$ref);
const review = { ...REVIEW_SCHEMA, additionalProperties: true, properties: { ...REVIEW_SCHEMA.properties,
  subjectVersion: integer, caseRevisionHash: { type: "string", pattern: "^[a-f0-9]{64}$" }, mode: string, owner: string, codeHash: nullable(string), planHash: nullable(string) } };
const report = object({ id: string, status: string, codeHash: nullable(string), summary: string, mode: string, taskId: nullable(string), planHash: nullable(string), architectureRef: reference,
  results: array(object({ caseId: string, status: string }, ["caseId", "status"])) }, ["id", "status", "codeHash", "results"]);
const blockerSourceFields = { agentId: string, runId: string, architectureRef: nullable(reference), architectureHash: string,
  sourceFingerprint: nullable(string), requirementHash: string, designHash: string, platformHash: nullable(string), runtimeCapabilityHash: string,
  confirmedContextHash: string, deferredContextHash: string, adapterGuideHash: string };
const blockerReport = object({ ...PLANNING_BLOCKER_SCHEMA.properties,
  issues: array(object({ ...PLANNING_BLOCKER_SCHEMA.properties.issues.items.properties, blocking: boolean }, [...PLANNING_BLOCKER_SCHEMA.properties.issues.items.required, "blocking"])), schemaVersion: integer, type: string, role: string, trust: string,
  status: string, source: object(blockerSourceFields, Object.keys(blockerSourceFields)), reportHash: string },
  [...PLANNING_BLOCKER_SCHEMA.required, "schemaVersion", "type", "role", "trust", "status", "source"]);
const feedback = object({ report: { anyOf: [report, blockerReport] }, review, rejectedPlan: plan, reason: string, codeHash: string, passed: boolean });
const task = object({ ...LEGACY_PLAN_SCHEMA.properties.tasks.items.properties, status: string, attempts: integer, repairs: integer, turns: integer,
  integration: boolean, taskHash: string, feedback: object({ passed: boolean, report, review }, ["report", "review"]), nextAction: string, summary: string, verifiedCodeHash: string },
  [...LEGACY_PLAN_SCHEMA.properties.tasks.items.required, "status", "attempts", "repairs", "turns", "nextAction"]);
const adapterId = { enum: ["action", "input-contract", "page-resources", "host-files", "host-runtime", "host-business", "host-gateway", "delivery-review", "conversation"] };
const status = { enum: ["passed", "failed", "not_run", "error"] };
const verification = object({ stage: { enum: ["development", "activation", "runtime"] }, owner: { enum: ["generated-code", "platform", "conversation"] }, adapterId }, ["stage", "owner", "adapterId"]);
const evidence = object({ kind: { enum: ["development-report", "independent-review", "host-integration", "runtime-task"] }, bindingHash: string,
  scope: string, mode: string, codeHash: string, planHash: string, reportId: string, caseIds: strings, reportHash: string,
  planSubjectHash: string, integrationSubjectHash: string, planReviewHash: string, integrationReviewHash: string, adapterId,
  evidenceId: string, evidenceHash: string, taskId: string, deliveryVersion: string }, ["kind", "bindingHash"]);
const ledger = object({ schemaVersion: { const: 1 }, binding: object({ agentId: string, architectureVersion: integer, architectureHash: string,
  requirementsHash: string, planHash: string, codeHash: string, runtimeCapabilitiesHash: string }, ["agentId", "architectureVersion", "architectureHash", "requirementsHash", "planHash", "codeHash"]),
  bindingHash: string, status, items: array(object({ acceptanceId: string, requirementIds: strings, verification, legacy: boolean,
    acceptanceHash: string, status, evidence: nullable(evidence), reason: string }, ["acceptanceId", "requirementIds", "verification", "legacy", "acceptanceHash", "status", "evidence"])) },
  ["schemaVersion", "binding", "bindingHash", "status", "items"]);
const release = object({version:{const:1},sourceHash:{type:"string",pattern:"^[0-9a-f]{64}$"}},["version","sourceHash"]);
const packageSchema = object({ id: string, buildId: string, architectureRef: reference, codeHash: string, planHash: string, entrypoint: string, release,
  pageRegressionHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
  runtime: string, snapshot, pageAcceptanceVersion: { enum: [1, 2] }, protocolVersion: integer, application: object({}), verificationId: string, acceptanceLedger: ledger },
  ["id", "buildId", "architectureRef", "codeHash", "planHash", "entrypoint", "runtime", "snapshot", "verificationId"]);
const historicalReview = object({ sourceRunId: string, reviewedPlanHash: string, review, instruction: string }, ["sourceRunId", "reviewedPlanHash", "review", "instruction"]);
const draft = object({ bindingHash: string, snapshot: planningSnapshot, historicalReview }, ["bindingHash", "snapshot"]);
const session = object({ bindingHash: string, role: string, file: nullable(string), turns: integer, limit: integer, retryAttempts: integer, previewImages: transportCount,
  summaryCalls: array({ type: "object", additionalProperties: false, properties: {
    status: { enum: ["completed", "invalid", "failed", "cancelled", "denied", "unknown"] },
    retry: transportCount, elapsedMs: transportCount, images: { const: 0 }, input: transportCount, output: transportCount },
    required: ["status", "retry", "elapsedMs", "images"] }),
  compactions: integer, submissionContinuations: integer, pendingResult: object({ guidanceReportId: string, result: {}, subjectHash: nullable(string), planHash: nullable(string), codeHash: nullable(string) }, ["result", "subjectHash", "planHash", "codeHash"]),
  planningDraftSubmission: object({ toolName: string, toolCallId: string, turn: integer, value: {}, trust: { const: "unvalidated" } }, ["toolName", "toolCallId", "turn", "value", "trust"]),
  toolInputFailure: object({ toolName: string, fingerprint: string, schemaHash: string, callHash: string, count: integer }, ["toolName", "fingerprint", "callHash", "count"]),
  contextDelivery: object({ version: integer, bindingHash: string, sections: array(object({ section: string, contentHash: string, messageHash: string }, ["section", "contentHash", "messageHash"])) }, ["version", "bindingHash", "sections"]) },
  ["bindingHash", "role", "file", "turns"]);
// Historical candidates retain their structural types without reapplying current submission size limits.
function storedShape(value: ToolSchema): ToolSchema {
  const result = { ...value };
  for (const key of ["minItems", "maxItems", "minLength", "maxLength", "pattern", "minimum", "maximum", "minProperties", "maxProperties", "uniqueItems"]) delete result[key];
  if (result.properties) result.properties = Object.fromEntries(Object.entries(result.properties).map(([key, schema]) => [key, storedShape(schema)]));
  if (result.items) result.items = storedShape(result.items);
  for (const key of ["anyOf", "oneOf", "allOf"] as const) if (result[key]) result[key] = result[key]!.map(storedShape);
  return result;
}
const candidateDesign = storedShape(object({ ...LEGACY_DESIGN_SCHEMA.properties, schemaVersion: integer,
  interaction: DESIGN_V3_SCHEMA.properties!.interaction!, execution: DESIGN_V3_SCHEMA.properties!.execution!,
  selectionBasis: DESIGN_V3_SCHEMA.properties!.selectionBasis!, platformClaims: (DESIGN_V3_SCHEMA.properties as Record<string, ToolSchema>).platformClaims!,
  connections: { anyOf: [DESIGN_V2_SCHEMA.properties!.connections!, DESIGN_V3_SCHEMA.properties!.connections!] } }, LEGACY_DESIGN_SCHEMA.required));
const architecture = object({ agentId: string, name: string, version: integer, contractVersion: integer, status: string, candidateHash: string,
  requirements: array(object({ id: string, text: string }, ["id", "text"])), draft: object({}), design: candidateDesign,
  sourceFingerprint: string, platformHash: string, platformContractVersion: integer, evidence: array({}),
  deferredVerifications: nullable(object({ issues: array(object({ requirementId: string, stage: string }, ["requirementId"])) })),
  review: reviewSubmissionSchema(), issues: array(object({ blocking: boolean }, ["blocking"])) },
  ["agentId", "name", "version", "contractVersion", "status", "candidateHash", "requirements", "design"]);
const properties = {
  pageProposal:object({digest:string,name:string,version:string,purpose:string,bytes:integer,
    packages:array(object({name:string,version:string,license:string,source:string},["name","version","license","source"]))},
    ["digest","name","version","purpose","bytes","packages"]),
  libraryDecisions:array(object({digest:string,name:string,version:string,approved:boolean},["digest","name","version","approved"])),
  artifactStats:{type:"object",additionalProperties:object({cached:boolean,bytes:integer},["cached","bytes"])},
  environment:object({sourceHash:string,compiler:string,runtime:string,bytes:integer,assets:integer,
    packages:array(object({name:string,version:string,source:string,purpose:string,license:string,bytes:integer,cached:boolean,target:{enum:["browser","service"]}},
      ["name","version","source","purpose","target"]))},["sourceHash","bytes","assets","packages"]),
  id: string, agentId: string, name: string, version: integer, revision: integer, createdAt: string, updatedAt: string,
  architectureRef: reference, architecture, status: string, phase: string, delivery: string, summary: string,
  budgets: object({ corrections: integer, planRevisions: integer, integrationRepairs: integer }, ["corrections", "planRevisions", "integrationRepairs"]),
  planning: object({ turns: integer }, ["turns"]), tasks: array(task), plan: nullable(plan), planHash: nullable(string),
  planAttempts: array(object({ plan, planHash: string, review }, ["plan", "planHash", "review"])), reviews: array(object(review.properties!, [...review.required!, "mode", "codeHash", "planHash"])), reports: array(report),
  handoffs: array(object({ ...WORK_SCHEMA.properties, dependencyPlanHash:string, selfTestReportId: string, recheckAfterReportId: string, taskId: string, codeHash: string, files: array(file) }, [...WORK_SCHEMA.required, "taskId", "codeHash", "files"])),
  caseArbitrations: array(object({ taskId: string, caseId: string, reportId: string, planHash: string, signature: string,
    previousArtifactHash: { type: "string", pattern: "^[a-f0-9]{64}$" }, approvedArtifactHash: { type: "string", pattern: "^[a-f0-9]{64}$" },
    objection: string, decision: caseDecisionSchema, outcome: { enum: ["guided", "revised", "rejected", "blocked"] }, reviewedHash: string },
    ["taskId", "caseId", "reportId", "planHash", "signature"])),
  assistantCheckRevisions: array(object({ reportId: string, previousPlanHash: string, path: string,
    reviewedHash: string, outcome: { enum: ["revised", "rejected", "blocked"] } },
    ["reportId", "previousPlanHash", "path", "reviewedHash", "outcome"])),
  currentTaskId: nullable(string), snapshot: nullable(snapshot), verifiedSnapshot: nullable(snapshot), package: nullable(packageSchema),
  deliveries: array(object({ package: packageSchema, status: string, failureReportId: string }, ["package", "status"])), feedback: nullable(feedback),
  diagnostic: nullable(object({ stage: string, phase: string, reason: string, role: string, modelTransport }, ["stage", "phase", "reason"])), acceptanceLedger: ledger,
  sessions: { type: "object", additionalProperties: session }, needsReplan: boolean,
  pendingPlan: nullable(object({ plan, planHash: string }, ["plan", "planHash"])),
  pendingReview: nullable(object({ mode: string, subjectHash: string, planHash: nullable(string), codeHash: nullable(string), reportId: nullable(string),
    probeHashes: { type: "object", additionalProperties: { type: "string", pattern: "^[a-f0-9]{64}$" } } }, ["mode", "subjectHash", "planHash", "codeHash", "reportId"])),
  planningArtifact: planningSnapshot, planningDraft: draft, planningDraftSource: draft, planningIndexPath: string,
  argumentDiagnostics: array(object({})), planDraftChecks: array(object({ turn: integer, status: string, hash: nullable(string) }, ["hash"])),
  submissionCounts: { type: "object", additionalProperties: object({ attempts: integer, accepted: integer, rejected: integer }, ["attempts", "accepted", "rejected"]) },
  submissionAttempts: array(object({ sequence: integer, role: string, phase: string, taskId: string, turn: integer, stage: string, status: string,
    issues: array(object({ path: string, reason: string, remedy: string }, ["path", "reason", "remedy"])), at: string }, ["sequence", "role", "phase", "turn", "stage", "status", "issues", "at"])),
};
const valid = records.compile<DevelopmentRunRecord>(object(properties,
  ["id", "agentId", "name", "version", "revision", "createdAt", "updatedAt", "architectureRef", "architecture", "status", "phase", "delivery", "summary",
    "budgets", "planning", "tasks", "plan", "planHash", "planAttempts", "reviews", "reports", "handoffs", "currentTaskId", "package", "deliveries", "feedback"]));

/** Checks persisted controller fields without filling historical gaps or changing stored bytes. Semantic bindings remain controller gates. */
export function readDevelopmentRunRecord(value: unknown): DevelopmentRunRecord {
  if (!valid(value)) {
    const error = valid.errors?.[0];
    throw Object.assign(new InputError(`研发检查点字段校验未通过：${error?.instancePath || "/"} [${error?.keyword ?? "schema"}]；已有记录保留。`),
      { reason: "development_record_invalid", diagnostic: { path: error?.instancePath || "/", keyword: error?.keyword ?? "schema" } });
  }
  checkProbeLog(value);
  for (const ref of Object.values(value.sessions ?? {})) if (ref.summaryCalls) {
    const first = ref.summaryCalls.filter(row => !row.retry).length;
    if (first > (ref.compactions ?? 0) || first > ref.turns || ref.summaryCalls.length - first > (ref.retryAttempts ?? 0))
      throw new InputError("研发摘要用量与原会话的累计请求记录不一致。");
  }
  const arbitrations = value.caseArbitrations ?? [];
  for (const [index, row] of arbitrations.entries()) {
    const report = value.reports.find(item => item.id === row.reportId && item.mode === "self_test" && item.planHash === row.planHash);
    const reviewed = row.reviewedHash && value.planAttempts.find(item => item.planHash === row.reviewedHash && item.review.subjectVersion === 3
      && (row.outcome === "revised" ? item.review.verdict === "pass" : item.review.verdict !== "pass"));
    if (!report || report.taskId && report.taskId !== row.taskId || !report.results.some(item => item.caseId === row.caseId && selfTestSignature(item) === row.signature)
      || !/^[a-f0-9]{64}$/u.test(row.signature) || !/^[a-f0-9]{64}$/u.test(row.planHash)
      || arbitrations.slice(0, index).filter(item => item.taskId === row.taskId).length >= TASK_ARBITRATION_LIMIT
      || !row.outcome && (index !== arbitrations.length - 1 || row.planHash !== value.planHash)
      || row.decision?.kind === "code" && (!row.decision.guidance.trim() || row.decision.updates.length !== 0)
      || row.outcome === "guided" && row.decision?.kind !== "code"
      || row.outcome && row.outcome !== "guided" && (row.decision?.kind !== "case" || !reviewed))
      throw new InputError("自测仲裁与原报告、计划评审或任务额度不一致。");
  }
  if (value.retryPolicy !== undefined) readDevelopmentPolicy(value.retryPolicy);
  for (const handoff of value.handoffs) if (handoff.dependencyRequest || handoff.dependencyPlanHash !== undefined) {
    if (!handoff.dependencyRequest || !/^[a-f0-9]{64}$/.test(handoff.dependencyPlanHash ?? ""))
      throw new InputError("依赖变更申请与原计划记录不完整。");
    validateWork(Object.fromEntries(Object.entries(handoff).filter(([key]) => Object.hasOwn(WORK_SCHEMA.properties,key))));
  }
  if (value.reviewProbes !== undefined) {
    if (!value.reviewProbes || typeof value.reviewProbes !== "object" || Array.isArray(value.reviewProbes)) throw new InputError("研发评审探针记录无效。");
    for (const [key, checkpoint] of Object.entries(value.reviewProbes)) readReviewProbeCheckpoint(key, checkpoint);
  }
  for (const [key, hash] of Object.entries(value.pendingReview?.probeHashes ?? {})) {
    const group = value.reviewProbes?.[key];
    if (!group || group.hash !== hash || group.codeHash !== value.pendingReview?.codeHash)
      throw new InputError("待完成评审绑定的探针回执缺失或已改变。");
  }
  for (const session of Object.values(value.sessions ?? {})) if (session.formatRecovery !== undefined) readFormatRecovery(session.formatRecovery);
  if (value.reviewJudgments !== undefined) {
    if (!value.reviewJudgments || typeof value.reviewJudgments !== "object" || Array.isArray(value.reviewJudgments)) throw new InputError("研发 JEV 记录无效。");
    for (const judgment of Object.values(value.reviewJudgments)) readDevelopmentJudgment(judgment);
  }
  if (value.workloadPolicyVersion !== undefined && value.workloadPolicyVersion !== 1
    || value.dispatchedWork !== undefined && (!Array.isArray(value.dispatchedWork) || value.dispatchedWork.some(key => typeof key !== "string"))
    || value.workDispatches !== undefined && (!value.workDispatches || typeof value.workDispatches !== "object" || Array.isArray(value.workDispatches)))
    throw new InputError("研发工作分派记录无效。");
  for (const checkpoint of Object.values(value.workDispatches ?? {})) readDevelopmentWorkCheckpoint(checkpoint, value.sessions);
  if (value.repairDispatchVersion !== undefined && value.repairDispatchVersion !== 1 && value.repairDispatchVersion !== 2
    || value.pendingPlanRepair !== undefined && typeof value.pendingPlanRepair !== "boolean"
    || value.repairBatches !== undefined && (!value.repairBatches || typeof value.repairBatches !== "object" || Array.isArray(value.repairBatches)))
    throw new InputError("研发修复调度版本或进度无效。");
  for (const batch of Object.values(value.repairBatches ?? {})) {
    if (!batch || typeof batch.applied !== "boolean") throw new InputError("研发修复批次损坏。");
    const checkpoint = readDevelopmentTaskCheckpoint(batch.checkpoint);
    for (const {result} of checkpoint.groups) if (result?.dependencyRequest !== undefined) {
      if (!batch.snapshot || result.updates.length) throw new InputError("依赖变更与修复批次不匹配。");
      validateWork({summary:result.summary,changedFiles:[],knownIssues:[],nextAction:"",continue:false,dependencyRequest:result.dependencyRequest});
    }
  }
  if (value.repairDispatchVersion === 1 && (!Array.isArray(value.dispatchedRepairs) || !value.repairBatches
    || new Set(value.dispatchedRepairs).size !== value.dispatchedRepairs.length
    || value.dispatchedRepairs.some(key => typeof key !== "string" || !value.repairBatches?.[key])
    || Object.keys(value.repairBatches).some(key => !value.dispatchedRepairs!.includes(key))))
    throw new InputError("已分派的修复进度缺失，不能重新分派刷新额度。");
  if (value.architecture.draft !== undefined) checkedStoredDraft(value.architecture.draft);
  for (const delivery of [value.package, ...value.deliveries.map(item => item.package)]) {
    if (delivery?.application !== undefined) validateApplicationManifest(delivery.application, { stored: true });
  }
  return value;
}

const validDelivery = records.compile<DevelopmentDeliveryRecord>(object({ ...properties,
  architecture: {}, package: object({ codeHash: string, planHash: string, entrypoint: string, application: {}, snapshot: {}, release, acceptanceLedger: ledger },
    ["codeHash", "planHash", "application", "snapshot"]) }, ["id", "agentId", "status", "delivery", "planHash", "architectureRef", "package"]));
/** Read only the delivery and optional summary fields; stage-state validation belongs to development recovery. */
export function readDevelopmentDeliveryRecord(value: unknown): DevelopmentDeliveryRecord {
  if (!validDelivery(value)) throw new InputError("应用交付与当前 Agent 版本不一致");
  checkProbeLog(value);
  return value;
}
