import type { Consultation, EvidenceMessage, RequirementAnswer, RequirementDraft } from "../contracts/requirements.mjs";
import type { TaskSpecV1 } from "../contracts/versions.mjs";
import type { Adoption, JudgeInput, JevResult } from "./requirement-provider-port.mjs";
import { isRecord } from "../runtime/type-boundary.mjs";
import { isAnswerList, points } from "./answer-state.mjs";
import { inputMethodFor, type InputMethod } from "./input-methods.mjs";
import { keepsRequirements } from "./task-spec.mjs";

const choices: Adoption[] = ["accepted", "rejected", "conditional", "unclear"];
const probability = (p: unknown): p is number => typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1;

export function validJevAnswers(result: unknown, adoption = false): result is JevResult {
  if (!isRecord(result) || !isRecord(result.answers) || Object.keys(result.answers).length !== 1) return false;
  const answer = result.answers[adoption ? "suggestion_adoption" : "point_sufficiency"];
  if (!isRecord(answer) || !isRecord(answer.probabilities)) return false;
  const p = answer.probabilities, levels = adoption ? choices : ["0", "1", "2"];
  if (Object.keys(p).length !== levels.length || !levels.every(key => probability(p[key]))
    || Math.abs(levels.reduce((sum, key) => sum + Number(p[key]), 0) - 1) > .02) return false;
  if (adoption) return answer.type === "choice" && (answer.confidence === undefined || probability(answer.confidence))
    && choices.some(choice => choice === answer.choice && choices.every(other => Number(p[choice]) >= Number(p[other])));
  return answer.type === "score" && probability(answer.confidence)
    && typeof answer.score === "number" && answer.score >= 0 && answer.score <= 2
    && Math.abs(answer.score - Number(p["1"]) - 2 * Number(p["2"])) <= .06;
}

// Use the reported mass, including rounding error, without rounding the weighted score.
export function answerVerdict({ answers }: JevResult) {
  if ("suggestion_adoption" in answers) {
    const { choice, probabilities: p } = answers.suggestion_adoption;
    return p[choice] > choices.reduce((sum, other) => sum + (other === choice ? 0 : p[other]), 0) ? choice : "unclear";
  }
  const p = answers.point_sufficiency.probabilities;
  if (p[2] > p[0] + p[1]) return "sufficient";
  if (p[0] > p[1] + p[2]) return "missing";
  return p[1] > p[0] + p[2] ? "partial" : "unclear";
}

type Item = TaskSpecV1["items"][number];
const fieldKeys = { source: "inputSource", goal: "goal", scenario: "scenario", task: "task",
  deliverable: "deliverable", boundary: "successCriteria" } as const;
const compact = (value: string) => value.replace(/[\s，,。！!]/gu, "");
const qualified = /不过|除了|除外|前提|仅|先别|暂不|不要|不需要|不生成|不做|以后再|看情况|都行|随便|差不多|看着办|不确定|可能|也许|应该吧|[?？]|但|如果|只/u;
const refuses = /^(?:不|否|不要|不用|拒绝|不接受|不需要|都不要|不同意|算了|先不做|先别|以后再说)[。！!\s]*$/u;
const agrees = /^(?:可以|同意|好|好的|是|是的|确定|就这样|都要|全部接受|没问题|按(?:这个|你的)?建议(?:来|就行)?)$/u;
const multiple = /还是|或者|[12一二][.)）、]|并且|同时|另外|以及|再加|[、；;]/u;

function selectedOption(message: string, lastQuestion: string) {
  const choice = /^(?:那)?(?:只)?(?:选|用|就选|就用|就)?(?:第?([一二三四五六七八九1-9])(?:个|项|种|条|个方案)?|(前者|后者))$/u.exec(compact(message));
  if (!choice || !lastQuestion) return;
  const index = choice[1] ? Number(choice[1]) || "一二三四五六七八九".indexOf(choice[1]) + 1 : choice[2] === "前者" ? 1 : 2;
  const markers = [...lastQuestion.matchAll(/[（(]?([1-9一二三四五六七八九])[.)）、]/gu)];
  const numbered = markers.length >= 2 && markers.every((match, i) => match[1] === String(i + 1) || match[1] === "一二三四五六七八九"[i]);
  const options = (numbered ? markers.map((marker, i) => lastQuestion.slice(marker.index + marker[0].length, markers[i + 1]?.index))
    : lastQuestion.split(/还是|或者/u)).map(text => text.trim().replace(/[，,。；;！!？?]$/u, ""));
  if (!numbered && options.length !== 2 || !options[index - 1]) return;
  // A verified quote can span the whole question. Locate the item inside the
  // options, leaving text shared by multiple options unresolved.
  return (candidate: string) => {
    const exact = options.includes(candidate);
    const matches = options.filter(option => candidate && (exact ? option === candidate : option.includes(candidate)));
    if (matches.length === 1) return matches[0] === options[index - 1] ? "selected" : "other";
  };
}

function rejectsItem(message: string, candidate: string) {
  if (refuses.test(message)) return true;
  return Boolean(candidate && message.split(/[，,。！!；;\n]/u).some(part => {
    const clause = part.trim();
    const stripped = clause.replace(/^(?:我|请)?(?:也|先|暂时)?(?:不需要|不要|不用|不想要|不接受|不同意|拒绝|别|不)/u, "");
    return stripped !== clause && stripped.trim() === candidate;
  }));
}

// A short refusal alone refers to the latest question. Only a named, previously
// accepted method can be withdrawn when the model updated just the synopsis.
export function withdrawNamedMethods(draft: RequirementDraft, answers: RequirementAnswer[] | undefined,
  changes: Map<string, RequirementAnswer>, message: string, userId: string | undefined) {
  if (!userId || !answers?.length || !draft.taskSpec || refuses.test(message) || /[?？]|如果|除非/u.test(message)) return;
  for (const answer of answers) {
    if (answer.topic !== "method" || answer.status !== "accepted" || changes.has(answer.itemId)) continue;
    const item = draft.taskSpec.items.find(entry => entry.id === answer.itemId);
    if (!item || item.source.kind !== "accepted" || item.dimension !== "input_scale") continue;
    const method = inputMethodFor(item.content, draft.inputSource.value);
    const revision = message.replace(/^以后/u, "").replace(/了[。！!]?$/u, "");
    if (!rejectsItem(message, item.content) && !(method && rejectsItem(revision, method.label))) continue;
    item.applicability = "not_applicable";
    item.source = { kind: "user", evidence: [{ messageId: userId, quote: message }] };
    changes.set(item.id, { ...answer, status: "rejected" });
  }
}

function explicitlyIncludes(message: string, candidate: string) {
  if (!candidate || /[?？]|前提|如果|只有|除非|以后再|看情况/u.test(message)) return false;
  return message.split(/[，,。！!；;\n]/u).some(part => {
    const clause = part.trim();
    return clause === candidate || clause.replace(/^(?:我|请)?(?:只要|只做|想要|需要|要|保留|仅保留|就要|选|接受)/u, "").trim() === candidate
      || clause === candidate + "要" || clause === candidate + "保留";
  });
}

function agreesToSuggestion(message: string, lastQuestion: string, candidate: string, recommendation?: string) {
  return !!lastQuestion && agrees.test(compact(message)) && (candidate === recommendation || !multiple.test(lastQuestion));
}

export function explicitAnswer(message: string, lastQuestion: string, candidate: string, recommendation?: string) {
  return refuses.test(message) || explicitlyIncludes(message, candidate)
    || selectedOption(message, lastQuestion)?.(candidate) === "selected"
    || agreesToSuggestion(message, lastQuestion, candidate, recommendation);
}

// Short assent to a business suggestion cannot grant a new external action.
// Match the complete clause, since a quoted verb can omit the user's negation.
export function guardExternalAction(draft: RequirementDraft, previous: RequirementDraft, message: string) {
  const action = draft.externalAction;
  if (action.mode !== "requested" || !action.operation) return;
  const verbs = [/发送|发给|发出|代发|转发|群发|外发/gu, /删除|删掉|清空|清除/gu, /写入|修改|更新|覆盖/gu];
  const verb = verbs.find(pattern => action.operation.search(pattern) >= 0);
  const clauses = message.split(/[，,。；;！!\n]/u);
  const related = clauses.flatMap(clause => {
    const indexes = verb ? Array.from(clause.matchAll(verb), match => match.index) : [clause.indexOf(action.operation)].filter(i => i >= 0);
    return indexes.map((index, i) => ({ before: clause.slice(indexes[i - 1] ?? 0, index).trim(), actionText: clause.slice(index, indexes[i + 1]) }));
  });
  const denied = /不要|不许|不允许|禁止|严禁|请勿|不必|不用|不需要|不得|不能|不可以|不再|不想|不希望|不接受|不同意/u;
  const negative = related.filter(({ before, actionText }) => denied.test(before)
    || /(?:勿|别再?|不)(?:自动|直接|实际|代为|帮我|替我|向\S{1,12})?$/u.test(before)
    || /(?:由我|我自己|我来)(?:来|手动|亲自)?$/u.test(before) || actionText.includes("自己来"));
  if (negative.length && (negative.length !== related.length || /[?？]/u.test(message))) {
    draft.externalAction = { ...previous.externalAction, mode: "possible", source: "unknown" };
    return;
  }
  if (negative.length) {
    draft.externalAction = { mode: "none", operation: "", target: "", scope: "", trigger: "", source: "user" };
    return;
  }
  const prior = previous.externalAction;
  const changed = prior.mode !== "requested" || (["operation", "target", "scope", "trigger"] as const).some(key => prior[key] !== action[key]);
  if (!changed) return;
  const draftWords = /草稿|草案|拟稿|模板|示例|样例/u;
  const explicit = !/[?？]/u.test(message) && related.some(({ before, actionText }) => {
    const object = before.match(draftWords);
    if (draftWords.test(actionText)) return /确认(?:之)?后(?:再)?$/u.test(before) && !/的(?:邮件)?(?:草稿|草案)/u.test(actionText);
    return !object || before.endsWith(object[0]) && /把|将/u.test(before.slice(0, object.index));
  });
  const completing = prior.mode === "requested" && prior.operation === action.operation && prior.source === "user"
    && (["target", "scope", "trigger"] as const).every(key => prior[key] === action[key] || !!action[key] && message.includes(action[key]));
  if (!explicit && !completing) draft.externalAction = { ...prior, mode: "possible", source: "unknown" };
}

export function pointValue(draft: RequirementDraft, point: string): string {
  if (!Object.hasOwn(fieldKeys, point)) return "";
  const field = draft[fieldKeys[point as keyof typeof fieldKeys]];
  return field.source === "user" ? field.value : "";
}

export interface AnswerCheck extends JudgeInput { item?: Item; direct?: "rejected" | "unclear" }

// Old conversations may have retained the material but not the method from a single accepted option.
// Restore only that whole option (including exclusions), never a new interpretation of a short reply.
export function priorInputOption(previous: RequirementDraft, consultation: Consultation | null) {
  if (!consultation || previous.inputSource.value || !previous.unresolved.includes("source")
    || consultation.answers?.some(a => a.topic === "method" && a.status !== "unclear")) return;
  const known = previous.taskSpec?.items.filter(entry => entry.dimension === "input_scale" && entry.source.kind === "accepted"
    && entry.applicability === "applies" && consultation.answers?.some(a => a.itemId === entry.id && a.topic === "material" && a.status === "accepted"));
  if (known?.length !== 1) return;
  const material = known[0]!, history = consultation.evidenceMessages, refs = material.source.evidence;
  const offer = history.find(entry => entry.role === "assistant" && refs.some(ref => ref.messageId === entry.id));
  const reply = history.find(entry => entry.role === "user" && refs.some(ref => ref.messageId === entry.id));
  const option = offer && /^建议采用“([^“”\n]+)”$/u.exec(offer.content)?.[1];
  if (!offer || !reply || refs.length !== 2 || !option || !agrees.test(compact(reply.content))
    || !refs.some(ref => ref.messageId === offer.id && ref.quote.includes(option))
    || !refs.some(ref => ref.messageId === reply.id && ref.quote === reply.content)) return;
  if (history.slice(history.indexOf(reply) + 1).some(entry => entry.role === "user" && !agrees.test(compact(entry.content))
    && !keepsRequirements(entry.content) && !/^(?:继续|重试|继续核实)$/u.test(compact(entry.content)))) return;
  return { material, option };
}

export function recoverAcceptedInput(previous: RequirementDraft, draft: RequirementDraft, prior: ReturnType<typeof priorInputOption>,
  proposed: unknown, changes: Map<string, RequirementAnswer>) {
  if (!prior || !isAnswerList(proposed)) return;
  const { material, option } = prior;
  const methods = proposed.filter(answer => answer.topic === "method" && answer.status === "accepted");
  if (methods.length !== 1) return;
  const answer = methods[0]!;
  const old = previous.taskSpec?.items.find(item => item.id === answer.itemId);
  const item = draft.taskSpec?.items.find(entry => entry.id === answer.itemId);
  if (old?.dimension !== "input_scale" || old.applicability !== "unknown" || old.source.kind !== "unknown"
    || item?.dimension !== old.dimension || item.applicability !== "applies" || item.source.kind !== "accepted"
    || item.source.evidence.length !== 2 || !option.includes(item.content)
    || !material.source.evidence.every(ref => item.source.evidence.some(entry => entry.messageId === ref.messageId))
    || !draft.taskSpec?.items.some(entry => entry.id === material.id && entry.content === material.content && entry.source.kind === "accepted")) return;
  item.content = option;
  item.source = structuredClone(material.source);
  draft.inputSource = { source: "user", value: option };
  changes.set(item.id, answer);
  return item.id;
}

export function answerChecks({ draft, previous, message, lastQuestion, offerId, answeredPoint, alternative, evidence, suggestedDelivery, methods, changes, userId, recoveredMethod }: {
  draft: RequirementDraft; previous: RequirementDraft; message: string; lastQuestion: string;
  offerId?: string | undefined;
  recoveredMethod?: string | undefined;
  answeredPoint: string; alternative: string; evidence: EvidenceMessage[]; suggestedDelivery: string | undefined;
  methods: InputMethod[];
  changes: Map<string, RequirementAnswer>; userId: string | undefined;
}): AnswerCheck[] {
  const checks: AnswerCheck[] = [];
  const originals = new Map(previous.taskSpec?.items.map(item => [item.id, item]));
  const messages = new Map(evidence.map(entry => [entry.id, entry]));
  const selection = selectedOption(message, lastQuestion);
  let selectionKept = false;
  const proposed = draft.taskSpec?.items.filter(item => item.source.kind === "accepted" && item.applicability === "applies") ?? [];
  for (const item of proposed) {
    if (item.id === recoveredMethod) continue;
    const before = originals.get(item.id);
    if (before?.source.kind === "accepted" && before.content === item.content && before.dimension === item.dimension
      && before.applicability === item.applicability && before.critical === item.critical) continue;
    const refs = item.source.evidence;
    const suggestions = refs.filter(ref => (!offerId || ref.messageId === offerId)
      && messages.get(ref.messageId)?.role === "assistant" && lastQuestion.includes(ref.quote));
    const suggestion = (suggestions.find(ref => ref.quote.includes(item.content)) ?? suggestions[0])?.quote;
    const currentUser = refs.some(ref => ref.messageId === userId && messages.get(ref.messageId)?.content === message);
    const point = points[item.dimension];
    const option = selection?.(item.content);
    const direct = rejectsItem(message, item.content) || option === "other" ? "rejected"
      : !currentUser || !suggestion ? "unclear" : undefined;
    if (!direct && explicitlyIncludes(message, item.content)) continue;
    if (!direct && methods.length && item.dimension === "input_scale") {
      const method = inputMethodFor(item.content, pointValue(previous, "source"));
      if (method && methods.some(listed => listed.word === method.word) && suggestion?.includes(method.word)) continue;
    }
    if (!direct && suggestion?.includes(item.content)) {
      if (option === "selected") { selectionKept = true; continue; }
      if (!selection && changes.get(item.id)?.status === "accepted" && !alternative
        && !/只|仅|但|除了|除外|如果|除非|都行|随便|看情况|不(?!同)|拒绝|取消|撤销|[?？]/u.test(message)
        && !(agrees.test(compact(message)) && multiple.test(lastQuestion) && proposed.length > 1)
        && item.dimension !== "external_conditions" && item.dimension !== "data_lifecycle"
        && refs.some(ref => ref.messageId === userId && ref.quote === message)
        && suggestions.some(ref => messages.get(ref.messageId)?.content === lastQuestion && ref.quote.includes(item.content))) continue;
      const recommendation = point === "deliverable" ? suggestedDelivery : undefined;
      const single = recommendation === item.content || !alternative && proposed.length === 1;
      if (single && agreesToSuggestion(message, lastQuestion, item.content, recommendation)) continue;
    }
    checks.push({ item, message, lastQuestion, answeredPoint: point, candidate: item.content, userMessages: [],
      ...(suggestion ? { suggestion } : {}), ...(direct ? { direct } : {}),
      alternative: point === answeredPoint && alternative || "仅采纳已明确的部分，不增加这一项" });
  }
  if (selection && !selectionKept) {
    for (const pending of checks) if (pending.direct === "rejected") pending.direct = "unclear";
  }
  if (checks.length) return checks.sort((a, b) => Number(!!b.item?.critical) - Number(!!a.item?.critical)
    || Number(b.answeredPoint === answeredPoint) - Number(a.answeredPoint === answeredPoint));
  const candidate = pointValue(draft, answeredPoint);
  if (candidate && (selection?.(candidate) === "other" || !refuses.test(message) && rejectsItem(message, candidate))) {
    return [{ message, lastQuestion, answeredPoint, candidate, alternative, userMessages: [], direct: selection ? "unclear" : "rejected" }];
  }
  if (!alternative && draft.taskSpec?.items.some(item => {
    if (points[item.dimension] !== answeredPoint) return false;
    const status = changes.get(item.id)?.status;
    return status === "accepted" || status === "rejected" && !candidate.includes(item.content);
  })) return [];
  if (!candidate || candidate === pointValue(previous, answeredPoint) || !lastQuestion && !alternative
      || explicitAnswer(message, lastQuestion, candidate, answeredPoint === "deliverable" ? suggestedDelivery : undefined)
      || !alternative && !qualified.test(message)) return [];
  return [{ message, lastQuestion, answeredPoint, candidate, alternative: alternative || pointValue(previous, answeredPoint)
    || "沿用原来的范围，不增加这一项", userMessages: [] }];
}

// Keep the other edits from this turn. A disputed suggestion must not be promoted
// by the synopsis or by an unreviewed second task item on the next turn.
export function withholdAnswer(draft: RequirementDraft, previous: RequirementDraft, check: AnswerCheck) {
  const { item, answeredPoint } = check;
  if (item && draft.taskSpec) {
    const old = previous.taskSpec?.items.find(entry => entry.id === item.id);
    draft.taskSpec.items = draft.taskSpec.items.flatMap(entry => entry.id !== item.id ? [entry] : old ? [old] : []);
    const retired = previous.taskSpec?.retired?.find(entry => entry.id === item.id);
    if (retired && !draft.taskSpec.retired?.some(entry => entry.id === item.id)) (draft.taskSpec.retired ??= []).push(retired);
  }
  if (Object.hasOwn(fieldKeys, answeredPoint)) {
    const key = fieldKeys[answeredPoint as keyof typeof fieldKeys];
    const retained = draft.taskSpec?.items.filter(entry => entry.dimension === item?.dimension && entry.applicability === "applies"
      && ["accepted", "user"].includes(entry.source.kind) && draft[key].value.includes(entry.content)) ?? [];
    const supported = retained.map(entry => entry.content).join("、");
    if (item && supported && supported.length <= 1200 && !retained.some(entry => entry.content === item.content))
      draft[key] = { value: supported, source: "user" };
    else if (!item || draft[key].value.includes(item.content) || !check.message.includes(draft[key].value))
      draft[key] = structuredClone(previous[key]);
  }
  if (answeredPoint === "boundary" && item) {
    draft.constraints = draft.constraints.filter(rule => rule.text !== item.content
      || previous.constraints.some(before => before.text === rule.text));
  }
  if (answeredPoint === "external_boundary") draft.externalAction = structuredClone(previous.externalAction);
}
