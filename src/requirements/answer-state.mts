import type { Consultation, RequirementAnswer, RequirementDraft } from "../contracts/requirements.mjs";
import type { TaskSpecV1 } from "../contracts/versions.mjs";
import type { GeneratedDraft } from "./requirement-provider-port.mjs";
import { isRecord } from "../runtime/type-boundary.mjs";
import { textWithinLimit } from "../runtime/text-length.mjs";
import { TASK_SPEC_LIMITS } from "./requirement-limits.mjs";
import { inputMethodFor, inputQuestionTopic } from "./input-methods.mjs";

type Topic = RequirementAnswer["topic"];
type Item = TaskSpecV1["items"][number];
export const points = { input_scale: "source", processing: "task", workflow: "task", delivery: "deliverable",
  data_lifecycle: "boundary", external_conditions: "external_boundary" };
const topics: Record<Topic, string> = {
  material: "source", method: "source", quantity: "source", size: "source", restriction: "source",
  task: "task", deliverable: "deliverable", boundary: "boundary",
};
const statuses: RequirementAnswer["status"][] = ["stated", "accepted", "rejected", "conditional", "unclear", "deferred", "conflict"];
const isTopic = (topic: unknown): topic is Topic => typeof topic === "string" && Object.hasOwn(topics, topic);
export function isAnswerList(value: unknown): value is RequirementAnswer[] {
  if (!Array.isArray(value) || value.length > TASK_SPEC_LIMITS.items) return false;
  const ids = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.itemId !== "string" || !/^[\w.:-]{1,120}$/u.test(entry.itemId) || ids.has(entry.itemId)
      || !isTopic(entry.topic) || !statuses.some(status => status === entry.status)) return false;
    ids.add(entry.itemId);
  }
  return true;
}

function consistent(answer: RequirementAnswer, item: Item) {
  if (points[item.dimension] !== topics[answer.topic]) return false;
  switch (answer.status) {
    case "accepted": return item.applicability === "applies" && item.source.kind === "accepted";
    case "stated": case "conditional": return item.applicability === "applies" && item.source.kind === "user";
    case "rejected": return item.applicability === "not_applicable" && item.source.kind === "user";
    case "deferred": return !item.critical && item.applicability === "unknown";
    case "unclear": case "conflict": return item.critical && item.applicability === "unknown";
  }
}

// A model decision can only describe an existing, evidence-checked item.
// It never creates a permission or replaces the task specification.
export function currentAnswers(raw: unknown, draft: RequirementDraft, userId: string | undefined) {
  const answers = new Map<string, RequirementAnswer>();
  if (!isAnswerList(raw)) return answers;
  for (const { itemId, topic, status } of raw) {
    const item = draft.taskSpec?.items.find(entry => entry.id === itemId);
    const answer = { itemId, topic, status };
    if (!item || !consistent(answer, item)) continue;
    if (item.applicability !== "unknown" && !item.source.evidence.some(ref => ref.messageId === userId)) continue;
    answers.set(itemId, answer);
  }
  return answers;
}

export function questionsForReview(previous: RequirementDraft, draft: RequirementDraft, consultation: Consultation, changes: unknown) {
  const ids = new Set<string>();
  if (!isAnswerList(changes)) return ids;
  for (const item of previous.taskSpec?.items ?? []) {
    const proposed = changes.find(answer => answer.itemId === item.id);
    if (!item.critical || item.applicability !== "unknown" || item.source.kind !== "unknown"
      || proposed?.status !== "deferred") continue;
    const replacement = draft.taskSpec?.items.find(entry => entry.id === item.id);
    if (!replacement || replacement.dimension !== item.dimension || replacement.source.kind !== "unknown"
      || !replacement.source.reason || !consistent(proposed, replacement)) continue;
    const prior = consultation.answers?.find(answer => answer.itemId === item.id);
    if (prior && (prior.status !== "unclear" || prior.topic !== proposed.topic)) continue;
    if (!["quantity", "size", "task", "deliverable"].includes(proposed.topic)) continue;
    ids.add(item.id);
  }
  return ids;
}

const fields = { goal: "goal", scenario: "scenario", inputSource: "source", task: "task", deliverable: "deliverable",
  successCriteria: "boundary" } as const;
export function retainKnownFields(previous: RequirementDraft, draft: RequirementDraft, consultation: Consultation | null, message: string) {
  const revised = previous.taskSpec?.items.filter(old => {
    const item = draft.taskSpec?.items.find(entry => entry.id === old.id);
    return item ? item.applicability !== old.applicability || item.content !== old.content
      : draft.taskSpec?.retired?.some(entry => entry.id === old.id);
  }) ?? [];
  for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
    const prior = previous[key];
    if (prior.source !== "user" || !prior.value) continue;
    if (revised.some(item => item.content && prior.value.includes(item.content)
      || consultation?.answers?.some(answer => answer.itemId === item.id && topics[answer.topic] === fields[key]))) continue;
    const lost = consultation?.answers?.some(answer => answer.topic !== "method" && topics[answer.topic] === fields[key] && previous.taskSpec?.items.some(item =>
      item.id === answer.itemId && item.applicability === "applies" && prior.value.includes(item.content) && !draft[key].value.includes(item.content)));
    if (lost || draft[key].source !== "user" || !draft[key].value) draft[key] = { ...prior };
  }
  if (previous.taskSpec || !draft.constraints.length) {
    for (const rule of previous.constraints) {
      if (rule.source !== "user" || !rule.text || revised.some(item => item.content === rule.text)) continue;
      // Legacy standalone offline constraints may have no task item to retire.
      if (/^(?:不|禁止|不得)联网[。！]?$/u.test(rule.text) && !previous.taskSpec?.items.some(item => item.content === rule.text)
        && /^(?:请)?(?:改为|改成)允许联网[^?？不禁但，,]*[。！]?$/u.test(message)) continue;
      const existing = draft.constraints.find(entry => entry.text === rule.text);
      if (existing) existing.source = "user";
      else draft.constraints.push(rule);
    }
  }
}

// A question about the number of inputs remains valid after the delivery method is settled.
export function reconcileAnswers(draft: RequirementDraft, previous: RequirementDraft, consultation: Consultation | null,
  current: Map<string, RequirementAnswer>, proposal: Pick<GeneratedDraft, "proposedGap" | "proposedTopic" | "answeredPoint" | "proposedItemId">,
  protectedGaps: Set<string>) {
  if (!consultation || !draft.taskSpec) return false;
  const { proposedGap, proposedTopic, answeredPoint } = proposal;
  const answers: RequirementAnswer[] = [];
  for (const item of draft.taskSpec.items) {
    const before = previous.taskSpec?.items.find(old => old.id === item.id);
    const unchanged = before && before.content === item.content && before.dimension === item.dimension
      && before.applicability === item.applicability && before.source.kind === item.source.kind;
    const answer = current.get(item.id) ?? (unchanged ? consultation.answers?.find(old => old.itemId === item.id) : undefined);
    if (answer && consistent(answer, item)) answers.push(answer);
  }
  if (answers.length || consultation.answers) consultation.answers = answers;
  // A delivery method alone cannot identify the material. Keep a new quantity
  // or other detail in the synopsis when adding back omitted confirmed methods.
  const input = draft.inputSource;
  // An incremental reply can replace just the input synopsis and inherit the
  // old source gap. Compare before restoring methods so a repair is not a reply.
  const updatedSource = answeredPoint === "source" && previous.unresolved.includes("source")
    && input.source === "user" && input.value !== previous.inputSource.value;
  let restoredMethods = false;
  if (input.source === "user" && input.value) {
    for (const answer of answers) {
      if (answer.topic !== "method" || answer.status !== "rejected") continue;
      const item = draft.taskSpec.items.find(entry => entry.id === answer.itemId)!;
      // The model may echo the old generated list after a single option was withdrawn.
      const content = previous.taskSpec?.items.find(entry => entry.id === item.id)?.content ?? item.content;
      input.value = input.value.replace(/，提供方式包括([^，。；\n]+)/gu, (_match, list: string) => {
        const kept = list.split("、").filter(value => value !== content);
        return kept.length ? "，提供方式包括" + kept.join("、") : "";
      });
    }
    const methods = answers.filter(answer => answer.topic === "method" && (answer.status === "accepted" || answer.status === "stated"));
    const missing = draft.taskSpec.items.filter(item => methods.some(answer => answer.itemId === item.id)
      && !input.value.includes(inputMethodFor(item.content, input.value)?.word ?? item.content)).map(item => item.content);
    if (missing.length) {
      const value = input.value + "，提供方式包括" + missing.join("、");
      if (textWithinLimit(value, 1200)) {
        input.value = value;
        restoredMethods = true;
      }
    }
  }
  const pending = draft.taskSpec.items.filter(item => item.critical && (item.applicability === "unknown" || item.source.kind === "unknown"));
  const settled = (answer: RequirementAnswer) => answer.status !== "unclear" && answer.status !== "conflict";
  const resolved = new Set(answers.filter(settled).map(answer => answer.topic));
  for (const answer of answers) if (!settled(answer)) resolved.delete(answer.topic);
  const knownMethods = resolved.has("method") && input.source === "user" && input.value
    && answers.some(answer => answer.topic === "method" && ["accepted", "stated", "conditional"].includes(answer.status));
  if (!knownMethods) resolved.delete("method");
  // A decision about one output (e.g. what the graph shows) cannot settle another (how to interact with it).
  // A bad target discards the suggested wording, never the unresolved decision itself.
  const target = proposal.proposedItemId;
  const specific = target !== undefined && target !== "" && target !== null;
  const openTarget = pending.some(item => item.id === target && points[item.dimension] === proposedGap)
    || consultation.issues.some(issue => issue.id === target && issue.current && issue.blocking
      && issue.owner === "user" && issue.status !== "resolved");
  const pendingPeer = proposedGap !== "source" && pending.some(item => points[item.dimension] === proposedGap);
  const skipQuestion = !openTarget && !pendingPeer && isTopic(proposedTopic) && topics[proposedTopic] === proposedGap
    && resolved.has(proposedTopic) && !protectedGaps.has(proposedGap);
  draft.unresolved = draft.unresolved.filter(gap => {
    if (protectedGaps.has(gap) || gap === proposedGap && !skipQuestion) return true;
    if (pending.some(item => points[item.dimension] === gap)) return true;
    if (gap === "source" && knownMethods && (updatedSource || restoredMethods) && proposedGap === "none") return false;
    return !(skipQuestion && gap === proposedGap || answers.some(answer => current.has(answer.itemId)
      && resolved.has(answer.topic) && topics[answer.topic] === gap));
  });
  return specific ? !openTarget : skipQuestion;
}

const sourceQuestions: Partial<Record<Topic, string>> = {
  material: "你会通过这些方式提供什么内容的资料？",
  method: "你打算通过什么方式把资料交给助手？",
  quantity: "通常每次要处理多少份资料？",
  size: "每份资料的篇幅或文件大小通常是多少？",
  restriction: "处理这些资料时，需要遵守什么特殊限制？",
};

export function sourceQuestion(draft: RequirementDraft, consultation: Consultation | null, fallback: string, lastQuestion = "") {
  const answers = consultation?.answers;
  if (!answers?.length) return fallback;
  const pending = answers.find(answer => topics[answer.topic] === "source" && answer.status === "unclear");
  if (pending) return sourceQuestions[pending.topic] ?? fallback;
  if (answers.some(answer => answer.topic === "method" && ["accepted", "stated", "conditional"].includes(answer.status))) {
    if (draft.inputSource.source !== "user") return sourceQuestions.material ?? fallback;
    const topic = inputQuestionTopic(lastQuestion, draft.inputSource.value);
    if (topic && topic !== "method") return sourceQuestions[topic] ?? fallback;
  }
  return fallback;
}
