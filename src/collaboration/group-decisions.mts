import { randomUUID } from "node:crypto";
import type { GroupRecord, GroupDecision } from "../contracts/collaboration.mjs";
import { InputError } from "../requirements/core.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import { id, text, now } from "./group-store.mjs";

function userSource(record: GroupRecord, sourceId: string) {
  return record.messages.some((message) => message.id === sourceId && message.sender.type === "user" && message.visibility !== "internal"
    && record.tasks.some((task) => task.id === message.taskId));
}

export function activeDecisions(record: GroupRecord) {
  const at = Date.now();
  return (record.decisions ?? []).filter((item) => userSource(record, item.sourceMessageId)
    && Number.isFinite(Date.parse(item.confirmedAt)) && (item.expiresAt === undefined || Date.parse(item.expiresAt) > at));
}

export function groupBackground(record: GroupRecord) {
  return { groupPurpose: record.group.purpose, confirmedDecisions: activeDecisions(record) };
}

// Confirmation is a settings action. Never infer a decision from agent replies, summaries or main-agent transfers.
export function changeDecision(record: GroupRecord, value: unknown) {
  const fields = objectFields(value);
  const keys = fields.action === "confirm" ? ["action", "sourceMessageId", "text", "expiresAt"]
    : fields.action === "edit" ? ["action", "id", "text", "expiresAt"] : fields.action === "revoke" ? ["action", "id"] : [];
  if (!keys.length || Object.keys(fields).some((key) => !keys.includes(key))) throw new InputError("群决定操作无效");
  const decisions = record.decisions ??= [];
  const decisionId = fields.action === "confirm" ? randomUUID() : id(fields.id, "群决定");
  const previous = decisions.find((item) => item.id === decisionId);
  if (fields.action !== "confirm" && !previous) throw new InputError("没有找到这条群决定，请刷新后再试");
  if (fields.action === "revoke") { record.decisions = decisions.filter((item) => item !== previous); return; }
  if (record.group.archived) throw new InputError("请先恢复群组，再确认决定");
  const sourceMessageId = previous?.sourceMessageId ?? id(fields.sourceMessageId, "来源消息");
  if (!userSource(record, sourceMessageId)) throw new InputError("请选择本群里你自己发过的消息作为来源");
  if (!previous && decisions.some((item) => item.sourceMessageId === sourceMessageId)) throw new InputError("这条消息已确认过，请直接编辑原决定");
  if (!previous && decisions.length >= 12) throw new InputError("当前已有 12 条群决定，请先撤回过期或不再适用的决定");
  const decision: GroupDecision = { id: decisionId, sourceMessageId, text: text(fields.text, "决定内容", 500), confirmedAt: now() };
  if (fields.expiresAt !== undefined) {
    const time = typeof fields.expiresAt === "string" ? Date.parse(fields.expiresAt) : NaN;
    if (!Number.isFinite(time) || time <= Date.now() || new Date(time).toISOString() !== fields.expiresAt) throw new InputError("有效期须为将来的有效时间");
    decision.expiresAt = fields.expiresAt;
  }
  if (previous) decisions[decisions.indexOf(previous)] = decision;
  else decisions.push(decision);
}

export function removeOrphanDecisions(record: GroupRecord) {
  if (!record.decisions?.length) return;
  const remaining = record.decisions.filter((item) => userSource(record, item.sourceMessageId));
  if (remaining.length !== record.decisions.length) { record.decisions = remaining; record.group.version++; }
}
