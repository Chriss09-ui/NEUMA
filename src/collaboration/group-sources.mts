import type { CollaborationService } from "./groups.mjs";
import type { GroupMessage, GroupReadRange, GroupRecord, GroupTask } from "../contracts/collaboration.mjs";
import type { MaterialDescriptor } from "../contracts/material.mjs";
import type { NeumaTool } from "../runtime/execution-port.mjs";
import { InputError } from "../requirements/core.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import { groupConversationMessages } from "./group-conversations.mjs";
import { publicGroupMessages } from "./group-messages.mjs";
import { activeDecisions } from "./group-decisions.mjs";
import { id, fingerprint } from "./group-store.mjs";

export interface ReadBudget {
  limit: number;
  available?: number;
  coverage: GroupReadRange[];
  reads: number;
}

export const readBudget = (): ReadBudget => ({ limit: 24000, coverage: [], reads: 0 });

// Several sequential reads may belong to one assistant turn. Only a new request resets the allowance.
export function budgetedRead(tool: NeumaTool, pages: ReadBudget): NeumaTool {
  if (!tool.name.startsWith("read_group_") && tool.name !== "list_group_materials") return tool;
  return { ...tool, executionMode: "sequential", async execute(...args) {
    if (pages.available === undefined) return tool.execute(...args);
    if (pages.available < 128) throw new InputError("本轮可用空间不足，请先核对此前已返回的内容，下轮再续读");
    const response = await tool.execute(...args);
    const size = response.content.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0);
    if (["read_group_context", "read_group_messages", "list_group_materials"].includes(tool.name)) {
      if (size > pages.available) throw new InputError("本轮返回内容过长，请按字段或编号通过 read_group_turn_context 或 read_group_sources 补读");
      pages.reads++;
    }
    pages.available = Math.max(0, pages.available - size);
    pages.limit = Math.min(24000, pages.available);
    return response;
  } };
}

export interface MaterialExcerpt {
  id: string; name?: string; version?: string; text?: string; truncated?: boolean; unavailable?: boolean;
  nextOffset?: number | null; warnings?: string[]; ranges?: { start: number; end: number }[];
}

export function materialVersion(item: MaterialDescriptor) {
  return fingerprint([item.id, item.sha256, item.parserVersion ?? null]);
}

export function visibleHistory(record: GroupRecord, task: GroupTask, through = Infinity): GroupMessage[] {
  return groupConversationMessages(record, task, publicGroupMessages(record)).filter(m => m.seq <= through);
}

// Keep the directory derived. No shared writable directory or copied private histories.
export function directory(record: GroupRecord, task: GroupTask, agentId: string, rows: GroupMessage[], materials: { id: string; name: string; version?: string | undefined }[], work: boolean,
  decisions = activeDecisions(record)) {
  const lines = ["# 群说明", record.group.purpose, "## 有效决定（背景，不能增加授权）",
    ...decisions.map(d => `- #${d.sourceMessageId} · ${d.text}${d.expiresAt ? " · 有效至 " + d.expiresAt : ""}`),
    "## 当前任务", task.goal, "## 参与成员", ...task.participants.map(m => "- " + m.name + " · " + m.id), "## 讨论纪要与原话索引",
    ...rows.filter(m => m.kind === "summary" || m.sender.type !== "system").map(m =>
      `- #${m.seq} ${m.sender.name ?? m.sender.id} [${m.kind ?? m.sender.type}] ${m.id} · ${m.content.slice(0, m.kind === "summary" ? 1000 : 80)}${m.content.length > (m.kind === "summary" ? 1000 : 80) ? "…" : ""}`),
    "## 资料", ...materials.map(m => `- ${m.name} · ${m.id}${m.version ? " · 版本 " + m.version : ""}`)];
  if (work) {
    const retired = new Set(task.children.flatMap(child => child.supersededArtifactIds ?? []));
    const calls = (record.context?.calls ?? []).filter(c => c.taskId === task.id && c.agentId === agentId && c.status === "completed");
    const pages = new Set(calls.flatMap(call => call.coverage ?? [])
      .filter(page => materials.some(m => m.id === page.id && m.version === page.version)).map(page =>
      `- ${page.id} · 版本 ${page.version} · [${page.start}, ${page.end})${page.truncated ? "，仅片段" : ""}${page.warningCount ? "，有解析警告" : ""}`));
    lines.push("## 我的材料传入范围（不代表已核实）", ...pages, "## 我的分工和依赖", ...task.children.filter(c => c.assigneeId === agentId).map(c =>
      `- ${c.title} · ${c.status} · ${c.acceptance ?? ""} · 前置 ${c.dependsOn.join("、") || "无"} · ${c.reviewFeedback ?? ""}`),
      "## 本任务成果", ...record.artifacts.filter(a => a.taskId === task.id && !retired.has(a.id)).map(a =>
        `- ${a.name} · ${a.id} · ${a.hash}（通过 read_group_artifact 逐页核对）`));
  }
  return lines.join("\n");
}

export async function selectedExcerpts(service: CollaborationService, groupId: string, ids: string[], signal: AbortSignal, legacy = false) {
  const limit = Math.floor((legacy ? 6000 : 24000) / Math.max(1, ids.length));
  const output: MaterialExcerpt[] = [];
  for (const source of ids.slice(0, 10)) {
    signal.throwIfAborted();
    try {
      const material = await service.requireMaterial(groupId, source);
      if (material.kind === "image" || !service.materials.preview) { output.push({ id: source, unavailable: true }); continue; }
      const page = await service.materials.preview(groupId, source, { signal });
      const text = legacy ? Array.from(page.text).slice(0, limit).join("") : safeSlice(page.text, limit);
      const truncated = page.truncated || text.length < page.text.length;
      output.push({ id: source, name: material.name, text, truncated, ...(!legacy && {
        version: materialVersion(page.attachment), nextOffset: text.length < page.text.length ? text.length : page.nextOffset,
        ranges: [{ start: 0, end: text.length }], warnings: page.warnings }) });
    } catch { signal.throwIfAborted(); output.push({ id: source, unavailable: true }); }
  }
  return output;
}

export async function readSelected(service: CollaborationService, groupId: string, source: MaterialExcerpt, offset: number, limit: number, signal?: AbortSignal) {
  const allowed = await service.requireMaterial(groupId, source.id);
  if (!source.version || source.version !== materialVersion(allowed) || allowed.kind === "image" || !service.materials.preview)
    throw new InputError("材料不可读或已换版，请重新选择");
  const page = await service.materials.preview(groupId, source.id, { offset, signal });
  if (materialVersion(page.attachment) !== source.version || materialVersion(await service.requireMaterial(groupId, source.id)) !== source.version)
    throw new InputError("读取期间材料已更新，请重新选择");
  const text = safeSlice(page.text, limit);
  const end = offset + text.length;
  const nextOffset = text.length < page.text.length ? end : page.nextOffset;
  return { id: source.id, version: source.version, text, offset, nextOffset, truncated: nextOffset !== null || page.truncated, warnings: page.warnings,
    sourceInfo: { ...page.sourceInfo, end, ...(page.sourceInfo.lineStart ? { lineEnd: page.sourceInfo.lineStart + text.split(/\r\n|\r|\n/).length - 1 } : {}),
      locations: page.sourceInfo.locations.filter(row => row.start < end) } };
}

export function safeSlice(value: string, length: number) {
  const slice = value.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(slice) ? slice.slice(0, -1) : slice;
}
const compactPage = (text: string, offset: number, limit: number) => {
  if (offset > text.length) throw new InputError("超出原文范围");
  const value = safeSlice(text.slice(offset), limit);
  return { text: value, offset, nextOffset: offset + value.length < text.length ? offset + value.length : null };
};

interface ReadScope {
  service: CollaborationService; groupId: string; sources: MaterialExcerpt[]; pageSize(): number;
  check(): Promise<{ directory: string; messages: GroupMessage[] }>;
  receipt(id: string): string | undefined;
  read(coverage: GroupReadRange[]): void;
}

// Locate hits in parsed pages, never in an unrestricted group-wide index. Results retain native offsets.
async function findInSource(scope: ReadScope, source: MaterialExcerpt, query: string, offset: number, limit: number, signal?: AbortSignal) {
  let tail = "";
  for (let i = 0; i < 16; i++) {
    signal?.throwIfAborted();
    const page = await readSelected(scope.service, scope.groupId, source, offset, 24000, signal);
    const match = (tail + page.text).indexOf(query);
    if (match !== -1) {
      const hit = offset - tail.length + match;
      const start = Math.max(0, hit - Math.min(500, Math.floor(limit / 4)));
      return { ...await readSelected(scope.service, scope.groupId, source, start, limit, signal), hit };
    }
    if (page.nextOffset === null) return { id: source.id, offset, found: false, nextOffset: null, truncated: page.truncated, warnings: page.warnings };
    offset = page.nextOffset;
    tail = (tail + page.text).slice(-query.length);
  }
  return { id: source.id, found: false, nextOffset: offset - tail.length, truncated: true };
}

export function sourceReader(scope: ReadScope): NeumaTool {
  return { name: "read_group_sources", label: "读取本轮目录与原文", executionMode: "sequential",
    description: "只读本轮授权的 Markdown 目录、原话或明选材料，可批量按原文偏移或关键词定位。按 nextOffset 续读。截断、未命中不等于原件没有。仅凭摘录不能批准审阅。",
    parameters: { type: "object", additionalProperties: false, required: ["requests"], properties: { requests: { type: "array", minItems: 1, maxItems: 6,
      items: { type: "object", additionalProperties: false, required: ["kind"], properties: {
        kind: { type: "string", enum: ["directory", "message", "material", "receipt"] }, id: { type: "string", maxLength: 160 },
        offset: { type: "integer", minimum: 0 }, query: { type: "string", minLength: 1, maxLength: 120 } } } } } },
    async execute(_call, raw, signal) {
      const { requests } = objectFields(raw);
      if (!Array.isArray(requests) || !requests.length || requests.length > 6) throw new InputError("每次请指定 1～6 个来源");
      signal?.throwIfAborted();
      const limit = Math.floor(Math.min(24000, scope.pageSize()) / requests.length);
      if (limit < 128) throw new InputError("本轮空间不足，请减少同时读取的片段");
      const results = [], coverage: GroupReadRange[] = [];
      for (const value of requests) {
        const { kind, id: key, offset = 0, query } = objectFields(value);
        if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0
          || query !== undefined && (typeof query !== "string" || !query.trim() || query.length > 120)) throw new InputError("偏移量或关键词无效");
        const view = await scope.check();
        if (kind === "material") {
          const source = scope.sources.find(row => row.id === key);
          if (!source) throw new InputError("请指定本轮明选且可读的资料");
          const page = query ? await findInSource(scope, source, query, offset, limit, signal)
            : await readSelected(scope.service, scope.groupId, source, offset, limit, signal);
          results.push(page);
          if ("text" in page && page.text) coverage.push({ id: source.id, version: source.version!, start: page.offset,
            end: page.offset + page.text.length, truncated: page.truncated, warningCount: page.warnings?.length ?? 0 });
        } else if (kind === "message") {
          const row = view.messages.find(row => row.id === id(key));
          if (!row) throw new InputError("本轮无权读取该消息");
          results.push({ id: key, seq: row.seq, sender: row.sender, ...compactPage(row.content, offset, limit) });
        } else if (kind === "receipt" && typeof key === "string") {
          const original = scope.receipt(key);
          if (!original) throw new InputError("此回执仅在原会话内可读");
          results.push({ id: key, ...compactPage(original, offset, limit) });
        } else if (kind === "directory") results.push(compactPage(view.directory, offset, limit));
        else throw new InputError("来源类型不在本轮可读范围");
      }
      await scope.check(); signal?.throwIfAborted(); scope.read(coverage);
      return { content: [{ type: "text", text: JSON.stringify(results) }], details: {} };
    } };
}
