import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, writeFileSync, type Stats } from "node:fs";
import { chmod, lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { UnknownRecord } from "../contracts/json.mjs";
import { InputError } from "../requirements/core.mjs";
import type { ContextEvent, NeumaTool, SessionMessage, SessionStorage } from "./execution-port.mjs";
import { isArray, isRecord, objectFields } from "./type-boundary.mjs";
import { contextTokens, summarizeHistory, type CompactionOptions, type ProjectedMessage } from "./history-compaction.mjs";
import { checkedWorkMemory, workDigest, type WorkCheckpoint } from "./work-round-memory.mjs";

export const EXECUTION_HISTORY_VERSION = 3;
export const READ_ONLY_SESSION_MAX_BYTES = 16 * 1024 * 1024;
const BINDING_ENTRY = "neuma.session-binding.v1";
const newId = () => randomUUID().replaceAll("-", "").slice(0, 16);
type Message = ContextEvent["messages"][number];
type Entry = { id: string; parentId: string | null; timestamp: string } & (
  { type: "message"; message: Message }
  | { type: "custom"; customType: string; data: unknown }
  | { type: "thinking_level_change"; thinkingLevel: string }
  | { type: "context_edit"; targetId: string; replacement: { content: SessionMessage["content"] } | null }
  | { type: "compaction"; summary: string; firstKeptEntryId: string; tokensBefore: number; systemMessage?: Message; work?: WorkCheckpoint }
  | { type: "branch_summary"; summary: string; fromId: string }
  | { type: "custom_message"; customType: string; content: SessionMessage["content"]; details?: unknown; display?: boolean }
  | { type: "model_change" | "session_info" | "label" | "usage" }
);
type EntryData<T = Entry> = T extends Entry ? Omit<T, "id" | "parentId" | "timestamp"> : never;
interface OpenOptions { cwd: string; storage?: SessionStorage | undefined }
interface ReadOptions { cwd?: string; storage?: SessionStorage; signal?: AbortSignal; expectedSessionHash?: string }

function canonicalBinding(value: unknown, depth = 0): string {
  if (depth > 8) throw new InputError("会话绑定无效");
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalBinding(item, depth + 1)).join(",")}]`;
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().map((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, "value")) throw new InputError("会话绑定无效");
      return `${JSON.stringify(key)}:${canonicalBinding(descriptor.value, depth + 1)}`;
    }).join(",")}}`;
  }
  throw new InputError("会话绑定无效");
}

function hashBinding(binding: unknown, readOnly = false) {
  if (!isRecord(binding)) throw new InputError("会话保存配置无效");
  const canonical = canonicalBinding(binding);
  if (readOnly && Buffer.byteLength(canonical) > 8192) reject("session_reference_invalid");
  if (Buffer.byteLength(canonical) > 8192) throw new InputError("会话绑定过长");
  return createHash("sha256").update(canonical).digest("hex");
}

function reject(reason: string): never {
  throw Object.assign(new InputError("绑定的历史会话不可用于只读参考"), { reason });
}

function same(left: Stats, right: Stats, changedMode = false) {
  return right.nlink === 1 && left.dev === right.dev && left.ino === right.ino && left.size === right.size
    && left.mtimeMs === right.mtimeMs && (changedMode || left.ctimeMs === right.ctimeMs);
}

function validContent(value: unknown) {
  if (typeof value === "string") return true;
  return isArray(value) && value.every(part => {
    if (!isRecord(part)) return false;
    switch (part.type) {
      case "text": return typeof part.text === "string";
      case "thinking": return typeof part.thinking === "string";
      case "image": return typeof part.data === "string" && typeof part.mimeType === "string";
      case "toolCall": return typeof part.name === "string" && typeof part.id === "string" && Object.hasOwn(part, "arguments");
      default: return false;
    }
  });
}

function validSystem(message: UnknownRecord) {
  return message.role === "system" && validContent(message.content)
    && (message.sections === undefined || isRecord(message.sections)
      && Object.values(message.sections).every(value => typeof value === "string" || value === null))
    && [message.toolsAdded, message.toolsRemoved].every(items => items === undefined || isArray(items)
      && items.every(tool => typeof objectFields(tool).name === "string"));
}

function checkEntry(entry: UnknownRecord, seen: Map<string, Entry>) {
  if (typeof entry.id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(entry.id) || seen.has(entry.id)
    || entry.parentId !== null && (typeof entry.parentId !== "string" || !seen.has(entry.parentId))) reject("session_tree_invalid");
  const message = objectFields(entry.message);
  switch (entry.type) {
    case "message":
      if (message.role === "system" ? !validSystem(message)
        : typeof message.role !== "string" || !["user", "assistant", "toolResult"].includes(message.role)
          || !validContent(message.content)) reject("session_file_invalid");
      break;
    case "compaction":
      if (typeof entry.summary !== "string" || typeof entry.firstKeptEntryId !== "string" || typeof entry.tokensBefore !== "number"
        || entry.systemMessage !== undefined && !validSystem(objectFields(entry.systemMessage))) reject("session_file_invalid");
      break;
    case "context_edit":
      if (typeof entry.targetId !== "string" || !seen.has(entry.targetId)
        || entry.replacement !== null && !validContent(objectFields(entry.replacement).content)) reject("session_file_invalid");
      break;
    case "custom_message": if (!validContent(entry.content)) reject("session_file_invalid"); break;
    case "branch_summary": if (typeof entry.summary !== "string") reject("session_file_invalid"); break;
    case "custom": case "model_change": case "thinking_level_change": case "session_info": case "label": case "usage": break;
    default: reject("session_file_invalid");
  }
  seen.set(entry.id, entry as Entry);
}

// Follow only the last leaf's ancestors. A sibling branch may contain a different rejected draft.
function parseHistory(content: string, cwd: string, bindingHash: string, readOnly: boolean, signal?: AbortSignal) {
  const lines = content.split("\n").filter(line => line.trim());
  if (!lines.length || readOnly && lines.length > 100_000) reject("session_file_invalid");
  const parse = (line: string): UnknownRecord => {
    try { return objectFields(JSON.parse(line)); } catch { reject("session_file_invalid"); }
  };
  const header = parse(lines[0]!);
  if (header.type !== "session" || header.version !== EXECUTION_HISTORY_VERSION || typeof header.id !== "string" || !header.id
    || typeof header.cwd !== "string" || resolve(header.cwd) !== resolve(cwd)) reject("session_header_invalid");
  const seen = new Map<string, Entry>();
  let leafId: string | null = null, bindingId: string | undefined;
  for (const line of lines.slice(1)) {
    signal?.throwIfAborted();
    const entry = parse(line);
    if (entry.type === "session") reject("session_header_invalid");
    checkEntry(entry, seen);
    leafId = entry.id as string;
    if (entry.type === "custom" && entry.customType === BINDING_ENTRY) {
      if (bindingId || objectFields(entry.data).version !== 1 || objectFields(entry.data).bindingHash !== bindingHash) reject("session_binding_mismatch");
      bindingId = leafId;
    }
  }
  const path: Entry[] = [];
  for (let id = leafId; id !== null;) {
    const entry = seen.get(id)!;
    path.push(entry);
    id = entry.parentId;
  }
  if (!bindingId || !path.some(entry => entry.id === bindingId)) reject("session_binding_mismatch");
  const active = new Set<string>();
  for (const entry of path.reverse()) {
    active.add(entry.id);
    if (entry.type === "compaction" && !active.has(entry.firstKeptEntryId)) reject("session_tree_invalid");
    if (entry.type === "context_edit") {
      const target = seen.get(entry.targetId);
      if (!active.has(entry.targetId) || !(target?.type === "custom_message" || target?.type === "message" && target.message.role !== "system"))
        reject("session_tree_invalid");
    }
  }
  return { sessionId: header.id, path, leafId };
}

async function load(file: string, cwd: string, bindingHash: string, readOnly: boolean, signal?: AbortSignal, expectedSessionHash?: string) {
  const before = await lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size === 0) reject("session_file_invalid");
  if (readOnly && before.size > READ_ONLY_SESSION_MAX_BYTES) reject("session_size_limit");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!same(before, await handle.stat())) reject("session_changed");
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    signal?.throwIfAborted();
    if (offset !== before.size || !same(before, await handle.stat()) || !same(before, await lstat(file))) reject("session_changed");
    const data = bytes.subarray(0, offset), sessionHash = createHash("sha256").update(data).digest("hex");
    if (expectedSessionHash !== undefined && expectedSessionHash !== sessionHash) reject("session_changed");
    const content = data.toString("utf8");
    if (!Buffer.from(content).equals(data)) reject("session_file_invalid");
    const history = parseHistory(content, cwd, bindingHash, readOnly, signal);
    const fixMode = !readOnly && (before.mode & 0o777) !== 0o600;
    if (fixMode) await handle.chmod(0o600);
    const stat = await handle.stat();
    // A chmod can change ctime. All other file identity checks still have to hold.
    if (!same(before, stat, fixMode) || !same(stat, await lstat(file))) reject("session_changed");
    signal?.throwIfAborted();
    return { ...history, sessionHash, stat, needsNewline: !content.endsWith("\n") };
  } finally { await handle.close(); }
}

/** Evidence keeps the exact file digest and unedited branch, including failed attempts. */
export async function readExecutionHistory({ cwd, storage, signal, expectedSessionHash }: ReadOptions = {}) {
  signal?.throwIfAborted();
  if (typeof cwd !== "string" || !isAbsolute(cwd) || typeof storage?.directory !== "string" || !isAbsolute(storage.directory) || typeof storage.file !== "string"
    || !/^[A-Za-z0-9_.-]+\.jsonl$/.test(storage.file) || !isRecord(storage.binding)
    || expectedSessionHash !== undefined && !/^[a-f0-9]{64}$/.test(expectedSessionHash)) reject("session_reference_invalid");
  const bindingHash = hashBinding(storage.binding, true);
  const directoryStat = await lstat(storage.directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) reject("session_directory_invalid");
  const file = resolve(await realpath(storage.directory), storage.file);
  const { path, sessionHash, leafId } = await load(file, cwd, bindingHash, true, signal, expectedSessionHash);
  const entries = path.filter(entry => entry.type === "message").map(({ id, message }) => ({ type: "message" as const, id, message }));
  return { entries, bindingHash, sessionHash, leafId };
}

export async function prepareExecutionHistory(options: OpenOptions) {
  const { file, bindingHash } = await openExecutionHistory(options);
  return { file, bindingHash };
}

async function openBoundFile(cwd: string, storage: SessionStorage) {
  if (typeof storage.directory !== "string" || !isAbsolute(storage.directory)) throw new InputError("会话保存配置无效");
  const bindingHash = hashBinding(storage.binding);
  await mkdir(storage.directory, { recursive: true, mode: 0o700 });
  const directoryStat = await lstat(storage.directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new InputError("会话保存目录无效");
  await chmod(storage.directory, 0o700);
  const directory = await realpath(storage.directory);
  if (storage.file !== undefined) {
    if (typeof storage.file !== "string" || !/^[A-Za-z0-9_.-]+\.jsonl$/.test(basename(storage.file))) throw new InputError("会话记录引用无效");
    const file = resolve(directory, storage.file);
    if (dirname(file) !== directory) throw new InputError("会话记录超出允许目录");
    try { return { file, bindingHash, ...await load(file, cwd, bindingHash, false) }; }
    catch (error) {
      const { code, reason } = objectFields(error);
      if (code === "ENOENT") throw new InputError("会话记录不存在，不能建立替代会话");
      if (reason === "session_header_invalid" || reason === "session_binding_mismatch") throw new InputError("会话绑定不匹配，不能恢复其他任务的历史");
      throw new InputError("会话记录无效，不能恢复");
    }
  }
  // Persist the reference and its binding before the first prompt, even if cancelled immediately.
  const timestamp = new Date().toISOString(), sessionId = randomUUID();
  const file = resolve(directory, timestamp.replace(/[:.]/g, "-") + "_" + sessionId + ".jsonl");
  const header = { type: "session", version: EXECUTION_HISTORY_VERSION, id: sessionId, timestamp, cwd };
  const binding: Entry = { type: "custom", id: newId(), parentId: null, timestamp, customType: BINDING_ENTRY, data: { version: 1, bindingHash } };
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(header) + "\n" + JSON.stringify(binding) + "\n");
    return { file, sessionId, bindingHash, path: [binding] as Entry[], stat: await handle.stat(), needsNewline: false };
  } finally { await handle.close(); }
}

function projection(path: Entry[]): ProjectedMessage[] {
  const checkpoint = path.findLastIndex(entry => entry.type === "compaction");
  const boundary = path.findLastIndex(entry => entry.type === "compaction" || entry.type === "context_edit");
  const result: ProjectedMessage[] = [];
  const summary = path[checkpoint];
  let from = 0;
  if (summary?.type === "compaction") {
    from = path.findIndex(entry => entry.id === summary.firstKeptEntryId);
    if (from < 0 || from > checkpoint) throw new InputError("会话压缩边界无效");
    const timestamp = Date.parse(summary.timestamp);
    if (summary.systemMessage) result.push({ id: summary.id, message: summary.systemMessage });
    const message = { role: "compactionSummary", summary: summary.summary, timestamp, tokensBefore: summary.tokensBefore };
    result.push({ id: summary.id, message });
  }
  const changes = new Map<string, Extract<Entry, { type: "context_edit" }>["replacement"]>();
  for (const entry of path.slice(from)) if (entry.type === "context_edit") changes.set(entry.targetId, entry.replacement);
  for (let index = from; index < path.length; index++) {
    const entry = path[index]!;
    let message: Message;
    switch (entry.type) {
      case "message": message = entry.message; break;
      case "custom_message":
        message = Object.assign({ role: "custom", content: entry.content, timestamp: Date.parse(entry.timestamp) },
          { customType: entry.customType, display: entry.display, details: entry.details });
        break;
      case "branch_summary":
        message = Object.assign({ role: "branchSummary", summary: entry.summary, timestamp: Date.parse(entry.timestamp) }, { fromId: entry.fromId });
        break;
      default: continue;
    }
    if (message.role === "system" && index < checkpoint) continue;
    const change = changes.get(entry.id);
    if (change === null) continue;
    if (change) {
      const content = change.content;
      message = { ...message, content: typeof content === "string" && ["assistant", "toolResult"].includes(message.role)
        ? [{ type: "text", text: content }] : content };
    }
    result.push({ id: entry.id, message, canUseUsage: index > boundary });
  }
  return result;
}

function systemSnapshot(view: ProjectedMessage[]) {
  const content: string[] = [], sections = new Map<string, string>(), tools = new Map<string, UnknownRecord>();
  let present = false;
  for (const { message } of view) {
    if (message.role !== "system") continue;
    present = true;
    const text = typeof message.content === "string" ? message.content : message.content?.map(part => part.type === "text" ? part.text : "").join("");
    if (text) content.push(text);
    const { toolsAdded, toolsRemoved, sections: changes } = objectFields(message);
    for (const [key, value] of Object.entries(objectFields(changes))) {
      if (typeof value === "string") sections.set(key, value);
      else if (value === null) sections.delete(key);
    }
    if (isArray(toolsRemoved)) for (const item of toolsRemoved) tools.delete(String(objectFields(item).name));
    if (isArray(toolsAdded)) for (const item of toolsAdded) {
      if (!isRecord(item) || typeof item.name !== "string") throw new InputError("会话工具记录无效");
      tools.set(item.name, item);
    }
  }
  return present ? { role: "system", content: content.join("\n\n"), timestamp: Date.now(),
    ...(sections.size ? { sections: Object.fromEntries(sections) } : {}), toolsAdded: [...tools.values()] } : undefined;
}

export async function openExecutionHistory({ cwd, storage }: OpenOptions) {
  const bound = storage && await openBoundFile(cwd, storage);
  const path = bound?.path ?? [];
  const leaf = () => path.at(-1)?.id ?? null;
  const append = (data: EntryData, next?: EntryData) => {
    const timestamp = new Date().toISOString();
    const entry: Entry = { ...data, id: newId(), timestamp, parentId: leaf() };
    const entries: Entry[] = [entry];
    if (next) entries.push({ ...next, id: newId(), timestamp, parentId: entry.id });
    if (bound) {
      // Never append to a replaced file, an externally extended branch or a new link.
      const fd = openSync(bound.file, constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0));
      try {
        if (!same(bound.stat, fstatSync(fd))) throw new InputError("会话文件已变化，停止追加记录");
        const text = (bound.needsNewline ? "\n" : "") + entries.map(row => JSON.stringify(row)).join("\n") + "\n";
        writeFileSync(fd, text);
        const after = fstatSync(fd);
        if (after.size !== bound.stat.size + Buffer.byteLength(text) || after.nlink !== 1) throw new InputError("会话文件已变化，停止追加记录");
        bound.needsNewline = false;
        bound.stat = after;
      } finally { closeSync(fd); }
    }
    path.push(...entries);
    return entry.id;
  };
  const appendMessage = <T extends SessionMessage>(message: T) =>
    append({ type: "message", message: structuredClone({ ...message, timestamp: message.timestamp ?? Date.now() }) });
  return {
    sessionId: bound?.sessionId ?? randomUUID(), file: bound?.file, bindingHash: bound?.bindingHash,
    get leafId() { return leaf(); },
    branch(id: string) {
      const position = path.findIndex(entry => entry.id === id);
      if (position < 0) throw new InputError("会话分支不存在");
      path.length = position + 1;
    },
    messages(): ContextEvent["messages"] { return structuredClone(projection(path).map(item => item.message)); },
    workView() {
      if (!bound) throw new InputError("任务进度需要绑定原会话");
      const last = path.findLast(entry => entry.type === "compaction");
      const memory = last?.work && checkedWorkMemory(last.work, last.summary, bound.bindingHash, path, last.id, last.firstKeptEntryId);
      const parent = leaf();
      return { entries: structuredClone(projection(path)), memory, bindingHash: bound.bindingHash,
        commit(draft: Omit<WorkCheckpoint, "digest">, summary: string, firstKeptEntryId: string, tokensBefore: number) {
          if (leaf() !== parent || !path.some(entry => entry.id === firstKeptEntryId && entry.type === "message"))
            throw new InputError("生成任务摘要时会话已改变");
          const work = { ...draft, digest: workDigest(draft, summary, path, firstKeptEntryId) };
          checkedWorkMemory(work, summary, bound.bindingHash, path, null, firstKeptEntryId);
          const systemMessage = systemSnapshot(projection(path));
          append({ type: "compaction", summary, firstKeptEntryId, tokensBefore, work, ...(systemMessage ? { systemMessage } : {}) });
        } };
    },
    appendMessage,
    appendCustom(customType: string, data: unknown) {
      if (customType === BINDING_ENTRY) throw new InputError("不能替换会话绑定");
      append({ type: "custom", customType, data: structuredClone(data) });
    },
    lastCustom(type: string) {
      const found = path.findLast(entry => entry.type === "custom" && entry.customType === type);
      return found?.type === "custom" ? structuredClone(found.data) : undefined;
    },
    hideMessage(targetId: string) {
      if (!path.some(entry => entry.id === targetId && entry.type === "message" && entry.message.role !== "system"))
        throw new InputError("隐藏的消息不在当前会话分支");
      append({ type: "context_edit", targetId, replacement: null });
    },
    setThinkingLevel(thinkingLevel: string) {
      const last = path.findLast(entry => entry.type === "thinking_level_change");
      if (last?.thinkingLevel !== thinkingLevel) append({ type: "thinking_level_change", thinkingLevel });
    },
    setSystem(prompt: string, tools: readonly NeumaTool[]) {
      const previous = systemSnapshot(projection(path));
      const declarations = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
      // v3 folds named sections by key. Plain system content is additive and cannot revoke a former prompt.
      const sections: Record<string, string | null> = {};
      for (const name of Object.keys(previous?.sections ?? {})) if (name !== "preamble") sections[name] = null;
      if (previous?.sections?.preamble !== prompt) sections.preamble = prompt;
      const toolsChanged = JSON.stringify(previous?.toolsAdded ?? []) !== JSON.stringify(declarations);
      if (!toolsChanged && !Object.keys(sections).length) return;
      const toolsRemoved = toolsChanged && previous?.toolsAdded.map(({ name }) => ({ name }));
      appendMessage({ role: "system", content: "", sections, ...(toolsChanged ? { toolsAdded: declarations } : {}),
        ...(toolsRemoved && toolsRemoved.length ? { toolsRemoved } : {}) });
    },
    shouldCompact({ contextWindow, reserveTokens }: { contextWindow: number; reserveTokens: number }) {
      return path.at(-1)?.type !== "compaction" && contextTokens(projection(path)) > contextWindow - reserveTokens;
    },
    async compact(options: CompactionOptions & { omitLastFailure?: boolean }) {
      const last = path.at(-1);
      if (!last || last.type === "compaction") return;
      if (options.omitLastFailure && !(last.type === "message" && last.message.role === "assistant" && last.message.stopReason === "error"))
        throw new InputError("待恢复的失败请求与当前会话不匹配");
      const view = projection(options.omitLastFailure ? path.slice(0, -1) : path);
      const result = await summarizeHistory(view, options);
      if (!result) return;
      options.signal?.throwIfAborted();
      if (leaf() !== last.id) throw new InputError("摘要生成时会话已变化，未保存摘要");
      const systemMessage = systemSnapshot(view);
      const checkpoint = { type: "compaction" as const, ...result, ...(systemMessage ? { systemMessage } : {}) };
      // A rejected/empty summary must not hide the real overflow error. Commit both rows together.
      if (options.omitLastFailure) append(checkpoint, { type: "context_edit", targetId: last.id, replacement: null });
      else append(checkpoint);
      return result;
    },
  };
}
