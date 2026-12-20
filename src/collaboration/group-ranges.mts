import type { GroupContextRef, GroupRecord, GroupTask } from "../contracts/collaboration.mjs";
import type { CollaborationService } from "./groups.mjs";
import type { MaterialExcerpt } from "./group-sources.mjs";
import { InputError } from "../requirements/core.mjs";
import { materialVersion, readSelected } from "./group-sources.mjs";

export interface PinnedRange {
  id: string; name: string; version: string; start: number; end: number; text: string; warnings: string[];
}

export function parseRange(key: string) {
  const parts = /^range:([\w-]{1,120}):(\d{1,9}):(\d{1,9})$/.exec(key);
  if (!parts) throw new InputError("请使用材料原文中的起止位置");
  const start = Number(parts[2]), end = Number(parts[3]);
  if (start >= end || end - start > 24000 || key !== `range:${parts[1]}:${start}:${end}`)
    throw new InputError("一次最多选取原文中连续的 24,000 个字符");
  return { id: parts[1]!, start, end };
}

export async function taskMaterials(service: CollaborationService, record: GroupRecord, task: GroupTask) {
  const allowed = (task.attachmentIds ?? []).filter(key => record.group.materialIds.includes(key));
  if (!allowed.length || !service.materials.preview) return [];
  const list = await service.materials.list(record.group.id);
  return list.attachments.filter(m => allowed.includes(m.id) && m.kind !== "image").map(m =>
    ({ id: m.id, name: m.name, version: materialVersion(m) }));
}

export async function loadRange(service: CollaborationService, groupId: string, sources: MaterialExcerpt[], key: string, signal?: AbortSignal): Promise<PinnedRange> {
  const range = parseRange(key);
  const source = sources.find(s => s.id === range.id);
  if (!source?.version || !source.name) throw new InputError("只能选择当前任务已选且可解析的材料");
  const page = await readSelected(service, groupId, source, range.start, range.end - range.start, signal);
  if (page.text.length !== range.end - range.start || /^[\uDC00-\uDFFF]/.test(page.text))
    throw new InputError("原文范围不完整，请按预览重新选择");
  return { ...range, name: source.name, version: source.version, text: page.text, warnings: page.warnings ?? [] };
}

export async function pinnedRanges(service: CollaborationService, groupId: string, sources: MaterialExcerpt[],
  modes: Map<string, GroupContextRef>, signal: AbortSignal) {
  const ranges: PinnedRange[] = [];
  for (const ref of modes.values()) {
    if (!ref.id.startsWith("range:") || !["locked", "restored"].includes(ref.mode)) continue;
    const { id } = parseRange(ref.id);
    // A scope may shrink (e.g. a read-only discussion). An edit must never add a source.
    const source = sources.find(s => s.id === id);
    if (!source || source.version !== ref.version) continue;
    ranges.push(await loadRange(service, groupId, sources, ref.id, signal));
  }
  return ranges;
}

// Preserve the start, the end and explicitly requested passage IDs, in original coordinates.
export function shortenExcerpt(item: MaterialExcerpt, question: string, length: number): MaterialExcerpt {
  const text = item.text;
  if (!text || text.length < 700) return item;
  const references = /\b[A-Za-z]{1,12}[-_]?\d{1,9}\b/g;
  const wanted = new Set((question.match(references) ?? []).map(key => key.toLowerCase()));
  const spans = [{ start: 0, end: length }, { start: text.length - length, end: text.length }];
  if (wanted.size) for (const match of text.matchAll(references)) {
    if (!wanted.delete(match[0].toLowerCase())) continue;
    spans.push({ start: Math.max(0, match.index - Math.min(80, length)), end: Math.min(text.length, match.index + length) });
    if (!wanted.size || spans.length === 6) break;
  }
  const ranges: { start: number; end: number }[] = [];
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    if (/[\uDC00-\uDFFF]/.test(text[span.start]!)) span.start++;
    if (/[\uD800-\uDBFF]/.test(text[span.end - 1]!)) span.end--;
    const last = ranges.at(-1);
    if (last && last.end >= span.start) last.end = Math.max(last.end, span.end);
    else ranges.push(span);
  }
  if (ranges.length === 1) return item;
  return { ...item, text: ranges.map(r => text.slice(r.start, r.end)).join("\n〔中间内容按原件偏移补读〕\n"),
    ranges, truncated: true, nextOffset: ranges[0]!.end };
}

// Subtract excerpts and earlier overlapping selections in original UTF-16 coordinates.
export function uncoveredRanges(pinned: PinnedRange[], excerpts: MaterialExcerpt[]) {
  const output: PinnedRange[] = [];
  for (const page of pinned.toSorted((a, b) => a.id.localeCompare(b.id) || a.start - b.start)) {
    const same = (row: MaterialExcerpt) => row.id === page.id && row.version === page.version;
    const covered = [...excerpts.filter(same).flatMap(m => m.ranges ?? []), ...output.filter(same)].sort((a, b) => a.start - b.start);
    const emit = (start: number, end: number) => {
      if (start < end) output.push({ ...page, start, end, text: page.text.slice(start - page.start, end - page.start) });
    };
    let cursor = page.start;
    for (const known of covered) {
      if (known.end <= cursor || known.start >= page.end) continue;
      emit(cursor, known.start);
      cursor = Math.max(cursor, known.end);
    }
    emit(cursor, page.end);
  }
  return output;
}
