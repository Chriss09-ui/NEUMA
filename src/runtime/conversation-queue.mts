import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChatDomain, ChatInput, ChatRun, ChatScope, QueueView } from "../contracts/conversation-queue.mjs";
import { InputError } from "../requirements/core.mjs";
import { errorField, isArray, isInteger, isRecord, objectFields } from "./type-boundary.mjs";
import type { SteeringPort } from "./execution-port.mjs";

export function queueId(value: unknown): string {
  if (typeof value !== "string" || !/^[\w-]{1,120}$/.test(value)) throw new InputError("对话或执行编号无效");
  return value;
}
export function queueScope(domain: unknown, conversationId: unknown, agentId?: unknown): ChatScope {
  if (domain !== "main" && domain !== "agent" && domain !== "project") throw new InputError("不支持此类会话");
  return { domain, conversationId: queueId(conversationId), ...(domain === "agent" ? { agentId: queueId(agentId) } : {}) };
}
export const queueKey = (scope: ChatScope) => createHash("sha256").update(JSON.stringify(scope)).digest("hex");
function attachments(domain: ChatDomain, ids: unknown) {
  if (!isArray(ids) || ids.length > (domain === "project" ? 0 : 10) || new Set(ids).size !== ids.length)
    throw new InputError("请检查本条消息的附件");
  return ids.map(queueId);
}
function content(value: unknown, refs: string[]) {
  if (typeof value !== "string" || value.length > 12000 || (!value.trim() && !refs.length)) throw new InputError("请提供消息或附件，文字不超过 12000 字");
  return value.trim();
}
type Snapshot = QueueView & { mutations: Record<string, string> };
const invalid = () => new InputError("会话队列记录无效，请核对本机记录");
function checkSnapshot(raw: unknown, scope: ChatScope): asserts raw is Snapshot {
  if (!isRecord(raw) || raw.version !== 1 || JSON.stringify(raw.scope) !== JSON.stringify(scope)
    || !isInteger(raw.revision) || raw.revision < 1 || !isRecord(raw.mutations) || typeof raw.paused !== "boolean"
    || typeof raw.canSteer !== "boolean" || !isArray(raw.waiting) || !isArray(raw.runs) || !raw.runs.length) throw invalid();
  queueId(raw.generation);
  if (raw.sessionId !== undefined) queueId(raw.sessionId);
  if (raw.offset !== undefined && (!isInteger(raw.offset) || raw.offset < 0)) throw invalid();
  if (raw.definition !== undefined && typeof raw.definition !== "string") throw invalid();
  const check = (item: unknown) => {
    if (!isRecord(item) || !isInteger(item.sequence) || !["steer", "follow_up"].includes(String(item.mode))) throw invalid();
    queueId(item.id); queueId(item.target); content(item.message, attachments(scope.domain, item.attachmentIds));
  };
  raw.waiting.forEach(check);
  for (const run of raw.runs) {
    if (!isRecord(run) || (run.label !== undefined && typeof run.label !== "string") || (run.phase !== undefined && typeof run.phase !== "string")
      || !isArray(run.steering) || typeof run.reply !== "string" || typeof run.message !== "string"
      || (run.error !== undefined && typeof run.error !== "string")
      || !["running", "complete", "cancelled", "failed", "interrupted"].includes(String(run.status))) throw invalid();
    queueId(run.id); attachments(scope.domain, run.attachmentIds); run.steering.forEach(check);
  }
}
const agentPrefix = (id: string) => createHash("sha256").update(id).digest("hex") + "-";
export class QueueStore {
  private directory: string;
  constructor(dataDir: string) { this.directory = join(dataDir, "conversation-queues"); }
  private async prepare() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.directory)).isDirectory()) throw invalid();
  }
  private async path(scope: ChatScope) {
    await this.prepare();
    return join(this.directory, (scope.agentId ? agentPrefix(scope.agentId) : "") + queueKey(scope) + ".json");
  }
  async removeAgent(id: string) {
    await this.prepare();
    const prefix = agentPrefix(id);
    for (const name of await readdir(this.directory)) {
      if (name.startsWith(prefix) && /^[a-f0-9]{64}\.json$/.test(name.slice(prefix.length)))
        await rm(join(this.directory, name), { force: true });
    }
  }
  async read(scope: ChatScope) {
    const path = await this.path(scope);
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) throw invalid();
      const data: unknown = JSON.parse(await readFile(path, "utf8"));
      checkSnapshot(data, scope);
      return data;
    } catch (error) { if (errorField(error, "code") === "ENOENT") return null; throw invalid(); }
  }
  async write(data: Snapshot) {
    const path = await this.path(data.scope), temp = path + "." + randomUUID();
    const body = JSON.stringify(data);
    if (Buffer.byteLength(body) > 8 * 1024 * 1024) throw new InputError("对话队列过大，请先处理已有消息");
    try { await writeFile(temp, body, { flag: "wx", mode: 0o600 }); await rename(temp, path); }
    finally { await rm(temp, { force: true }); }
  }
  async remove(scope: ChatScope) { await rm(await this.path(scope), { force: true }); }
}

export type SteeringUpdate = Awaited<ReturnType<SteeringPort["take"]>>[number];
export interface ConversationRun {
  bind(version: string): void;
  pause(): void;
  seal(): void;
  steering(project: (inputs: ChatInput[]) => Promise<SteeringUpdate[]>): SteeringPort;
}

export class ConversationQueue {
  private data: Snapshot | null = null;
  private loaded = false;
  private tail: Promise<unknown> = Promise.resolve();
  private incoming = 0;
  private sealed = false;
  private paused = false;
  private binding: string | undefined;
  private partial = "";
  private status: Pick<ChatRun, "label" | "phase"> = {};
  constructor(readonly scope: ChatScope, private store: QueueStore) {}
  get active() { return this.data?.runs.at(-1)?.status === "running"; }
  get current() { return this.data?.runs.at(-1)?.id; }

  // Serialize acceptance with the final drain. No lock spans a tool or a model request.
  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const work = this.tail.then(async () => {
      if (!this.loaded) {
        const saved = await this.store.read(this.scope);
        const last = saved?.runs.at(-1);
        if (saved && last?.status === "running") {
          last.status = "interrupted"; last.error = "上次执行中断，请检查已有结果后继续。";
          saved.paused = true; saved.canSteer = false; saved.revision++;
          await this.store.write(saved);
        }
        this.data = saved; this.loaded = true;
      }
      return fn();
    });
    this.tail = work.catch(() => {});
    return work;
  }
  private async save(next: Snapshot) {
    next.revision++;
    await this.store.write(next);
    this.data = next;
  }
  private view(): QueueView | null {
    if (!this.data) return null;
    const { mutations: _, ...view } = structuredClone(this.data);
    if (this.sealed) view.canSteer = false;
    const run = view.runs.at(-1)!;
    if (run.status === "running") Object.assign(run, this.status, { reply: this.partial });
    return view;
  }
  snapshot() { return this.lock(async () => this.view()); }
  forget(remove: () => unknown) {
    return this.lock(async () => {
      if (this.active) throw new InputError("请先停止当前任务");
      const result = await remove();
      await this.store.remove(this.scope); this.data = null;
      return result;
    });
  }
  start(first: ChatRun, meta: Pick<QueueView, "offset" | "sessionId" | "definition">) {
    return this.lock(async () => {
      if (this.data?.waiting.some(item => item.id === first.id)) throw new InputError("请使用新的执行编号");
      if (this.data?.generation === first.id && !(this.scope.domain === "main" && this.data.runs[0]?.status === "failed")) throw new InputError("请求已经接收，请刷新查看执行结果");
      if (this.active) throw new InputError("当前会话正在处理，请等待完成或停止");
      const waiting = this.data?.waiting ?? [];
      await this.save({ version: 1, scope: this.scope, ...meta, generation: first.id, revision: 0,
        runs: [first], waiting, canSteer: true, paused: !!waiting.length, mutations: {} });
      this.partial = ""; this.status = {}; this.sealed = false; this.paused = false; this.binding = undefined;
    });
  }
  progress({ type, delta, label, phase }: Record<string, unknown>) {
    if (type === "status") this.status = { label: typeof label === "string" ? label : "", phase: typeof phase === "string" ? phase : "" };
    if (type === "text-start") { this.partial = ""; this.status = {}; }
    if (type === "text-delta" && typeof delta === "string") this.partial += delta;
  }
  control(runId: string): ConversationRun {
    const accepted = () => this.active && this.current === runId && !this.sealed &&
      this.data!.waiting.some(item => item.target === runId && item.mode === "steer");
    const pending = () => this.incoming ? this.lock(async () => accepted()) : accepted();
    return {
      bind: version => {
        if (this.binding !== undefined && this.binding !== version) throw new InputError("执行版本或连接已变化，请核对后重新发送");
        this.binding = version;
      },
      pause: () => { if (this.current === runId) this.paused = true; },
      seal: () => { if (this.current === runId) this.sealed = true; },
      steering: project => ({ pending, take: async final => {
        const batch = await this.lock(async () => {
          if (this.sealed || this.current !== runId || !this.active) return [];
          const entries = this.data!.waiting.filter(item => item.target === runId && item.mode === "steer");
          if (!entries.length && final) this.sealed = true;
          return structuredClone(entries);
        });
        if (!batch.length) return [];
        const projected = await project(batch);
        await this.lock(async () => {
          if (this.current !== runId || !this.active || this.sealed) throw new InputError("当前执行已结束");
          const next = structuredClone(this.data!);
          next.runs.at(-1)!.steering.push(...batch);
          next.waiting = next.waiting.filter(item => !batch.some(entry => entry.id === item.id));
          await this.save(next);
        });
        return projected;
      } }),
    };
  }
  async change(body: Record<string, unknown>, stop: () => void) {
    const steering = body.action === "enqueue" && body.mode === "steer" || body.action === "promote";
    if (steering) this.incoming++;
    try { return await this.lock(async () => {
      const next = structuredClone(this.data);
      if (!next || body.generation !== next.generation) throw new InputError("会话已变化，请重新查看队列");
      const id = queueId(body.mutationId), key = "m_" + id;
      const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
      if (Object.hasOwn(next.mutations, key)) {
        if (next.mutations[key] !== hash) throw new InputError("同一请求不能用于不同内容");
        return this.view();
      }
      const run = next.runs.at(-1)!;
      if (body.target !== run.id) throw new InputError("当前任务已变化，未修改新任务");
      const { action } = body;
      if (action === "enqueue") {
        if (!this.active || (body.mode !== "steer" && body.mode !== "follow_up")) throw new InputError("当前任务已结束，请重新发送");
        if (id === next.generation || next.waiting.some(item => item.id === id)) throw new InputError("请使用新的消息编号");
        if (next.waiting.length >= 64) throw new InputError("排队消息过多，请先处理已有消息");
        const refs = attachments(this.scope.domain, body.attachmentIds ?? []);
        next.waiting.push({ id, message: content(body.message, refs), attachmentIds: refs, target: run.id, mode: body.mode, sequence: next.revision });
      } else if (action === "stop") {
        if (!this.active) throw new InputError("任务已经结束");
        this.sealed = true; next.paused = true; next.canSteer = false; stop();
      } else {
        const entry = next.waiting.find(item => item.id === body.id);
        if (!entry || entry.mode === "steer" && this.active && entry.target === run.id && !this.sealed)
          throw new InputError("消息已经开始处理，请查看最新状态");
        if (action === "withdraw") next.waiting.splice(next.waiting.indexOf(entry), 1);
        else if (action === "edit") entry.message = content(body.message, entry.attachmentIds);
        else if (action === "promote" && this.active) {
          entry.mode = "steer"; entry.target = run.id; entry.sequence = next.revision;
          next.waiting.splice(next.waiting.indexOf(entry), 1); next.waiting.push(entry);
        } else if (action === "defer") entry.mode = "follow_up";
        else throw new InputError("当前操作不可用");
      }
      if (steering) {
        if (this.sealed || !next.canSteer) throw new InputError("当前阶段已结束，不能中途引导。请排队或稍后发送");
        const updates = [...run.steering, ...next.waiting.filter(i => i.target === run.id && i.mode === "steer")];
        if ([run.message, ...updates.map(i => i.message)].join("\n【中途引导】\n").length > 12000
          || run.attachmentIds.length + updates.reduce((n, i) => n + i.attachmentIds.length, 0) > 10)
          throw new InputError("本轮消息或附件已达上限，请改为排队");
      }
      next.mutations[key] = hash;
      await this.save(next); return this.view();
    }); } finally { if (steering) this.incoming--; }
  }
  finish(status: ChatRun["status"], reply?: string, error?: string, closing = false) {
    return this.lock(async () => {
      const next = structuredClone(this.data!), run = next.runs.at(-1)!;
      run.status = status; run.reply = reply ?? this.partial;
      if (error) run.error = error;
      next.canSteer = false;
      next.paused ||= this.paused || closing || status !== "complete" || next.waiting.some(item => item.mode === "steer");
      const input = next.paused ? undefined : next.waiting.shift();
      if (input) {
        next.runs.push({ id: input.id, message: input.message, attachmentIds: input.attachmentIds, status: "running", reply: "", steering: [] });
        next.canSteer = true;
      }
      await this.save(next);
      this.partial = ""; this.status = {}; this.sealed = !input;
      return input;
    });
  }
}
