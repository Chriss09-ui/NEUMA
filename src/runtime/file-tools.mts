import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";
import type { ToolResult, ToolSchema } from "../contracts/tools.mjs";
import type { UnknownRecord } from "../contracts/json.mjs";
import { InputError } from "../requirements/core.mjs";
import type { NeumaTool } from "./execution-port.mjs";
import { isArray, isInteger, objectFields } from "./type-boundary.mjs";

type WorkspaceLock = <T>(operation: () => Promise<T>) => Promise<T>;
interface FileToolOptions {
  root: string;
  readFile(path: string, options: { signal?: AbortSignal | undefined }): Promise<Buffer>;
  writeFile?: ((path: string, content: string, options: { signal?: AbortSignal | undefined }) => Promise<void>) | undefined;
  validatePath: (path: unknown) => string;
  readOnly?: boolean;
  signal?: AbortSignal | undefined;
  check?: () => Promise<unknown>;
  lock?: WorkspaceLock;
}

const maxLines = 2000, maxBytes = 50 * 1024;
const reply = (text: string, details?: unknown): ToolResult => ({ content: [{ type: "text", text }], details });

function readLines(source: string, { offset = 1, limit }: UnknownRecord): ToolResult {
  if (!isInteger(offset) || (limit !== undefined && (!isInteger(limit) || limit < 1)))
    throw new InputError("read.offset 必须为整数，limit 必须为正整数");
  const lines = source.split("\n"), start = Math.max(0, offset - 1);
  if (start >= lines.length) throw new InputError(`Offset ${offset} is beyond end of file (${lines.length} lines total)`);
  const end = limit === undefined ? lines.length : Math.min(start + limit, lines.length);
  const selected = lines.slice(start, end).join("\n"), totalBytes = Buffer.byteLength(selected);
  const totalLines = end - start - Number(!selected || selected.endsWith("\n"));
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    const more = end < lines.length ? `\n\n[${lines.length - end} more lines in file. Use offset=${end + 1} to continue.]` : "";
    return reply(selected + more);
  }
  let outputBytes = 0, outputLines = 0;
  while (outputLines < Math.min(totalLines, maxLines)) {
    const bytes = Buffer.byteLength(lines[start + outputLines]!) + Number(outputLines > 0);
    if (outputBytes + bytes > maxBytes) break;
    outputBytes += bytes;
    outputLines++;
  }
  const content = lines.slice(start, start + outputLines).join("\n"), truncatedBy = outputLines >= maxLines ? "lines" : "bytes";
  const truncation = { content, truncated: true, truncatedBy, totalLines, totalBytes, outputLines, outputBytes,
    lastLinePartial: false, firstLineExceedsLimit: !outputLines, maxLines, maxBytes };
  const next = start + outputLines + 1, size = truncatedBy === "bytes" ? " (50.0KB limit)" : "";
  return reply(outputLines
    ? `${content}\n\n[Showing lines ${start + 1}-${next - 1} of ${lines.length}${size}. Use offset=${next} to continue.]`
    : `[Line ${start + 1} exceeds 50.0KB. Use the authorized character paging tool (read_code_file or read_plan_file).]`, { truncation });
}

const lf = (text: string) => text.replace(/\r\n?/g, "\n");
const fold = (text: string) => text.normalize("NFKC").split("\n").map(line => line.trimEnd()).join("\n")
  .replace(/[\u2018-\u201b]/g, "'").replace(/[\u201c-\u201f]/g, '"').replace(/[\u2010-\u2015\u2212]/g, "-")
  .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ");

function editText(original: string, edits: unknown) {
  if (!isArray(edits) || !edits.length) throw new InputError("edit.edits 至少需要一处替换");
  const pairs = edits.map((entry, index) => {
    const { oldText, newText } = objectFields(entry);
    if (typeof oldText !== "string" || !oldText || typeof newText !== "string")
      throw new InputError(`edits[${index}] 需要非空 oldText 和字符串 newText`);
    return { oldText: lf(oldText), newText: lf(newText), index };
  });
  const folded = fold(original);
  const base = pairs.every(pair => original.includes(pair.oldText)) ? original : folded;
  const spans = pairs.map(({ oldText, newText, index }) => {
    const normalized = fold(oldText), first = folded.indexOf(normalized);
    const target = base.includes(oldText) ? oldText : normalized, start = base.indexOf(target);
    if (start < 0 || !target) throw new InputError(`edits[${index}].oldText 与文件内容不匹配，请核对空格及换行`);
    if (first >= 0 && folded.indexOf(normalized, first + normalized.length) !== -1)
      throw new InputError(`edits[${index}].oldText 不唯一，请提供更多上下文`);
    return { start, end: start + target.length, text: newText, index };
  }).sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i]!.start < spans[i - 1]!.end)
      throw new InputError(`edits[${spans[i - 1]!.index}] 和 edits[${spans[i]!.index}] 重叠，请合并修改`);
  }
  // Matching may normalize typography. Restore each untouched line from its own original position.
  if (base !== original) {
    const before = original.split("\n"), after = base.split("\n"), count = spans.length;
    let offset = 0, cursor = 0;
    for (const [line, text] of after.entries()) {
      const end = offset + text.length;
      while (cursor < count && spans[cursor]!.end <= offset) cursor++;
      if ((cursor === count || spans[cursor]!.start > end) && text !== before[line])
        spans.push({ start: offset, end, text: before[line]!, index: -1 });
      offset = end + 1;
    }
    spans.sort((a, b) => a.start - b.start);
  }
  let cursor = 0, updated = "";
  for (const span of spans) {
    updated += base.slice(cursor, span.start) + span.text;
    cursor = span.end;
  }
  updated += base.slice(cursor);
  if (updated === original) throw new InputError("替换后文件内容没有变化");
  return { updated, count: pairs.length };
}

function editDetails(path: string, before: string, after: string) {
  const patch = structuredPatch(path, path, before, after);
  const width = String(Math.max(before.split("\n").length, after.split("\n").length)).length;
  const display: string[] = [], skipped = " ".repeat(width + 2) + "...";
  let firstChangedLine: number | undefined, next = 1;
  for (const hunk of patch.hunks) {
    if (hunk.oldStart > next) display.push(skipped);
    next = hunk.oldStart;
    let revised = hunk.newStart;
    for (const line of hunk.lines) {
      const prefix = line[0];
      if (prefix === "\\") continue;
      if (prefix !== " ") firstChangedLine ??= revised;
      const number = prefix === "+" ? revised : next;
      display.push(prefix + String(number).padStart(width) + " " + line.slice(1));
      if (prefix !== "+") next++;
      if (prefix !== "-") revised++;
    }
  }
  if (next <= before.split("\n").length - Number(before.endsWith("\n"))) display.push(skipped);
  return { patch: formatPatch(patch, FILE_HEADERS_ONLY), diff: display.join("\n"), firstChangedLine };
}

/** Keep the published parameter schema stable for saved conversations and recorded requests. */
export async function restrictedNativeFileTools({ readFile, writeFile, validatePath,
  readOnly = false, signal, check, lock }: FileToolOptions): Promise<NeumaTool[]> {
  let pending: Promise<unknown> = Promise.resolve();
  const serial: WorkspaceLock = lock ?? (operation => {
    const next = pending.then(operation);
    pending = next.catch(() => {});
    return next;
  });
  const tool = (name: string, description: string, required: string[], properties: Record<string, ToolSchema>,
    action: (path: string, fields: UnknownRecord, signal?: AbortSignal) => Promise<ToolResult>): NeumaTool => ({
    name, label: name,
    parameters: { type: "object", required: ["path", ...required], properties: {
      path: { type: "string", description: `Workspace-relative path to the file to ${name}` }, ...properties,
    } },
    executionMode: "sequential",
    description: description + "\nOnly relative paths in the authorized workspace are accepted. No shell access.",
    execute: (_id, input, toolSignal) => serial(async () => {
      const active = signal && toolSignal ? AbortSignal.any([signal, toolSignal]) : signal ?? toolSignal;
      active?.throwIfAborted();
      await check?.();
      active?.throwIfAborted();
      const fields = objectFields(input);
      const result = await action(validatePath(fields.path), fields, active);
      active?.throwIfAborted();
      await check?.();
      return result;
    }),
  });
  const read = tool("read", "Read a UTF-8 text file, up to 2000 lines or 50 KiB. Use the next line offset to continue, or the authorized character paging tool for longer lines.", [], {
    offset: { type: "number", description: "Line number to start reading from (1-indexed)" },
    limit: { type: "number", description: "Maximum number of lines to read" },
  }, async (path, fields, active) => readLines((await readFile(path, { signal: active })).toString("utf8"), fields));
  if (readOnly) return [read];
  if (!writeFile) throw new InputError("可写工具缺少宿主写入能力");
  const write = tool("write", "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.", ["content"], {
    content: { type: "string", description: "Content to write to the file" },
  }, async (path, { content }, active) => {
    if (typeof content !== "string") throw new InputError("write.content 必须为字符串");
    await writeFile(path, content, { signal: active });
    return reply(`Successfully wrote to ${path}`);
  });
  const edit = tool("edit", "Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.", ["edits"], {
    edits: { type: "array", items: { type: "object", required: ["oldText", "newText"], properties: {
      oldText: { type: "string", description: "Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call." },
      newText: { type: "string", description: "Replacement text for this targeted edit." },
    } }, description: "One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead." },
  }, async (path, { edits }, active) => {
    const source = (await readFile(path, { signal: active })).toString("utf8");
    active?.throwIfAborted();
    const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
    const original = lf(source.slice(bom.length)), { updated, count } = editText(original, edits);
    const content = source.match(/\r?\n/)?.[0] === "\r\n" ? updated.replace(/\n/g, "\r\n") : updated;
    const details = editDetails(path, original, updated);
    await writeFile(path, bom + content, { signal: active });
    return reply(`Successfully replaced ${count} block(s) in ${path}.`, details);
  });
  return [read, write, edit];
}
