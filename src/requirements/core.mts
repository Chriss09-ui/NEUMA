import type { RequirementDraft, RequirementField, RequirementSource, RequirementDialogue, Consultation, EvidenceMessage, ProviderDiagnostic, RequirementReceipt } from "../contracts/requirements.mjs";
import { displayFields, placeholder, readDialogueTurn, type DialogueTurn } from "./dialogue.mjs";
import type { Providers, JevResult, ReaskReview, GeneratedDraft } from "./requirement-provider-port.mjs";
import type { UnknownRecord } from "../contracts/json.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
const member = (values: Set<string>, value: unknown): value is string => typeof value === "string" && values.has(value);
type DraftFieldKey = "name" | "agentType" | "goal" | "scenario" | "inputSource" | "task" | "deliverable" | "successCriteria" | "routingCondition";
interface TurnRequest { message: unknown; change?: boolean; draft?: unknown; lastQuestion?: unknown; userMessages?: unknown; consultation?: Consultation | undefined; evidenceMessages?: EvidenceMessage[] | undefined; dialogue?: RequirementDialogue | undefined }
interface NextDecision { status: string; question: string | null; selectedGap: string; gaps: string[]; ruleGaps: string[]; jevAddedGaps: string[]; selectedBy: string; questionSource: string }
interface TurnResult { draft: RequirementDraft; status: string; question: string | null; summary: string; confirmed: boolean; confirmationQuestion: string | null;
  dialogue?: DialogueTurn | undefined;
  jev: { used: boolean; reason: string; selectedGap: string | null; model: string | null; appliedGap: string };
  diagnostic: { model: UnknownRecord & { rejection?: ProviderDiagnostic }; jev: { policy?: 2; verdict?: string; point?: string; itemId?: string; used: boolean; durationMs: number | null; answers: JevResult["answers"] | null; failure: ProviderDiagnostic | null }; review?: ReaskReview;
    decision: Omit<NextDecision, "status" | "question"> & { skipOptionalBoundary?: boolean; needsConfirmationClarification?: boolean } };
  consultation?: Consultation; confirmationGate?: ReturnType<typeof consultationGate>; confirmation?: RequirementReceipt }
import { answerChecks, answerVerdict, explicitAnswer, guardExternalAction, pointValue, priorInputOption, recoverAcceptedInput, validJevAnswers, withdrawNamedMethods, withholdAnswer } from "./answer-review.mjs";
import { constrainMethodSelection, inputQuestionTopic, methodSelection, recordMethods, recoverPriorSelection } from "./input-methods.mjs";
import { contentHash, emptyTaskSpec, mergeEvidence, mergeTaskSpec, normalizeTaskSpec, substantiveRequirementHash, validateTaskEvidence, validateTaskSpecTransition } from "./task-spec.mjs";
import { currentAnswers, questionsForReview, reconcileAnswers, retainKnownFields, sourceQuestion } from "./answer-state.mjs";
import { isAssessmentContinuation, isAssessmentStatusQuestion } from "./requirement-progress.mjs";
import { evidenceSinceAssessment, consultationGate, evaluateConsultation, issueConfirmation, mergeConsultationIssues, newConsultation, queueQuestionReview, separateSystemUnresolved } from "./consultation.mjs";
import { normalizeVerificationContext } from "../applications/input-framing.mjs";
import { textLength, textWithinLimit, truncateText } from "../runtime/text-length.mjs";
import { assertRequirementDraftSize, REQUIREMENT_HISTORY_MAX_CHARACTERS, REQUIREMENT_HISTORY_MAX_MESSAGES, REQUIREMENT_MESSAGE_MAX_CHARACTERS, REQUIREMENT_NAME_MAX_CHARACTERS } from "./requirement-limits.mjs";

const SOURCES = new Set(["user", "inferred", "default", "unknown"]);
const USAGE_MODES = new Set(["on_demand", "scheduled", "event", "unclear"]);
const ACTION_MODES = new Set(["none", "possible", "requested"]);
const GAP_ORDER = ["goal", "scenario", "source", "task", "deliverable", "boundary",
  "conflict", "external_boundary", "trigger"];
const GAP_SET = new Set([...GAP_ORDER, "none"]);
const LEGACY_CONFIRMATION_QUESTION = "这是你想要的吗？如果没有需要修改的地方，我们就可以进入下一步创建。";
const OLD_CONFIRMATION_QUESTION = "这份需求可以确认吗？请回复“确认”，或直接说需要修改的地方。";
const OLD_CHANGE_QUESTION = "确认本次修改吗？可以回复“确认修改”，或继续调整。";
export const CONFIRMATION_QUESTION = "确认需求并开始制作吗？请回复“确认”，或直接说需要修改的地方。";
export const CHANGE_CONFIRMATION_QUESTION = "确认本次修改并开始制作吗？请回复“确认修改”，或继续调整。";
const CONFIRMATION_CLARIFICATION_QUESTION = "你说的“没有”，是没有需要修改、可以确认吗？请回复“确认”；如果这份需求不对，请说要改哪里。";
const CONFIRMATION_OPTIONS_QUESTION = "请回复“确认”，或直接说要修改哪一部分。";
const REVISION_QUESTION = "我们先找出偏差：1）目标理解错了；2）处理方式不合适；3）结果的形式或深度不合适；4）我还说不清。你只需选一个，我再接着问。";
const BOUNDARY_QUESTION = "这件事做到什么程度才算合格？有没有必须遵守或绝对不能做的事？";
const SOURCE_QUESTION = "你会把什么资料交给助手，打算在对话里粘贴、上传文件、发链接，还是从指定位置读取？";
export function systemReviewPending(gate: ReturnType<typeof consultationGate> | undefined) {
  return Boolean(gate && !gate.allowed && !["needs_input", "critical_requirement_unknown"].includes(gate.reason)
    && !(gate.reason === "handoff_pending" && gate.issue?.owner === "user"));
}

export class InputError extends Error {
  [key: string]: unknown;
  reason?: string;
  developmentIssue?: { path: string; reason: string; [key: string]: unknown };
}
export class ProviderError extends Error {
  [key: string]: unknown;
  diagnostic: ProviderDiagnostic;
  constructor(message: string, diagnostic: ProviderDiagnostic = { stage: "provider", reason: "unknown" }) {
    super(message);
    this.diagnostic = diagnostic;
  }
}

function cleanText(value: unknown, max = 1200) {
  return typeof value === "string" ? truncateText(value.trim(), max) : "";
}

function shortReply(value: string) {
  return value.replace(/[\s，,。.!！?？]/g, "");
}

function isConfirmationPrompt(question: string) {
  return [LEGACY_CONFIRMATION_QUESTION, OLD_CONFIRMATION_QUESTION, OLD_CHANGE_QUESTION, CONFIRMATION_QUESTION, CHANGE_CONFIRMATION_QUESTION,
    CONFIRMATION_CLARIFICATION_QUESTION, CONFIRMATION_OPTIONS_QUESTION].includes(question);
}

export function isRequirementApproval(value: string, change = false) {
  const reply = value.trim().replace(/[。！!.]+$/u, "");
  return reply === "确认" || (change ? reply === "确认修改" || reply === "确认本次修改" : reply === "确认需求");
}

// Route ambiguous replies without treating them as approval.
export function isRequirementConfirmationReply(value: string) {
  return new Set(["确认", "确认需求", "确认修改", "确认本次修改", "是", "是的", "是的就是这样", "对",
    "对的就是这样", "可以", "可以确认",
    "没问题", "没有修改", "没有需要修改", "不需要修改", "就这样",
    "就这样吧", "先这样吧", "按建议", "同意", "好", "好的", "嗯", "确认制作", "确认需求并开始制作", "确认本次修改并开始制作"]).has(shortReply(value));
}

function isRejection(value: string) {
  return new Set(["没有", "不", "不是", "不对", "不是这样", "不能确认",
    "要修改", "都不对", "全部不对", "不太对", "不是我想要的", "不合适"]).has(shortReply(value));
}

function userMessagesForTurn(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > REQUIREMENT_HISTORY_MAX_MESSAGES
      || value.some((item) => !textWithinLimit(item, REQUIREMENT_MESSAGE_MAX_CHARACTERS))
      || value.reduce((total, item) => total + textLength(item), 0) > REQUIREMENT_HISTORY_MAX_CHARACTERS) {
    throw new InputError("当前对话原文格式无效或过长");
  }
  return value.map((item) => item.trim()).filter(Boolean);
}

function declinesExtraBoundary(value: string, lastQuestion: string) {
  return lastQuestion === BOUNDARY_QUESTION && new Set([
    "我不太说得好", "目前我不太说得好", "不太说得好", "暂时说不好",
    "还没想好", "暂时没有额外标准", "没有额外标准",
  ]).has(shortReply(value));
}

function field(value: unknown = "", source: unknown = "unknown"): RequirementField {
  return { value: cleanText(value), source: typeof source === "string" && SOURCES.has(source) ? source as RequirementSource : "unknown" };
}

export function emptyDraft(): RequirementDraft {
  return {
    name: field(),
    agentType: field(),
    goal: field(),
    scenario: field(),
    inputSource: field(),
    task: field(),
    deliverable: field(),
    successCriteria: field(),
    routingCondition: field(),
    constraints: [],
    usage: { mode: "on_demand", detail: "按需调用", source: "default" },
    externalAction: {
      mode: "none", operation: "", target: "", scope: "", trigger: "", source: "default",
    },
    capabilityDependencies: [],
    unresolved: [],
    conflict: null,
  };
}

function normalizeField(value: unknown) {
  const fields = objectFields(value);
  return field(fields.value, fields.source);
}

function normalizeStrings(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).map((item) => cleanText(item, 500)).filter(Boolean);
}

export function normalizeDraft(value: unknown): RequirementDraft {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? objectFields(value) : {};
  const name = objectFields(raw.name), interaction = objectFields(raw.interaction), assistant = objectFields(interaction.assistant);
  if (typeof name.value === "string" && !textWithinLimit(name.value, REQUIREMENT_NAME_MAX_CHARACTERS))
    throw Object.assign(new InputError(`智能体名称不能超过 ${REQUIREMENT_NAME_MAX_CHARACTERS} 字，请提供更短的名称；原名称未被截断或保存`),
      { reason: "requirement_name_too_long", field: "name.value", limitCharacters: REQUIREMENT_NAME_MAX_CHARACTERS });
  const usage = objectFields(raw.usage);
  const action = objectFields(raw.externalAction);
  const usageMode = typeof usage.mode === "string" && USAGE_MODES.has(usage.mode) ? usage.mode as RequirementDraft["usage"]["mode"] : "on_demand";
  const conflict = raw.conflict && typeof raw.conflict === "object"
    ? { left: cleanText(objectFields(raw.conflict).left, 500), right: cleanText(objectFields(raw.conflict).right, 500) }
    : null;
  const draft: RequirementDraft = {
    name: normalizeField(raw.name),
    agentType: normalizeField(raw.agentType),
    goal: normalizeField(raw.goal),
    scenario: normalizeField(raw.scenario),
    inputSource: normalizeField(raw.inputSource),
    task: normalizeField(raw.task),
    deliverable: normalizeField(raw.deliverable),
    successCriteria: normalizeField(raw.successCriteria),
    routingCondition: normalizeField(raw.routingCondition),
    constraints: Array.isArray(raw.constraints)
      ? (raw.constraints as unknown[]).slice(0, 20).map((input) => { const item = objectFields(input); return ({
          text: cleanText(item?.text, 500),
          source: typeof item.source === "string" && SOURCES.has(item.source) ? item.source as RequirementSource : "unknown" as const,
        }); }).filter((item) => item.text)
      : [],
    usage: {
      mode: usageMode,
      detail: cleanText(usage.detail, 500) || (usageMode === "on_demand" ? "按需调用" : ""),
      source: typeof usage.source === "string" && SOURCES.has(usage.source) ? usage.source as RequirementSource : "default",
    },
    externalAction: {
      mode: typeof action.mode === "string" && ACTION_MODES.has(action.mode) ? action.mode as RequirementDraft["externalAction"]["mode"] : "none",
      operation: cleanText(action.operation, 500),
      target: cleanText(action.target, 500),
      scope: cleanText(action.scope, 500),
      trigger: cleanText(action.trigger, 500),
      source: typeof action.source === "string" && SOURCES.has(action.source) ? action.source as RequirementSource : "default",
    },
    ...(raw.interaction && typeof raw.interaction === "object" ? { interaction: {
      defaultEntry: interaction.defaultEntry === "application" ? "application" : "conversation",
      page: interaction.page === true,
      operations: normalizeStrings(interaction.operations),
      inputs: cleanText(interaction.inputs), results: cleanText(interaction.results),
      persistentData: cleanText(interaction.persistentData),
      ...(interaction.assistant && typeof interaction.assistant === "object" ? { assistant: {
        enabled: assistant.enabled === true,
        purpose: cleanText(assistant.purpose, 500),
      } } : {}),
    } } : {}),
    ...(Array.isArray(raw.connections) ? { connections: (raw.connections as unknown[]).slice(0, 40).filter((item) => item && typeof item === "object").map((input) => { const item = objectFields(input); return ({
      purpose: typeof item.purpose === "string" && ["search", "model", "business"].includes(item.purpose) ? item.purpose as "search" | "model" | "business" : "business" as const,
      description: cleanText(item.description, 500), required: item.required === true,
    }); }).filter((item) => item.description) } : {}),
    capabilityDependencies: normalizeStrings(raw.capabilityDependencies),
    unresolved: normalizeStrings(raw.unresolved),
    conflict: conflict?.left && conflict?.right ? conflict : null,
    ...(raw.taskSpec !== undefined ? { taskSpec: normalizeTaskSpec(raw.taskSpec) } : {}),
  };
  try { return assertRequirementDraftSize(draft); }
  catch (caught) { const error = objectFields(caught); throw Object.assign(new InputError(String(error.message)), { reason: error.reason, bytes: error.bytes, limitBytes: error.limitBytes }); }
}

function requireModelDraft(input: unknown): RequirementDraft {
  const value = objectFields(input);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ProviderError("需求模型未返回有效的需求草稿",
      { stage: "llm", reason: "invalid_draft" });
  }
  for (const key of Object.keys(emptyDraft())) {
    if (!(key in value)) throw new ProviderError(`需求模型缺少字段：${key}`,
      { stage: "llm", reason: "invalid_draft", field: key });
  }
  for (const key of ["name", "agentType", "goal", "scenario", "inputSource", "task",
    "deliverable", "successCriteria", "routingCondition"]) {
    if (!value[key] || typeof objectFields(value[key]).value !== "string" || !member(SOURCES, objectFields(value[key]).source)) {
      throw new ProviderError(`需求模型字段格式错误：${key}`,
        { stage: "llm", reason: "invalid_draft", field: key });
    }
  }
  if (!Array.isArray(value.constraints) || !Array.isArray(value.capabilityDependencies)
      || !Array.isArray(value.unresolved) || !member(USAGE_MODES, objectFields(value.usage).mode)
      || !member(ACTION_MODES, objectFields(value.externalAction).mode)) {
    throw new ProviderError("需求模型返回的草稿格式不完整",
      { stage: "llm", reason: "invalid_draft" });
  }
  const assistant = objectFields(objectFields(value.interaction).assistant);
  if (objectFields(value.interaction).assistant !== undefined && (!objectFields(value.interaction).assistant
    || typeof assistant.enabled !== "boolean" || typeof assistant.purpose !== "string")) {
    throw new ProviderError("需求模型返回的页面助手格式无效", { stage: "llm", reason: "invalid_draft", field: "interaction.assistant" });
  }
  try { return normalizeDraft(value); }
  catch (caught) { const error = objectFields(caught); throw new ProviderError(String(error.message), { stage: "llm", reason: typeof error.reason === "string" ? error.reason : "invalid_task_spec",
    ...(error.reason === "requirement_draft_too_large" ? { bytes: error.bytes, limitBytes: error.limitBytes } : {}),
    ...(error.reason === "requirement_name_too_long" ? { field: error.field, limitCharacters: error.limitCharacters } : {}) }); }
}

function hasGroundedFact(item: RequirementField) {
  return Boolean(item.value) && ["user", "inferred"].includes(item.source);
}

export function resolvedRoutingCondition(draft: RequirementDraft) {
  return !draft.routingCondition.value && hasGroundedFact(draft.scenario) && hasGroundedFact(draft.task)
    ? field(`当用户在${draft.scenario.value}需要${draft.task.value}时`, "inferred") : draft.routingCondition;
}

function addGap(gaps: string[], gap: string) {
  if (!gaps.includes(gap)) gaps.push(gap);
}

export function matchedAnswerPoint(value: unknown) {
  return typeof value === "string" && GAP_SET.has(value) ? value : "none";
}

export { validJevAnswers };

export function decideNext(draft: RequirementDraft, modelSuggestion: { proposedGap?: unknown; question?: unknown } = {}, _jevResult: unknown = null,
  { skipOptionalBoundary = false } = {}): NextDecision {
  const gaps: string[] = [];
  if (!hasGroundedFact(draft.goal)) addGap(gaps, "goal");
  if (!hasGroundedFact(draft.scenario)) addGap(gaps, "scenario");
  for (const [key, gap] of [["inputSource", "source"], ["task", "task"],
    ["deliverable", "deliverable"]] as const) {
    if (!draft[key].value || draft[key].source !== "user") addGap(gaps, gap);
  }
  if ((draft.successCriteria.value && draft.successCriteria.source === "inferred")
      || draft.constraints.some((item) => item.source === "inferred")) {
    addGap(gaps, "boundary");
  }
  for (const unresolved of draft.unresolved) {
    addGap(gaps, GAP_SET.has(unresolved) && unresolved !== "none" ? unresolved : "boundary");
  }
  const proposedGap = typeof modelSuggestion.proposedGap === "string" ? modelSuggestion.proposedGap : undefined;
  if (typeof proposedGap === "string" && GAP_SET.has(proposedGap) && proposedGap !== "none"
      && !(skipOptionalBoundary && proposedGap === "boundary")) {
    addGap(gaps, proposedGap);
  }
  if (draft.conflict) addGap(gaps, "conflict");
  if (draft.interaction?.defaultEntry === "application" && !draft.interaction.page
    || draft.interaction?.assistant?.enabled && (!draft.interaction.page || !draft.interaction.assistant.purpose)) {
    addGap(gaps, "boundary");
  }

  const action = draft.externalAction;
  if (action.mode === "possible" || (action.mode === "requested"
      && (action.source !== "user" || !action.operation || !action.target
        || !action.scope || !action.trigger))) {
    addGap(gaps, "external_boundary");
  }
  if (draft.usage.mode === "unclear" || (["scheduled", "event"].includes(draft.usage.mode)
      && (!draft.usage.detail || draft.usage.source !== "user"))) {
    addGap(gaps, "trigger");
  }
  const ruleGaps = GAP_ORDER.filter((gap) => gaps.includes(gap));
  const ordered = [...ruleGaps], jevAddedGaps: string[] = [];
  const priority = ["conflict", "external_boundary"].find(gap => gaps.includes(gap))
    ?? (gaps.includes("goal") && !["task", "scenario"].includes(proposedGap ?? "") ? "goal" : undefined);
  const selectedGap = priority ?? (proposedGap && ordered.includes(proposedGap) ? proposedGap : ordered[0] ?? "none");
  const selectedBy = selectedGap !== "none" && selectedGap === proposedGap ? "model" : "gap_order";
  const suggested = cleanText(modelSuggestion.question, 500);
  const suggestedQuestion = placeholder.test(suggested) && /建议|同意|接受|按这个/u.test(suggested) ? "" : suggested;
  const questionSource = selectedGap === "none" ? "none"
    : modelSuggestion.proposedGap === selectedGap && suggestedQuestion ? "model" : "fallback";
  const question = selectedGap === "none" ? null
    : questionSource === "model" ? suggestedQuestion : questionForGap(selectedGap, draft);
  return { status: selectedGap === "none" ? "ready" : "needs_input", question, selectedGap,
    gaps: ordered, ruleGaps, jevAddedGaps, selectedBy, questionSource };
}

function pendingScale(draft: RequirementDraft) {
  return draft.taskSpec?.items.find(item => item.dimension === "input_scale" && item.critical
    && (item.applicability === "unknown" || item.source.kind === "unknown"));
}

function questionForGap(gap: string, draft: RequirementDraft) {
  switch (gap) {
    case "goal": return "你最希望这个 Agent 先帮你完成哪一件具体的事？";
    case "scenario": return "你通常在什么情况下会用到它？能说说最近一次类似任务吗？";
    case "source": return draft.inputSource.source === "user" && pendingScale(draft)
      ? "为了确认能否按你的要求处理，这批资料通常有多少份或多长？"
      : SOURCE_QUESTION;
    case "task": return "做这件事时，你最容易卡在哪一步？可以只说一个困难；还没想好也可以，我会给你几个选择。";
    case "deliverable": {
      const pending = draft.taskSpec?.items.find(item => item.dimension === "delivery" && item.critical
        && (item.applicability === "unknown" || item.source.kind === "unknown"));
      if (pending?.content && !placeholder.test(pending.content))
        return `关于“${cleanText(pending.content, 160)}”，你希望使用时能做些什么？`;
      if (!pending && draft.deliverable.source === "inferred" && draft.deliverable.value && !placeholder.test(draft.deliverable.value))
        return `我建议交付“${cleanText(draft.deliverable.value, 180)}”。这样合适吗？`;
      return "你希望拿到结果后能直接做什么？也可以先让我举例，看看几种做法的区别。";
    }
    case "boundary": return BOUNDARY_QUESTION;
    case "conflict": return draft.conflict
      ? `“${draft.conflict.left}”和“${draft.conflict.right}”如何取舍？请告诉我哪一项优先。`
      : "这些要求可能互相冲突。请说明哪些要求优先，或改写冲突的部分。";
    case "external_boundary": return "它只需生成草稿，还是要实际发送、修改或删除？如果要执行，目标、范围和触发时机是什么？";
    case "trigger": return "你希望它在什么时间或事件发生时运行？";
    default: return "请补充这项需求的关键细节。";
  }
}

function summaryFor(draft: RequirementDraft, status: string) {
  const fields = displayFields(draft);
  if (status !== "ready") {
    const task = fields.task ?? draft.task.value;
    const known = [draft.goal.value, (fields.task || draft.task.source === "user") && task && !placeholder.test(task)
      && `主要工作：${task}`].filter(Boolean);
    return known.length ? `我目前理解：${known.join("；")}` : "我先确认你最想解决的事。";
  }
  const boundary = [draft.successCriteria.value && `完成标准：${draft.successCriteria.value}`,
    ...draft.constraints.map((item) => item.text),
    draft.externalAction.mode === "none" ? "不执行对外动作"
      : draft.externalAction.mode === "requested"
        ? `对外动作：${[draft.externalAction.operation, draft.externalAction.target,
          draft.externalAction.scope, draft.externalAction.trigger].filter(Boolean).join("、")}`
        : "对外动作范围待明确"].filter(Boolean).join("；");
  const dimensionLabels = { input_scale: "输入与规模", processing: "处理要求", delivery: "交付标准",
    workflow: "工作过程", data_lifecycle: "数据保存与使用", external_conditions: "外部条件" };
  const taskDetails = Object.entries(dimensionLabels).flatMap(([dimension, label]) => {
    const items = (draft.taskSpec?.items ?? []).filter((item) => item.dimension === dimension && (item.applicability === "applies"
      || dimension === "input_scale" && item.applicability === "unknown" && item.content));
    return items.length ? [`${label}：${items.map((item) => item.content).join("；")}`] : [];
  });
  return [
    `Agent 要解决的问题：${draft.goal.value || "待明确"}`,
    `核心使用场景：${draft.scenario.value || "待明确"}`,
    `输入：${draft.inputSource.value || "待明确"}`,
    `核心任务与处理方式：${fields.task ?? (draft.task.value || "待明确")}`,
    `输出：${fields.deliverable ?? (draft.deliverable.value || "待明确")}`,
    ...taskDetails,
    ...(draft.interaction ? [`打开方式：${draft.interaction.defaultEntry === "application" ? "以交互页面为主" : "以对话为主"}`,
      ...(draft.interaction.page ? [`页面 AI 助手：${draft.interaction.assistant?.enabled
        ? draft.interaction.assistant.purpose : "无需浮窗助手"}`] : [])] : []),
    ...(draft.usage.mode !== "on_demand" ? [`触发方式：${draft.usage.detail}`] : []),
    ...(draft.interaction?.persistentData ? [`保存的数据：${draft.interaction.persistentData}`] : []),
    ...(draft.connections ?? []).map(connection => `服务连接（${connection.required ? "必需" : "可选"}）：${connection.description}`),
    `关键规则与边界：${boundary || "暂无额外要求"}`,
    `建议的调用场景：${draft.routingCondition.value || "待根据需求确定"}`,
  ].join("\n");
}

function confirmationOnly(draft: RequirementDraft, confirmed: boolean, question: string | null, reason: string): TurnResult {
  const status = confirmed ? "ready" : "needs_input";
  return {
    draft, status, question, summary: summaryFor(draft, status), confirmed,
    confirmationQuestion: null,
    jev: { used: false, reason: "not_needed", selectedGap: null,
      model: null, appliedGap: confirmed ? "none" : "confirmation" },
    diagnostic: {
      model: { used: false, reason, proposedGap: null, question: null,
        confirmed, durationMs: 0 },
      jev: { used: false, durationMs: null, answers: null, failure: null },
      decision: { gaps: [], ruleGaps: [], jevAddedGaps: [],
        selectedGap: confirmed ? "none" : "confirmation",
        selectedBy: "confirmation", questionSource: confirmed ? "none" : "confirmation" },
    },
  };
}

function recoverProgressBoundary(draft: RequirementDraft, consultation: Consultation | undefined) {
  if (draft.unresolved.length !== 1 || draft.unresolved[0] !== "boundary" || !consultation) return draft;
  const assessment = consultation.assessments.at(-1), clean = { ...draft, unresolved: [] };
  if (!assessment || assessment.verdict !== "blocked" || assessment.systemReviewVersion !== 1
    || assessment.requirementHash !== substantiveRequirementHash(clean)) return draft;
  const later = evidenceSinceAssessment(consultation, assessment);
  if (!later?.length || !later.every(entry => entry.role === "user" && isAssessmentContinuation(entry.content))) return draft;
  const blocker = consultationGate(clean, consultation).issue;
  const reviewed = blocker?.owner === "system" && assessment.issueDecisions?.some(decision =>
    decision.issueId === blocker.id && decision.owner === "system" && decision.status === "open");
  return reviewed && consultation.issues.some(issue => issue.id === blocker.id && issue.current && issue.blocking
    && issue.owner === "system" && issue.status === "open" && issue.requirementHash === assessment.requirementHash
    && issue.resolution?.assessmentId === assessment.id && issue.resolution.owner === "system" && issue.resolution.status === "open") ? clean : draft;
}

function assessmentFollowUp(message: string, previousDraft: RequirementDraft, consultation: Consultation, previous: Consultation | undefined) {
  if (!isAssessmentContinuation(message) || !previousDraft.taskSpec) return null;
  const draft = recoverProgressBoundary(previousDraft, previous), hash = substantiveRequirementHash(draft);
  const assessment = consultation.assessments.at(-1), handoff = consultation.handoff;
  if (assessment ? assessment.requirementHash !== hash || assessment.verdict === "sufficient" && !assessment.failure
    : !handoff || handoff.resolved || handoff.requirementHash !== hash) return null;
  const previousIds = new Set(previous?.evidenceMessages.map(entry => entry.id));
  const added = assessment && evidenceSinceAssessment(consultation, assessment)
    || consultation.evidenceMessages.filter(entry => !previousIds.has(entry.id));
  if (added.some(entry => entry.role === "user" && !isAssessmentContinuation(entry.content))) return null;

  const issues = [...mergeConsultationIssues(consultation.issues, handoff), ...(assessment?.issues ?? [])];
  const userIssue = issues.find(issue => issue.owner === "user" && issue.blocking && issue.status !== "resolved" && issue.current !== false);
  const critical = draft.taskSpec?.items.find(item => item.critical && (item.applicability === "unknown" || item.source.kind === "unknown"));
  const separated = separateSystemUnresolved(draft, consultation);
  const resumeDraft = separated?.draft ?? draft;
  const question = userIssue?.question ?? (critical ? `还需要明确：${critical.content || critical.dimension}` : decideNext(resumeDraft).question);
  if (question) {
    if (!isAssessmentStatusQuestion(message) || added.some(entry => entry.role === "measurement")) return null;
    return { draft: previousDraft, question };
  }
  return { draft: resumeDraft, question: null, notes: separated?.notes };
}

export function normalizeReaskDecision(input: unknown) {
  const value = objectFields(input);
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  if (value.reask === true) {
    const question = cleanText(value.question, 500);
    return question ? { reask: true, question } : null;
  }
  return value.reask === false ? { reask: false, question: null } : null;
}

function applyModelReask(decision: NextDecision, gap: string, question: string | null) {
  const gaps = decision.gaps.includes(gap) ? decision.gaps : [...decision.gaps, gap];
  const ordered = GAP_ORDER.filter((item) => gaps.includes(item));
  const jevAddedGaps = decision.ruleGaps.includes(gap) ? decision.jevAddedGaps : [...decision.jevAddedGaps, gap];
  return { ...decision, status: "needs_input", question, selectedGap: gap, gaps: ordered,
    jevAddedGaps, selectedBy: "reask", questionSource: "model" };
}

export async function processTurn(request: TurnRequest, { generateDraft, judgeJev, decideReask, preflight, getPlatform, research: providerResearch, verifySystemIssues }: Providers,
  { signal, onProgress, enforceConsultation = objectFields(request?.draft).taskSpec !== undefined, platform, requestId, research, verificationContext }: { signal?: AbortSignal | undefined; onProgress?: ((event: UnknownRecord) => void) | undefined; enforceConsultation?: boolean; platform?: unknown; requestId?: string; research?: Providers["research"]; verificationContext?: unknown } = {}): Promise<TurnResult> {
  signal?.throwIfAborted();
  if (!textWithinLimit(request?.message, REQUIREMENT_MESSAGE_MAX_CHARACTERS)) {
    throw new InputError(`本轮输入不能超过 ${REQUIREMENT_MESSAGE_MAX_CHARACTERS} 字`);
  }
  const message = request.message.trim();
  if (!message) throw new InputError("请输入你希望 Agent 做什么，或说明要修改的内容");
  const previousDraft = normalizeDraft(request.draft);
  const controlQuestion = cleanText(request.lastQuestion, 500);
  const offer = request.dialogue?.offer;
  const lastQuestion = offer?.text ?? controlQuestion;
  const userMessages = userMessagesForTurn(request.userMessages);
  const change = request.change ?? [CHANGE_CONFIRMATION_QUESTION, OLD_CHANGE_QUESTION].includes(controlQuestion);
  const confirmationQuestion = change ? CHANGE_CONFIRMATION_QUESTION : CONFIRMATION_QUESTION;
  const awaitingConfirmation = isConfirmationPrompt(controlQuestion);
  // A discussion can leave a real decision open without asking another question.
  // Do not run finish(): it records evidence, invalidates previews and may start an assessment.
  const discuss = (dialogue: DialogueTurn, startedAt?: number, rejection?: ProviderDiagnostic): TurnResult => {
    const draft = normalizeDraft(request.draft);
    const result = confirmationOnly(draft, false, null, "discussion");
    if (request.consultation) result.consultation = structuredClone(request.consultation);
    if (awaitingConfirmation && request.consultation?.displayedReviewHash && consultationGate(draft, request.consultation, platform).allowed) {
      result.status = "ready";
      result.confirmationQuestion = confirmationQuestion;
      result.summary = summaryFor(draft, "ready");
    }
    result.diagnostic.decision = { gaps: [], ruleGaps: [], jevAddedGaps: [], selectedGap: "none", selectedBy: "discussion", questionSource: "none" };
    if (startedAt !== undefined) Object.assign(result.diagnostic.model, { used: true, durationMs: Date.now() - startedAt,
      ...(rejection ? { rejectedChange: rejection.reason, rejection } : {}) });
    result.jev.appliedGap = "none";
    result.dialogue = dialogue;
    return result;
  };
  if (awaitingConfirmation && isRequirementConfirmationReply(message) && /[?？]/u.test(message))
    return discuss({ mode: "discuss", answer: "明确确认后，NEUMA 会保存当前展示的方案并提交制作。这次只是询问，还没有开始制作。你可以继续问，也可以直接说要改哪里。" });
  if (offer?.ambiguous && /^(?:那)?(?:就)?(?:只)?(?:选|用)?(?:第?[一二三四1-4](?:种|个|项|条|个方案)?|前者|后者|按(?:你的)?建议|都要|可以|好的?)[！!。]?$/u.test(message))
    return discuss({ mode: "discuss", answer: "前面讨论过几组选项。你指的是哪一个做法？说一下它的名字就可以。" });
  if (offer?.text.includes("\n") && /^(?:好的?|同意|可以|确定|就这样|按(?:你的)?建议|没问题)[！!。]?$/u.test(message))
    return discuss({ mode: "discuss", answer: "前面有几种做法，你想采用哪一种？可以说编号，也可以说具体名称。" });
  const consultation: Consultation | null = enforceConsultation ? structuredClone(request.consultation ?? newConsultation()) : null;
  if (consultation) {
    const messageId = request.evidenceMessages?.findLast((entry) => entry.role === "user" && entry.content === message)?.id;
    consultation.evidenceMessages = mergeEvidence(consultation.evidenceMessages,
      [...(request.evidenceMessages ?? []), ...(lastQuestion ? [{ ...(offer ? { id: offer.messageId } : {}), role: "assistant", content: lastQuestion }] : []),
        { ...(messageId ? { id: messageId } : {}), role: "user", content: message }]);
  }
  const userId = consultation?.evidenceMessages.findLast(entry => entry.role === "user" && entry.content === message)?.id;
  let pendingReview = new Set<string>();
  const validateEvidence = (draft: RequirementDraft, candidate?: GeneratedDraft) => {
    if (!consultation) return;
    draft.taskSpec ??= emptyTaskSpec();
    try {
      validateTaskEvidence(draft.taskSpec, consultation.evidenceMessages);
      if (candidate) {
        draft.taskSpec = mergeTaskSpec(previousDraft.taskSpec, draft.taskSpec, consultation.evidenceMessages, message, userId, candidate.incremental === true);
        pendingReview = questionsForReview(previousDraft, draft, consultation, candidate.changes);
      }
      validateTaskSpecTransition(previousDraft.taskSpec, draft.taskSpec, consultation.evidenceMessages, message, pendingReview);
    } catch (error) {
      const { message: detail, rejection, itemIds } = objectFields(error);
      throw new ProviderError(String(detail), { stage: "llm", reason: "invalid_evidence", ...(rejection ? { rejection, itemIds } : {}) });
    }
  };
  const finish = async (result: TurnResult): Promise<TurnResult> => {
    if (!consultation) return result;
    validateEvidence(result.draft);
    queueQuestionReview(consultation, previousDraft, result.draft, pendingReview);
    delete consultation.displayedReviewHash;
    const gap = result.diagnostic.decision.selectedGap;
    if (result.dialogue?.mode === "pause") {
      result.consultation = consultation;
      result.status = "needs_input";
      result.summary = summaryFor(result.draft, result.status);
      result.confirmed = false;
      result.question = result.confirmationQuestion = null;
      result.confirmationGate = { allowed: false, reason: "needs_input", message: "按你的要求先暂停，可以继续讨论。" };
      return result;
    }
    if (result.status === "needs_input" && (result.question || result.dialogue?.answer || result.dialogue?.options)
      && (gap !== "none" && GAP_SET.has(gap) || result.diagnostic.decision.selectedBy === "assessment_status")) {
      result.consultation = consultation;
      result.confirmationGate = { allowed: false, reason: "needs_input", message: result.question ?? "仍有待讨论的事项。" };
      result.confirmed = false;
      result.confirmationQuestion = null;
      return result;
    }
    const scale = pendingScale(result.draft);
    if (scale) {
      result.status = "needs_input"; result.confirmed = false; result.confirmationQuestion = null;
      result.question = sourceQuestion(result.draft, consultation, questionForGap("source", result.draft));
      result.summary = summaryFor(result.draft, result.status);
      result.consultation = consultation;
      result.confirmationGate = { allowed: false, reason: "critical_requirement_unknown", requirementId: scale.id, message: result.question };
      return result;
    }
    const actualPlatform = platform ?? await getPlatform?.({ draft: result.draft, message }) ?? {};
    result.consultation = await evaluateConsultation({ draft: result.draft, consultation,
      platform: actualPlatform, requestId, preflight, research: research ?? providerResearch, verifySystemIssues,
      verificationContext: normalizeVerificationContext(verificationContext), retry: result.diagnostic.decision.selectedBy === "system_retry", signal, onProgress });
    signal?.throwIfAborted();
    const gate = consultationGate(result.draft, result.consultation, actualPlatform);
    result.confirmationGate = gate;
    if (!gate.allowed) {
      result.confirmed = false; result.status = "needs_input"; result.confirmationQuestion = null;
      result.question = gate.message;
      result.summary = summaryFor(result.draft, "needs_input");
    } else {
      const reviewHash = contentHash({ draft: result.draft, assessment: gate.assessmentId, platform: gate.platformHash });
      if (result.confirmed && request.consultation?.displayedHash === gate.requirementHash
        && request.consultation.displayedReviewHash === reviewHash) {
        result.confirmation = issueConfirmation(result.draft, result.consultation, {
          platform: actualPlatform, requestId, displayedHash: request.consultation.displayedHash });
      } else if (result.confirmed || !["confirmation", "reask"].includes(result.diagnostic.decision.selectedBy)
        && decideNext(result.draft).status === "ready") {
        // A stale or legacy display must be shown again after verifying the current platform.
        result.confirmed = false; result.status = "ready"; result.question = null;
        result.confirmationQuestion = confirmationQuestion;
        result.summary = summaryFor(result.draft, "ready");
      }
      if (result.status === "ready" && !result.confirmed) {
        result.consultation.displayedHash = gate.requirementHash;
        result.consultation.displayedReviewHash = reviewHash;
      }
    }
    return result;
  };
  if (awaitingConfirmation && !offer && isRejection(message)) {
    if (lastQuestion === LEGACY_CONFIRMATION_QUESTION && shortReply(message) === "没有") {
      return finish(confirmationOnly(previousDraft, false, CONFIRMATION_CLARIFICATION_QUESTION,
        "confirmation_unclear_or_rejected"));
    }
    addGap(previousDraft.unresolved, "goal");
    const result = confirmationOnly(previousDraft, false, REVISION_QUESTION, "requirements_rejected");
    result.summary = "我先暂停这份方案，帮你定位偏差。";
    result.diagnostic.decision.selectedGap = "goal";
    result.diagnostic.decision.gaps = ["goal"];
    result.jev.appliedGap = "goal";
    return finish(result);
  }
  if (awaitingConfirmation && decideNext(previousDraft).status === "ready") {
    if (isRequirementApproval(message, change) && !offer) {
      return finish(confirmationOnly(previousDraft, true, null, "explicit_approval"));
    }
    if (isRequirementConfirmationReply(message) && (!offer || isRequirementApproval(message, change))) {
      const result = confirmationOnly(previousDraft, false, null, "approval_required");
      result.status = "ready"; result.summary = summaryFor(previousDraft, "ready");
      result.confirmationQuestion = confirmationQuestion;
      return finish(result);
    }
  }
  const followUp = consultation && assessmentFollowUp(message, previousDraft, consultation, request.consultation);
  if (followUp && consultation) {
    if (followUp.notes) consultation.notes = followUp.notes;
    const result = confirmationOnly(followUp.draft, false, followUp.question, followUp.question ? "assessment_status" : "resume_system_assessment");
    result.diagnostic.decision.selectedBy = followUp.question ? "assessment_status" : "system_retry";
    result.diagnostic.decision.selectedGap = result.jev.appliedGap = "none";
    result.diagnostic.decision.questionSource = followUp.question ? "assessment" : "none";
    return finish(result);
  }
  // A resumed conversation can predate item-level answers. Rebuild only from
  // the stored turn, before exposing the draft to the next model request.
  const prior = request.consultation && previousDraft.taskSpec && recoverPriorSelection(previousDraft, request.consultation, lastQuestion);
  if (consultation && prior) {
    const recovered = recordMethods(prior, previousDraft);
    reconcileAnswers(previousDraft, previousDraft, consultation, recovered, { proposedGap: "none" }, new Set());
    validateEvidence(previousDraft);
    assertRequirementDraftSize(previousDraft);
  }
  const { selection, mismatch } = methodSelection(previousDraft, consultation, lastQuestion, message, userId);
  if (mismatch) {
    addGap(previousDraft.unresolved, "source");
    const result = confirmationOnly(previousDraft, false, `你说的 ${mismatch} 种提供方式具体是哪几种？`, "choice_count_mismatch");
    result.diagnostic.decision = { selectedGap: "source", gaps: ["source"], ruleGaps: ["source"], jevAddedGaps: [],
      selectedBy: "choice_count_mismatch", questionSource: "fallback" };
    result.jev.appliedGap = "source";
    return finish(result);
  }
  const modelStartedAt = Date.now();
  const acceptedInput = priorInputOption(previousDraft, consultation);
  let modelResult: GeneratedDraft, dialogue: DialogueTurn | null = null, draft: RequirementDraft;
  let changes: ReturnType<typeof currentAnswers>, recoveredMethod: string | undefined;
  let correction: ProviderDiagnostic | undefined, repairedEvidence = false;
  for (;;) {
    try {
      dialogue = null;
      modelResult = await generateDraft!({ message, previousDraft, lastQuestion, userMessages, signal,
        ...(request.dialogue ? { dialogue: request.dialogue } : {}),
        ...(correction ? { correction } : {}),
        ...(enforceConsultation ? { evidenceMessages: consultation?.evidenceMessages, consultation, platform, taskSpecVersion: 1,
          onEvidenceRepair: () => { repairedEvidence = true; } } : {}) });
      signal?.throwIfAborted();
      dialogue = readDialogueTurn(modelResult?.dialogue);
      if (modelResult?.dialogue !== undefined && !dialogue)
        throw new ProviderError("本轮对话内容无效，原草稿已保留。", { stage: "llm", reason: "invalid_dialogue" });
      if (dialogue?.mode === "discuss") {
        if (correction) throw new ProviderError("没有收到修正后的草稿", correction);
        return discuss(dialogue, modelStartedAt);
      }
      draft = requireModelDraft(modelResult?.draft);
      validateEvidence(draft, modelResult);
      if (selection) constrainMethodSelection(selection, draft, previousDraft);
      changes = currentAnswers(modelResult.changes, draft, userId);
      recoveredMethod = recoverAcceptedInput(previousDraft, draft, acceptedInput, modelResult.changes, changes);
      if (acceptedInput && dialogue?.mode === "update" && modelResult.proposedGap === "none" && !dialogue.options
        && !modelResult.question && (!draft.inputSource.value || pendingScale(draft))) {
        throw new ProviderError("已有输入选择需要与草稿核对", { stage: "llm", reason: "invalid_draft",
          rejection: "input_decision_missing", field: "inputSource", itemIds: [acceptedInput.material.id] });
      }
      break;
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof ProviderError) || !["invalid_draft", "invalid_task_spec", "invalid_evidence"].includes(error.diagnostic.reason)) throw error;
      const explanation = dialogue ?? readDialogueTurn(error.dialogue);
      if (!explanation && !correction) throw error;
      if (consultation && !correction && !repairedEvidence && explanation?.mode === "update") {
        correction = error.diagnostic;
        onProgress?.({ type: "status", phase: "checking", label: "正在重新核对草稿…" });
        continue;
      }
      const answer = /[?？]/u.test(message) && explanation?.mode === "update" ? explanation.answer : "";
      return discuss({ mode: "discuss", answer: [answer, "我没能核实这次整理的内容，修改未生效。原草稿已保留。"].filter(Boolean).join("\n\n") },
        modelStartedAt, { ...error.diagnostic, attempts: correction || repairedEvidence ? 2 : 1 });
    }
  }
  const modelMs = Date.now() - modelStartedAt;
  withdrawNamedMethods(draft, consultation?.answers, changes, message, userId);
  retainKnownFields(previousDraft, draft, consultation, message);
  if (draft.constraints.length > 20) throw new ProviderError("合并后约束超过 20 项，已保留原草稿", { stage: "llm", reason: "invalid_draft" });
  draft.routingCondition = resolvedRoutingCondition(draft);
  guardExternalAction(draft, previousDraft, message);
  const skipOptionalBoundary = declinesExtraBoundary(message, lastQuestion);
  const answeredPoint = matchedAnswerPoint(modelResult?.answeredPoint);
  const alternative = cleanText(modelResult.alternative, 200);
  const suggestedDelivery = previousDraft.deliverable.value && lastQuestion === questionForGap("deliverable", previousDraft)
    && lastQuestion.includes(previousDraft.deliverable.value) ? previousDraft.deliverable.value : undefined;
  const methods = !alternative && selection ? selection.methods : [];
  const proposedQuestion = cleanText(modelResult.question, 500);
  const duplicate = answeredPoint !== "none" && modelResult.proposedGap === answeredPoint
    && lastQuestion && proposedQuestion === lastQuestion && !alternative
    && explicitAnswer(message, lastQuestion, pointValue(draft, answeredPoint), answeredPoint === "deliverable" ? suggestedDelivery : undefined);
  const checks = answerChecks({ draft, previous: previousDraft, message, lastQuestion, offerId: offer?.messageId,
    answeredPoint, alternative, evidence: consultation?.evidenceMessages ?? [], suggestedDelivery, methods, changes, userId, recoveredMethod });
  const check = !skipOptionalBoundary && !isAssessmentContinuation(message)
    ? checks.find(item => !item.direct && item.answeredPoint !== "external_boundary" && item.item?.critical !== false) : undefined;

  let jevResult: JevResult | null = null;
  let jevFailure: ProviderDiagnostic | null = null;
  let jevMs: number | null = null;
  let review: ReaskReview = { used: false, reask: false, question: null, failure: null };
  const jev: Omit<TurnResult["jev"], "appliedGap"> = { used: false,
    reason: !judgeJev ? "not_configured" : answeredPoint === "none" ? "no_matched_point" : "not_needed",
    selectedGap: null, model: null };
  if (judgeJev && check) {
    onProgress?.({ type: "status", phase: "checking", label: "正在核对需求…" });
    const jevStartedAt = Date.now();
    const { item, direct, ...target } = check;
    try {
      const result = await judgeJev({ ...target, signal });
      signal?.throwIfAborted();
      if (!validJevAnswers(result, Boolean(check.suggestion))) throw new ProviderError("JEV 返回的判断格式无效",
        { stage: "jev", reason: "invalid_response" });
      jevResult = result;
      jev.used = true; jev.reason = answerVerdict(result); jev.model = cleanText(result.model, 80) || null;
    } catch (error) {
      signal?.throwIfAborted();
      jev.reason = "unavailable";
      jevFailure = error instanceof ProviderError ? error.diagnostic : { stage: "jev", reason: "unknown" };
    }
    jevMs = Date.now() - jevStartedAt;
    if (jevResult && ["missing", "partial", "conditional", "unclear"].includes(jev.reason)) {
      if (!decideReask) jev.reason = "review_unavailable";
      else {
        try {
          const constraints = draft.constraints.flatMap(entry => entry.source === "user" && entry.text ? [entry.text] : []);
          const raw = await decideReask({ ...target, constraints, signal });
          signal?.throwIfAborted();
          const followUp = normalizeReaskDecision(raw);
          if (!followUp) throw new ProviderError("草稿整理未返回是否再问的判断", { stage: "llm", reason: "invalid_reask" });
          review = { used: true, ...followUp, failure: null };
          jev.reason = followUp.reask ? "reask" : "waived";
          jev.selectedGap = followUp.reask ? check.answeredPoint : null;
        } catch (error) {
          signal?.throwIfAborted();
          jev.reason = "review_unavailable";
          review.failure = error instanceof ProviderError ? error.diagnostic : { stage: "llm", reason: "unknown" };
        }
      }
    }
  }
  signal?.throwIfAborted();
  const protectedGaps = new Set<string>();
  const newReviewGap = review.reask && check && !draft.unresolved.includes(check.answeredPoint) && modelResult.proposedGap !== check.answeredPoint;
  for (const pending of checks) {
    const outcome = pending === check && jevResult ? answerVerdict(jevResult) : pending.direct;
    if (outcome === "accepted" || outcome === "sufficient") continue;
    if (!pending.item && !pending.direct && (!jevResult || pending !== check || review.used && !review.reask)
      && !pointValue(previousDraft, pending.answeredPoint)) continue;
    if (pending.item) changes.delete(pending.item.id);
    withholdAnswer(draft, previousDraft, pending);
    if (pending.item?.critical !== false && outcome !== "rejected" && !(pending === check && review.used && !review.reask)) {
      protectedGaps.add(pending.answeredPoint);
      addGap(draft.unresolved, pending.answeredPoint);
    }
  }
  if (checks.length) guardExternalAction(draft, previousDraft, message);
  if (selection && !alternative && !protectedGaps.has("source")) recordMethods(selection, draft, changes);
  else if (prior && !protectedGaps.has("source")) recordMethods(prior, draft, changes);
  const proposedGap = modelResult.proposedGap;
  const proposedTopic = proposedGap === "source"
    ? inputQuestionTopic(proposedQuestion, pointValue(draft, "source")) ?? (modelResult.proposedTopic || (!proposedQuestion ? "method" : undefined))
    : modelResult.proposedTopic;
  const settled = reconcileAnswers(draft, previousDraft, consultation, changes, {
    proposedGap, proposedTopic, answeredPoint, proposedItemId: modelResult.proposedItemId,
  }, protectedGaps);
  const suggestion = settled || duplicate ? {} : modelResult;
  assertRequirementDraftSize(draft);
  const guarded = decideNext(draft, suggestion, null, { skipOptionalBoundary });
  const decision = review.reask && check && !["conflict", "external_boundary"].includes(guarded.selectedGap)
    ? applyModelReask(guarded, check.answeredPoint, review.question) : guarded;
  if (newReviewGap && decision.selectedBy === "reask") {
    decision.ruleGaps = decision.ruleGaps.filter(gap => gap !== decision.selectedGap);
    addGap(decision.jevAddedGaps, decision.selectedGap);
  }
  const draftChanged = JSON.stringify(draft) !== JSON.stringify(previousDraft);
  const needsConfirmationClarification = decision.status === "ready" && awaitingConfirmation && !draftChanged;
  const status = needsConfirmationClarification ? "needs_input" : decision.status;
  const requiredQuestion = ["conflict", "external_boundary"].includes(decision.selectedGap) || decision.selectedBy === "reask";
  if (dialogue?.options) {
    if (requiredQuestion || settled || duplicate || dialogue.mode === "update" && (status === "ready" || needsConfirmationClarification))
      delete dialogue.options;
    else if (consultation && draft.taskSpec && typeof modelResult.proposedItemId === "string" && modelResult.proposedItemId)
      dialogue.itemId = modelResult.proposedItemId;
  }
  // A missing decision can remain open without attaching the generic fallback to an answer.
  const deferQuestion = (dialogue?.answer || dialogue?.options) && !requiredQuestion && !needsConfirmationClarification
    && (decision.questionSource === "fallback" || decision.question === controlQuestion);
  const question = deferQuestion ? null : needsConfirmationClarification ? CONFIRMATION_OPTIONS_QUESTION
    : methods.length && decision.question === SOURCE_QUESTION && !pointValue(draft, "source")
      ? "你会通过这些方式提供什么内容的资料？"
      : decision.selectedGap === "source" && decision.questionSource === "fallback" && decision.question
        ? sourceQuestion(draft, consultation, decision.question, lastQuestion) : decision.question;
  return finish({
    draft,
    ...(dialogue ? { dialogue } : {}),
    status,
    question,
    summary: summaryFor(draft, status),
    confirmed: false,
    confirmationQuestion: status === "ready" ? confirmationQuestion : null,
    jev: { ...jev, appliedGap: decision.selectedGap },
    diagnostic: {
      model: { proposedGap: cleanText(modelResult?.proposedGap, 80) || null,
        question: cleanText(modelResult?.question, 500) || null,
        answeredPoint, resolvedItems: [...changes.keys()], confirmed: modelResult?.confirmed === true, durationMs: modelMs },
      jev: { policy: 2, used: jev.used, durationMs: jevMs,
        ...(check ? { point: check.answeredPoint, ...(check.item ? { itemId: check.item.id } : {}) } : {}),
        ...(jevResult ? { verdict: answerVerdict(jevResult) } : {}),
        answers: jevResult?.answers ?? null, failure: jevFailure },
      review,
      decision: { gaps: decision.gaps, ruleGaps: decision.ruleGaps,
        jevAddedGaps: decision.jevAddedGaps, selectedGap: decision.selectedGap,
        selectedBy: decision.selectedBy, questionSource: deferQuestion ? "none" : decision.questionSource,
        skipOptionalBoundary, needsConfirmationClarification },
    },
  });
}
