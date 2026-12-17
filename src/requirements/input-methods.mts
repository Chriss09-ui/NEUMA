import type { Consultation, EvidenceMessage, RequirementAnswer, RequirementDraft } from "../contracts/requirements.mjs";
import { contentHash } from "./task-spec.mjs";

// Only a closed list of ways to provide an already named material can be
// resolved without a model decision. Never expand a list with platform defaults.
const inputMethods = [
  { label: "粘贴", word: "粘贴", form: /^(?:在对话[中里]|直接)?粘贴(.*?)(?:内容|文本)?$/u },
  { label: "上传文件", word: "上传", form: /^上传(.*?)(?:文件|到对话)?$/u },
  { label: "发链接", word: "链接", form: /^(?:发|提供|发送)?(?:公开的?)?(.*?)链接$/u },
  { label: "从指定位置读取", word: "指定位置读取", form: /^从?(?:用户)?指定的?位置读取(.*)$/u },
];
export type InputMethod = typeof inputMethods[number];

export function inputMethodFor(option: string, material: string) {
  return inputMethods.find(method => {
    const object = method.form.exec(option)?.[1];
    return object !== undefined && (!object || material.includes(object));
  });
}

export function listedMethods(question: string, material: string) {
  if (/不|除外|仅|禁止|如果|[?？].|发送给|分享|删除|授权/u.test(question)) return [];
  const lines = question.split("\n");
  const numbered = lines.length > 1 && lines.every((line, index) => line.startsWith(`${index + 1}）`));
  const options = numbered ? lines.map(line => line.slice(line.indexOf("）") + 1))
    : question.replace(/[?？]$/u, "").split(/、|，?(?:还是|或者)/u);
  const listed: (InputMethod & { quote: string })[] = [];
  for (const [index, option] of options.entries()) {
    const start = !numbered && index === 0 ? option.search(/粘贴|上传|发链接|提供链接|指定位置读取/u) : 0;
    if (start < 0) return [];
    const quote = option.slice(start).trim();
    const method = inputMethodFor(quote, material);
    if (!method || listed.some(item => item.word === method.word)) return [];
    listed.push({ ...method, quote });
  }
  return listed.length > 1 ? listed : [];
}

// A question can mention a known channel while asking about a different fact.
// Only use the wording to classify a question, never to infer a user answer.
export function inputQuestionTopic(question: string, material: string) {
  if (/数量|(?:多少|几)[份篇个次]|一篇还是多篇/u.test(question)) return "quantity";
  if (/多长|多大|篇幅|大小|(?:多少|几)[页字]/u.test(question)) return "size";
  if (/限制|权限|授权|脱敏|保密/u.test(question)) return "restriction";
  if (listedMethods(question, material).length) return "method";
  if (/什么内容|什么类型|哪类|什么格式/u.test(question)) return "material";
  if (/(?:什么|哪[一几些]?种?|哪个)(?:方式|渠道|途径)|(?:怎么|如何)(?:把[^，。？]+?)?(?:提供|交给|发给|发来|发送|传给|上传)/u.test(question))
    return "method";
}

function collective(message: string) {
  const match = /^(?:这?([二两三四五六七八九2-9])(?:种|个|项)(?:情况|方式|选项)?)?(?:都(?:会)?有|全都有|都有的|都要|都需要|都会用到|全部都要)吧?$/u
    .exec(message.replace(/[\s，,。！!]/gu, ""));
  if (!match) return;
  const count = match[1];
  return count ? Number(count) || "零一二三四五六七八九".indexOf(count.replace("两", "二")) : 0;
}

interface Selection { methods: ReturnType<typeof listedMethods>; question: EvidenceMessage; reply: EvidenceMessage }

// Old main conversations contain both the displayed reply and a separate
// question-only quote. Only the adjacent displayed question and answer count.
function historicalSelection(history: EvidenceMessage[], material: string, count: number) {
  let found: Selection | undefined;
  for (const [index, reply] of history.entries()) {
    if (reply.role !== "user") continue;
    if (found && /上传|粘贴|链接|指定位置|提供方式|改用|撤销|取消|改成|改为|只留|只选|仅保留|都不要|不要了/u.test(reply.content)) return;
    const question = history[index - 1];
    if (question?.role !== "assistant") continue;
    const selected = collective(reply.content);
    const methods = listedMethods(question.content.split("\n\n").at(-1)!.trim(), material);
    if (found && methods.length && selected === undefined && /[不没只仅否别选换]|[项种个]|[0-9]/u.test(reply.content)) return;
    if (selected === undefined || selected && selected !== count) continue;
    if (methods.length !== count) continue;
    const prior = found?.methods;
    if (prior && !methods.every(method => prior.some(item => item.quote === method.quote))) return;
    found = { methods, question, reply };
  }
  return found;
}

export function methodSelection(previous: RequirementDraft, consultation: Consultation | null, lastQuestion: string,
  message: string, userId: string | undefined) {
  const count = collective(message);
  const material = previous.inputSource.source === "user" ? previous.inputSource.value : "";
  const options = listedMethods(lastQuestion, material);
  if (count === undefined || !options.length) return {};
  const evidence = consultation?.evidenceMessages ?? [];
  const reply = evidence.find(entry => entry.id === userId && entry.role === "user");
  const question = evidence.findLast(entry => entry.role === "assistant" && entry.content === lastQuestion);
  if (count && count !== options.length) {
    const active = previous.taskSpec?.items.filter(item => item.applicability === "applies"
      && consultation?.answers?.some(answer => answer.itemId === item.id && answer.topic === "method"
        && ["accepted", "stated"].includes(answer.status))) ?? [];
    const known = options.filter(option => active.some(item => inputMethodFor(item.content, material)?.word === option.word));
    if (known.length === count && active.length === count && reply && question)
      return { selection: { methods: known, question, reply } };
    const canRestore = material && previous.unresolved.includes("source") && !previous.taskSpec?.retired?.length
      && !consultation?.answers?.some(answer => answer.topic === "method")
      && !previous.taskSpec?.items.some(item => item.dimension === "input_scale" && item.applicability === "not_applicable");
    const restored = canRestore && reply && historicalSelection(evidence.slice(0, evidence.indexOf(reply)), material, count);
    if (restored && restored.methods.every(method => options.some(option => option.word === method.word))) return { selection: restored };
    return { mismatch: count };
  }
  return reply && question ? { selection: { methods: options, question, reply } } : {};
}

export function recoverPriorSelection(previous: RequirementDraft, consultation: Consultation, lastQuestion: string) {
  if (consultation.answers?.some(answer => answer.topic === "method") || !previous.unresolved.includes("source")) return;
  const evidence = consultation.evidenceMessages;
  const index = evidence.findLastIndex(entry => entry.role === "user");
  const reply = evidence[index], question = evidence[index - 1];
  if (!reply || question?.role !== "assistant" || question.content.split("\n\n").at(-1)?.trim() !== lastQuestion
    || collective(reply.content) === undefined) return;
  return methodSelection(previous, consultation, lastQuestion, reply.content, reply.id).selection;
}

// A collective reply cannot add an unlisted channel, even when the candidate
// cites the entire question. Rebuild only the affected inputs from their evidence.
export function constrainMethodSelection(selection: Selection, draft: RequirementDraft, previous: RequirementDraft) {
  const prior = previous.inputSource.value;
  const extra = inputMethods.filter(method => !selection.methods.some(option => option.word === method.word));
  const expanded = (value: string, old: string) => extra.some(method => value.includes(method.word) && !old.includes(method.word));
  const invented = draft.taskSpec?.items.some(item => item.dimension === "input_scale" && item.applicability === "applies"
    && !previous.taskSpec?.items.some(old => old.id === item.id && old.content === item.content)
    && expanded(item.content, ""));
  if (invented || expanded(draft.inputSource.value, prior)) {
    draft.inputSource = { ...previous.inputSource };
    if (draft.taskSpec) draft.taskSpec.items = draft.taskSpec.items.filter(item => item.dimension !== "input_scale"
      || item.applicability !== "applies" || previous.taskSpec?.items.some(old => old.id === item.id));
  }
  if (draft.interaction && expanded(draft.interaction.inputs, previous.interaction?.inputs ?? ""))
    draft.interaction.inputs = previous.interaction?.inputs ?? prior;
}

export function recordMethods(selection: Selection, draft: RequirementDraft, changes = new Map<string, RequirementAnswer>()) {
  const spec = draft.taskSpec;
  if (!spec) return changes;
  const { question, reply } = selection;
  for (const method of selection.methods) {
    let item = spec.items.find(entry => entry.dimension === "input_scale"
      && inputMethodFor(entry.content, draft.inputSource.value)?.word === method.word);
    if (!item) {
      const id = "input_" + contentHash([question.id, reply.id, method.word]).slice(0, 24);
      if (spec.items.some(entry => entry.id === id) || spec.retired?.some(entry => entry.id === id)) continue;
      item = { id, dimension: "input_scale", content: method.quote, critical: true, applicability: "applies",
        source: { kind: "accepted", evidence: [
          { messageId: question.id, quote: method.quote },
          { messageId: reply.id, quote: reply.content },
        ] } };
      spec.items.push(item);
    }
    if (item.applicability === "applies" && item.source.kind === "accepted" && !changes.has(item.id))
      changes.set(item.id, { itemId: item.id, topic: "method", status: "accepted" });
  }
  return changes;
}
