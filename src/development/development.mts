import { ExecutionLifecycle } from "../runtime/execution-lifecycle.mjs";
import { developmentExecutionConfig, developmentExecutionInputSchema, developmentServiceInputSchema,
  applyDevelopmentExecution, developmentExecutionGuide } from "./development-execution-config.mjs";
import { withAssertionPathGuide } from "./development-assertion-path.mjs";
import { developmentTestCapabilities, withTestCapabilityGuide } from "./development-test-capabilities.mjs";
import { createFormatRecovery, readFormatRecovery, noteFormatRejection, resolveFormatRecovery, deliverFormatFeedback,
  formatCorrectionFeedback, formatRecoveryExhausted, formatFailureCount, type FormatIssue } from "../runtime/format-recovery.mjs";
import { needsDevelopmentRepairDispatch, repairDevelopmentPlan, repairDevelopmentCode } from "./development-repair.mjs";
import { canResumeCaseWork, selfTestFailure, taskCaseGuidance, taskSelfTests } from "./development-self-test.mjs";
import { arbitrateSelfTest } from "./development-case-arbitration.mjs";
import { assistantCheckRepair, canResumeAssistantCheck, failedAssistantAction, reviseAssistantCheck } from "./development-assistant-check-revision.mjs";
import { repairableDevelopmentResult, repairableDevelopmentReport } from "./development-failures.mjs";
import { planDevelopmentParts, shouldDistributeDevelopmentPlanning, planningResolverTools } from "./development-planning-dispatch.mjs";
import { checkDependencyRequest, checkDependencyRevision, createPageDependencies, dependencyScope, pageImportGuide,
  pageResolverTools, pendingDependencyRequest, verifyDependencyLocks } from "./development-dependencies.mjs";
import { hasBrowserProbe, hasEnvironmentPolicy } from "../applications/page-build-contract.mjs";
import type { PreviewBrowserRuntime } from "../verification/activation-browser-host.mjs";
import { pageProbeTool, probeProgress, runPageProbe, verifiedPreview } from "./page-probe.mjs";
import { interruptProbes, newProbeLog, pageCheckSummary, sealProbeLog } from "./page-probe-record.mjs";
import { approvedPageRegressions, explorePage, pageFindings, replayRegressions } from "./page-exploration.mjs";
import { sealDevelopmentRelease } from "./development-release.mjs";
import { checkedProposal } from "./page-library-admission.mjs";
import { reviewDevelopmentParts, shouldDistributeDevelopmentReview } from "./development-review-dispatch.mjs";
import { judgeDevelopmentReview } from "./development-review-judgment.mjs";
import { codeReviewOwner, developmentReviewRound } from "./development-review-round.mjs";
import { developmentReviewTools } from "./development-review-probe.mjs";
import { createWorkRoundProjection } from "../runtime/work-round-context.mjs";
import { createDevelopmentHistoryTool } from "./development-history.mjs";
import { developmentProgress } from "./development-progress.mjs";
import { ensureDevelopmentPolicy, noteDevelopmentRejection, closeDevelopmentFindings, unresolvedDevelopmentIssues,
  developmentPolicyBudget, developmentContentLimit } from "./development-policy.mjs";
import type { WebCapabilityPort } from "../runtime/web-capabilities.mjs";
import type { RegisteredTool as ToolDefinition } from "../runtime/execution-port.mjs";
import type { ModelConfig } from "../contracts/model.mjs";
import type { UnknownRecord } from "../contracts/json.mjs";
import type { ToolResult, ToolSchema } from "../contracts/tools.mjs";
import type { DevelopmentPlan, DevelopmentWork, DevelopmentReview } from "../contracts/development.mjs";
import type { AcceptanceLedger } from "../contracts/verification.mjs";
import type { AgentStoragePort } from "../runtime/storage-port.mjs";
import type { SessionFactory, NeumaTool, RegisteredTool, RawToolInput } from "../runtime/execution-port.mjs";
import type { DevelopmentSnapshot } from "./development-workspace.mjs";
import type { PlanningDraftSnapshot } from "./development-artifacts.mjs";
import type { SubmissionIssue } from "./development-diagnostics.mjs";
import type { PlanningBlockerReport } from "./development-planning-blocker.mjs";
import type { DevelopmentContextPayload } from "./development-context.mjs";
import type { DevelopmentRunRecord, DevelopmentContext, DevelopmentHandle, DevelopmentRole, TaskProgress, DevelopmentEvidence, DevelopmentDiagnostic,
  PassedDevelopmentArchitecture, VerificationFeedback, DevelopmentSummaryRecord } from "./development-controller-types.mjs";
import type { ManagedServiceManager } from "../services/managed-service-manager.mjs";
import { readDevelopmentRunRecord } from "./development-record.mjs";
import { objectFields, errorField, isInteger } from "../runtime/type-boundary.mjs";
export interface DevelopmentExecutorPort extends Partial<Pick<DevelopmentExecutor, "runAction" | "run">> {
  probe(options?: Parameters<DevelopmentExecutor["probe"]>[0]): Promise<{ available: boolean; reason?: string }>;
  verify?(options: Parameters<DevelopmentExecutor["verify"]>[0]): Promise<Omit<DevelopmentEvidence, "id"> & { summary: string }>;
}
interface ControllerOptions { config: ModelConfig; cwd: string; dataDir: string; storage?: AgentStoragePort; sessionFactory?: SessionFactory;
  previewFiles?: PreviewBrowserRuntime["fileHost"]; explorePages?: boolean; previewImages?: boolean;
  store?: DevelopmentStore; workspace?: DevelopmentWorkspace; executor?: DevelopmentExecutorPort;
  services?: ManagedServiceManager | undefined; getArchitecture?: ((id: string) => Promise<unknown>) | undefined; web?: WebCapabilityPort;
  limits?: Partial<DevelopmentLimits> }
export interface DevelopmentActivationResult { delivery: string; reason?: string; summary?: string; repair?: Omit<DevelopmentEvidence, "id" | "codeHash"> & { codeHash?: string | null }; acceptanceLedger?: AcceptanceLedger; runtimeCheck?: unknown }
interface RunOptions { signal?: AbortSignal | undefined; onProgress?: (value: UnknownRecord) => void; resume?: boolean;
  activate?: (record: DevelopmentRunRecord, signal: AbortSignal) => Promise<DevelopmentActivationResult> }
type RoleOptions<T> = { kind: DevelopmentRole; tools?: RegisteredTool[]; validate: (value: unknown) => T | Promise<T>; counter: { turns: number }; limit: number | null; scope: unknown;
  submission?: { name: string; schema: ToolSchema; instruction: string; page?: boolean }; blocker?: boolean; contentOwner?: string; yieldForSelfTest?: () => boolean; compaction?: false;
  diagnose?: (value: unknown, error: unknown) => SubmissionIssue[];
  onModelCall?: (event: { purpose?: string; retryAttempt?: number }) => Promise<void> };
import { randomUUID } from "node:crypto";
import { InputError, ProviderError } from "../requirements/core.mjs";
import { createExecutionSession, classifyModelFailure } from "../runtime/execution-runtime.mjs";
import { modelIdleTimeoutFailure } from "../runtime/model-idle-timeout.mjs";
import { developmentModelOutputBudget } from "../runtime/model-limits.mjs";
import { toolInputValidation } from "../runtime/tool-input-diagnostics.mjs";
import { modelSubmissionTool, modelReadInputIssues } from "../runtime/model-submission-arguments.mjs";
import { renderSubmissionContract, readStructuredSubmission } from "../runtime/submission-contract.mjs";
import { designHash, supportedArchitectureVersion, requiresDevelopment } from "../architecture/architecture-contract.mjs";
import { platformCapabilityCatalog } from "../architecture/platform-contract.mjs";
import { checkDevelopmentPlatform, checkDevelopmentSource, developmentPlatformFacts, developmentNetworkAllowed } from "./development-platform.mjs";
import { PLAN_SCHEMA, PLAN_V2_SCHEMA, PLAN_V3_SCHEMA, REVIEW_SCHEMA, WORK_SCHEMA, validatePlan, validateReview, validateWork, hashValue, nextReadyDevelopmentTask } from "./development-contract.mjs";
import { verifyManagedApplication } from "./managed-verification.mjs";
import { SERVICE_MANIFEST_SCHEMA } from "../services/service-contract.mjs";
import { TEST_FIXTURE_SCHEMA, FIXTURE_LIMITS } from "./development-fixtures.mjs";
import { serviceErrorMessage } from "../services/service-errors.mjs";
import { DevelopmentStore } from "./development-store.mjs";
import { pageAcceptanceIssues } from "../applications/browser-check-contract.mjs";
import { DevelopmentWorkspace, inspectDevelopmentCode } from "./development-workspace.mjs";
import { changedPlanTasks, changedWorkspaceTasks, dependentTasks, developmentHandoffs } from "./development-handoff.mjs";
import { DevelopmentExecutor } from "./development-executor.mjs";
import { developmentNode, developmentPrompts } from "./development-prompts.mjs";
import { compactDevelopmentContext, developmentContextMessage, ownsPageResources, withPageAcceptance, restoreDevelopmentContext, createContextReadTool } from "./development-context.mjs";
import { developmentCaseFacts } from "./development-case-facts.mjs";
import { bindApplicationManifest, VALUE_SCHEMA_DESCRIPTION } from "../applications/application-contract.mjs";
import { WebCapabilities, createWebTools, WEB_RUNTIME_PROMPT } from "../runtime/web-capabilities.mjs";
import { AgentStorage } from "../agents/agent-storage.mjs";
import { recordSubmission, submissionIssues, lastSubmissionDiagnostic, planningToolIssues } from "./development-diagnostics.mjs";
import { developmentSessionBinding, developmentSessionStorage, bindDevelopmentSessionFile } from "./development-sessions.mjs";
import { DevelopmentArtifacts, PLAN_ARTIFACT_GUIDE } from "./development-artifacts.mjs";
import { planReviewSubject } from "../verification/plan-review-subject.mjs";
import { JSON_VALUE_SCHEMA_DESCRIPTION } from "../applications/value-schema-rules.mjs";
import { createDevelopmentFileTools } from "./development-file-tools.mjs";
import { createDevelopmentPlanningBlocker, planningBlockerOutcome, isPlanningBlockerOutcome, samePlanningBlocker, samePlanningArchitecture } from "./development-planning-blocker.mjs";
import { createAcceptanceLedger, recordDevelopmentAcceptance, recordIndependentAcceptance, assertAcceptanceComplete, summarizeAcceptanceLedger, ACCEPTANCE_ADAPTER_GUIDE } from "../verification/acceptance-contract.mjs";

const LABELS: Record<string, string> = { intake: "正在接收设计与准备工作区…", planning: "正在拆分并检查研发任务…",
  implementing: "正在开发当前任务…", verifying: "正在运行测试与独立验收…", packaging: "正在整理经过验证的交付物…" };
const DEFAULT_LIMITS = Object.freeze({ corrections: 6, planRevisions: 1, taskRepairs: 2, integrationRepairs: 2, developerTurns: 40, reviewerTurns: 12 });
type DevelopmentLimits = { [K in keyof typeof DEFAULT_LIMITS]: number };
const toolResult = (value: unknown): ToolResult & { details: {} } => ({ content: [{ type: "text", text: JSON.stringify(value) }], details: {} });
const clone = <T,>(value: T): T => structuredClone(value);

function planningDraftBinding(record: DevelopmentRunRecord) {
  return hashValue({ agentId: record.agentId, architecture: record.architecture });
}

function unacceptedPlanning(record: Pick<DevelopmentSummaryRecord, "phase" | "plan" | "planHash" | "tasks" | "package">) {
  return record?.phase === "planning" && !record.plan && !record.planHash
    && !(record.tasks?.length) && !record.package;
}

function planningCaseFacts(record: DevelopmentRunRecord, signal?: AbortSignal) {
  const current = record.pendingPlan?.plan ?? record.feedback?.rejectedPlan ?? record.plan;
  if (current) return { ...developmentCaseFacts(current, { signal }), planSource: record.pendingPlan?.plan ? "pendingPlan.plan"
    : record.feedback?.rejectedPlan ? "feedback.rejectedPlan" : "record.plan", trust: "measurement-only" };
  const revision = objectFields(record.architecture.developmentRevision);
  if (revision?.schemaVersion === 1 && revision.trust === "untrusted-reference" && revision.status === "available"
    && objectFields(revision.source).agentId === record.agentId && revision.plan)
    return { ...developmentCaseFacts(revision.plan, { planHash: typeof revision.planHash === "string" ? revision.planHash : undefined, signal }),
      planSource: "developmentRevision.plan", trust: "untrusted-reference" };
}

function historicalPlanReview(record: DevelopmentRunRecord) {
  const attempt = record.planAttempts?.at(-1);
  if (!attempt || attempt.review?.verdict !== "revise" || attempt.planHash !== hashValue(attempt.plan)) return;
  try {
    const versions = attempt.review.subjectVersion === undefined ? [1, 2] : [attempt.review.subjectVersion];
    if (!versions.some((version) => attempt.review.subjectHash === hashValue(planReviewSubject(record.architectureRef, attempt.plan, attempt.planHash, version, attempt.review.caseRevisionHash)))) return;
  } catch { return; }
  return { sourceRunId: record.id, reviewedPlanHash: attempt.planHash, review: clone(attempt.review),
    instruction: "这是旧计划版本的独立评语，不能当作当前材料已验证或所有结论仍成立；依据当前材料及程序实测逐项核对，保留真实业务问题，明确已修复或不成立的依据。不能改动架构或验收承诺以通过。" };
}

class Stop extends Error {
  status: string; diagnostic: DevelopmentDiagnostic | undefined;
  constructor(message: string, status = "blocked", diagnostic?: DevelopmentDiagnostic) { super(message); this.status = status; this.diagnostic = diagnostic; }
}

class StageSubmitted extends Error {}
class SelfTestHandoff extends Error {}
const terminalSelfTestReasons = new Set(["self_test_guidance_failed", "self_test_arbitration_limit", "case_revision_blocked"]);

function checkContent(ctx: DevelopmentContext, owner: string) {
  const count = ctx.record.retryPolicy?.content[owner]?.count ?? 0;
  if (count >= developmentContentLimit(ctx.record, owner)) throw new Stop(`同一责任任务已累计 ${count} 次内容退回，原计数保留。`, "failed",
    { stage: "development", phase: ctx.record.phase, reason: "content_rejection_limit", owner, attempts: count });
}

function modelStop(ctx: DevelopmentContext, handle: DevelopmentHandle, value: unknown) {
  const idle = modelIdleTimeoutFailure(value instanceof ProviderError ? value.diagnostic : undefined);
  const { message, ...diagnostic } = idle ?? handle.failure ?? classifyModelFailure(errorField(value, "message") ?? value);
  const summary = idle ? message : `${message}。研发进度已保存，可继续。`;
  return new Stop(summary, "failed", {
    stage: "model", phase: ctx.record.phase, role: handle.kind, retries: handle.retries ?? 0, ...diagnostic,
  });
}

function validateTaskWork(value: unknown, task: TaskProgress, record: DevelopmentRunRecord) {
  const work = validateWork(value);
  if (work.dependencyRequest) checkDependencyRequest(record,task,work.dependencyRequest);
  if (work.changedFiles.some((file) => !task.files.includes(file))) throw Object.assign(
    new InputError("开发结果声明了任务授权范围之外的改动，需要修订任务"), { reason: "work_file_unauthorized" });
  if (work.caseObjection && !taskSelfTests(record, task.id).at(-1)?.results.some(row =>
    row.caseId === work.caseObjection!.caseId && repairableDevelopmentResult(row)))
    throw Object.assign(new InputError("异议须引用本任务最新自测报告中实际失败的冻结用例。"), { reason: "case_objection_invalid" });
  return work;
}

function browserReceipt(value: unknown) {
  const check = objectFields(value);
  return Object.fromEntries(["adapterId", "deliveryId", "deliveryVersion", "codeHash", "status", "evidenceId", "browserVerified", "summary"]
    .filter(key => typeof check[key] === "string" || key === "browserVerified" && typeof check[key] === "boolean")
    .map(key => [key, check[key]]));
}

export function developmentSummary(record: DevelopmentRunRecord | DevelopmentSummaryRecord | null) {
  if (!record) return null;
  const exhaustedWork = Object.values(record.workDispatches ?? {}).some(({ dispatch }) => {
    const pending = dispatch.groups.filter(group => !group.result);
    return dispatch.groupCallLimit !== null && dispatch.callLimit !== null
      && (pending.some(group => group.calls >= dispatch.groupCallLimit!) || dispatch.callLimit - dispatch.calls < pending.length);
  });
  const exhaustedRepairs = Object.values(record.repairBatches ?? {}).some(({ checkpoint, applied }) => {
    const pending = checkpoint.groups.filter(group => !group.result);
    return !applied && checkpoint.groupCallLimit !== null && checkpoint.callLimit !== null
      && (pending.some(group => group.calls >= checkpoint.groupCallLimit!) || checkpoint.callLimit - checkpoint.calls < pending.length);
  });
  const freshPlanningRound = !record.retryPolicy && record.status === "failed" && unacceptedPlanning(record)
    && (["turn_limit", "correction_limit"].includes(typeof record.diagnostic?.reason === "string" ? record.diagnostic.reason : "")
      || record.budgets?.planRevisions === 0 && record.reviews?.findLast((entry) => entry.mode === "plan")?.verdict === "revise"
      || exhaustedWork || exhaustedRepairs || !record.workloadPolicyVersion && Object.values(record.sessions ?? {}).some((entry) => entry.role === "planner" && isInteger(entry.limit)
        && entry.limit > 0 && entry.turns >= entry.limit));
  const formatLocked = Object.values(record.sessions ?? {}).some(session => formatRecoveryExhausted(session.formatRecovery))
    || Object.values(record.repairBatches ?? {}).some(batch => batch.checkpoint.groups.some(group => formatRecoveryExhausted(group.formatRecovery)));
  const cannotResume = !freshPlanningRound && (exhaustedWork || exhaustedRepairs || formatLocked
    || terminalSelfTestReasons.has(String(record.diagnostic?.reason))
    || Object.entries(record.retryPolicy?.content ?? {}).some(([owner, row]) => row.count >= developmentContentLimit(record, owner)
      && !(owner === "plan" && (canResumeCaseWork(record) || canResumeAssistantCheck(record))))
    || ["review_judgment_format", ...(!record.retryPolicy ? ["content_rejection_limit", "turn_limit", "correction_limit"] : [])].includes(String(record.diagnostic?.reason)));
  return clone({ id: record.id, agentId: record.agentId, name: record.name, version: record.version,
    architectureRef: record.architectureRef, status: record.status, phase: record.phase, summary: record.summary,
    diagnostic: record.diagnostic ?? null,
    ...(freshPlanningRound ? { continuation: { mode: "fresh", sourceRunId: record.id, reason: "planning_budget_exhausted", historyPreserved: true } } : {}),
    ...(cannotResume ? { continuation: { mode: "blocked", sourceRunId: record.id,
      reason: record.diagnostic?.reason ?? "work_budget_exhausted", historyPreserved: true } } : {}),
    acceptance: record.acceptanceLedger ? summarizeAcceptanceLedger(record.acceptanceLedger, { allowPendingActivationAdapters: ["host-gateway"] }) : null,
    submissionCounts: record.submissionCounts ?? {},
    ...(record.retryPolicy ? { retryPolicy: { contentLimit: 5, formatLimit: 3, modelRequests: "usage-only",
      contentRejections: Object.fromEntries(Object.entries(record.retryPolicy.content).map(([owner, row]) => [owner, row.count])) } } : {}),
    delivery: record.delivery, currentTaskId: record.currentTaskId, budgets: record.budgets,
    ...(record.pageProposal ? { pageProposal:record.pageProposal } : {}),
    ...(record.pageProbes && { pageChecks: pageCheckSummary(record) }),
    ...(record.environment ? { environment:record.environment } : {}),
    tasks: (record.tasks ?? []).map(({ id, title, status, attempts, repairs, summary }) => ({ id, title, status, attempts, repairs, summary })),
    package: record.package ? { codeHash: record.package.codeHash, planHash: record.package.planHash, entrypoint: record.package.entrypoint } : null,
    ...(objectFields(record.runtimeCheck).adapterId === "host-browser" ? { runtimeCheck: browserReceipt(record.runtimeCheck) } : {}),
    verification: record.reports?.at(-1) ? { status: record.reports.at(-1)!.status, summary: record.reports.at(-1)!.summary } : null,
    createdAt: record.createdAt, updatedAt: record.updatedAt });
}

function workspaceStoragePort(value: unknown): AgentStoragePort | undefined {
  if (value === undefined) return undefined;
  const fields = objectFields(value);
  if (!["readJson", "writeJson", "agentIds", "directory", "jsonFiles", "removeFile", "removeDirectory"].every(name => typeof fields[name] === "function")
    || fields.dataDir !== undefined && typeof fields.dataDir !== "string"
    || fields.ready !== undefined && !(fields.ready instanceof Promise)) throw new InputError("研发工作区存储接口不完整");
  return value as AgentStoragePort;
}

function developmentServiceFailure(error: unknown) {
  const reason = String(errorField(error, "reason")), message = errorField(error, "message");
  return reason === "dependency_offline" && typeof message === "string" && message !== reason
    ? message.slice(0, 480) : serviceErrorMessage(reason);
}

export class DevelopmentController {
  config!: ModelConfig; cwd!: string; dataDir!: string; sessionFactory!: SessionFactory; getArchitecture?: ((id: string) => Promise<unknown>) | undefined;
  storage: AgentStoragePort; store: DevelopmentStore; workspace: DevelopmentWorkspace; artifacts: DevelopmentArtifacts;
  executor: DevelopmentExecutorPort; services: ManagedServiceManager | undefined; web: WebCapabilityPort;
  pageDependencies: ReturnType<typeof createPageDependencies>;
  previewFiles: PreviewBrowserRuntime["fileHost"];
  explorePages: boolean;
  previewImages: boolean;
  limits: DevelopmentLimits; active = new Map<string, DevelopmentContext>();
  constructor({ config, cwd, dataDir, storage, sessionFactory = createExecutionSession, store, workspace, executor, services, getArchitecture, web, limits = {},
    previewFiles, explorePages = true, previewImages = true }: ControllerOptions) {
    Object.assign(this, { config, cwd, dataDir, sessionFactory, getArchitecture });
    this.storage = storage ?? store?.storage ?? workspaceStoragePort(workspace?.storage) ?? new AgentStorage({ dataDir });
    this.store = store ?? new DevelopmentStore({ dataDir, storage: this.storage });
    this.workspace = workspace ?? new DevelopmentWorkspace({ dataDir, storage: this.storage });
    this.artifacts = new DevelopmentArtifacts({ storage: this.storage });
    this.executor = executor ?? new DevelopmentExecutor();
    this.services = services;
    this.pageDependencies = createPageDependencies(dataDir,services);
    this.previewFiles = previewFiles ?? (() => async () => { throw new InputError("未开放预览文件能力"); });
    this.explorePages = explorePages;
    this.previewImages = previewImages;
    this.web = web ?? new WebCapabilities();
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.active = new Map();
  }

  async get(id: string) { const value = await this.store.get(id); return developmentSummary(value ? readDevelopmentRunRecord(value) : null); }
  has(id: string) { return this.active.has(id); }
  async decideLibrary(agentId:string,body:Record<string,unknown>) {
    const record = readDevelopmentRunRecord(await this.store.get(agentId));
    const proposal = record.pageProposal;
    if (this.has(agentId) || record.agentId!==agentId || record.id!==body.runId || !proposal || proposal.digest!==body.digest
      || typeof body.approved!=="boolean" || Object.keys(body).length!==3 || !hasEnvironmentPolicy(record.architecture))
      throw new InputError("这项组件申请已处理、仍在检查或与当前版本不匹配，请刷新后再试。");
    if (this.getArchitecture) {
      const current = objectFields(await this.getArchitecture(agentId));
      if (current.status!=="passed" || current.version!==record.architectureRef.version || current.candidateHash!==record.architectureRef.candidateHash)
        throw new InputError("架构已更新，不能沿用旧的组件申请。");
      checkDevelopmentSource(record.architecture,current);
    }
    const {digest,name,version} = proposal;
    if (body.approved) {
      const checked = await checkedProposal(this.pageDependencies.cache,dependencyScope(record),digest);
      if (hashValue(checked.proposal)!==hashValue(proposal)) throw new InputError("批准内容与核实清单不匹配。");
    }
    (record.libraryDecisions ??= []).push({digest,name,version,approved:body.approved});
    delete record.pageProposal;
    record.summary = body.approved ? "本次研发已获准使用 "+name+" "+version+"，可以继续制作。" : "已拒绝该版本，继续制作时将另选方案。";
    record.diagnostic = null;
    if (this.has(agentId)) throw new InputError("当前研发状态已变化。");
    return developmentSummary(readDevelopmentRunRecord(await this.store.save(record)));
  }
  async remove(id: string) { await this.cancel(id); await this.store.remove(id); }

  guard(ctx: DevelopmentContext) {
    ctx.signal.throwIfAborted();
    if (this.active.get(ctx.record.agentId) !== ctx) throw new Stop("这轮研发已经失效");
  }

  async save(ctx: DevelopmentContext) {
    if (ctx.record.pageProbes) sealProbeLog(ctx.record.pageProbes);
    const snapshot = clone(ctx.record);
    const save = ctx.writes.then(async () => {
      snapshot.revision = ctx.record.revision;
      const saved = await this.store.save(snapshot);
      ctx.record.revision = saved.revision;
      ctx.record.updatedAt = saved.updatedAt;
    });
    ctx.writes = save;
    await save;
  }

  async current(ctx: DevelopmentContext) {
    this.guard(ctx);
    if (!this.getArchitecture) return;
    const current = objectFields(await this.getArchitecture(ctx.record.agentId));
    this.guard(ctx);
    if (current?.status !== "passed" || current.version !== ctx.record.architectureRef.version
      || current.candidateHash !== ctx.record.architectureRef.candidateHash)
      throw new Stop("架构版本已经变化，当前研发结果不能交付；请基于新的已评估方案开始研发");
    checkDevelopmentSource(ctx.record.architecture, current);
  }

  async phase(ctx: DevelopmentContext, phase: string, summary = LABELS[phase]!) {
    await this.current(ctx);
    Object.assign(ctx.record, { phase, summary });
    await this.save(ctx);
    ctx.onProgress({ type: "status", phase, label: summary, development: developmentSummary(ctx.record) });
  }


  async correction(ctx: DevelopmentContext, kind: string, task?: TaskProgress | null, transition = () => {}) {
    const budgets = ctx.record.budgets;
    const owner = kind === "task" && !task?.integration ? `task:${task!.id}` : kind === "plan" ? "plan" : "integration";
    const feedback = kind === "task" ? task?.feedback : ctx.record.feedback;
    const count = noteDevelopmentRejection(ctx.record, owner, { owner, reviewIndex: ctx.record.reviews.length,
      reportId: objectFields(feedback?.report).id ?? null, subjectHash: feedback?.review?.subjectHash ?? null }, feedback?.review);
    if (count >= developmentContentLimit(ctx.record, owner)) {
      await this.save(ctx);
      throw new Stop(`同一责任任务已累计 ${count} 次内容退回，已保存最新稿、反馈和原计数。`, "failed", {
        stage: "development", phase: ctx.record.phase, reason: "content_rejection_limit", owner, attempts: count,
      });
    }
    // Browser activation repair also uses the remaining integration count for admission.
    budgets.corrections = Math.max(0, budgets.corrections - 1);
    if (kind === "plan") budgets.planRevisions = Math.max(0, budgets.planRevisions - 1);
    if (kind === "integration") budgets.integrationRepairs = Math.max(0, budgets.integrationRepairs - 1);
    if (kind === "task") task!.repairs++;
    transition();
    await this.save(ctx);
  }

  async integrationRepair(ctx: DevelopmentContext, feedback: VerificationFeedback, title = "修复整体验收问题") {
    ctx.record.feedback = feedback;
    await this.correction(ctx, "integration", null, () => {
      ctx.record.pendingReview = null;
      const delivered = ctx.record.deliveries?.find((item) => item.package.id === ctx.record.package?.id);
      if (delivered) { delivered.status = "defective"; delivered.failureReportId = feedback.report.id; }
      ctx.record.package = null;
      ctx.record.feedback = feedback;
      ctx.record.tasks.push({ id: `integration_${randomUUID().slice(0, 8)}`, title, description: feedback.review.summary,
        requirementIds: ctx.record.architecture.requirements.map((item) => item.id), acceptanceIds: ctx.record.architecture.design.acceptance.map((item) => item.id),
        dependsOn: [], files: [...new Set(ctx.record.plan!.tasks.flatMap((item) => item.files))], integration: true,
        status: "pending", attempts: 0, repairs: 0, turns: 0, feedback, nextAction: "implement" });
    });
  }

  async role<T>(ctx: DevelopmentContext, options: RoleOptions<T> & { submission: NonNullable<RoleOptions<T>["submission"]>; blocker: false }): Promise<DevelopmentHandle<T>>;
  async role<T>(ctx: DevelopmentContext, options: RoleOptions<T> & { submission: NonNullable<RoleOptions<T>["submission"]>; blocker: boolean }): Promise<DevelopmentHandle<T | { report: PlanningBlockerReport }>>;
  async role(ctx: DevelopmentContext, options: RoleOptions<DevelopmentPlan> & { kind: "planner" }): Promise<DevelopmentHandle<DevelopmentPlan | { report: PlanningBlockerReport }>>;
  async role(ctx: DevelopmentContext, options: RoleOptions<DevelopmentWork> & { kind: "developer" }): Promise<DevelopmentHandle<DevelopmentWork>>;
  async role(ctx: DevelopmentContext, options: RoleOptions<DevelopmentReview> & { kind: "reviewer" }): Promise<DevelopmentHandle<DevelopmentReview>>;
  async role(ctx: DevelopmentContext, { kind, tools = [], validate, counter, limit, scope, submission, blocker, compaction, onModelCall, diagnose, contentOwner, yieldForSelfTest }: RoleOptions<unknown>): Promise<DevelopmentHandle> {
    limit = null;
    checkDevelopmentPlatform(ctx.record.architecture);
    const name = submission?.name ?? (kind === "planner" ? "submit_development_plan" : kind === "developer" ? "submit_development_work" : "submit_development_review");
    const schemas = { planner: ctx.record.architecture.design.schemaVersion === 3 ? PLAN_V3_SCHEMA : ctx.record.architecture.design.schemaVersion === 2 ? PLAN_V2_SCHEMA : PLAN_SCHEMA, developer: WORK_SCHEMA, reviewer: REVIEW_SCHEMA };
    const resultSchema = submission?.schema ?? (kind === "developer" && !hasEnvironmentPolicy(ctx.record.architecture)
      ? { ...WORK_SCHEMA,properties:Object.fromEntries(Object.entries(WORK_SCHEMA.properties).filter(([key]) => key !== "dependencyRequest")) }
      : schemas[kind]);
    const executionConfig = developmentExecutionConfig(ctx.record.architecture);
    const filePlan = !submission && kind === "planner" && Number(ctx.record.architecture.design.schemaVersion) >= 2;
    const freshWorkspace = filePlan && ctx.planningWorkspace?.empty === true;
    const submitSchema = filePlan ? { type: "object", properties: { indexPath: { type: "string", minLength: 1, maxLength: 500,
      description: "独立规划目录内的 JSON 索引相对路径；计划和用例已用 write/edit 保存" } }, required: ["indexPath"], additionalProperties: false } : resultSchema;
    const pageTask = ctx.record.tasks?.find(task => task.id === ctx.record.currentTaskId);
    const node = developmentNode(kind, name, ctx.record.pendingReview?.mode, !!submission?.schema.properties?.plan);
    const hostedPage = ctx.record.architecture.design.interaction?.page === true
      && (submission?.page ?? (node !== "developer" && node !== "task-review" || ownsPageResources(pageTask, ctx.record.plan?.application?.page)));
    const facts = developmentPlatformFacts(ctx.record.architecture, hostedPage);
    const handle = { kind, hostedPage, submitName: name, accepting: false, submitted: false, result: undefined, counter, limit, failed: false, turnsInPrompt: 0, disposed: false, submissionCalls: new Map<string, { value: unknown; recorded: boolean }>(),
      compactionAllowed: compaction !== false && kind === "developer",
      platformGuide: facts.guide } as DevelopmentHandle;
    const planningBlocker = kind === "planner" && blocker !== false ? createDevelopmentPlanningBlocker(ctx.record, {
      acceptanceAdapterGuide: ctx.record.architecture.runtimeCapabilities ? ACCEPTANCE_ADAPTER_GUIDE : null }) : null;
    if (planningBlocker) handle.planningBlocker = planningBlocker.context;
    let rejectedPlanningMaterial: { hash: string | null; indexPath: unknown } | null = null;
    const persistent = await developmentSessionStorage(this.storage, ctx.record, developmentSessionBinding(ctx.record, kind, scope));
    if (persistent.reference.limit !== undefined && (!Number.isSafeInteger(persistent.reference.limit) || persistent.reference.limit < 1))
      throw new InputError("研发历史用量记录无效");
    handle.limit = limit;
    counter.turns = Math.max(counter.turns, persistent.reference.turns);
    const recovery = persistent.reference.formatRecovery ??= createFormatRecovery(persistent.reference.toolInputFailure);
    readFormatRecovery(recovery);
    if (!recovery.episodes.length && recovery.legacy) noteFormatRejection(recovery,
      String(recovery.legacy.toolName ?? name), counter.turns, String(recovery.legacy.callHash), [{ path: String(recovery.legacy.toolName ?? name),
        reason: "legacy_format_error", remedy: "上次工具参数或输出未通过检查。原失败次数已归档；先按当前工具契约和原会话最后的错误回执修正，首次收到本规则反馈后才计算实际纠正轮次。" }]);
    let preparedFeedbackId: string | undefined;
    handle.formatFeedback = () => { const feedback = formatCorrectionFeedback(recovery); preparedFeedbackId = feedback?.feedbackId; return feedback; };
    const noteFormat = async (toolName: string, id: string, issues: FormatIssue[]) => {
      const callHash = hashValue({ toolName, toolCallId: id, turn: counter.turns });
      if (noteFormatRejection(recovery, toolName, counter.turns, callHash, issues)) await this.save(ctx);
    };
    const checkToolInputs = () => {
      if (yieldForSelfTest?.()) throw new SelfTestHandoff();
      const exhausted = formatRecoveryExhausted(recovery);
      if (exhausted) throw new Stop("模型收到具体错误反馈后已实际纠正三次，仍未通过；原会话、稿件和全部失败记录已保存。", "failed", {
        stage: "development", phase: ctx.record.phase, role: kind, reason: "repeated_tool_error", attempts: 3,
        counting: "corrections_after_feedback", toolName: exhausted.toolName, issues: exhausted.failures.at(-1)!.issues,
        corrections: exhausted.corrections,
      });
      if (ctx.record.retryPolicy && kind !== "reviewer") checkContent(ctx,
        kind === "planner" ? contentOwner ?? "plan" : ctx.record.tasks.find(task => task.id === ctx.record.currentTaskId)?.integration ? "integration" : `task:${ctx.record.currentTaskId}`);
    };
    const clearToolInputFailure = async (toolName: string, submitted = false) => {
      if (resolveFormatRecovery(recovery, toolName, counter.turns, submitted)) await this.save(ctx);
    };
    handle.checkToolInputs = checkToolInputs;
    handle.noteFormatFailure = (id, reason) => noteFormat(name, id, [{ path: name, reason,
      remedy: reason === "output_limit" ? "上次输出达到额度而未完成正式提交。继续已有稿件，精简重复说明，按本轮终止工具参数提交完整结果。"
        : "上次回复没有可解析的正式提交。请调用本轮指定的终止工具，或按其完整参数提交唯一JSON对象，不能只回复进度文字。" }]);
    const charge = async ({ purpose = "agent", retryAttempt = 0, images = 0 } = {}) => {
      this.guard(ctx);
      if (handle.submitted) throw new StageSubmitted("本阶段已完成交接，不再请求模型");
      checkToolInputs();
      await this.current(ctx);
      await onModelCall?.({ purpose, retryAttempt });
      if (retryAttempt > 0) {
        persistent.reference.retryAttempts = (persistent.reference.retryAttempts ?? 0) + 1;
      } else {
        counter.turns++;
        persistent.reference.turns = counter.turns;
        if (purpose === "compaction") persistent.reference.compactions = (persistent.reference.compactions ?? 0) + 1;
      }
      if (purpose === "compaction" && handle.compactionAllowed)
        (persistent.reference.summaryCalls ??= []).push({ status: "unknown", elapsedMs: 0, retry: retryAttempt, images: 0 });
      if (images) persistent.reference.previewImages = (persistent.reference.previewImages ?? 0) + images;
      if (purpose === "agent") deliverFormatFeedback(recovery, counter.turns, preparedFeedbackId);
      await this.save(ctx);
    };
    handle.charge = charge;
    handle.reference = persistent.reference;
    handle.validate = validate;
    const budget = () => ({ limit: null, used: counter.turns, remaining: null, accountingOnly: true,
      guidance: "模型请求只记录用量；内容退回五次另计。格式错误先明确反馈，再给三次实际纠正机会，首次错误、普通读取和连接重试不扣纠正机会。" });
    const root = kind === "planner" ? "plan" : kind === "developer" ? "work" : "review";
    const noteSubmission = async (id: string, value: unknown, { status, stage = "contract", error, diagnosticIssues }: { status: "accepted" | "rejected"; stage?: string; error?: unknown; diagnosticIssues?: SubmissionIssue[] }) => {
      const call = handle.submissionCalls.get(id);
      if (call?.recorded) return;
      if (call) call.recorded = true;
      const issues = status === "rejected" ? diagnosticIssues ?? (stage !== "sdk" ? diagnose?.(value, error) : undefined) ?? submissionIssues(value, stage === "sdk" ? submitSchema : resultSchema, {
        root, error, sdk: stage === "sdk", architecture: ctx.record.architecture }) : [];
      recordSubmission(ctx.record, { role: kind, phase: ctx.record.phase, taskId: ctx.record.currentTaskId,
        turn: counter.turns, stage, status, issues });
      if (status === "rejected") {
        const formatReasons = new Set(["required", "additionalProperties", "type", "enum", "minLength", "maxLength", "minItems", "maxItems",
          "uniqueItems", "pattern", "minimum", "maximum", "const", "anyOf", "oneOf", "invalid_json", "planning_artifact_invalid", "sdk_validation", "work_file_unauthorized", "invalid_reference", "assertion_path_invalid"]);
        if (kind !== "planner" || stage === "sdk" || issues.some(issue => formatReasons.has(issue.reason)))
          await noteFormat(name, id, issues);
        else if (ctx.record.retryPolicy && objectFields(error).reason !== "repair_content_rejected") {
          await clearToolInputFailure(name);
          noteDevelopmentRejection(ctx.record, contentOwner ?? "plan", { formalSubmission: id, session: persistent.key, turn: counter.turns });
        }
      }
      await this.save(ctx);
      return issues;
    };
    const submit: NeumaTool = { name, label: "提交阶段结果", description: "提交经过结构校验的阶段结果；提交不表示整体通过。",
      parameters: kind === "planner" && !filePlan ? developmentExecutionInputSchema(submitSchema, executionConfig, ctx.record.architecture.design.interaction) : submitSchema,
      ...(kind === "planner" && !filePlan ? { prepareArguments: (input: unknown) => applyDevelopmentExecution(input, resultSchema, executionConfig) } : {}),
      executionMode: "sequential" as const, execute: async (_id: string, value: unknown) => {
        this.guard(ctx);
        checkToolInputs();
        await this.current(ctx);
        const calls = Array.isArray(handle.lastAssistant?.content) ? handle.lastAssistant.content.filter(part => part.type === "toolCall") : [];
        if (planningBlocker && handle.accepting && calls.some(call => call.name === name && call.id === _id)
          && calls.some(call => call.name === "submit_development_blocker")) {
          // A companion plan is a recoverable draft, never authorization to bypass its problem report.
          persistent.reference.planningDraftSubmission = { toolName: name, toolCallId: _id, turn: counter.turns, value: clone(value), trust: "unvalidated" };
          await this.save(ctx);
          return toolResult({ draftSaved: true, submitted: false, trust: "unvalidated", nextAction: "本轮问题报告仍须完整校验；草稿不代表计划通过。" });
        }
        if (!handle.accepting || handle.submitted) throw new InputError("本阶段已提交，请结束本轮");
        let result, artifact;
        try {
          if (filePlan) {
            if (!value || typeof objectFields(value).indexPath !== "string" || Object.keys(value).some((key) => key !== "indexPath"))
              throw new InputError("请只提交规划文件的 indexPath");
            artifact = await this.artifacts.submit(ctx.record.agentId, ctx.record.id, String(objectFields(value).indexPath), { signal: ctx.signal });
          }
          result = await validate(artifact?.plan ?? value);
        }
        catch (error) {
          let complete;
          if (filePlan && typeof objectFields(value).indexPath === "string") {
            try {
              complete = await this.artifacts.diagnose(ctx.record.agentId, ctx.record.id, String(objectFields(value).indexPath),
                { schema: schemas.planner, architecture: ctx.record.architecture, previousPlan: ctx.record.plan ?? undefined, freshWorkspace,
                  limit: 40, signal: ctx.signal });
            } catch (diagnosticError) {
              this.guard(ctx);
              if (!(diagnosticError instanceof InputError)) throw diagnosticError;
            }
          }
          const issues = await noteSubmission(_id, artifact?.plan ?? value, { status: "rejected", error,
            ...(complete?.diagnostics.total ? { diagnosticIssues: complete.diagnostics.issues } : {}) });
          if (complete?.diagnostics.total) {
            const unchanged = rejectedPlanningMaterial?.hash === complete.hash && rejectedPlanningMaterial.indexPath === objectFields(value).indexPath;
            rejectedPlanningMaterial = { hash: complete.hash, indexPath: objectFields(value).indexPath };
            const feedback = unchanged ? { unchanged: true, total: complete.diagnostics.total, retained: complete.diagnostics.retained,
              truncated: complete.diagnostics.truncated, offset: complete.diagnostics.offset, nextOffset: complete.diagnostics.nextOffset,
              diagnosticsTool: { name: "read_plan_diagnostics", arguments: { indexPath: objectFields(value).indexPath, expectedHash: complete.hash, offset: 0, limit: 40 } },
              nextAction: "材料整组hash与上次被拒时相同，没有修改。本次仍未提交通过；原完整问题页继续有效。先按原source修改，或用read_plan_diagnostics按该hash分页核对尚未处理的问题，再正式重交；重复提交仍占原预算。" }
              : { ...complete.diagnostics, nextAction: "按source中的文件、稳定caseId和局部索引修正全部独立问题；有nextOffset时用read_plan_diagnostics按本hash继续分页。编辑失败时原文件不变，应先读取或按ID与当前hash局部修订，不能重复提交未变材料。" };
            throw new InputError("提交未通过：" + JSON.stringify({ submitted: false, indexPath: objectFields(value).indexPath, hash: complete.hash, bundleHash: complete.hash, hashScope: "bundle",
              ...feedback, hostModelBudget: budget() }));
          }
          throw new InputError(`提交未通过：${(issues ?? []).map((item) => `${item.path} [${item.reason}]：${item.remedy}`).join("；") || "请按当前提交契约修正后重交。"}`);
        }
        rejectedPlanningMaterial = null;
        await clearToolInputFailure(name, true);
        await noteSubmission(_id, value, { status: "accepted" });
        this.guard(ctx);
        if (artifact) ctx.record.planningArtifact = artifact.snapshot;
        const acceptedSnapshot = kind === "developer" ? await this.workspace.snapshot(ctx.record.agentId, ctx.record.id) : null;
        persistent.reference.pendingResult = { result: clone(result), subjectHash: handle.payload?.subjectHash ?? null,
          planHash: ctx.record.planHash ?? null, codeHash: acceptedSnapshot?.hash ?? null,
          ...(kind === "developer" && typeof objectFields(handle.payload.caseGuidance).reportId === "string"
            ? { guidanceReportId: String(objectFields(handle.payload.caseGuidance).reportId) } : {}) };
        await this.save(ctx);
        this.guard(ctx);
        handle.result = result; handle.submitted = true;
        handle.session?.setAutoCompactionEnabled?.(false);
        return { ...toolResult({ submitted: true }), terminate: true };
      } };
    const webTools = kind === "reviewer" || submission ? [] : createWebTools({ web: this.web, agentId: ctx.record.agentId,
      scope: `development:${ctx.record.id}`, signal: ctx.signal,
      allowNetwork: facts.allowNetwork }).map(tool => facts.allowNetwork ? tool : { ...tool,
        description: "本轮禁止外部检索。入口仅保留拒绝回执，不得尝试联网。请使用已经提供的本地材料。" });
    const blockerTool: NeumaTool | null = planningBlocker ? { name: "submit_development_blocker", label: "提交规划技术阻断",
      description: "无需合法计划即可正式报告阻止规划的架构或环境问题；逐字引用当前design、runtimeCapabilities或acceptanceAdapterGuide原文。仅保存规划者的不可信技术意见，不修改需求或代表独立评审通过。",
      parameters: planningBlocker.parameters, executionMode: "sequential" as const, execute: async (_id: string, value: unknown) => {
        this.guard(ctx);
        checkToolInputs();
        if (!handle.accepting || handle.submitted) throw new InputError("本阶段已提交或失效，不能提交规划阻断");
        await this.current(ctx);
        let report;
        try { report = planningBlocker.submit(value, ctx.record); }
        catch (error) {
          if (!(error instanceof InputError)) throw error;
          await noteFormat("submit_development_blocker", _id, [{ path: "planningBlocker", reason: "invalid_planning_blocker", remedy: error.message }]);
          throw error;
        }
        await clearToolInputFailure("submit_development_blocker", true);
        Object.assign(ctx.record, { status: "blocked", delivery: "blocked", summary: report.summary,
          feedback: { report }, diagnostic: { stage: "development", phase: "planning", role: "planner", reason: "planning_blocked",
            trust: "untrusted-reference", issueKinds: [...new Set(report.issues.map((issue) => issue.kind))] } });
        await this.save(ctx);
        await this.current(ctx);
        delete persistent.reference.pendingResult;
        handle.result = planningBlockerOutcome(report); handle.submitted = true;
        handle.session?.setAutoCompactionEnabled?.(false);
        return { ...toolResult({ submitted: true, blocked: true, role: "planner", trust: "untrusted-reference", reportHash: report.reportHash,
          hostModelBudget: budget() }), terminate: true };
      } } : null;
    const workspacePath = await this.workspace.workspacePath(ctx.record.agentId, ctx.record.id);
    let codeHash = handle.compactionAllowed ? (await inspectDevelopmentCode(workspacePath)).hash : undefined;
    const historyTool = createDevelopmentHistoryTool(ctx.record, persistent.reference,
      workspacePath, persistent.options, ctx.signal, () => handle.payload,
      kind === "developer" && pageTask ? { storage: this.storage, taskId: pageTask.id } : undefined);
    const planEdits = new Set(["write", "edit", "save_plan_cases", "edit_plan_cases", "save_plan_json", "update_plan_json", "restore_plan_file"]);
    const guardedTools = [...tools, ...webTools, historyTool, createContextReadTool(() => handle.payload)].map((tool) => Object.assign({ ...tool }, { execute: async (...args: Parameters<ToolDefinition["execute"]>) => {
      this.guard(ctx);
      checkToolInputs();
      if (!handle.accepting || handle.submitted) throw new InputError("当前阶段不能继续修改或读取工具，请等待下一项工作");
      const webRequest = webTools.some(web => web.name === tool.name);
      // Approval may change while the model is answering. A stale source is not a model format error.
      if (webRequest || planEdits.has(tool.name) || ["write_code_file", "run_development_checks", "probe_action", "probe_page"].includes(tool.name))
        await this.current(ctx);
      if (webRequest) {
        if (!facts.allowNetwork || !developmentNetworkAllowed(ctx.record.architecture))
          throw new InputError("本轮要求不联网，未执行任何网络请求。使用已提供的本地材料，不能改用其他通道。");
      }
      let result;
      try { result = await tool.execute(args[0], args[1], args[2], args[3], args[4]); }
      catch (error) {
        if (error instanceof InputError && objectFields(error.diagnostic).reason !== "context_source_failed") await noteFormat(tool.name, args[0], [{ path: tool.name, reason: "tool_input_invalid",
          remedy: "本次工具调用未通过输入检查。请按该工具公开参数及刚返回的错误回执修正后重试，不要重复发送未修改的参数。" }]);
        throw error;
      }
      this.guard(ctx);
      if (kind === "developer" && ["write", "edit", "write_code_file", "run_development_checks", "probe_page"].includes(tool.name))
        codeHash = (await inspectDevelopmentCode(workspacePath)).hash;
      let readRejected = false;
      if (["read_development_context", "read_development_history"].includes(tool.name)) {
        const issues = modelReadInputIssues(result, tool.name);
        if (issues.length) { readRejected = true; await noteFormat(tool.name, args[0], issues); }
      }
      if (!readRejected) await clearToolInputFailure(tool.name);
      let draftCheck, fileState;
      if (filePlan && planEdits.has(tool.name)) {
        const parameters = objectFields(args[1]);
        if (["write", "save_plan_json", "restore_plan_file"].includes(tool.name)) {
          try {
            if (tool.name === "save_plan_json") {
              const saved = JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "");
              if (saved.planningIndex === true) ctx.record.planningIndexPath = saved.path;
            } else if (tool.name === "restore_plan_file") {
              if (parameters.path === ctx.record.planningDraftSource?.snapshot.indexPath) ctx.record.planningIndexPath = String(parameters.path);
            } else {
              const value = JSON.parse(String(parameters.content));
              if (value && Array.isArray(value.caseFiles)) ctx.record.planningIndexPath = String(parameters.path);
            }
          } catch { /* Incomplete JSON can be corrected with the native editor. */ }
        }
        const candidate = await this.artifacts.diagnose(ctx.record.agentId, ctx.record.id,
          ctx.record.planningIndexPath ?? "index.json", { schema: schemas.planner, architecture: ctx.record.architecture, freshWorkspace,
            previousPlan: ctx.record.plan ?? undefined, signal: ctx.signal });
        const written = candidate.files?.find((entry) => entry.path === parameters.path);
        if (written) fileState = { path: written.path, fileHash: written.hash, hashScope: "file", bytes: written.size };
        draftCheck = { status: candidate.status, hash: candidate.hash, bundleHash: candidate.hash, hashScope: "bundle", ...candidate.diagnostics,
          message: candidate.status === "valid" ? "当前材料已通过程序检查；请正式提交索引，随后仍需独立评审。"
            : "按稳定问题编号修正；read_plan_diagnostics 可继续读取完整诊断，不必反复提交探测下一处错误。" };
        const history = ctx.record.planDraftChecks ??= [];
        history.push({ turn: counter.turns, status: draftCheck.status, hash: candidate.hash, ...candidate.diagnostics });
        if (history.length > 24) history.splice(0, history.length - 24);
        await this.save(ctx);
        this.guard(ctx);
      }
      if (tool.name === "read_development_context") {
        const [first, ...rest] = result.content;
        return { ...result, content: [{ ...first, text: JSON.stringify({ ...JSON.parse(first?.type === "text" ? first.text : ""), hostModelBudget: budget() }) }, ...rest] };
      }
      return { ...result, content: [...result.content, { type: "text", text: JSON.stringify({ hostModelBudget: budget(),
        ...(fileState ? { fileState } : {}), ...(draftCheck ? { planDraftCheck: draftCheck } : {}) }) }] };
    } }));
    const planningTools = guardedTools.map(tool => ["save_plan_cases", "edit_plan_cases", "update_plan_json"].includes(tool.name) ? modelSubmissionTool(tool) : tool);
    handle.structuredSubmissionTools = [...(blockerTool ? [blockerTool] : []), submit].map(modelSubmissionTool);
    const sessionTools = [...planningTools, ...handle.structuredSubmissionTools].map(tool => ({ ...tool,
      parameters: withTestCapabilityGuide(withAssertionPathGuide(tool.parameters as ToolSchema)) }));
    const inputFeedback = (toolName: string, args: unknown) => {
      const tool = sessionTools.find((entry) => entry.name === toolName);
      if (!tool) return;
      if (toolName === name && kind === "planner" && !filePlan) args = applyDevelopmentExecution(args, resultSchema, executionConfig);
      const structural = toolInputValidation(args, tool.parameters as ToolSchema, { root: toolName === name ? root : toolName });
      if (structural.valid) return;
      const issues = toolName === name ? submissionIssues(args, submitSchema, { root, sdk: true, architecture: ctx.record.architecture })
        : planningToolIssues(args, tool.parameters as ToolSchema, toolName);
      const boundIssue = (entry: SubmissionIssue): SubmissionIssue => {
        const result = { ...entry };
        for (const key of ["allowedFields", "requiredFields", "allowedValues"]) if (Array.isArray(result[key]) && (result[key] as unknown[]).length > 8) {
          result[key] = (result[key] as unknown[]).slice(0, 8); result[`${key}Truncated`] = true;
        }
        if (Array.isArray(result.alternatives)) {
          result.alternatives = result.alternatives.slice(0, 2).map((alternative) => boundIssue(alternative as SubmissionIssue));
          if ((entry.alternatives as unknown[]).length > 2) result.alternativesTruncated = true;
        }
        return result;
      };
      const feedback = { ...(toolName === name || toolName === blockerTool?.name ? { submitted: false } : { saved: false }),
        issues: issues.map(boundIssue), total: structural.total, retained: issues.length, truncated: structural.total > issues.length,
        hostModelBudget: budget() };
      while (feedback.issues.length > 1 && JSON.stringify(feedback).length > 14500) {
        feedback.issues.pop(); feedback.retained = feedback.issues.length; feedback.truncated = true;
      }
      return feedback;
    };
    const prompts = developmentPrompts({ kind, node, submitName: name, config: executionConfig, hostedPage,
      dependencyChanges:hasEnvironmentPolicy(ctx.record.architecture),
      ...(submission ? { instruction: submission.instruction } : {}), tools: sessionTools,
      assistant: ctx.record.architecture.design.interaction?.assistant?.enabled === true, allowNetwork: facts.allowNetwork });
    handle.nodeGuide = prompts.guide;
    handle.roleAccess = prompts.roleAccess;
    handle.session = await this.sessionFactory({ config: this.config, cwd: workspacePath,
      reasoningMode: kind === "reviewer" ? "off" : "auto",
      dataDir: await this.storage.directory(ctx.record.agentId, "", { create: true }),
      systemPrompt: prompts.system + "\n" + facts.common
        + "\n" + developmentExecutionGuide(executionConfig, node === "plan" || node === "outline")
        + (prompts.roleAccess.publicWeb ? "\n" + WEB_RUNTIME_PROMPT : "")
        + "\n" + renderSubmissionContract({ role: kind, submitName: name, tools: sessionTools, alternativeTools: blockerTool ? [blockerTool.name] : [], structuredResponse: true }),
      customTools: sessionTools, sessionStorage: persistent.options, onModelCall: charge, stopAfterTurn: () => handle.submitted || Boolean(yieldForSelfTest?.()),
      ...(handle.compactionAllowed ? { workRound: {
        onSummary: async result => {
          const charge = persistent.reference.summaryCalls?.at(-1);
          if (!charge || charge.retry !== result.retry || charge.status !== "unknown")
            throw new InputError("摘要回执缺少对应的请求前记录");
          Object.assign(charge, result);
          if (!ctx.signal.aborted) { this.guard(ctx); await this.save(ctx); }
        },
        progress: messages => developmentProgress(ctx.record, messages, codeHash ?? ctx.record.snapshot?.hash, pageTask?.id),
        pageOpening: maxChars => developmentContextMessage(handle.payload, maxChars, { kind, latestOnly: true }).message,
      } } : {}),
      transformContext: (messages) => {
        const projected = handle.contextMessage && handle.historyProjection ? restoreDevelopmentContext(
          handle.historyProjection(messages, handle.contextMessage.message), handle.payload, handle.contextMaxChars, handle.contextMessage) : messages;
        const feedback = handle.formatFeedback!();
        return feedback ? [...projected, { role: "user" as const, content: [{ type: "text" as const,
          text: JSON.stringify({ formatCorrection: feedback }) }] }] : projected;
      },
      rawInputValidators: Object.fromEntries(sessionTools.map((tool) => [tool.name, async ({ args, toolCallId }) => {
        const feedback = inputFeedback(tool.name, args);
        if (!feedback) return { valid: true };
        if (typeof toolCallId === "string" && toolCallId.length <= 512)
          await noteFormat(tool.name, toolCallId, feedback.issues);
        return { valid: false, reason: JSON.stringify(feedback) };
      }])),
      toolErrorResult: ({ toolName, args }) => {
        const feedback = inputFeedback(toolName, args);
        return feedback ? toolResult(feedback) : undefined;
      },
      onToolDiagnostic: async (diagnostic) => {
        this.guard(ctx);
        if (![name, "write", "edit", "save_plan_cases", "edit_plan_cases", "save_plan_json", "update_plan_json", "read_plan_diagnostics", "restore_plan_file"].includes(typeof diagnostic.toolName === "string" ? diagnostic.toolName : "")) return;
        const entries = ctx.record.argumentDiagnostics ??= [];
        entries.push({ role: kind, phase: ctx.record.phase, turn: counter.turns, ...diagnostic });
        if (entries.length > 24) entries.splice(0, entries.length - 24);
        await this.save(ctx);
      },
      maxOutputTokens: developmentModelOutputBudget(this.config, kind) });
    bindDevelopmentSessionFile(persistent.reference, handle.session.sessionFile);
    await this.save(ctx);
    ctx.handles.add(handle);
    if (ctx.signal.aborted) { await handle.session.abort?.(); await this.dispose(ctx, handle); this.guard(ctx); }
    handle.unsubscribe = handle.session.subscribe?.((event) => {
      if ((event.type === "message_end" || event.type === "turn_end") && event.message?.role === "assistant")
        handle.lastAssistant = event.message;
      if (event.type === "tool_execution_start" && event.toolName === name) {
        handle.submissionCalls.set(event.toolCallId!, { value: event.args, recorded: false });
      }
      if (event.type === "tool_execution_end" && event.toolName === name) {
        const call = handle.submissionCalls.get(event.toolCallId!);
        if (event.isError && !call?.recorded && handle.accepting && !ctx.signal.aborted)
          void noteSubmission(event.toolCallId!, call?.value, { status: "rejected", stage: "sdk" })
            .catch(() => { handle.failed = true; void handle.session.abort?.(); });
        handle.submissionCalls.delete(event.toolCallId!);
      }
      if (event.type === "auto_retry_start") {
        if (Number.isInteger(event.attempt) && event.attempt! >= 0 && event.attempt! <= 5) handle.retries = event.attempt!;
        handle.failure = classifyModelFailure(event.errorMessage);
      }
      if (event.type === "auto_retry_end") {
        if (event.success === true) delete handle.failure;
        else {
          handle.failed = true;
          handle.failure = event.finalError ? classifyModelFailure(event.finalError) : handle.failure ?? classifyModelFailure();
        }
      }
      if (event.type === "turn_end" && !handle.session.modelCallAccounting && ++handle.turnsInPrompt > 1) {
        counter.turns++;
        persistent.reference.turns = counter.turns;
        void this.save(ctx).catch(() => { handle.failed = true; void handle.session.abort?.(); });
      }
    }) ?? (() => {});
    return handle;
  }

  async dispose(ctx: DevelopmentContext, handle?: DevelopmentHandle) {
    if (!handle || handle.disposed) return;
    handle.disposed = true;
    const lifecycle = new ExecutionLifecycle();
    lifecycle.own("handle", () => ctx.handles.delete(handle));
    lifecycle.own("session", () => handle.session.dispose?.());
    lifecycle.own("subscription", () => handle.unsubscribe?.());
    await lifecycle.close();
  }

  async ask<T>(ctx: DevelopmentContext, handle: DevelopmentHandle<T>, payload: DevelopmentContextPayload): Promise<T> {
    this.guard(ctx);
    handle.checkToolInputs?.();
    ctx.lastRole = handle.kind;
    handle.payload = clone({ ...withPageAcceptance(payload, handle.kind, handle.hostedPage), ...(handle.planningBlocker ? { planningBlockerContract: handle.planningBlocker } : {}) });
    const executionConfig = developmentExecutionConfig(ctx.record.architecture);
    handle.payload.executionConfig = executionConfig;
    handle.payload.roleAccess = handle.roleAccess;
    handle.payload.runtime ??= executionConfig.runtime;
    if (handle.payload.planSchema) handle.payload.planSchema = withTestCapabilityGuide(withAssertionPathGuide(
      developmentExecutionInputSchema(handle.payload.planSchema as ToolSchema, executionConfig, ctx.record.architecture.design.interaction)));
    if (handle.payload.serviceManifestSchema) {
      if (executionConfig.runtime === "managed-service") handle.payload.serviceManifestSchema = developmentServiceInputSchema(handle.payload.serviceManifestSchema as ToolSchema, executionConfig);
      else delete handle.payload.serviceManifestSchema;
    }
    handle.payload.testCapabilities = developmentTestCapabilities({ hostedPage: handle.hostedPage });
    handle.payload.roleGuide = handle.nodeGuide;
    handle.payload.platformGuide = handle.platformGuide;
    handle.payload.modelBudget = { limit: null, used: handle.counter.turns, remaining: null, accountingOnly: true };
    handle.payload.historyPolicy = "每轮只带当前最新稿、上一轮反馈及全部未解决问题；原会话和旧稿保留，可用read_development_history按需读取。";
    const accepted = handle.reference.pendingResult;
    if (accepted) {
      if (accepted.subjectHash !== (payload.subjectHash ?? null) || accepted.planHash !== (ctx.record.planHash ?? null))
        throw new InputError("已保存的阶段提交与当前评审或计划不一致");
      if (handle.kind === "developer" && (await this.workspace.snapshot(ctx.record.agentId, ctx.record.id)).hash !== accepted.codeHash)
        throw new InputError("已保存的开发提交对应代码已改变，不能恢复旧提交");
      try { return await handle.validate(clone(accepted.result)); }
      catch (error) {
        if (handle.kind !== "developer" || errorField(error, "reason") !== "work_file_unauthorized") throw error;
        // Earlier records could persist a structurally valid submission before checking its
        // declared files. Discard only this known bad result, not its history or spent turns.
        delete handle.reference.pendingResult;
        const issues = submissionIssues(accepted.result, WORK_SCHEMA, { root: "work", error });
        handle.payload.submissionFeedback = { submitted: false, issues };
        handle.payload.feedback = { ...objectFields(handle.payload.feedback), reason: issues[0]!.remedy };
        recordSubmission(ctx.record, { role: handle.kind, phase: ctx.record.phase, taskId: ctx.record.currentTaskId,
          turn: handle.counter.turns, stage: "contract", status: "rejected", issues });
        await this.save(ctx);
      }
    }
    Object.assign(handle, { accepting: true, submitted: false, result: undefined, turnsInPrompt: 0 });
    handle.session.setAutoCompactionEnabled?.(Boolean(handle.compactionAllowed));
    try {
      const maxChars = Math.min(handle.kind === "developer" ? 24_000 : 64_000, Math.max(4096, Math.floor((handle.session.model?.contextWindow ?? 32768) / 2)));
      const prepared = developmentContextMessage(handle.payload, maxChars, { reference: handle.reference, messages: handle.session.messages, kind: handle.kind, latestOnly: true });
      handle.contextMessage = prepared;
      handle.historyProjection = createWorkRoundProjection(handle.session.messages ?? [], handle.structuredSubmissionTools.map(tool => tool.name));
      handle.contextMaxChars = maxChars;
      handle.reference.contextDelivery = prepared.delivery;
      await this.save(ctx);
      let message = prepared.message;
      for (;;) {
        if (!handle.session.modelCallAccounting) {
          const feedback = handle.formatFeedback?.();
          if (feedback) message = JSON.stringify({ ...objectFields(JSON.parse(message)), formatCorrection: feedback });
          await handle.charge();
        }
        handle.turnsInPrompt = 0; handle.lastAssistant = undefined;
        const messageCount = handle.session.messages?.length ?? 0;
        const formatBefore = formatFailureCount(handle.reference.formatRecovery!);
        try { await handle.session.prompt(message); }
        catch (error) {
          if (!ctx.signal.aborted && handle.submitted && error instanceof StageSubmitted) {
            await this.current(ctx); return handle.result!;
          }
          if (!ctx.signal.aborted && handle.submitted && isPlanningBlockerOutcome(handle.result)) {
            await this.current(ctx); return handle.result;
          }
          if (!ctx.signal.aborted && error instanceof SelfTestHandoff) throw error;
          if (ctx.signal.aborted || error instanceof InputError || error instanceof Stop) throw error;
          throw modelStop(ctx, handle, error);
        }
        await ctx.writes;
        this.guard(ctx);
        if (ctx.record.pageProposal) throw new Stop(ctx.record.summary,"blocked",
          {stage:"development",phase:"planning",reason:"page_library_decision"});
        handle.checkToolInputs?.();
        const last = handle.lastAssistant ?? handle.session.messages?.slice(messageCount).findLast((entry) => entry.role === "assistant");
        if (handle.failed || ["error", "aborted"].includes(last?.stopReason ?? ""))
          throw modelStop(ctx, handle, last?.errorMessage);
        if (handle.submitted) return handle.result!;
        const structured = readStructuredSubmission(last, { tools: handle.structuredSubmissionTools });
        let structuredFeedback;
        if (structured) {
          try {
            await structured.tool.execute(`structured_submission_${handle.counter.turns}`, structured.args);
          } catch (error) {
            this.guard(ctx);
            if (!(error instanceof InputError)) throw error;
            structuredFeedback = error.message;
          }
          if (handle.submitted) return handle.result!;
        }
        if (!["stop", "length"].includes(last?.stopReason ?? "")) throw new Stop("本阶段没有提交有效的结构化结果，不能推进", "failed", {
          stage: "development", phase: ctx.record.phase, role: handle.kind, reason: "submission_incomplete",
        });
        if (formatFailureCount(handle.reference.formatRecovery!) === formatBefore)
          await handle.noteFormatFailure?.(`incomplete_${handle.counter.turns}`, last?.stopReason === "length" ? "output_limit" : "submission_incomplete");
        handle.checkToolInputs?.();
        await this.current(ctx);
        handle.reference.submissionContinuations = (handle.reference.submissionContinuations ?? 0) + 1;
        await this.save(ctx);
        message = JSON.stringify({ submissionContinuation: { reason: last?.stopReason === "length" ? "output_limit" : "submission_incomplete",
          maximum: 3, counting: "corrections_after_feedback",
          requiredTool: handle.submitName,
          ...(handle.planningBlocker ? { allowedTerminalTools: [handle.submitName, "submit_development_blocker"] } : {}),
          instruction: "上一轮没有完成有效的正式提交。请先按formatCorrection列出的具体错误纠正，继续当前稿件并调用指定终止工具。"
            + (handle.planningBlocker ? "也可按allowedTerminalTools提交合法技术阻断。" : "")
            + "不能以进度文字代替提交。资料仍可按需读取。首次错误不扣机会，收到反馈后的实际纠正才累计，最多三次。",
          modelBudget: { limit: null, used: handle.counter.turns, remaining: null, accountingOnly: true },
          ...(handle.payload.feedback || handle.payload.issues ? { existingFailureFeedback: compactDevelopmentContext({
            ...(handle.payload.feedback ? { feedback: handle.payload.feedback } : {}),
            ...(handle.payload.issues ? { issues: handle.payload.issues } : {}),
          }, 4096) } : {}),
          ...(lastSubmissionDiagnostic(ctx.record, handle.kind) ? { submissionFeedback: lastSubmissionDiagnostic(ctx.record, handle.kind) } : {}),
          ...(structuredFeedback ? { structuredSubmissionFeedback: structuredFeedback } : {}),
          ...(handle.kind === "planner" && ctx.record.planningIndexPath ? { planningIndexPath: ctx.record.planningIndexPath } : {}),
        } });
      }
    } finally { handle.accepting = false; }
  }

  base(ctx: DevelopmentContext, caseFacts?: ReturnType<typeof planningCaseFacts>) {
    const r = ctx.record;
    const developmentRevision = r.architecture.developmentRevision ? objectFields(clone(r.architecture.developmentRevision)) : null;
    if (caseFacts?.planSource === "developmentRevision.plan" && developmentRevision?.planHash === caseFacts.planHash
      && objectFields(developmentRevision.caseFacts).planHash === caseFacts.planHash) {
      delete developmentRevision.caseFacts;
      developmentRevision.caseFactsReference = { section: "caseFacts", planHash: caseFacts.planHash, trust: "untrusted-reference" };
    }
    const platform = r.architecture.platformSnapshot ? { platformSnapshot: clone(r.architecture.platformSnapshot),
      platformContractVersion: r.architecture.platformContractVersion, platformHash: r.architecture.platformHash,
      capabilities: platformCapabilityCatalog(r.architecture.platformSnapshot, { runtimeCapabilities: r.architecture.runtimeCapabilities }) } : {};
    return { architectureRef: r.architectureRef,
      ...(ctx.planningWorkspace ? { planningWorkspace: clone(ctx.planningWorkspace) } : {}),
      ...(r.architecture.runtimeCapabilities ? { acceptanceAdapterGuide: clone(ACCEPTANCE_ADAPTER_GUIDE), jsonValueSchemaGuide: JSON_VALUE_SCHEMA_DESCRIPTION } : {}), requirements: r.architecture.requirements,
      design: r.architecture.design,
      ...(r.architecture.runtimeCapabilities ? { runtimeCapabilities: clone(r.architecture.runtimeCapabilities) } : {}),
      verificationAssignments: (r.architecture.design?.acceptance ?? []).map(({ id, verification }) => ({ acceptanceId: id, verification: verification ?? { stage: "development", owner: "generated-code", adapterId: "action" } })), entrypoint: r.plan?.entrypoint, runtime: r.plan?.runtime, application: r.plan?.application,
      ...(r.architecture.deferredVerifications ? { deferredVerifications: clone(r.architecture.deferredVerifications) } : {}),
      ...(developmentRevision ? { developmentRevision } : {}),
      ...(r.architecture.design.schemaVersion === 3 ? { serviceManifestSchema: SERVICE_MANIFEST_SCHEMA } : {}),
      ...(Number(r.architecture.design.schemaVersion) >= 2 ? { testFixtureSchema: TEST_FIXTURE_SCHEMA, testFixtureLimits: FIXTURE_LIMITS, valueSchemaGuide: VALUE_SCHEMA_DESCRIPTION } : {}),
      ...platform, handoffs: [...new Map(r.handoffs.map(row => [row.taskId, row])).values()],
      unresolvedIssues: unresolvedDevelopmentIssues(r), remaining: developmentPolicyBudget(r) };
  }

  async review(ctx: DevelopmentContext, mode: string, payload: { plan: DevelopmentPlan; planHash: string; report?: DevelopmentEvidence; codeHash?: string; task?: TaskProgress | null; admissionFacts?: unknown; caseFacts?: unknown; caseRevision?: { caseId: string; [key: string]: unknown } }, snapshot?: DevelopmentSnapshot) {
    const caseRevisionHash = payload.caseRevision ? hashValue(payload.caseRevision) : undefined;
    const subjectVersion = caseRevisionHash ? 3 : mode === "plan" && Number(payload.plan?.schemaVersion) >= 2 ? 2 : 1;
    const subject = mode === "plan" ? planReviewSubject(ctx.record.architectureRef, payload.plan, payload.planHash, subjectVersion, caseRevisionHash)
      : { mode, architectureRef: ctx.record.architectureRef, ...payload };
    if (subject.admissionFacts) payload = { ...payload, admissionFacts: subject.admissionFacts };
    const subjectHash = hashValue(subject);
    if (mode === "plan") payload = { ...payload, caseFacts: { ...developmentCaseFacts(payload.plan, { planHash: payload.planHash, signal: ctx.signal }),
      planSource: "plan", trust: "measurement-only" } };
    const pending = ctx.record.pendingReview;
    const completed = pending?.subjectHash === subjectHash ? ctx.record.reviews.findLast(review => review.mode === mode && review.subjectHash === subjectHash
      && review.planHash === payload.planHash && review.codeHash === (snapshot?.hash ?? null)) : undefined;
    ctx.record.pendingReview = { mode, subjectHash, planHash: payload.planHash ?? null, codeHash: snapshot?.hash ?? null,
      reportId: payload.report?.id ?? null, ...(pending?.subjectHash === subjectHash && pending.probeHashes ? { probeHashes: pending.probeHashes } : {}) };
    await this.save(ctx);
    if (completed) {
      const { mode: _mode, planHash: _planHash, codeHash: _codeHash, owner: _owner, ...review } = completed;
      return review;
    }
    const reviewBinding = caseRevisionHash ? { subjectVersion, caseRevisionHash } : subjectVersion === 2 ? { subjectVersion } : {};
    const owner = mode === "plan" ? "plan" : codeReviewOwner(mode, payload.task);
    const reviewRound = owner && payload.caseRevision?.target !== "assistant-check-prompt"
      ? developmentReviewRound(ctx.record, owner, snapshot, { reportMode: payload.report?.mode }) : undefined;
    const metadata = { mode, codeHash: snapshot?.hash ?? null, planHash: payload.planHash ?? null, ...(owner ? { owner } : {}) };
    if (shouldDistributeDevelopmentReview(ctx, payload, snapshot)) {
      const result = await reviewDevelopmentParts(this, ctx, mode, subjectHash, payload, snapshot, reviewRound);
      const checked = { ...result, ...reviewBinding };
      ctx.record.reviews.push({ ...checked, ...metadata });
      await this.save(ctx); return checked;
    }
    const counter = { turns: 0 };
    const handle = await this.role(ctx, { kind: "reviewer", counter, limit: this.limits.reviewerTurns,
      scope: { subjectHash },
      tools: await developmentReviewTools(this, ctx, mode, subjectHash, "single", payload.plan, snapshot), validate: (value) => validateReview(value, { subjectHash, plan: payload.plan }) });
    try {
      const original = await this.ask(ctx, handle, { ...this.base(ctx), mode, subjectHash, ...payload, ...(reviewRound?.isReReview ? { reviewRound } : {}) });
      let result = await judgeDevelopmentReview(this, ctx, "single", mode, original, payload, snapshot, undefined, reviewRound);
      result = { ...result, ...reviewBinding };
      ctx.record.reviews.push({ ...result, ...metadata });
      delete handle.reference.pendingResult;
      await this.save(ctx); return result;
    } finally { await this.dispose(ctx, handle); }
  }

  async freezeRepairPlan(ctx: DevelopmentContext, plan: DevelopmentPlan) {
    if (plan.schemaVersion === undefined) return;
    const saved = await this.artifacts.saveRepairCandidate(ctx.record.agentId, ctx.record.id, plan, { signal: ctx.signal });
    if (hashValue(saved.plan) !== hashValue(plan)) throw new InputError("修复规划材料与候选不一致。");
    ctx.record.planningArtifact = saved.snapshot;
  }

  acceptPlan(ctx: DevelopmentContext, plan: DevelopmentPlan, planHash: string, revisedCaseOwner?: string) {
    const record = ctx.record;
    closeDevelopmentFindings(record, "plan");
    const previous = new Map(record.tasks.map(task => [task.id, task]));
    if (revisedCaseOwner) {
      // The patch cannot change task definitions. Recheck the case owner, its dependants and the interrupted task.
      const affected = dependentTasks(record.tasks, [revisedCaseOwner]);
      for (const task of record.tasks) if (affected.has(task.id) || task.id === record.currentTaskId || task.integration) {
        task.status = "pending"; task.nextAction = "verify"; delete task.verifiedCodeHash;
      }
      record.verifiedSnapshot = null;
      if (record.currentTaskId) closeDevelopmentFindings(record, `case:${record.currentTaskId}`);
      record.currentTaskId = null;
    } else {
      const affected = changedPlanTasks(record.plan, plan);
      record.tasks = plan.tasks.map(task => {
        const prior = previous.get(task.id), taskHash = hashValue(task);
        const same = prior?.taskHash === taskHash;
        if (same && prior.status === "verified" && !affected.has(task.id)) return prior;
        const reverify = same && prior.status === "verified";
        return { ...task, taskHash, status: same && !reverify ? prior.status : "pending",
          attempts: prior?.attempts ?? 0, repairs: prior?.repairs ?? 0, turns: prior?.turns ?? 0,
          summary: prior?.summary ?? "", nextAction: reverify ? "verify" : "implement" };
      });
    }
    Object.assign(record, { plan, planHash, feedback: null, needsReplan: false, pendingPlan: null });
    delete record.pendingPlanRepair;
  }

  acceptAssistantCheckPlan(ctx: DevelopmentContext, plan: DevelopmentPlan, planHash: string) {
    // Only a browser test input changed. Existing implementation checkpoints remain usable.
    const record = ctx.record;
    closeDevelopmentFindings(record, "assistant-check");
    closeDevelopmentFindings(record, "plan");
    Object.assign(record, { plan, planHash, feedback: null, needsReplan: false, pendingPlan: null, package: null, currentTaskId: null });
    delete record.pendingPlanRepair;
  }

  async plan(ctx: DevelopmentContext) {
    checkContent(ctx, "plan");
    await this.phase(ctx, "planning");
    const workspace = await this.workspace.snapshot(ctx.record.agentId, ctx.record.id);
    this.guard(ctx);
    ctx.planningWorkspace = { empty: workspace.files.length === 0, codeHash: workspace.hash };
    const freshWorkspace = ctx.planningWorkspace.empty;
    let historicalPlanningDraft, historicalDraft;
    if (ctx.record.planningDraftSource && unacceptedPlanning(ctx.record)) {
      const source = ctx.record.planningDraftSource;
      if (source.bindingHash !== planningDraftBinding(ctx.record)) {
        const storedOriginal = await this.store.getRun(source.snapshot.runId);
        const original = storedOriginal ? readDevelopmentRunRecord(storedOriginal) : null;
        this.guard(ctx);
        if (!original || original.agentId !== ctx.record.agentId || source.bindingHash !== planningDraftBinding(original)
          || !samePlanningArchitecture(original.architecture, ctx.record.architecture))
          throw new InputError("历史规划草稿与当前架构事实不一致");
      }
      historicalDraft = source.snapshot;
      const currentCheck = await this.artifacts.diagnose(ctx.record.agentId, ctx.record.id, source.snapshot.indexPath, {
        schema: ctx.record.architecture.design.schemaVersion === 3 ? PLAN_V3_SCHEMA : PLAN_V2_SCHEMA,
        architecture: ctx.record.architecture, freshWorkspace, signal: ctx.signal, limit: 40 });
      historicalPlanningDraft = { trust: "unverified", source: { runId: source.snapshot.runId,
        indexPath: source.snapshot.indexPath, bundleHash: source.snapshot.hash,
        files: source.snapshot.files.map(({ path, size, hash }) => ({ path, bytes: size, fileHash: hash, hashScope: "file" })) },
        currentCheck: { status: currentCheck.status, bundleHash: currentCheck.hash, diagnostics: currentCheck.diagnostics },
        ...(source.historicalReview ? { historicalReview: source.historicalReview } : {}),
        instruction: "这是同一架构的历史未通过草稿，只复制了规划材料，没有代码、验收通过结果或旧会话。source.files是精确历史清单；read_plan_file({path,source:'previous',offset?,limit?})按原文分页读取。需要还原同名文件时主动调用restore_plan_file({path,expectedSourceHash:源fileHash,expectedHash:当前fileHash或仅目标不存在时null})，不必重写旧用例；恢复仍是未验收草稿。当前检查已重算；按实际文件局部修正并主动正式提交，仍须独立评审，不改需求或预期以求通过。" };
    }
    const oldPlan = ctx.record.plan;
    const dependencyChange = pendingDependencyRequest(ctx.record);
    if (dependencyChange && dependencyChange.codeHash !== workspace.hash)
      throw new Stop("依赖申请后的源码已改变，已保留两份记录。请核对新的工作区后再申请。");
    const counter = ctx.record.planning;
    let handle: DevelopmentHandle<DevelopmentPlan | { report: PlanningBlockerReport }> | undefined;
    try {
    handle = await this.role(ctx, { kind: "planner", counter, limit: this.limits.reviewerTurns,
      scope: { previousPlanHash: oldPlan ? hashValue(oldPlan) : null },
      tools: [...(Number(ctx.record.architecture.design.schemaVersion) >= 2
        ? await this.artifacts.tools(ctx.record.agentId, ctx.record.id, { signal: ctx.signal,
          casesSchema: (ctx.record.architecture.design.schemaVersion === 3 ? PLAN_V3_SCHEMA : PLAN_V2_SCHEMA).properties.cases,
          planSchema: ctx.record.architecture.design.schemaVersion === 3 ? PLAN_V3_SCHEMA : PLAN_V2_SCHEMA,
          architecture: ctx.record.architecture, previousPlan: oldPlan ?? undefined, historicalDraft, freshWorkspace })
        : await this.workspace.tools(ctx.record.agentId, ctx.record.id, { readOnly: true, signal: ctx.signal })),
        ...planningResolverTools(this, ctx)],
      validate: async (value) => {
        const plan = validatePlan(value, { architecture: ctx.record.architecture, previousPlan: oldPlan ?? undefined, freshWorkspace });
        checkDependencyRevision(ctx.record,plan,workspace.hash);
        await verifyDependencyLocks(this,ctx,plan.application);
        return plan;
      } });
      for (;;) {
        if (ctx.record.pendingPlanRepair) {
          const feedback = ctx.record.feedback;
          if (!feedback?.review || !feedback.rejectedPlan) throw new InputError("待修订计划的原候选或评语缺失。");
          await repairDevelopmentPlan(this, ctx, feedback.rejectedPlan, { review: feedback.review });
        }
        if (!ctx.record.pendingPlan && !ctx.record.feedback?.rejectedPlan && shouldDistributeDevelopmentPlanning(ctx)) {
          try { await planDevelopmentParts(this, ctx); }
          catch (error) { if (ctx.record.status === "blocked") return; throw error; }
        }
        const caseFacts = ctx.record.pendingPlan?.plan == null ? planningCaseFacts(ctx.record, ctx.signal) : undefined;
        const plan = ctx.record.pendingPlan?.plan ?? await this.ask(ctx, handle, { ...this.base(ctx, caseFacts), previousPlan: ctx.record.plan,
          ...(ctx.record.libraryDecisions ? {libraryDecisions:ctx.record.libraryDecisions} : {}),
          ...(dependencyChange ? { dependencyRevision:{taskId:dependencyChange.taskId,request:dependencyChange.dependencyRequest,
            instruction:"只按本次申请修改 page.build 或 service.dependencies。先解析所需的全部直接包，删除用空集。其余字段包括全部用例保持原样，无法满足时如实报告阻断。" } } : {}),
          ...(caseFacts ? { caseFacts } : {}),
          ...(historicalPlanningDraft ? { historicalPlanningDraft } : {}),
          ...(Number(ctx.record.architecture.design.schemaVersion) >= 2 ? { planningFiles: PLAN_ARTIFACT_GUIDE,
            planSchema: ctx.record.architecture.design.schemaVersion === 3 ? PLAN_V3_SCHEMA : PLAN_V2_SCHEMA } : {}),
          issues: ctx.record.feedback, completedTasks: ctx.record.tasks.filter((task) => task.status === "verified") });
        if (isPlanningBlockerOutcome(plan)) return;
        validatePlan(plan, { architecture: ctx.record.architecture, previousPlan: oldPlan ?? undefined, freshWorkspace });
        checkDependencyRevision(ctx.record,plan,workspace.hash);
        await verifyDependencyLocks(this,ctx,plan.application);
        const planHash = hashValue(plan);
        if (ctx.record.planningArtifact) {
          const frozen = await this.artifacts.validateSnapshot(ctx.record.planningArtifact, ctx.record.agentId);
          if (hashValue(frozen.plan) !== planHash) throw new InputError("规划提交与已封存材料不一致");
        }
        ctx.record.pendingPlan = { plan, planHash };
        delete handle.reference.pendingResult;
        await this.save(ctx);
        const review = await this.review(ctx, "plan", { plan, planHash });
        ctx.record.pendingReview = null;
        ctx.record.planAttempts.push({ plan, planHash, review });
        if (review.verdict === "pass") {
          if (dependencyChange) checkDependencyRevision(ctx.record,plan,(await this.workspace.snapshot(ctx.record.agentId,ctx.record.id)).hash);
          await verifyDependencyLocks(this,ctx,plan.application);
          this.acceptPlan(ctx, plan, planHash);
          if (dependencyChange) {
            ctx.record.verifiedSnapshot = null;
            const target = ctx.record.tasks.find(item => item.id === dependencyChange.taskId)
              ?? ctx.record.tasks.find(item => dependencyChange.dependencyRequest?.target === "browser"
                ? ownsPageResources(item,plan.application?.page) : item.files.includes(plan.entrypoint));
            if (target) { target.nextAction = "implement"; target.status = "pending"; }
            ctx.record.currentTaskId = null;
          }
          await this.save(ctx); return;
        }
        ctx.record.feedback = { review, rejectedPlan: plan };
        ctx.record.pendingPlan = null;
        if (review.verdict === "blocked" || review.issues.some((item) => item.blocking && ["architecture", "environment"].includes(item.kind))) {
          await this.save(ctx); throw new Stop(review.summary);
        }
        await this.correction(ctx, "plan", null, () => {
          if (!dependencyChange && (needsDevelopmentRepairDispatch(ctx, { review }) || shouldDistributeDevelopmentPlanning(ctx))) ctx.record.pendingPlanRepair = true;
        });
      }
    } finally { await this.dispose(ctx, handle); delete ctx.planningWorkspace; }
  }

  private async integrationPreview(ctx: DevelopmentContext, source: DevelopmentSnapshot, prepared = false) {
    if (!ctx.record.pageProbes || !ctx.record.plan?.application?.page) return true;
    if (!await verifiedPreview(this.storage, ctx.record, source)) {
      const { row, needsCache } = await runPageProbe(this, ctx, { source, taskId: "integration", role: "integration",
        input: { mode: "frozen" }, requestId: "integration" });
      if (needsCache && !prepared) return false;
      if (row && ["blocked", "stale"].includes(row.status)) throw new Stop(row.summary, "blocked",
        { stage: "environment", phase: "verifying", reason: "page_preview_unavailable" });
    }
    await explorePage(this, ctx, source);
    return true;
  }

  async verifiedIntegrationGate(ctx: DevelopmentContext, snapshot: DevelopmentSnapshot, source: DevelopmentSnapshot) {
    const record = ctx.record;
    if (!record.plan || !record.planHash || hashValue(record.plan) !== record.planHash) return null;
    if (record.deliveries.some(row => row.status === "defective" && row.package.planHash === record.planHash && row.package.codeHash === snapshot.hash)) return null;
    const candidates = record.reports.filter(row => row.mode === "integration" && row.status === "passed"
      && row.planHash === record.planHash && row.codeHash === snapshot.hash);
    if (!candidates.length) return null;
    let matched: { report: DevelopmentEvidence; reviewIndex: number; review: DevelopmentReview } | null = null;
    for (let i = record.reviews.length - 1; i >= 0; i--) {
      const rev = record.reviews[i]!;
      if (rev.mode !== "integration" || rev.verdict !== "pass" || rev.planHash !== record.planHash || rev.codeHash !== snapshot.hash) continue;
      const report = candidates.findLast(row => hashValue({ mode: "integration", architectureRef: record.architectureRef,
        plan: record.plan, planHash: record.planHash, task: null, report: row, codeHash: snapshot.hash }) === rev.subjectHash);
      if (!report) continue;
      const superseded = record.reviews.slice(i + 1).some(later => later.planHash === record.planHash && later.codeHash === snapshot.hash
        && later.issues.some(issue => issue.blocking && issue.kind !== "environment"));
      if (superseded) return null;
      const { mode: _mode, planHash: _planHash, codeHash: _codeHash, owner: _owner, ...review } = rev;
      matched = { report, reviewIndex: i, review };
      break;
    }
    if (!matched) return null;
    if (record.pageProbes) {
      const regression = await replayRegressions(this, ctx, source);
      if (regression) return null;
    }
    return { passed: true, report: matched.report, review: matched.review };
  }

  async verify(ctx: DevelopmentContext, task: TaskProgress | null, snapshot: DevelopmentSnapshot) {
    await this.phase(ctx, "verifying", task ? `正在验收「${task.title}」并检查已有功能…` : "正在对全部任务进行整体验收…");
    const cases = this.verificationCases(ctx, task);
    const pending = ctx.record.pendingReview;
    let evidence = pending?.mode === (task ? "task" : "integration") && pending.codeHash === snapshot.hash
      && pending.planHash === ctx.record.planHash ? ctx.record.reports.find((item) => item.id === pending.reportId
        && item.taskId === (task?.id ?? null) && item.codeHash === snapshot.hash && item.planHash === ctx.record.planHash) : null;
    if (!evidence) {
      const page = ctx.record.plan?.application?.page;
      const source = task ? snapshot : ctx.record.snapshot!;
      const regression = ctx.record.pageProbes && (!task || task.integration) ? await replayRegressions(this, ctx, source) : undefined;
      if (regression && regression.status !== "failed") throw new Stop(regression.summary, "blocked",
        { stage: "environment", phase: "verifying", reason: "page_regression_unavailable" });
      if (ctx.record.pageProbes && task && ownsPageResources(task, page)) {
        const { row } = await runPageProbe(this, ctx, { source: snapshot, taskId: task.id, role: "developer",
          input: { mode: "frozen" }, requestId: "verify" });
        if (row?.status === "stale") throw new Stop(row.summary);
      }
      const report = await this.verifyExecution(ctx, { snapshot, entrypoint: ctx.record.plan!.entrypoint, cases, runtime: ctx.record.plan!.runtime, application: ctx.record.plan!.application, validateResources: !task || Boolean(task.integration),
        stateful: ctx.record.architecture.design.state.mode === "persistent", signal: ctx.signal });
      this.guard(ctx);
      if (report.codeHash !== snapshot.hash) throw new Stop("测试证据对应的代码版本不一致", "failed");
      evidence = { ...report, id: randomUUID(), mode: task ? "task" : "integration", taskId: task?.id ?? null,
        planHash: ctx.record.planHash!, architectureRef: ctx.record.architectureRef };
      const trials = probeProgress(ctx.record, task?.id);
      if (trials.length) evidence.pageTrials = trials;
      if (!task && ctx.record.pageProbes) {
        const findings = await pageFindings(this.storage, ctx.record, source.hash);
        if (findings.length) evidence.pageFindings = findings;
      }
      if (regression) {
        evidence.status = "failed";
        evidence.summary = "已确认的页面缺陷回归未通过。" + regression.summary;
        evidence.results.push({ caseId: regression.parent!, status: "failed", reason: "page_regression", sceneId: regression.id });
      }
      ctx.record.reports.push(evidence);
      await this.save(ctx);
    }
    if (["not_run", "error"].includes(evidence.status) && !repairableDevelopmentReport(evidence))
      throw new Stop(evidence.summary || "执行验证尚未完成，不能交付");
    const review = await this.review(ctx, task ? "task" : "integration", { plan: ctx.record.plan!, planHash: ctx.record.planHash!,
      task: task ? clone(task) : null, report: evidence, codeHash: snapshot.hash }, snapshot);
    return { passed: evidence.status === "passed" && review.verdict === "pass", report: evidence, review };
  }

  verificationCases(ctx: DevelopmentContext, task: TaskProgress | null) {
    if (!task || task.integration) return ctx.record.plan!.cases;
    const selected = new Set(ctx.record.tasks.filter(item => item.status === "verified").map(item => item.id));
    selected.add(task.id);
    return ctx.record.plan!.cases.filter(item => selected.has(item.taskId));
  }

  verifyExecution(ctx: DevelopmentContext, options: Parameters<DevelopmentExecutor["verify"]>[0]) {
    if (options.runtime === "managed-service") {
      if (!this.services) return Promise.resolve({ status: "not_run", codeHash: options.snapshot?.hash, results: [], summary: "受管服务运行器尚未接入" });
      return verifyManagedApplication({ ...options, services: this.services, executor: this.executor, agentId: ctx.record.agentId,
        allowNetwork: developmentNetworkAllowed(ctx.record.architecture), beforeDownload: () => this.current(ctx) });
    }
    return this.executor.verify!(options);
  }

  async selfTest(ctx: DevelopmentContext, task: TaskProgress) {
    const snapshot = await this.workspace.snapshot(ctx.record.agentId, ctx.record.id);
    const report = await this.verifyExecution(ctx, { snapshot, entrypoint: ctx.record.plan!.entrypoint,
      cases: this.verificationCases(ctx, task), validateResources: Boolean(task.integration), runtime: ctx.record.plan!.runtime,
      application: ctx.record.plan!.application, stateful: ctx.record.architecture.design.state.mode === "persistent", signal: ctx.signal });
    this.guard(ctx);
    if (report.codeHash !== snapshot.hash) throw new Stop("自测证据对应的代码版本不一致", "failed");
    const evidence = { ...report, id: randomUUID(), mode: "self_test", taskId: task.id, planHash: ctx.record.planHash };
    ctx.record.reports.push(evidence); ctx.record.snapshot = snapshot;
    await this.save(ctx); return evidence;
  }

  async resolveSelfTest(ctx: DevelopmentContext, task: TaskProgress) {
    const failure = selfTestFailure(ctx.record, task.id);
    if (!failure) return false;
    const stop = await arbitrateSelfTest(this, ctx, task, failure);
    if (stop) {
      if (stop.status === "failed") { task.status = "failed"; task.summary = stop.message; }
      throw new Stop(stop.message, stop.status, stop.diagnostic);
    }
    return true;
  }

  async task(ctx: DevelopmentContext, task: TaskProgress) {
    checkContent(ctx, task.integration ? "integration" : `task:${task.id}`);
    let handle: DevelopmentHandle<DevelopmentWork> | undefined;
    let yieldForSelfTest = false;
    const create = async () => this.role(ctx, { kind: "developer", yieldForSelfTest: () => yieldForSelfTest, counter: task, limit: this.limits.developerTurns,
      scope: { taskId: task.id, taskHash: task.taskHash ?? hashValue({ id: task.id, title: task.title, files: task.files,
        requirementIds: task.requirementIds, acceptanceIds: task.acceptanceIds, dependsOn: task.dependsOn }),
      planHash: ctx.record.planHash!, filesHash: hashValue(task.files) },
      tools: [...(ownsPageResources(task,ctx.record.plan?.application?.page) ? pageResolverTools(this,ctx,false) : []),
        ...(ctx.record.pageProbes && ownsPageResources(task, ctx.record.plan?.application?.page) ? [pageProbeTool(this, ctx, task)] : []),
        ...await (Number(ctx.record.architecture.design.schemaVersion) >= 2 ? createDevelopmentFileTools(this.workspace, ctx.record.agentId, ctx.record.id,
        { allowedFiles: task.files, signal: ctx.signal }) : this.workspace.tools(ctx.record.agentId, ctx.record.id, { allowedFiles: task.files, signal: ctx.signal })),
        { name: "run_development_checks", label: "运行开发自测", description: "在隔离环境运行已确认的验收用例，自测不代表独立验收通过。",
          parameters: { type: "object", properties: {}, required: [], additionalProperties: false }, executionMode: "sequential",
          execute: async () => {
            const evidence = await this.selfTest(ctx, task);
            yieldForSelfTest = Boolean(selfTestFailure(ctx.record, task.id));
            if (yieldForSelfTest) return { ...toolResult({ status: evidence.status, reportId: evidence.id, nextAction: "控制器已转交规划核对失败用例。" }), terminate: true };
            handle!.payload.selfTest = evidence;
            return toolResult({ status: evidence.status, reportId: evidence.id,
              ...compactDevelopmentContext({ selfTest: evidence }, 12_000) });
          } }], validate: (value) => validateTaskWork(value, task, ctx.record) });
    try {
      task.status = "active"; ctx.record.currentTaskId = task.id;
      if (!task.attempts) { task.attempts = 1; task.nextAction = "implement"; }
      await this.save(ctx);
      for (;;) {
        if (selfTestFailure(ctx.record, task.id)) return;
        const guided = taskCaseGuidance(ctx.record, task.id);
        const guidedTestId = guided && taskSelfTests(ctx.record, task.id).at(-1)?.id;
        if (guidedTestId && ctx.record.handoffs.at(-1)?.recheckAfterReportId === guidedTestId) {
          await this.selfTest(ctx, task);
          continue;
        }
        if (!guided && task.nextAction !== "verify" && task.feedback && (task.integration || task.repairs > 0)
          && !task.feedback.report.results.some(item => item.reason === "page_bundle_invalid")
          && needsDevelopmentRepairDispatch(ctx, task.feedback)) {
          await this.phase(ctx, "implementing", `正在按问题分组修复「${task.title}」…`);
          if (await repairDevelopmentCode(this, ctx, task, task.feedback) === "replan") return "replan";
        }
        if (task.nextAction !== "verify") {
          await this.phase(ctx, "implementing", `正在${task.repairs ? "修复" : "开发"}「${task.title}」…`);
          if (!handle) handle = await create();
          // A historical accepted handoff can precede the planner's decision. Consume it once, then actually deliver the guidance.
          const pending = handle.reference.pendingResult;
          const awaitingGuidance = guided && pending && pending.guidanceReportId !== guided.reportId;
          const current = task.dependsOn.length ? await inspectDevelopmentCode(await this.workspace.workspacePath(ctx.record.agentId, ctx.record.id)) : null;
          const work = await this.ask(ctx, handle, { ...this.base(ctx), task, feedback: task.feedback ?? null,
            ...await pageImportGuide(this,ctx,task.files),
            ...(current ? { handoffs: developmentHandoffs(ctx.record, task, current) } : {}),
            ...(guided ? { caseGuidance: { caseId: guided.caseId, reportId: guided.reportId, reason: guided.decision!.reason, guidance: guided.decision!.guidance } } : {}),
            cases: ctx.record.plan!.cases,
            ...(ctx.record.plan!.activationCases ? { activationCases: ctx.record.plan!.activationCases } : {}),
            ...(ctx.record.plan!.activationChecks ? { activationChecks: ctx.record.plan!.activationChecks } : {}),
            checkpoint: current ? { hash: current.hash, files: current.files }
              : ctx.record.snapshot ? { hash: ctx.record.snapshot.hash, files: ctx.record.snapshot.files } : null });
          if (work.changedFiles.some((file) => !task.files.includes(file))) throw new Stop("开发结果声明了任务授权范围之外的改动，需要修订任务", "blocked");
          const snapshot = await this.workspace.snapshot(ctx.record.agentId, ctx.record.id);
          const lastTest = taskSelfTests(ctx.record, task.id).at(-1);
          const handoff = { taskId: task.id, ...work, codeHash: snapshot.hash, files: snapshot.files,
            ...(work.dependencyRequest ? {dependencyPlanHash:ctx.record.planHash!} : {}),
            ...(guidedTestId && !awaitingGuidance && lastTest?.id === guidedTestId ? { recheckAfterReportId: guidedTestId } : {}),
            ...(work.caseObjection && lastTest ? { selfTestReportId: lastTest.id } : {}) };
          if (work.dependencyRequest && ctx.record.handoffs.some(old => old.dependencyPlanHash === ctx.record.planHash
            && old.taskId === task.id && old.codeHash === snapshot.hash && hashValue(old.dependencyRequest) === hashValue(work.dependencyRequest)))
            throw new Stop("同一版代码已有相同的依赖变更申请，请保留原记录并核实失败原因。");
          ctx.record.handoffs.push(handoff); ctx.record.snapshot = snapshot;
          task.summary = work.summary; task.nextAction = work.continue || awaitingGuidance ? "implement" : "verify";
          delete handle.reference.pendingResult;
          if (work.dependencyRequest) {
            task.status = "pending"; task.nextAction = "implement";
            ctx.record.needsReplan = true; ctx.record.currentTaskId = null;
            ctx.record.feedback = {reason:work.dependencyRequest.reason, codeHash:snapshot.hash};
            await this.save(ctx);
            return "replan";
          }
          await this.save(ctx);
          if (work.continue || work.caseObjection || handoff.recheckAfterReportId || awaitingGuidance) continue;
        }
        const snapshot = await this.workspace.snapshot(ctx.record.agentId, ctx.record.id);
        ctx.record.snapshot = snapshot;
        const result = await this.verify(ctx, task, snapshot);
        ctx.record.pendingReview = null;
        task.feedback = result;
        if (result.passed) {
          closeDevelopmentFindings(ctx.record, task.integration ? "integration" : `task:${task.id}`);
          task.status = "verified"; task.verifiedCodeHash = snapshot.hash; task.nextAction = "done";
          ctx.record.verifiedSnapshot = snapshot; ctx.record.currentTaskId = null;
          await this.save(ctx); return "next";
        }
        if (result.review.issues.some((issue) => issue.blocking && ["architecture", "environment"].includes(issue.kind))) {
          await this.save(ctx); throw new Stop(result.review.summary);
        }
        if (result.review.issues.some((issue) => issue.blocking && issue.kind === "plan")) {
          ctx.record.feedback = { ...result, rejectedPlan: ctx.record.plan! }; ctx.record.needsReplan = true;
          await this.correction(ctx, "plan", null, () => {
            if (needsDevelopmentRepairDispatch(ctx, result) || ctx.record.workloadPolicyVersion === 1) ctx.record.pendingPlanRepair = true; });
          return "replan";
        }
        await this.correction(ctx, "task", task, () => { task.attempts++; task.nextAction = "implement"; });
      }
    } catch (error) {
      if (!(error instanceof SelfTestHandoff) || ctx.signal.aborted) throw error;
    } finally { await this.dispose(ctx, handle); }
  }

  async run(architecture: PassedDevelopmentArchitecture, { signal, onProgress = () => {}, resume = false, activate }: RunOptions = {}) {
    if (architecture?.status !== "passed" || !supportedArchitectureVersion(architecture)
      || architecture.candidateHash !== designHash(architecture.design) || architecture.review?.verdict !== "pass"
      || architecture.review.candidateHash !== architecture.candidateHash || architecture.issues?.some((issue) => issue.blocking)
      || !requiresDevelopment(architecture.design)) throw new InputError("请先完成可交接的流程或专用程序架构评估");
    const agentId = architecture.agentId;
    if (this.active.has(agentId)) throw new InputError("这个 Agent 正在研发，请等待完成或停止");
    const controller = new AbortController();
    const ctx: DevelopmentContext = { controller, signal: controller.signal, onProgress, handles: new Set(), writes: Promise.resolve(), record: null!, done: Promise.resolve(), finish() {} };
    ctx.done = new Promise<void>((resolve) => { ctx.finish = resolve; });
    const abort = () => { controller.abort(); for (const handle of ctx.handles) void handle.session.abort?.(); };
    signal?.addEventListener("abort", abort, { once: true });
    this.active.set(agentId, ctx);
    if (signal?.aborted) abort();
    try {
      const storedPrevious = await this.store.get(agentId);
      const previous = storedPrevious ? readDevelopmentRunRecord(storedPrevious) : null;
      if (samePlanningBlocker(previous, architecture, architecture.runtimeCapabilities ? ACCEPTANCE_ADAPTER_GUIDE : null)) {
        ctx.record = previous!;
        await this.current(ctx);
        return clone(previous!);
      }
      if (resume) {
        if (!previous || previous.architectureRef.version !== architecture.version || previous.architectureRef.candidateHash !== architecture.candidateHash)
          throw new InputError("没有与当前架构版本对应的可恢复研发记录");
        ctx.record = previous!;
        if (terminalSelfTestReasons.has(String(previous.diagnostic?.reason))) return clone(previous);
        if (previous.status === "completed" && (previous.delivery === "ready" || !activate && previous.package)) return clone(previous!);
        interruptProbes(ctx.record);
        Object.assign(ctx.record, { status: "running", delivery: "blocked", diagnostic: null, summary: "正在核对检查点并继续研发…" });
        await this.save(ctx);
      } else {
        const id = `dev_${randomUUID().replaceAll("-", "")}`, architectureRef = { version: architecture.version, candidateHash: architecture.candidateHash };
        ctx.record = readDevelopmentRunRecord(await this.store.create({ id, agentId, name: architecture.name,
          ...(hasBrowserProbe(architecture) && architecture.design.interaction?.page
            ? { pageProbes: newProbeLog({ id, agentId, architectureRef }) } : {}),
          version: (previous?.version ?? 0) + 1, architectureRef,
          architecture: clone(architecture), status: "running", phase: "intake", delivery: "blocked", summary: LABELS.intake,
          budgets: { corrections: this.limits.corrections, planRevisions: this.limits.planRevisions, integrationRepairs: this.limits.integrationRepairs },
          repairDispatchVersion: 2, dispatchedRepairs: [], repairBatches: {},
          ...(Number(architecture.design.schemaVersion) >= 2 ? { workloadPolicyVersion: 1 as const, dispatchedWork: [], workDispatches: {} } : {}),
          planning: { turns: 0 }, tasks: [], plan: null, planHash: null, planAttempts: [], reviews: [], reports: [], handoffs: [],
          currentTaskId: null, snapshot: null, verifiedSnapshot: null, package: null, deliveries: [], feedback: null }));
        if (previous?.status === "failed" && unacceptedPlanning(previous) && Number(architecture.design.schemaVersion) >= 2
          && previous.agentId === ctx.record.agentId && samePlanningArchitecture(previous.architecture, ctx.record.architecture)) {
          try {
            let draft = previous.planningDraft;
            if (!draft && previous.planDraftChecks?.at(-1)?.hash) {
              const snapshot = await this.artifacts.captureDraft(previous.agentId, previous.id, previous.planningIndexPath ?? "index.json", {
                expectedHash: previous.planDraftChecks!.at(-1)!.hash, signal: ctx.signal });
              if (snapshot) draft = { bindingHash: planningDraftBinding(previous), snapshot };
            }
            if (draft?.bindingHash === planningDraftBinding(previous) && draft.snapshot.runId === previous.id) {
              const restored = await this.artifacts.restoreDraft(draft.snapshot, agentId, ctx.record.id, { signal: ctx.signal });
              ctx.record.planningIndexPath = restored.indexPath;
              ctx.record.planningDraftSource = clone(draft);
              let historicalReview = historicalPlanReview(previous);
              const inherited = previous.planningDraftSource?.historicalReview;
              if (!historicalReview && /^dev_[a-f0-9]{32}$/u.test(inherited?.sourceRunId ?? "") && this.store.getRun) {
                const storedOriginal = await this.store.getRun(inherited!.sourceRunId);
                const original = storedOriginal ? readDevelopmentRunRecord(storedOriginal) : null;
                this.guard(ctx);
                if (original && original.agentId === ctx.record.agentId && samePlanningArchitecture(original.architecture, ctx.record.architecture))
                  historicalReview = historicalPlanReview(original);
              }
              if (historicalReview) ctx.record.planningDraftSource.historicalReview = historicalReview;
              await this.save(ctx);
            }
          } catch (error) {
            this.guard(ctx);
            if (!(error instanceof InputError) && !["ENOENT", "EACCES", "EPERM"].includes(String(errorField(error, "code")))) throw error;
            ctx.record.planningDraftRecovery = { status: "skipped", reason: "draft_unavailable_or_changed", sourceRunId: previous.id };
            await this.save(ctx);
          }
        }
      }
      ensureDevelopmentPolicy(ctx.record);
      await this.save(ctx);
      for (const [owner, row] of Object.entries(ctx.record.retryPolicy!.content)) {
        if (row.count >= developmentContentLimit(ctx.record, owner) && !(owner === "plan" && resume
          && (canResumeCaseWork(ctx.record) || canResumeAssistantCheck(ctx.record)))) checkContent(ctx, owner);
      }
      checkDevelopmentSource(ctx.record.architecture, architecture);
      if (ctx.record.pageProposal) throw new Stop("请先在研发进度中决定是否使用新组件，再继续制作。","blocked",
        {stage:"development",phase:"planning",reason:"page_library_decision"});
      await this.phase(ctx, "intake");
      if (architecture.design.schemaVersion === 3 && architecture.design.execution?.language === "none")
        throw new Stop("已评审方案只使用现有工具，应返回架构层核对交付方式；当前代码和进度已保留。", "blocked",
          { stage: "architecture", phase: "intake", reason: "development_not_required" });
      checkDevelopmentPlatform(ctx.record.architecture);
      if (resume && ctx.record.plan) {
        validatePlan(ctx.record.plan, { architecture, stored: true });
        await verifyDependencyLocks(this,ctx,ctx.record.plan.application);
        if (ctx.record.planHash !== hashValue(ctx.record.plan)) throw new InputError("研发计划与保存摘要不一致，不能恢复旧会话或验收状态");
        for (const task of ctx.record.tasks.filter((item) => !item.integration)) {
          const definition = ctx.record.plan!.tasks.find((item) => item.id === task.id);
          if (!definition || task.taskHash && task.taskHash !== hashValue(definition)
            || Object.keys(definition).some((key) => !Object.hasOwn(task, key) || hashValue(objectFields(task)[key]) !== hashValue(objectFields(definition)[key])))
            throw new InputError("研发任务与冻结计划不一致，不能恢复旧会话或验收状态");
        }
        if (ctx.record.planningArtifact && !ctx.record.needsReplan) {
          const frozen = await this.artifacts.validateSnapshot(ctx.record.planningArtifact, ctx.record.agentId);
          if (hashValue(frozen.plan) !== ctx.record.planHash) throw new InputError("研发规划材料与冻结计划不一致");
        }
      }
      const sourcePlan = ctx.record.pendingPlan?.plan ?? ctx.record.plan;
      if (resume && !ctx.record.package && sourcePlan?.application?.page) {
        const issues = pageAcceptanceIssues(sourcePlan.application.page, sourcePlan.application.actions, architecture.design.interaction?.assistant?.enabled === true);
        if (issues.length) {
          if (ctx.record.pendingPlan && hashValue(sourcePlan) !== ctx.record.pendingPlan.planHash)
            throw new InputError("待评审计划与保存摘要不一致，不能恢复。");
          ctx.record.feedback = { ...ctx.record.feedback, rejectedPlan: sourcePlan, reason: issues.map(issue => issue.remedy).join(" ") };
          ctx.record.needsReplan = true;
          ctx.record.pendingPlan = null;
          await this.save(ctx);
        }
      }
      await this.workspace.create(ctx.record.agentId, ctx.record.id);
      const execution = architecture.design.execution;
      if (execution && execution.hosting !== "builtin" && this.services) {
        await this.phase(ctx, "intake", "正在准备并检查所需运行环境…");
        try { await this.services.prepareEnvironment({ language: execution.language, host: execution.hosting, signal: ctx.signal,
          allowNetwork: developmentNetworkAllowed(architecture), beforeDownload: () => this.current(ctx),
          onProgress: (value) => ctx.onProgress({ type: "status", phase: "intake", label: value.status === "downloading"
            ? `正在下载受管运行环境（已接收 ${Math.round(Number(value.bytes) / 1048576)} MiB）…`
            : value.status === "installing" ? "正在校验并安装受管环境…" : "运行环境已准备…" }) }); }
        catch (error) {
          if (ctx.signal.aborted) throw error;
          throw new Stop("所需运行环境未准备完成；检查网络或环境后可继续当前研发。", "blocked",
            { stage: "environment", phase: "intake", reason: errorField(error, "reason") ?? "environment_preparation_failed" });
        }
      }
      const probe = execution && execution.hosting !== "builtin"
        ? this.services ? await this.services.probe({ language: execution.language, host: execution.hosting, signal: ctx.signal }) : { available: false, reason: "受管运行器尚未接入" }
        : await this.executor.probe({ signal: ctx.signal });
      this.guard(ctx);
      ctx.record.execution = probe;
      if (!probe.available) throw new Stop(execution?.hosting === "docker"
        ? "待准备环境：请安装并启动 Docker，然后继续当前研发。" : "待准备环境：本机隔离运行检查未通过，已保留研发记录。", "blocked",
        { stage: "environment", phase: "intake", reason: probe.reason ?? "runtime_unavailable" });
      if (resume) {
        const actual = await this.workspace.snapshot(ctx.record.agentId, ctx.record.id);
        if (ctx.record.snapshot?.hash !== actual.hash) {
          const affected = changedWorkspaceTasks(ctx.record.tasks, ctx.record.snapshot, actual);
          for (const task of ctx.record.tasks) {
            if (task.status === "active") task.nextAction = "implement";
            if (task.status === "verified" && (affected.has(task.id) || task.integration)) {
              task.status = "pending"; task.nextAction = "verify"; delete task.verifiedCodeHash;
            }
          }
          ctx.record.feedback = { reason: "工作区与最近检查点不同，已保留实际改动，必须重新验证", codeHash: actual.hash };
        }
        ctx.record.snapshot = actual;
        await this.save(ctx);
      }
      for (;;) {
        const assistantRepair = assistantCheckRepair(ctx.record);
        if (assistantRepair) {
          const stopped = await reviseAssistantCheck(this, ctx, assistantRepair);
          if (stopped) throw new Stop(stopped.summary, stopped.status, { stage: "development", phase: "planning",
            reason: "assistant_check_revision_stopped", reportId: assistantRepair.report.id });
          continue;
        }
        const activeTask = ctx.record.tasks.find(task => task.id === ctx.record.currentTaskId && task.status !== "verified");
        if (activeTask && await this.resolveSelfTest(ctx, activeTask)) continue;
        if (activeTask && ctx.record.needsReplan && taskCaseGuidance(ctx.record, activeTask.id)) {
          await this.task(ctx, activeTask); continue;
        }
        if (!ctx.record.plan || ctx.record.needsReplan) await this.plan(ctx);
        if (ctx.record.status === "blocked") return clone(ctx.record);
        const pending = ctx.record.tasks.filter((task) => task.status !== "verified");
        const task = nextReadyDevelopmentTask(ctx.record.tasks);
        if (pending.length && !task) throw new Stop("任务依赖尚未满足，不能继续开发");
        if (task) { await this.task(ctx, task); continue; }
        checkContent(ctx, "integration");
        const source = await this.workspace.snapshot(ctx.record.agentId, ctx.record.id);
        ctx.record.snapshot = source;
        const previewReady = await this.integrationPreview(ctx, source);
        let snapshot: DevelopmentSnapshot;
        try { snapshot = await sealDevelopmentRelease(this,ctx,source); }
        catch (error) {
          this.guard(ctx);
          const reason = errorField(error,"reason");
          if (reason !== "page_bundle_invalid") {
            if (errorField(error,"name") === "ServiceError") throw new Stop(developmentServiceFailure(error), "blocked",
              { stage:"development",phase:"verifying",reason:String(reason) });
            throw error;
          }
          const report = { id:randomUUID(), status:"failed", mode:"integration", codeHash:source.hash, planHash:ctx.record.planHash!,
            architectureRef:ctx.record.architectureRef, summary:String(errorField(error,"message")).slice(0,2400),
            results:[{ caseId:"page-build",status:"failed", reason:"page_bundle_invalid" }] };
          ctx.record.reports.push(report);
          await this.save(ctx);
          const review = await this.review(ctx,"integration",{ plan:ctx.record.plan!,planHash:ctx.record.planHash!,report,codeHash:source.hash },source);
          if (review.issues.some(issue => issue.blocking && ["environment","architecture"].includes(issue.kind))) throw new Stop(review.summary);
          await this.integrationRepair(ctx,{report,review},"修复页面构建问题");
          continue;
        }
        // Only the existing release process may restore approved dependencies under its acquisition policy.
        if (!previewReady) await this.integrationPreview(ctx, source, true);
        const previous = ctx.record.deliveries.find(row => row.status === "defective" && row.failureReportId
          && row.package.planHash === ctx.record.planHash && row.package.codeHash === snapshot.hash
          && objectFields(row.runtimeCheck).adapterId === "host-browser" && objectFields(row.runtimeCheck).browserVerified === false);
        if (previous) {
          ctx.record.phase = "packaging";
          ctx.record.package = clone(previous.package);
          ctx.record.runtimeCheck = previous.runtimeCheck;
          throw new Stop("此计划与代码快照已按浏览器证据退回修复，代码仍未改变。" + (objectFields(previous.runtimeCheck).summary ?? ""),
            "blocked", { stage: "activation", phase: "packaging", reason: "activation_browser_failed" });
        }
        const passedGate = await this.verifiedIntegrationGate(ctx, snapshot, source);
        const result = passedGate ?? await this.verify(ctx, null, snapshot);
        ctx.record.pendingReview = null;
        if (!result.passed) {
          ctx.record.feedback = result;
          if (result.review.issues.some((issue) => issue.blocking && ["architecture", "environment"].includes(issue.kind))) {
            await this.save(ctx); throw new Stop(result.review.summary);
          }
          if (result.review.issues.some((issue) => issue.blocking && issue.kind === "plan")) {
            ctx.record.needsReplan = true; ctx.record.feedback = { ...result, rejectedPlan: ctx.record.plan! };
            await this.correction(ctx, "plan", null, () => {
              if (needsDevelopmentRepairDispatch(ctx, result) || ctx.record.workloadPolicyVersion === 1) ctx.record.pendingPlanRepair = true; }); continue;
          }
          await this.integrationRepair(ctx, result); continue;
        }
        if (ctx.record.architecture.design.acceptance.some((item) => item.verification)) {
          ctx.record.acceptanceLedger = recordDevelopmentAcceptance(createAcceptanceLedger({ architecture: ctx.record.architecture,
            plan: ctx.record.plan!, codeHash: snapshot.hash }), { report: result.report, cases: ctx.record.plan!.cases });
          if (ctx.record.acceptanceLedger.items.some((item) => item.verification.adapterId === "delivery-review")) {
            ctx.record.acceptanceLedger = recordIndependentAcceptance(ctx.record.acceptanceLedger, { plan: ctx.record.plan!,
              planReview: ctx.record.reviews.findLast((item) => item.mode === "plan" && item.planHash === ctx.record.planHash && item.verdict === "pass"),
              integrationReview: ctx.record.reviews.findLast((item) => item.mode === "integration" && item.codeHash === snapshot.hash && item.verdict === "pass"), report: result.report });
          }
          assertAcceptanceComplete(ctx.record.acceptanceLedger, { architecture: ctx.record.architecture, plan: ctx.record.plan!,
            codeHash: snapshot.hash, stageScope: ["development"] });
        }
        closeDevelopmentFindings(ctx.record);
        await this.phase(ctx, "packaging");
        const regressions = ctx.record.pageProbes ? await approvedPageRegressions(this.storage, ctx.record) : [];
        ctx.record.package = { id: `pkg_${randomUUID()}`, buildId: ctx.record.id, architectureRef: ctx.record.architectureRef, codeHash: snapshot.hash,
          ...(regressions.length && { pageRegressionHash: hashValue(regressions) }),
          ...(snapshot.hash !== source.hash ? {release:{version:1 as const,sourceHash:source.hash}} : {}),
          planHash: ctx.record.planHash!, entrypoint: ctx.record.plan!.entrypoint, runtime: ctx.record.plan!.runtime, snapshot,
          ...(["node-action", "managed-service"].includes(ctx.record.plan!.runtime) ? { protocolVersion: ctx.record.plan!.application!.protocolVersion,
            ...(ctx.record.plan!.application!.page ? { pageAcceptanceVersion: ctx.record.pageProbes ? 2 as const : 1 as const } : {}),
            application: bindApplicationManifest(ctx.record.plan!.application, snapshot, [result.report.id], ctx.record.architecture.design.interaction?.assistant?.enabled === true) } : {}),
          verificationId: result.report.id, ...(ctx.record.acceptanceLedger ? { acceptanceLedger: clone(ctx.record.acceptanceLedger) } : {}) };
        (ctx.record.deliveries ??= []).push({ package: clone(ctx.record.package!), status: "verified" });
        await this.save(ctx);
        await this.current(ctx);
        const delivery = activate ? await activate(clone(ctx.record), ctx.signal) : { delivery: "needs_development", summary: "研发验收已完成，等待运行层接入" };
        await this.current(ctx);
        const exhausted = delivery.reason === "activation_browser_failed" && delivery.repair && ctx.record.budgets.integrationRepairs <= 0;
        if (delivery.repair && (!exhausted || failedAssistantAction(delivery.repair))) {
          if (delivery.runtimeCheck) ctx.record.deliveries.at(-1)!.runtimeCheck = delivery.runtimeCheck;
          const report = { ...delivery.repair, id: randomUUID(), mode: "runtime", codeHash: snapshot.hash,
            planHash: ctx.record.planHash!, architectureRef: ctx.record.architectureRef };
          ctx.record.reports.push(report);
          const delivered = ctx.record.deliveries.at(-1)!;
          if (delivery.reason === "activation_browser_failed") delivered.failureReportId = report.id;
          await this.save(ctx);
          const review = await this.review(ctx, "integration", { plan: ctx.record.plan!, planHash: ctx.record.planHash!,
            report, codeHash: snapshot.hash }, snapshot);
          if (review.issues.some((issue) => issue.blocking && ["architecture", "environment"].includes(issue.kind))) throw new Stop(review.summary);
          if (assistantCheckRepair(ctx.record)) {
            delivered.status = "defective";
            ctx.record.package = null;
            await this.save(ctx);
            continue;
          }
          if (review.issues.some(issue => issue.blocking && issue.kind === "plan")) {
            delivered.status = "defective";
            ctx.record.package = null;
            if (review.issues.some(issue => issue.blocking && issue.kind === "plan" &&
              issue.candidatePaths?.some(path => /^\/application\/page\/(assistantCheck|browserChecks|requiredVisual)(\/|$)/u.test(path)))) {
              await this.save(ctx);
              throw new Stop("评审要求订正冻结的页面验收，但本次证据未能唯一定位可订正的助手提问。已保存原报告和评语。",
                "blocked", { stage: "development", phase: "planning", reason: "page_acceptance_revision_unavailable", reportId: report.id });
            }
            ctx.record.needsReplan = true;
            ctx.record.feedback = { report, review, rejectedPlan: ctx.record.plan! };
            await this.correction(ctx, "plan", null, () => { ctx.record.pendingPlanRepair = true; });
            continue;
          }
          if (!exhausted) {
            await this.integrationRepair(ctx, { report, review }, delivery.reason === "activation_browser_failed" ? "修复上线前浏览器验收问题" : "修复交付启动问题");
            continue;
          }
        }
        if (delivery.delivery === "blocked") {
          ctx.record.runtimeCheck = delivery.runtimeCheck ?? null;
          Object.assign(ctx.record.deliveries.at(-1)!, { status: "blocked", runtimeCheck: ctx.record.runtimeCheck });
          throw new Stop((exhausted ? "整合修复额度已用尽。" : "") + (delivery.summary ?? "激活验收未通过"), "blocked", { stage: "activation", phase: "packaging",
            reason: delivery.reason ?? "activation_failed" });
        }
        if (delivery.acceptanceLedger) {
          ctx.record.acceptanceLedger = clone(delivery.acceptanceLedger);
          ctx.record.package!.acceptanceLedger = clone(delivery.acceptanceLedger);
          ctx.record.deliveries.at(-1)!.package.acceptanceLedger = clone(delivery.acceptanceLedger);
        }
        Object.assign(ctx.record, { status: "completed", delivery: delivery.delivery, diagnostic: null, summary: delivery.summary,
          runtimeCheck: delivery.runtimeCheck ?? null, currentTaskId: null });
        Object.assign(ctx.record.deliveries.at(-1)!, { status: delivery.delivery === "ready" ? "activated" : "verified",
          runtimeCheck: delivery.runtimeCheck ?? null });
        await this.save(ctx);
        await this.current(ctx);
        onProgress({ type: "status", phase: "packaging", label: ctx.record.summary, development: developmentSummary(ctx.record) });
        return clone(ctx.record);
      }
    } catch (error) {
      if (!ctx.record) throw error;
      Object.assign(ctx.record, { status: ctx.signal.aborted ? "cancelled" : error instanceof Stop ? error.status : "failed",
        delivery: "blocked", summary: ctx.signal.aborted ? "研发已停止，已保存代码与交接记录，可继续。"
          : error instanceof Stop || error instanceof InputError ? error.message
            : errorField(error, "name") === "ServiceError" ? developmentServiceFailure(error) : "研发未完成，检查点已保留，可继续并核实当前步骤。" });
      ctx.record.diagnostic = ctx.signal.aborted ? { stage: "development", phase: ctx.record.phase, reason: "cancelled" }
        : error instanceof Stop && error.diagnostic ? error.diagnostic
          : ["content_rejection_limit", "repeated_tool_error", "repair_dependency_cycle", "review_judgment_format", "review_judgment_request", "review_judgment_material_capacity", "submission_replay_rejected"].includes(String(objectFields(errorField(error, "diagnostic")).reason))
            ? { stage: "development", phase: ctx.record.phase, ...objectFields(errorField(error, "diagnostic")),
              reason: objectFields(errorField(error, "diagnostic")).reason }
          : { stage: errorField(error, "name") === "ServiceError" ? "runtime" : "development", phase: ctx.record.phase,
            reason: error instanceof InputError ? "invalid_result" : errorField(error, "name") === "ServiceError" ? errorField(error, "reason") : "execution_failed" };
      const submission = !ctx.signal.aborted && !["repeated_tool_error", "repair_dependency_cycle"].includes(String(ctx.record.diagnostic!.reason))
        && lastSubmissionDiagnostic(ctx.record, ctx.record.diagnostic!.role ?? ctx.lastRole);
      if (submission) ctx.record.diagnostic!.submission = submission;
      if (!ctx.signal.aborted && unacceptedPlanning(ctx.record) && Number(ctx.record.architecture.design.schemaVersion) >= 2) {
        try {
          const snapshot = await this.artifacts.captureDraft(ctx.record.agentId, ctx.record.id, ctx.record.planningIndexPath ?? "index.json", { signal: ctx.signal });
          if (snapshot) ctx.record.planningDraft = { bindingHash: planningDraftBinding(ctx.record), snapshot };
        } catch (draftError) {
          ctx.record.planningDraftCapture = { status: "skipped", reason: "draft_unavailable_or_changed" };
        }
      }
      // A failed checkpoint stops ordinary writes. The failure itself still needs a durable terminal record.
      interruptProbes(ctx.record);
      ctx.writes = ctx.writes.catch(() => {});
      await this.save(ctx);
      return clone(ctx.record);
    } finally {
      const lifecycle = new ExecutionLifecycle();
      lifecycle.own("run", () => { if (this.active.get(agentId) === ctx) this.active.delete(agentId); ctx.finish(); });
      for (const handle of [...ctx.handles].reverse()) lifecycle.own("role", () => this.dispose(ctx, handle));
      lifecycle.own("abort-listener", () => signal?.removeEventListener("abort", abort));
      await lifecycle.close();
    }
  }

  async cancel(id: string) {
    const ctx = this.active.get(id);
    if (!ctx) return { cancelled: false, development: await this.get(id) };
    ctx.controller.abort();
    await Promise.allSettled([...ctx.handles].map((handle) => handle.session.abort?.()));
    await ctx.done;
    return { cancelled: true, development: await this.get(id) };
  }

  async close() { await Promise.allSettled([...this.active.keys()].map((id) => this.cancel(id))); }
}
