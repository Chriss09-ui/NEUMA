import type { SessionMessage } from "../runtime/execution-port.mjs";
import type { UnknownRecord } from "../contracts/json.mjs";
import type { DevelopmentCandidateDesign } from "./development-controller-types.mjs";
import type { DevelopmentTask, DevelopmentCase } from "../contracts/development.mjs";
import type { NeumaTool } from "../runtime/execution-port.mjs";
import type { ContextEvent } from "../runtime/execution-port.mjs";
import { objectFields, isArray } from "../runtime/type-boundary.mjs";
interface ContextTask { id?: string; files?: string[]; dependsOn?: string[]; requirementIds?: string[]; acceptanceIds?: string[]; feedback?: unknown;
  status?: unknown; attempts?: unknown; repairs?: unknown; turns?: unknown; integration?: unknown; title?: unknown; description?: unknown; goal?: unknown; summary?: unknown; nextAction?: unknown }
interface ContextDesign { profile?: unknown; rationale?: unknown; execution?: unknown; decisions?: unknown; interaction?: unknown; connections?: unknown; capabilities?: unknown; state?: unknown; failureHandling?: unknown; unknowns?: unknown;
  coverage?: { requirementId: string; componentIds: string[] }[] | undefined; components?: { id: string }[] | undefined;
  steps?: { id: string; componentId: string; dependsOn?: string[] }[] | undefined; acceptance?: { id: string }[] | undefined }
export interface DevelopmentContextPayload extends UnknownRecord { task?: ContextTask | null; handoffs?: { taskId: string }[];
  requirements?: { id: string }[] | undefined; cases?: { id?: string; taskId?: string; acceptanceId?: string }[] | undefined;
  design?: ContextDesign; verificationAssignments?: { acceptanceId: string }[] | undefined }

interface ContextSection { section: string; path: string; totalChars: number; delivery?: string }
interface ContextReceipt { section: string; contentHash: string; messageHash: string }
export interface ContextDelivery { version: number; bindingHash: string; sections: ContextReceipt[] }
interface ContextReference { bindingHash: string; file: string | null; turns: number; contextDelivery?: ContextDelivery | undefined }
interface ProjectedContext extends UnknownRecord { contextSections?: ContextSection[]; contextReuse?: { version: number; bindingHash?: string | undefined; sections: string[]; instruction: string } }
type ContextMessages = ContextEvent["messages"];
export interface PreparedDevelopmentContext { message: string; kind: string | undefined; delivery: ContextDelivery | undefined }
import { InputError } from "../requirements/core.mjs";
import { createHash } from "node:crypto";
import { createModelContextReader } from "../runtime/model-context.mjs";
import { deferredObligations, platformOverview } from "../architecture/architecture-model-context.mjs";

const forbiddenSections = new Set(["__proto__", "prototype", "constructor"]);
const sectionPattern = /^[A-Za-z_][A-Za-z0-9_]{0,79}$/;
const caseFixtureFields = ["testFixtureLimits", "jsonValueSchemaGuide", "testFixtureSchema"] as const;
const notice = "部分字段是不完整摘要，或仅提供分页索引。contextSections.delivery=full 表示该字段已完整提供，无须重新读取；summary 表示不完整摘要，paged 表示正文尚未提供。只对当前工作实际需要的 summary/paged 字段调用 read_development_context，按 section 和 nextOffset 读取；不能把摘要当作完整验收依据。";

function validSection(value: unknown) {
  if (typeof value !== "string" || !sectionPattern.test(value) || forbiddenSections.has(value)) {
    throw new InputError("只能读取当前上下文的顶层字段，不能读取路径或原型属性");
  }
  return value;
}

function encoded(value: unknown) {
  try { return JSON.stringify(value); }
  catch { throw new InputError("研发上下文必须能序列化为 JSON"); }
}

function checkedPayload(value: unknown): UnknownRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new InputError("研发上下文必须为对象");
  return objectFields(value);
}

const dividesCharacter = (value: string, offset: number) => offset > 0 && offset < value.length
  && /[\uD800-\uDBFF]/u.test(value[offset - 1]!) && /[\uDC00-\uDFFF]/u.test(value[offset]!);

function shortText(value: unknown, limit: number) {
  if (typeof value !== "string") return undefined;
  if (value.length <= limit) return value;
  const suffix = "…[已截断]";
  let end = Math.max(0, limit - suffix.length);
  if (dividesCharacter(value, end)) end--;
  return value.slice(0, end) + suffix;
}

function brief(value: unknown, fields: string[], limit: number): UnknownRecord {
  const result: UnknownRecord = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  for (const field of fields) {
    const item = objectFields(value)[field];
    if (typeof item === "string") result[field] = shortText(item, limit);
    else if (typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) result[field] = item;
  }
  return result;
}

function summarizeReport(input: unknown, limit: number, count: number) {
  const report = objectFields(input);
  if (!report || typeof report !== "object" || Array.isArray(report)) return undefined;
  const result = brief(report, ["id", "codeHash", "status", "mode", "taskId", "evidenceMode", "connectionVerified"], 160);
  if (typeof report.summary === "string") result.summary = shortText(report.summary, limit);
  if (Array.isArray(report.pageTrials)) result.pageTrials = report.pageTrials;
  if (Array.isArray(report.pageFindings)) result.pageFindings = report.pageFindings;
  if (Array.isArray(report.results)) {
    const failed = report.results.filter((item) => item && item.status !== "passed");
    result.totalResults = report.results.length;
    result.nonPassingResults = failed.length;
    result.failureSummaries = failed.slice(0, count).map((item) => ({
      ...brief(item, ["caseId", "taskId", "acceptanceId", "status", "exitCode"], 160),
      ...(item.caseId === "host_browser" && brief(item, ["evidenceId", "deliveryVersion", "snapshotHash", "step", "selector", "phase", "actionId"], limit)),
      ...(item.caseId === "host_browser" && Array.isArray(item.visualDefects) && {
        visualDefects: item.visualDefects.slice(0, 3).map((defect: unknown) => brief(defect, ["screenshot", "expected", "observed", "remedy"], limit)),
      }),
      ...brief(item, ["reason", "input", "stderr", "stdout"], limit),
    }));
    if (failed.length > count) result.omittedFailureCount = failed.length - count;
  }
  return result;
}

function summarizeReview(input: unknown, limit: number, count: number) {
  const review = objectFields(input);
  if (!review || typeof review !== "object" || Array.isArray(review)) return undefined;
  const result = brief(review, ["verdict"], 160);
  if (typeof review.summary === "string") result.summary = shortText(review.summary, limit);
  if (Array.isArray(review.issues)) {
    const issues = [...review.issues].sort((left, right) => Number(Boolean(right?.blocking)) - Number(Boolean(left?.blocking)));
    result.issueSummaries = issues.slice(0, count).map((item) => ({
      ...brief(item, ["id", "kind", "blocking"], 160), ...brief(item, ["description", "remedy"], limit),
    }));
    result.totalIssues = issues.length;
  }
  return result;
}

function summarizePlan(input: unknown, limit: number) {
  const plan = objectFields(input);
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return undefined;
  return { ...brief(plan, ["runtime", "entrypoint"], 500), ...brief(plan, ["summary"], limit),
    ...(Array.isArray(plan.tasks) ? { taskCount: plan.tasks.length } : {}),
    ...(Array.isArray(plan.cases) ? { caseCount: plan.cases.length } : {}) };
}

function summaries(payload: DevelopmentContextPayload, source: DevelopmentContextPayload, limit: number, count: number, locatorsOnly: boolean) {
  const result: UnknownRecord = {};
  if (payload.handoffs?.length) result.handoffs = payload.handoffs.map(item => {
    const row = objectFields(item), contract = objectFields(row.contract);
    const locator = { taskId: item.taskId, pointer: "/" + source.handoffs!.indexOf(item), needsRead: true };
    if (locatorsOnly) return locator;
    return { ...locator, ...brief(row, ["taskId", "fileStatus", "continue", "authorNeedsReview"], 160),
      ...brief(row, ["summary", "nextAction"], limit),
      ...(row.contract ? { contract: { ...brief(contract, ["description"], limit),
        files: Array.isArray(contract.files) ? contract.files.slice(0, count) : [] } } : {}),
      ...(Array.isArray(row.knownIssues) ? { knownIssues: row.knownIssues.slice(0, count).map(issue => shortText(issue, limit)) } : {}),
      ...(row.verification ? { verification: brief(row.verification, ["reportId", "matchesCurrentFiles"], 160) } : {}) };
  });
  if (payload.task && typeof payload.task === "object") result.task = {
    ...brief(payload.task, ["id", "status", "attempts", "repairs", "turns", "integration"], 160),
    ...brief(payload.task, ["title", "description", "goal", "summary", "nextAction"], limit),
    ...(payload.task.files ? { filesPointer: "/files" } : {}),
  };
  if (typeof payload.summary === "string") result.summary = shortText(payload.summary, limit);
  if (payload.report) result.report = summarizeReport(payload.report, limit, count);
  if (payload.reviewRound) result.reviewRound = brief(payload.reviewRound, ["round", "isReReview"], limit);
  if (payload.feedback && typeof payload.feedback === "object") {
    result.feedback = { ...brief(payload.feedback, ["codeHash"], 160), ...brief(payload.feedback, ["reason"], limit) };
    if (objectFields(payload.feedback).report) objectFields(result.feedback).report = summarizeReport(objectFields(payload.feedback).report, limit, count);
    if (objectFields(payload.feedback).review) objectFields(result.feedback).review = summarizeReview(objectFields(payload.feedback).review, limit, count);
    if (objectFields(payload.feedback).rejectedPlan) objectFields(result.feedback).rejectedPlan = summarizePlan(objectFields(payload.feedback).rejectedPlan, limit);
  }
  if (payload.issues && !Array.isArray(payload.issues) && typeof payload.issues === "object") {
    result.issues = {};
    if (objectFields(payload.issues).review) objectFields(result.issues).review = summarizeReview(objectFields(payload.issues).review, limit, count);
    if (objectFields(payload.issues).rejectedPlan) objectFields(result.issues).rejectedPlan = summarizePlan(objectFields(payload.issues).rejectedPlan, limit);
  }
  if (payload.plan) result.plan = summarizePlan(payload.plan, limit);
  if (payload.previousPlan) result.previousPlan = summarizePlan(payload.previousPlan, limit);
  if (payload.caseFacts) result.caseFacts = { ...brief(payload.caseFacts,
    ["schemaVersion", "planSchemaVersion", "planHash", "runtime", "scope", "planSource", "trust", "generatedCodeExecuted", "hostCallsExecuted",
      "totalCases", "measuredInputs", "unmeasuredInputs", "measuredValueBytes", "measuredTextWorkBytes", "measurementBudgetExhausted"], 160),
    notice: shortText(objectFields(payload.caseFacts).notice, limit) };
  if (payload.developmentRevision) result.developmentRevision = { ...brief(payload.developmentRevision,
    ["schemaVersion", "trust", "status", "planHash", "reason"], 160),
    source: brief(objectFields(payload.developmentRevision).source, ["agentId", "runId", "runVersion", "runRevision", "recordHash"], 160),
    ...(objectFields(payload.developmentRevision).caseFactsReference ? { caseFactsReference: brief(objectFields(payload.developmentRevision).caseFactsReference,
      ["section", "planHash", "trust"], 160) } : {}),
    ...(objectFields(payload.developmentRevision).historicalPlanningReference ? { historicalPlanningReference: {
      ...brief(objectFields(payload.developmentRevision).historicalPlanningReference, ["schemaVersion", "trust", "current", "status", "reason", "planHash"], 160),
      source: brief(objectFields(objectFields(payload.developmentRevision).historicalPlanningReference).source, ["agentId", "runId", "recordHash"], 160),
      cases: objectFields(objectFields(objectFields(objectFields(payload.developmentRevision).historicalPlanningReference).plan).cases).length ?? 0,
      activationCases: objectFields(objectFields(objectFields(objectFields(payload.developmentRevision).historicalPlanningReference).plan).activationCases).length ?? 0,
      detailSection: "developmentRevision", detailPath: "historicalPlanningReference" } } : {}) };
  if (payload.design) result.design = { ...brief(payload.design, ["profile"], 160), ...brief(payload.design, ["rationale"], limit) };
  if (payload.remaining) result.remaining = brief(payload.remaining, ["corrections", "planRevisions", "integrationRepairs"], 160);
  return result;
}

/** Keep durable evidence separate from the initial prompt; all excerpts are explicitly incomplete. */
export function compactDevelopmentContext(input: unknown, maxChars = 16_000, kind?: string): ProjectedContext {
  return fitContext(checkedPayload(input), maxChars, kind);
}

function fitContext(payload: DevelopmentContextPayload, maxChars: number, kind?: string, original?: DevelopmentContextPayload): ProjectedContext {
  const sourcePayload = original ?? payload;
  if (!Number.isSafeInteger(maxChars) || maxChars < 256) throw new InputError("上下文长度上限必须为至少 256 的安全整数");
  if (!original && encoded(payload).length <= maxChars) {
    try { return structuredClone(payload); }
    catch { throw new InputError("研发上下文无法建立独立副本"); }
  }
  const contextSections: ContextSection[] = [];
  const sectionSources = new Map<string, string>();
  for (const section of Object.keys(sourcePayload)) {
    validSection(section);
    const value = encoded(sourcePayload[section]);
    if (value !== undefined) {
      contextSections.push({ section, path: `/${section}`, totalChars: value.length });
      sectionSources.set(section, value);
    }
  }
  const describeDelivery = (value: UnknownRecord): ProjectedContext => ({ ...value, contextSections: contextSections.map((item) => ({ ...item,
    delivery: !Object.hasOwn(value, item.section) ? "paged"
      : encoded(value[item.section]) === sectionSources.get(item.section) ? "full" : "summary",
  })) });
  const contextNotice = original ? notice + " summary也可能是当前任务的完整子集；其他任务与全量回归原文仍可读取。" : notice;
  const header = { contextTruncated: true, contextNotice };
  if (original) {
    const full = describeDelivery({ ...payload, ...header });
    if (encoded(full).length <= maxChars) return full;
  }
  const bindings: UnknownRecord = {};
  for (const field of ["architectureRef", "executionConfig", "roleAccess", "subjectHash", "mode", "modelBudget", "planningBlockerContract", "workAssignment"]) {
    if (Object.hasOwn(payload, field) && payload[field] !== undefined) bindings[field] = structuredClone(payload[field]);
  }
  const base = describeDelivery({ ...header, ...bindings });
  if (encoded(base).length > maxChars) throw new InputError("上下文上限不足以保留架构绑定和字段索引，请扩大上限或减少顶层字段");
  for (const [limit, count] of [[4000, 6], [1600, 4], [800, 3], [400, 2], [160, 1], [64, 1], [24, 1], [24, 0]] as const) {
    let result = describeDelivery({ ...base, ...summaries(payload, sourcePayload, limit, Math.max(1, count), count === 0) });
    if (encoded(result).length <= maxChars) {
      if (payload.task?.files) {
        const task = { ...objectFields(result.task), files: [...payload.task.files], dependsOn: payload.task.dependsOn };
        const scoped = describeDelivery({ ...result, task });
        if (encoded(scoped).length <= maxChars) result = scoped;
      }
      // For case groups, reserve space for the small fixture rules before expanding optional plan details.
      for (const field of new Set(["task", "dependencyRevision", "libraryDecisions", "pageImports", "handoffs", "caseRevision", "caseGuidance", "submissionFeedback", "caseAssignments", "reviewRound", "pageAcceptance", ...(kind === "developer" ? ["feedback", "unresolvedIssues", "requirements", "cases", "activationChecks", "activationCases"] : []),
        "testCapabilities", "reviewScope", "feedback", "unresolvedIssues", "historyPolicy",
        ...(payload.caseAssignments ? caseFixtureFields : []), "report", "plan", "previousPlan", "historicalPlanningDraft", "requirements", "deferredObligations", "platformOverview", "design", "runtimeCapabilities", "verificationAssignments", "deferredVerifications", "runtime", "entrypoint", "application", "checkpoint", "admissionFacts", "caseFacts", "planningWorkspace", "acceptanceAdapterGuide", "developmentRevision", "planningFiles", "valueSchemaGuide", "jsonValueSchemaGuide", "planSchema", "serviceManifestSchema", "testFixtureSchema", "testFixtureLimits"])) {
        if (!Object.hasOwn(payload, field)) continue;
        const candidate = describeDelivery({ ...result, [field]: payload[field] });
        if (encoded(candidate).length <= maxChars) result = { ...candidate, [field]: structuredClone(payload[field]) };
      }
      return result;
    }
  }
  throw new InputError("上下文上限不足以保留任务目标和失败摘要，请扩大上限");
}

export function ownsPageResources(task: ContextTask | null | undefined, page: unknown) {
  const resources = objectFields(page).resources;
  return !!page && (task?.integration === true || Array.isArray(resources)
    && resources.some(resource => task?.files?.includes(String(objectFields(resource).path))));
}

export function withPageAcceptance(payload: DevelopmentContextPayload, kind?: string, includePage?: boolean): DevelopmentContextPayload {
  if (kind !== "developer" && kind !== "reviewer" && !(kind === "planner" && (payload.caseRevision || payload.caseAssignments))) return payload;
  const source = kind !== "developer" ? objectFields(payload.plan).application ?? payload.application : payload.application;
  const app = objectFields(source), page = objectFields(app.page);
  if (!page.browserChecks && !page.assistantCheck) return payload;
  const { browserChecks, assistantCheck, requiredVisual, ...resources } = page;
  if (includePage === false || includePage === undefined && (kind === "developer" || payload.mode === "task" && payload.task) && !ownsPageResources(payload.task, page))
    return { ...payload, application: { ...app, page: resources } };
  return { ...payload, application: source, pageAcceptance: {
    ...(browserChecks ? { browserChecks } : {}), ...(assistantCheck ? { assistantCheck } : {}), ...(requiredVisual ? { requiredVisual } : {}) } };
}

export function developmentNodeContext(payload: DevelopmentContextPayload, kind: string) {
  const fields = ["architectureRef", "executionConfig", "roleAccess", "subjectHash", "mode", "modelBudget", "planningBlockerContract", "workAssignment", "caseAssignments", "reviewScope", "partSchema", "pageAcceptance", "caseRevision", "caseGuidance", "task", "feedback", "submissionFeedback", "issues", "remaining", "unresolvedIssues", "historyPolicy",
    "requirements", "design", "verificationAssignments", "entrypoint", "runtime", "application", "checkpoint", "planningWorkspace", "testCapabilities"];
  if (kind === "planner") fields.push("dependencyRevision", "libraryDecisions", "previousPlan", "planningRepair", "historicalPlanningDraft", "caseFacts", "completedTasks", "planningFiles");
  if (kind === "planner" && payload.caseAssignments) fields.push(...caseFixtureFields);
  if (payload.workAssignment) fields.push("plan");
  if (kind === "developer") fields.push("cases", "activationCases", "activationChecks", "pageImports");
  if (kind === "reviewer") fields.push("completedTaskIds", "plan", "planHash", "report", "codeHash", "caseFacts", "admissionFacts", "reviewRound");
  const result: DevelopmentContextPayload = Object.fromEntries(fields.filter(key => payload[key] !== undefined).map(key => [key, payload[key]]));
  if (objectFields(result.application).page) {
    const app = objectFields(result.application), { browserChecks, assistantCheck, ...resources } = objectFields(app.page);
    if (payload.pageAcceptance) result.application = { ...app, page: resources };
    if (objectFields(objectFields(result.plan).application).page) result.plan = { ...objectFields(result.plan), application: result.application };
  }
  if (payload.caseAssignments && result.design) {
    const rows = objectFields(payload.caseAssignments).rows;
    if (Array.isArray(rows)) {
      const acceptances = new Set(rows.map(row => objectFields(row).acceptanceId));
      result.design = { ...Object.fromEntries(["profile", "execution", "interaction"].filter(key => objectFields(result.design)[key] !== undefined)
        .map(key => [key, objectFields(result.design)[key]])), acceptance: result.design.acceptance?.filter(row => acceptances.has(row.id)) };
      const plan = objectFields(result.plan), taskIds = new Set(rows.map(row => objectFields(row).taskId));
      result.plan = { ...Object.fromEntries(["schemaVersion", "runtime", "entrypoint", "application"].filter(key => plan[key] !== undefined).map(key => [key, plan[key]])),
        tasks: Array.isArray(plan.tasks) ? plan.tasks.filter(task => taskIds.has(objectFields(task).id)) : [] };
    }
  }
  if (result.task && payload.feedback && encoded(objectFields(result.task).feedback) === encoded(payload.feedback)) {
    const { feedback: _duplicate, ...task } = objectFields(result.task);
    result.task = task;
  }
  const { network, ...overview } = objectFields(platformOverview(payload));
  result.platformOverview = { ...overview, ...(network ? { snapshotNetwork: network } : {}) };
  if (payload.deferredVerifications) result.deferredObligations = deferredObligations(payload.deferredVerifications);
  if (kind === "developer" && payload.handoffs) {
    const dependencies = new Set([payload.task?.id, ...payload.task?.dependsOn ?? []]);
    result.handoffs = payload.handoffs.filter(item => dependencies.has(item.taskId));
  }
  if (kind === "developer" && payload.task?.requirementIds?.length && payload.task?.acceptanceIds?.length) {
    const requirements = new Set(payload.task.requirementIds), acceptance = new Set(payload.task.acceptanceIds);
    result.requirements = payload.requirements?.filter(item => requirements.has(item.id));
    result.cases = payload.cases?.filter(item => item.taskId === payload.task!.id || acceptance.has(item.acceptanceId!));
    const design = payload.design;
    if (design) {
      const coverage = design.coverage?.filter(item => requirements.has(item.requirementId));
      const components = new Set(coverage?.flatMap(item => item.componentIds) ?? []);
      const steps = new Set(design.steps?.filter(item => components.has(item.componentId)).map(item => item.id));
      let added = true;
      while (added) {
        added = false;
        for (const step of design.steps ?? []) if (steps.has(step.id)) for (const id of step.dependsOn ?? []) if (!steps.has(id)) { steps.add(id); added = true; }
      }
      for (const step of design.steps ?? []) if (steps.has(step.id)) components.add(step.componentId);
      result.design = { ...Object.fromEntries(["profile", "execution", "interaction", "connections", "capabilities", "state", "failureHandling", "unknowns"]
        .filter(key => objectFields(design)[key] !== undefined).map(key => [key, objectFields(design)[key]])), coverage,
        components: design.components?.filter(item => components.has(item.id)), steps: design.steps?.filter(item => steps.has(item.id)),
        acceptance: design.acceptance?.filter(item => acceptance.has(item.id)) };
    }
    result.verificationAssignments = payload.verificationAssignments?.filter(item => acceptance.has(item.acceptanceId!));
  }
  return result;
}

function initialDevelopmentContext(payload: DevelopmentContextPayload, maxChars: number, kind?: string): ProjectedContext {
  if (!kind) return compactDevelopmentContext(payload, maxChars);
  // Count the original field index once. The projected subset is not a second document.
  return fitContext(developmentNodeContext(payload, kind), maxChars, kind, payload);
}

const contextDigest = (value: string) => createHash("sha256").update(value).digest("hex");
const deliveryMetadata = new Set(["contextTruncated", "contextNotice", "contextSections", "contextReuse", "architectureRef", "subjectHash", "mode", "modelBudget", "planningBlockerContract", "task", "remaining"]);

function deliveredUserMessages(messages: SessionMessage[] | undefined) {
  const completed = new Map<string, string>();
  let current: string | undefined, text: string | undefined;
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message.role === "user") {
      const content = message.content;
      text = typeof content === "string" ? content : Array.isArray(content) && content.length === 1
        && content[0]?.type === "text" ? content[0].text : undefined;
      current = typeof text === "string" ? contextDigest(text) : undefined;
    } else if (current && message.role === "assistant" && ["stop", "toolUse"].includes(message.stopReason!)) completed.set(current, text!);
  }
  return completed;
}

/** A receipt refers to exact host messages still present in the active model context, never its lossy summary. */
export function developmentContextMessage(payload: DevelopmentContextPayload, maxChars: number, { reference, messages, kind, latestOnly = false }: { reference?: ContextReference | undefined; messages?: SessionMessage[] | undefined; kind?: string; latestOnly?: boolean } = {}): PreparedDevelopmentContext {
  const initial = initialDevelopmentContext(payload, maxChars, kind), sections = initial.contextSections
    ?? Object.keys(payload).filter((section) => encoded(payload[section]) !== undefined)
      .map((section) => ({ section, path: `/${section}`, totalChars: encoded(payload[section]).length, delivery: "full" }));
  const bindingHash = reference?.bindingHash;
  const prior = latestOnly ? undefined : reference?.contextDelivery;
  const completed = deliveredUserMessages(messages), receipts = new Map<string, ContextReceipt>();
  if (typeof bindingHash === "string" && typeof reference?.file === "string" && Number.isSafeInteger(reference.turns) && reference.turns > 0
    && prior?.version === 1 && prior.bindingHash === bindingHash && Array.isArray(prior.sections)) {
    for (const item of prior.sections) if (item && typeof item.section === "string" && /^[a-f0-9]{64}$/.test(item.contentHash ?? "")
      && /^[a-f0-9]{64}$/.test(item.messageHash ?? "") && completed.has(item.messageHash)) {
      try {
        const delivered = objectFields(JSON.parse(completed.get(item.messageHash)!));
        if (delivered && Object.hasOwn(delivered, item.section) && contextDigest(encoded(delivered[item.section])) === item.contentHash
          && (!delivered.contextSections || isArray(delivered.contextSections) && delivered.contextSections.some((rawEntry) => { const entry = objectFields(rawEntry); return entry.section === item.section && entry.delivery === "full"; }))) receipts.set(item.section, item);
      } catch { /* A receipt must prove exact original contents, not merely refer to an existing message. */ }
    }
  }
  let prepared = initial;
  const reused = [];
  for (const item of sections) {
    if (item.delivery !== "full" || deliveryMetadata.has(item.section)) continue;
    const receipt = receipts.get(item.section);
    if (receipt?.contentHash === contextDigest(encoded(payload[item.section]))) reused.push(item.section);
  }
  if (reused.length) {
    const reuseSet = new Set(reused), candidate = { ...initial };
    for (const section of reused) delete candidate[section];
    candidate.contextSections = sections.map((item) => reuseSet.has(item.section) ? { ...item, delivery: "session" } : { ...item });
    candidate.contextReuse = { version: 1, bindingHash, sections: reused,
      instruction: "delivery=session的字段已由宿主核实完整原消息仍在当前会话，并已收到成功回复；继续使用这些原文，不必重复读取。新值和新反馈以本轮为准；完整当前事实始终可用read_development_context按section精确读取。压缩摘要不能替代原文证明。" };
    if (encoded(candidate).length < encoded(initial).length && encoded(candidate).length <= maxChars) prepared = candidate;
  }
  const message = encoded(prepared), messageHash = contextDigest(message), full = new Map(sections.map((item) => [item.section, item.delivery]));
  const activeReused = new Set(prepared.contextReuse?.sections ?? []);
  const delivered = Object.keys(payload).filter((section) => !deliveryMetadata.has(section) && full.get(section) === "full")
    .map((section) => activeReused.has(section) ? receipts.get(section)!
      : { section, contentHash: contextDigest(encoded(payload[section])), messageHash });
  return { message, kind, delivery: typeof bindingHash === "string" ? { version: 1, bindingHash, sections: delivered } : undefined };
}

export function restoreDevelopmentContext(messages: ContextMessages, payload: DevelopmentContextPayload, maxChars: number, prepared?: PreparedDevelopmentContext | undefined): ContextMessages;
export function restoreDevelopmentContext(messages: SessionMessage[], payload: DevelopmentContextPayload, maxChars: number, prepared?: PreparedDevelopmentContext | undefined): SessionMessage[];
export function restoreDevelopmentContext(messages: SessionMessage[], payload: DevelopmentContextPayload, maxChars: number, prepared?: PreparedDevelopmentContext | undefined): (SessionMessage & {timestamp?: number})[] {
  const reused = prepared && objectFields(objectFields(JSON.parse(prepared.message)).contextReuse).sections;
  if (reused === undefined || reused === null) return messages;
  if (!isArray(reused) || reused.some(section => typeof section !== "string")) throw new InputError("研发上下文复用记录格式无效");
  if (!reused.length) return messages;
  const completed = deliveredUserMessages(messages), receipts = new Map(prepared!.delivery!.sections.map((item) => [item.section, item]));
  if (reused.every((section) => typeof section === "string" && completed.has(receipts.get(section)?.messageHash ?? ""))) return messages;
  const full = encoded(initialDevelopmentContext(payload, maxChars, prepared!.kind));
  const target = messages.findLastIndex((message) => message.role === "user" && (typeof message.content === "string"
    ? message.content : message.content?.length === 1 && message.content[0]?.type === "text" ? message.content[0].text : undefined) === prepared!.message);
  // Request-local projection runs after native compaction and before each model request.
  // It preserves tool-call/result ordering and does not manufacture persisted history.
  return target < 0 ? [...messages, { role: "user", content: [{ type: "text", text: full }], timestamp: Date.now() }]
    : messages.map((message, index) => index === target ? { ...message, content: [{ type: "text", text: full }] } : message);
}

export function createContextReadTool(getPayload: () => unknown | Promise<unknown>, batchLimit?: () => number): NeumaTool {
  if (typeof getPayload !== "function") throw new InputError("上下文读取工具需要当前任务上下文入口");
  const reader = createModelContextReader(async () => checkedPayload(await getPayload()), { batchLimit });
  const legacy = reader.parameters.properties!.requests!.items!;
  return { ...reader, name: "read_development_context", label: "读取当前研发资料",
    description: "读取当前研发完整资料，每项最多10000字符；requests可同时读取1至8项、合计24000字符。续读原样使用nextRequest，绑定原文版本。兼容旧section/pointer/offset/limit；不访问文件或网络。",
    parameters: { type: "object", additionalProperties: false,
      properties: { ...legacy.properties, ...reader.parameters.properties }, anyOf: [reader.parameters, legacy] },
    execute: async (id, params, signal) => {
      if (Array.isArray(objectFields(params).requests)) return reader.execute(id, params, signal);
      signal?.throwIfAborted();
      const result = await reader.execute(id, { requests: [params] }, signal);
      const content = result.content[0];
      if (content?.type !== "text") throw new InputError("研发资料读取回执无效");
      const row = objectFields((JSON.parse(content.text) as { results: unknown[] }).results[0]);
      if (row.error) return { content: [{ type: "text", text: JSON.stringify(row) }], details: {} };
      return { content: [{ type: "text", text: JSON.stringify({ ...row, totalChars: row.totalCharacters,
        truncated: row.nextOffset !== null }) }], details: {} };
    } };
}
