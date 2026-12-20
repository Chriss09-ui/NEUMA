import { randomUUID } from "node:crypto";
import type { GroupContextData, GroupContextEdit, GroupContextItem, GroupContextMode, GroupContextPreview,
  GroupContextRef, GroupContextView, GroupMessage, GroupRecord, GroupTask } from "../contracts/collaboration.mjs";
import type { SessionMessage } from "../runtime/execution-port.mjs";
import type { CollaborationService } from "./groups.mjs";
import { InputError } from "../requirements/core.mjs";
import { requestSize } from "../runtime/work-round-memory.mjs";
import { conflict, fingerprint, id, now, TERMINAL_TASKS } from "./group-store.mjs";
import { groupConversationTasks } from "./group-conversations.mjs";
import { loadRange, taskMaterials } from "./group-ranges.mjs";
import { directory, visibleHistory } from "./group-sources.mjs";

export const DEFAULT_GROUP_BUDGET = 256_000;

export function contextData(record: GroupRecord): GroupContextData {
  return record.context ??= { schemaVersion: 1, edits: [], calls: [] };
}
export const textCost = (value: string) => requestSize("", [], [{ role: "user", content: value }]) - requestSize("", [], []);

// Verbatim snippets only. A shortened quote carries its author/id, never an implicit decision.
export const critical = /[0-9%％]|禁止|不|仅|撤回|未|否|无|更正|风险|例外|反例|异议|退回|建议|提案|假设|失败|取消|需要|应当|必须|待[定补]|\b(?:never|only|not|must|unless|except)\b/iu;
export function extractQuote(content: string, length = 360) {
  if (content.length <= length) return content;
  const sentences = content.split(/(?<=[。！？!?\n])|(?<=\.)(?=\s)/u).filter(Boolean);
  const keep = new Set([0, sentences.length - 1]);
  for (const [index, sentence] of sentences.entries()) if (critical.test(sentence)) keep.add(index);
  const selected = sentences.map((s, i) => keep.has(i) ? s : "").filter(Boolean);
  // A long clause containing a constraint or amount must stay intact, including units and negations.
  const parts = selected.map(s => s.length <= length || critical.test(s) ? s : s.slice(0, length / 2) + "…" + s.slice(-length / 2));
  const result = parts.join(" … ");
  return result.length < content.length ? result : content;
}

export const awaitingReply = (row: GroupMessage) => row.replyRequestStatus === "queued" || row.replyRequestStatus === "running";

export function messageRef(row: GroupMessage) {
  return { id: row.id, version: fingerprint([row.taskId, row.sender, row.seq, row.content, row.visibility, row.kind]) };
}

export function activeModes(record: GroupRecord, task: GroupTask, agentId: string) {
  const tasks = new Set(groupConversationTasks(record, task).map(t => t.id));
  const modes = new Map<string, GroupContextRef>();
  for (const op of record.context?.edits ?? []) {
    if (op.agentId !== agentId || !tasks.has(op.taskId)) continue;
    for (const ref of op.refs) {
      if (ref.mode === "default" || op.taskId !== task.id && ref.mode !== "compact") modes.delete(ref.id);
      else modes.set(ref.id, ref);
    }
  }
  return modes;
}
export const modeFor = (modes: Map<string, GroupContextRef>, item: { id: string; version: string }): GroupContextMode => {
  const rule = modes.get(item.id);
  return rule?.version === item.version ? rule.mode : "default";
};

export function contextDirectory(...args: Parameters<typeof directory>) {
  const [record, task, agentId, rows, materials] = args;
  const modes = activeModes(record, task, agentId);
  const notes: string[] = [];
  for (const row of rows) {
    if (!modes.has(row.id)) continue;
    const mode = modeFor(modes, messageRef(row));
    if (mode !== "default") notes.push("- #" + row.seq + " · " + ({ locked: "已锁定", compact: "已压缩", restored: "已恢复" })[mode]);
  }
  for (const ref of modes.values()) {
    if (!ref.id.startsWith("range:") || ref.mode !== "locked") continue;
    const [, id, start, end] = ref.id.split(":");
    if (materials.some(row => row.id === id && row.version === ref.version)) notes.push("- " + id + " · 已锁定 [" + start + ", " + end + ")");
  }
  return directory(...args) + (notes.length ? "\n## 我的整理记录\n" + notes.join("\n") : "");
}

export interface ToolBlock {
  item: GroupContextItem; rows: SessionMessage[]; receipt: string;
}
export interface LiveContext { groupId: string; taskId: string; agentId: string; generation: number; blocks: ToolBlock[] }

// A multi-call assistant turn is atomic. No arguments, model thoughts or raw tool output enter the desktop projection.
export function toolBlocks(messages: SessionMessage[], sessionId: string, phase: string, modes: Map<string, GroupContextRef>) {
  const blocks: ToolBlock[] = [];
  for (let i = 0; i < messages.length; i++) {
    const head = messages[i]!;
    if (head.role !== "assistant" || !Array.isArray(head.content)) continue;
    const calls = head.content.filter(c => c.type === "toolCall");
    if (!calls.length) continue;
    const rows = [head];
    while (messages[i + 1]?.role === "toolResult") rows.push(messages[++i]!);
    const results = rows.slice(1);
    const complete = calls.length === results.length && calls.every(c => results.filter(r => r.toolCallId === c.id).length === 1);
    const receipt = results.map(r => typeof r.content === "string" ? r.content : r.content?.filter(p => p.type === "text").map(p => p.text).join("\n")).join("\n");
    const name = calls.map(c => c.name).join("、");
    const preview = name + (results.some(r => r.isError) ? " · 执行失败" : " · 已有回执") + "（仅本次会话可补读）";
    const identity = { id: `receipt:${sessionId}:${blocks.length}`, version: fingerprint([calls.map(c => c.id), receipt]) };
    const protect = !complete ? "工具尚未完整返回" : results.some(r => r.isError) ? "失败回执" :
      results.some(r => Array.isArray(r.content) && r.content.some(p => p.type === "image")) ? "包含图片" :
      calls.some(c => !/^(?:read_|list_|check_)/.test(c.name)) ? "保留操作与提交回执" : undefined;
    blocks.push({ rows, receipt, item: { ...identity, phase, name, kind: "tool", temporary: true, preview,
      estimated: requestSize("", [], rows) - requestSize("", [], []), reduced: textCost(preview + identity.id),
      createdAt: new Date(head.timestamp ?? 0).toISOString(), mode: modeFor(modes, identity), ...(protect && { protected: protect }) } });
  }
  const last = blocks.at(-1);
  if (last) last.item.protected ??= "当前轮次等待使用的回执";
  return blocks;
}

function messageItems(rows: GroupMessage[], modes: Map<string, GroupContextRef>, task: GroupTask) {
  return rows.map((row): GroupContextItem => {
    const ref = messageRef(row);
    const stage = row.kind === "delivery" ? "delivery" : row.kind === "summary" || row.kind === "reply" ? "discussion" : "conversation";
    const protect = ["user", "main"].includes(row.sender.type) ? "用户要求或转交原话" :
      row.sender.type === "system" ? "系统状态" : row.kind === "clarification" ? "待确认问题" : awaitingReply(row) ? "正在等待成员接话" :
      row.taskId === task.id && !TERMINAL_TASKS.has(task.status) && row.kind === "delivery" ? "当前交付" : undefined;
    const preview = extractQuote(row.content);
    return { ...ref, mode: modeFor(modes, ref), seq: row.seq, name: row.sender.name ?? row.sender.id,
      phase: stage, kind: row.kind ?? row.sender.type, createdAt: row.createdAt, estimated: textCost(row.content), reduced: textCost(preview),
      preview: preview.slice(0, 1000), ...(protect && { protected: protect }) };
  });
}

function scope(record: GroupRecord, taskId: string, agentId: string) {
  const task = record.tasks.find(t => t.id === taskId);
  if (!task || !record.group.memberIds.includes(agentId) || !task.participants.some(m => m.id === agentId))
    throw new InputError("该成员不在这次任务的可用范围");
  return task;
}

export async function contextView(service: CollaborationService, record: GroupRecord, taskId: string, agentId: string, body?: Record<string, unknown>): Promise<GroupContextView> {
  const task = scope(record, taskId, agentId);
  const modes = activeModes(record, task, agentId);
  const rows = visibleHistory(record, task);
  const items = messageItems(rows, modes, task);
  const materials = await taskMaterials(service, record, task);
  const edits = (record.context?.edits ?? []).filter(op => op.agentId === agentId && op.taskId === taskId);
  const undo = edits.at(-1);
  const requested = body?.action === "undo" ? undo?.refs.map(r => r.id) : body?.ids;
  if (requested !== undefined && (!Array.isArray(requested) || requested.length > 500 || requested.some(key => typeof key !== "string")))
    throw new InputError("请指定有效的原件编号");
  const ranges = new Set([...modes.keys()].filter(key => key.startsWith("range:")));
  const additions = new Set<string>();
  for (const key of requested ?? []) if (key.startsWith("range:") && !ranges.has(key)) {
    if (body?.action !== "lock" && body?.action !== "undo") throw new InputError("新选材料片段仅支持锁定原文");
    additions.add(key);
  }
  if (ranges.size + additions.size > 32) throw new InputError("每位成员一次任务可锁定最多 32 个材料片段，请先解除不需要的锁定");
  for (const key of [...ranges, ...additions]) {
    try {
      const page = await loadRange(service, record.group.id, materials, key);
      if (ranges.has(key) && page.version !== modes.get(key)?.version) throw new InputError("原件版本变化");
      items.push({ id: key, name: page.name + " [" + page.start + ", " + page.end + ")", version: page.version,
        mode: modes.get(key)?.mode ?? "default", phase: "material", kind: "material", createdAt: task.createdAt,
        estimated: textCost(page.text), reduced: 0, preview: page.text.slice(0, 1000), protected: "指定原件，解锁后停止优先传入" });
    } catch (error) {
      if (!ranges.has(key)) throw error;
      items.push({ id: key, name: "原件不可用", version: "", mode: "default", phase: "material", kind: "material",
        createdAt: task.createdAt, estimated: 0, reduced: 0, preview: "", protected: "原件已失效，不能恢复" });
    }
  }
  for (const session of service.liveContexts.values()) {
    if (session.groupId !== record.group.id || session.taskId !== task.id || session.agentId !== agentId || session.generation !== task.generation) continue;
    for (const { item } of session.blocks) items.push({ ...item, mode: modeFor(modes, item) });
  }
  const revision = fingerprint([record.group.id, record.group.version, taskId, agentId, task.generation, task.status, task.updatedAt, undo?.id,
    materials, items.filter(item => !additions.has(item.id)).map(row => [row.id, row.version, row.mode, row.protected])]);
  const calls = (record.context?.calls ?? []).filter(call => call.taskId === taskId && call.agentId === agentId);
  return { taskId, agentId, target: record.group.contextBudget ?? DEFAULT_GROUP_BUDGET, policy: record.group.contextPolicy ?? "auto",
    revision, items, calls, materials, ...(undo && { undo: undo.id }), directory: contextDirectory(record, task, agentId, rows, materials, true) };
}

export function previewContext(record: GroupRecord, view: GroupContextView, body: Record<string, unknown>) {
  if (view.policy === "legacy") throw new InputError("兼容模式下只能查阅工作记录");
  if (record.group.archived || body.revision !== view.revision) throw conflict("任务或资料已变化，请刷新后重新预览");
  const { action } = body;
  const undo = action === "undo" && view.undo ? record.context?.edits.find(op => op.id === view.undo) : undefined;
  if (!undo && !["compact", "restore", "lock", "unlock"].includes(String(action))) throw new InputError("请选择可用的整理操作");
  const ids = undo ? undo.refs.map(r => r.id) : body.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || ids.some(v => typeof v !== "string") || new Set(ids).size !== ids.length)
    throw new InputError("请选中 1～500 项互不重复的记录");
  const items = new Map(view.items.map(row => [row.id, row]));
  const skipped: string[] = [], samples: string[] = [], refs: GroupContextRef[] = [];
  let savings = 0, temporary = 0;
  for (const key of ids) {
    const row = items.get(key);
    if (!row && undo && key.startsWith("receipt:")) { skipped.push("临时回执已随会话释放"); continue; }
    if (!row?.version || undo && !undo.refs.some(r => r.id === key && r.version === row.version)) throw conflict("原件不可用或版本已变化，请重新预览");
    const name = row.seq ? "#" + row.seq : row.name;
    const mode = action === "compact" ? "compact" : action === "restore" ? "restored" : action === "lock" ? "locked" : "default";
    const reason = undo ? "" : action === "compact" && (row.protected || row.mode === "locked" && "已锁定" ||
      row.reduced >= row.estimated && "原文较短，无需整理") || action === "unlock" && row.mode !== "locked" && "未锁定" ||
      action === "restore" && row.mode === "locked" && "已保留原文" || row.mode === mode && "状态未变化";
    if (reason) { skipped.push(name + " · " + reason); continue; }
    if (row.temporary) temporary++;
    refs.push({ id: row.id, version: row.version, mode });
    if (!undo) savings += row.kind === "material" ? (mode === "default" ? 1 : -1) * row.estimated :
      (row.mode === "compact" ? row.reduced : row.estimated) - (mode === "compact" ? row.reduced : row.estimated);
    if (samples.length < 6) samples.push(name + " · " + (undo ? "恢复上次整理前的状态" : mode === "compact" || row.kind === "material" ? row.preview :
      mode === "default" ? "取消锁定" : "保留原件"));
  }
  const preview: GroupContextPreview = { confirmation: fingerprint([view.revision, action, refs, undo?.id]), count: refs.length, skipped, savings, temporary, samples };
  return { preview, refs, undo };
}

export function applyContext(record: GroupRecord, view: GroupContextView, body: Record<string, unknown>) {
  const { preview, refs, undo } = previewContext(record, view, body);
  if (!refs.length && !undo || !body.confirmation || body.confirmation !== preview.confirmation) throw conflict("整理范围已变化或没有可处理的记录，请重新预览");
  const state = contextData(record);
  if (undo) state.edits = state.edits.filter(op => op.id !== undo.id);
  else {
    const op: GroupContextEdit = { id: randomUUID(), taskId: id(view.taskId), agentId: id(view.agentId), createdAt: now(), refs };
    state.edits.push(op);
  }
  return { applied: true, count: refs.length };
}
