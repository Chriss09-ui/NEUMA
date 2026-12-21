import type { RequirementDialogue, RequirementDraft } from "../contracts/requirements.mjs";
import { textWithinLimit, truncateText } from "../runtime/text-length.mjs";
import { isRecord } from "../runtime/type-boundary.mjs";

export interface DialogueTurn {
  mode: "discuss" | "update" | "pause";
  answer: string;
  options?: string[];
  itemId?: string;
}

const shortText = (value: unknown, limit: number) => textWithinLimit(value, limit) && !!value.trim();
const historySize = 4;
const reserved = /(?:已经?|正式)(?:为你|帮你|成功)?(?:确认(?:需求|修改)|保存|提交|启动|开始制作|完成制作|创建(?:了)?(?:助手|智能体)|上线|发布|授权|采纳|写入草稿)|需求已确认|正在(?:制作|开发)|确认(?:本次修改|需求)并开始制作/u;
const reviewClaim = /(?:进入|开始|通过|转入|完成|进行|提交|正在|接下来)[^。！？\n]{0,24}(?:预评估|预审|核对需求|需求核对)|(?:没有|无需|不再|不用|无须)[^。！？\n]{0,16}(?:继续追问|关键缺口|再补充)|需求(?:已经?|均已)(?:明确|完整|齐全)/u;
const identifier = (value: unknown) => typeof value === "string" && /^[\w.:-]{1,120}$/u.test(value);

export function readDialogueTurn(value: unknown): DialogueTurn | null {
  if (!isRecord(value)) return null;
  const { mode, answer, options } = value;
  if (mode !== "discuss" && mode !== "update" && mode !== "pause" || !textWithinLimit(answer, 2000)
    || reserved.test(answer) || mode !== "update" && !answer.trim()) return null;
  if (options !== undefined && (!Array.isArray(options) || options.length > 4
    || options.some(option => !shortText(option, 110) || /[\r\n]/u.test(option) || reserved.test(option) || placeholder.test(option))
    || new Set(options.map(option => option.trim())).size !== options.length)) return null;
  // Progress and readiness come from the controller, never from a proposed edit.
  const text = mode === "update" && reviewClaim.test(answer) ? "" : answer.trim();
  return { mode, answer: text, ...(options?.length ? { options: options.map((option: string) => option.trim()) } : {}) };
}

export function isDialogueState(value: unknown): value is RequirementDialogue {
  if (!isRecord(value) || typeof value.discussing !== "boolean" || !Array.isArray(value.recent)
    || value.recent.length > historySize || !value.recent.every(turn => isRecord(turn)
      && shortText(turn.user, 1000) && shortText(turn.reply, 2600))) return false;
  const offer = value.offer;
  return offer === undefined || isRecord(offer) && identifier(offer.messageId) && shortText(offer.text, 500)
    && (offer.itemId === undefined || identifier(offer.itemId))
    && (offer.ambiguous === undefined || typeof offer.ambiguous === "boolean");
}

function optionText({ options }: DialogueTurn) {
  return options?.map((option, index) => options.length === 1 ? `建议采用“${option}”` : `${index + 1}）${option}`).join("\n");
}

// Input to the next model turn only. Neither the conversation nor examples count as user evidence.
export function rememberDialogue(previous: RequirementDialogue | undefined, turn: DialogueTurn | undefined,
  user: string, reply: string, messageId: string, hasQuestion: boolean): RequirementDialogue | undefined {
  if (!turn) return undefined;
  const recent = [...previous?.recent ?? [], { user: truncateText(user.trim(), 1000), reply: truncateText(reply, 2600) }].slice(-historySize);
  const text = optionText(turn);
  const prior = previous?.offer;
  const offer = text && reply.includes(text)
    ? { messageId, text, ...(turn.itemId ? { itemId: turn.itemId } : {}),
      ...(prior && (prior.ambiguous || prior.text !== text) && turn.mode === "discuss" ? { ambiguous: true } : {}) }
    : turn.mode === "discuss" ? prior : undefined;
  return { recent, discussing: !hasQuestion, ...(offer ? { offer } : {}) };
}

// Old drafts can carry a stale "待明确" in the synopsis even after the specific task was agreed.
// Only change the presentation. Editing the signed draft here would invalidate its review.
export const placeholder = /待(?:明确|确认|补充|确定)|尚未(?:明确|确定)|未(?:明确|约定|确定)/u;
export function displayFields(draft: RequirementDraft) {
  const replacements: Partial<Record<"task" | "deliverable", string>> = {};
  for (const key of ["task", "deliverable"] as const) {
    if (!placeholder.test(draft[key].value)) continue;
    const items = draft.taskSpec?.items.filter(item => item.dimension === (key === "task" ? "processing" : "delivery")
      && item.applicability === "applies" && ["accepted", "user"].includes(item.source.kind)
      && item.content && !placeholder.test(item.content));
    if (items?.length) replacements[key] = truncateText([...new Set(items.map(item => item.content))].join("、"), 1200);
  }
  return replacements;
}

/** Both entry points render only after the controller has reconciled changes and reviewed the draft. */
export function dialogueReply(turn: DialogueTurn, status: string, review: string, question: string | null,
  changes: string[], notice?: string) {
  if (turn.mode === "discuss") return [turn.answer, optionText(turn)].filter(Boolean).join("\n\n");
  if (status === "ready") return [turn.answer, notice, review, question].filter(Boolean).join("\n\n");
  const concrete = changes.filter(line => !placeholder.test(line));
  const update = concrete.length <= 3 ? concrete.join("\n") : "";
  return [turn.answer, update, optionText(turn), question].filter(Boolean).join("\n\n") || "草稿已保留，可以继续讨论。";
}
