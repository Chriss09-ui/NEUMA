import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { agentId } from "../agents/agent-storage.mjs";
import type { PrototypeAgents } from "../agents/agent-prototype.mjs";
import type { AgentDefinition } from "../agents/prototype-port.mjs";
import type { Schedule, ScheduleRun, ScheduleTarget, ScheduleView } from "../contracts/schedules.mjs";
import { InputError } from "../requirements/core.mjs";
import { isArray, isInteger, objectFields } from "../runtime/type-boundary.mjs";
import { atomicJSON, readJSON } from "./service-files.mjs";
import { nextOccurrence, timing } from "./schedule-time.mjs";

type State = Pick<ScheduleView, "schedules" | "runs">;
type Body = Record<string, unknown>;
const maxJobs = 50, maxRuns = 60, resultLimit = 12000;
const invalid = () => new InputError("定时任务记录无效，调度已暂停。请保留原文件并检查工作空间。");
const changed = () => new InputError("助手不可用或版本已更改，请编辑计划并重新确认助手。");
const interrupted = "上次运行中断，未自动重试。请核对已执行的操作。";

function field(value: unknown, limit: number) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0")) throw invalid();
  return value;
}
function timestamp(value: unknown) {
  if (!isInteger(value) || value < 0 || !Number.isFinite(new Date(value).getTime())) throw invalid();
  return value;
}
function readState(value: unknown): State {
  const { version, schedules, runs } = objectFields(value);
  if (version !== 1 || !isArray(schedules) || !isArray(runs) || schedules.length > maxJobs || runs.length > maxRuns) throw invalid();
  const saved = schedules.map(item => {
    const { id, title, message, agentName, delivery, nextAt } = objectFields(item);
    const rule = timing(item);
    if (nextAt !== null && nextOccurrence(rule, timestamp(nextAt) - 1) !== nextAt) throw invalid();
    return { ...rule, id: agentId(id), agentId: agentId(objectFields(item).agentId), title: field(title, 80),
      message: field(message, 4000), agentName: field(agentName, 480), delivery: field(delivery, 512),
      nextAt: nextAt === null ? null : timestamp(nextAt) };
  });
  const history = runs.map((item): ScheduleRun => {
    const { id, scheduleId, title, agentName, due, ended, status, result, read } = objectFields(item);
    if (status !== "running" && status !== "complete" && status !== "failed" && status !== "cancelled"
      && status !== "interrupted" && status !== "missed" || typeof read !== "boolean"
      || (status === "running") !== (ended === null) || typeof result !== "string" || result.length > resultLimit) throw invalid();
    return { id: agentId(id), scheduleId: agentId(scheduleId), title: field(title, 80), agentName: field(agentName, 480),
      due: timestamp(due), ended: ended === null ? null : timestamp(ended), status, result, read };
  });
  if (new Set(saved.map(s => s.id)).size !== saved.length || new Set(history.map(r => r.id)).size !== history.length) throw invalid();
  return { schedules: saved, runs: history };
}

export function validateScheduleView(value: unknown): ScheduleView | null {
  try {
    const { schedules, runs, agents, unread, latest } = objectFields(value);
    const state = readState({ version: 1, schedules, runs });
    if (!isArray(agents) || !isInteger(unread) || unread < 0 || (latest !== null && typeof latest !== "string")) return null;
    const targets: ScheduleTarget[] = agents.map(item => {
      const { agentId: id, agentName, delivery: version } = objectFields(item);
      return { agentId: agentId(id), agentName: field(agentName, 480), delivery: field(version, 512) };
    });
    const actualUnread = state.runs.filter(r => r.ended !== null && !r.read);
    return { ...state, agents: targets, unread: actualUnread.length, latest: actualUnread[0]?.id ?? null };
  } catch {
    return null;
  }
}

function delivery(agent: AgentDefinition) {
  return [agent.revision, agent.architectureRef?.version, agent.architectureRef?.candidateHash, agent.execution?.codeHash].join(":");
}

export interface ScheduleHost {
  targets(): ScheduleTarget[];
  execute(job: Schedule, sessionId: string, signal: AbortSignal): Promise<string>;
}
export function scheduleHost(agents: PrototypeAgents, ready: () => Promise<void>): ScheduleHost {
  return {
    targets() {
      return [...agents.agents.values()].filter(agent => agent.architectureRef && !agent.dataRecoveryRequired
        && !agents.removing.has(agent.id) && !agents.builds.has(agent.id) && !agents.dataTransitions.has(agent.id))
        .map(agent => ({ agentId: agent.id, agentName: agent.profile?.name || agent.name, delivery: delivery(agent) }));
    },
    async execute(job, sessionId, signal) {
      await ready();
      signal.throwIfAborted();
      const agent = agents.agents.get(job.agentId);
      if (!agent || delivery(agent) !== job.delivery || agent.dataRecoveryRequired || agents.dataTransitions.has(job.agentId)) throw changed();
      const result = await agents.prompt({ agentId: job.agentId, message: job.message, sessionId }, undefined, { signal, expectedAgent: agent });
      return result.reply;
    }
  };
}

export class Schedules {
  private file: string;
  private state: State = { schedules: [], runs: [] };
  private chain = Promise.resolve();
  private stopped = false;
  private damaged = false;
  private timer?: NodeJS.Timeout;
  private active = new Map<string, { abort: AbortController; done: Promise<void> }>();

  constructor(dataDir: string, private host: ScheduleHost, private now = Date.now) {
    this.file = join(dataDir, "schedules.json");
  }

  async start() {
    try {
      const missing = Symbol();
      const value = await readJSON(this.file, missing);
      if (value !== missing) this.state = readState(value);
      const orphaned = this.state.runs.filter(r => r.status === "running");
      for (const run of orphaned) Object.assign(run, { status: "interrupted", read: false, ended: this.now(), result: interrupted });
      if (orphaned.length) await this.save(this.state);
      if (this.stopped) return;
      this.timer = setInterval(() => this.poll(), 10000);
      this.timer.unref();
      this.poll();
    } catch { this.damaged = true; }
  }

  private poll() {
    if (!this.stopped && !this.damaged && this.state.schedules.some(j => j.nextAt !== null && j.nextAt <= this.now()))
      void this.tick().catch(() => { this.damaged = true; });
  }

  private serial<T>(work: () => Promise<T>) {
    const next = this.chain.then(work);
    this.chain = next.then(() => {}, () => {});
    return next;
  }

  private async save(next: State) {
    try { await atomicJSON(this.file, { version: 1, ...next }); }
    catch {
      this.damaged = true;
      throw new InputError("定时任务记录写入失败，调度已暂停。请检查磁盘后重启。");
    }
    this.state = next;
  }

  summary() {
    if (this.damaged) throw invalid();
    const unread = this.state.runs.filter(r => r.ended !== null && !r.read);
    return { unread: unread.length, latest: unread[0]?.id ?? null };
  }

  view(): ScheduleView {
    return { ...this.summary(), ...this.state, agents: this.host.targets() };
  }

  private target(input: Body) {
    const target = this.host.targets().find(a => a.agentId === input.agentId && a.delivery === input.delivery);
    if (!target) throw changed();
    return target;
  }

  async change(input: Body) {
    return this.serial(async () => {
      if (this.stopped || this.damaged) throw invalid();
      const next = structuredClone(this.state), now = this.now();
      const { action, id } = input;
      const job = next.schedules.find(j => j.id === id);
      if (action === "read") {
        if (!isArray(input.ids) || input.ids.length > maxRuns) throw new InputError("请指定已读通知。");
        for (const run of next.runs) if (run.ended !== null && input.ids.includes(run.id)) run.read = true;
      } else if (action === "cancel") {
        const task = this.active.get(agentId(id));
        if (!task) throw new InputError("这次运行已结束。");
        task.abort.abort();
        return this.view();
      } else {
        if (action !== "create" && !job) throw new InputError("计划已变化，请刷新后重试。");
        if (job && next.runs.some(r => r.scheduleId === job.id && r.status === "running"))
          throw new InputError("请先停止本次运行，或等待运行结束。");
        if (action === "create" || action === "edit") {
          if (action === "create" && next.schedules.length >= maxJobs) throw new InputError("每个工作空间最多保留 50 个计划。");
          const { title, message } = input;
          if (typeof title !== "string" || !title.trim() || title.length > 80 || title.includes("\0")
            || typeof message !== "string" || !message.trim() || message.length > 4000 || message.includes("\0"))
            throw new InputError("请填写任务名称和指令，分别不超过 80 和 4000 字。");
          const rule = timing(input), nextAt = nextOccurrence(rule, now);
          if (nextAt === null) throw new InputError("请选择未来的有效时间。");
          const saved = { ...rule, ...this.target(input), id: randomUUID(), title: title.trim(), message: message.trim(), nextAt };
          if (action === "edit" && job) next.schedules.splice(next.schedules.indexOf(job), 1, saved);
          else next.schedules.unshift(saved);
        } else if (job && action === "delete") next.schedules.splice(next.schedules.indexOf(job), 1);
        else if (job && action === "pause") job.nextAt = null;
        else if (job && action === "resume") {
          this.target({ ...job });
          job.nextAt = nextOccurrence(job, now);
          if (job.nextAt === null) throw new InputError("原定时间已过，请编辑后重新安排。");
        } else throw new InputError("未知的定时任务操作。");
      }
      await this.save(next);
      return this.view();
    });
  }

  // Claim the occurrence and advance its cursor on disk before any model or tool invocation.
  async tick() {
    const started = await this.serial(async () => {
      if (this.stopped || this.damaged) return [];
      const now = this.now(), next = structuredClone(this.state);
      const due = next.schedules.filter(j => j.nextAt !== null && j.nextAt <= now
        && !next.runs.some(r => r.scheduleId === j.id && r.status === "running"))
        .sort((a, b) => a.nextAt! - b.nextAt!).slice(0, 2 - this.active.size);
      if (!due.length) return [];
      const claims = due.map(job => {
        const due = job.nextAt!, missed = now - due > 15 * 60000;
        const stale = !this.host.targets().some(a => a.agentId === job.agentId && a.delivery === job.delivery);
        job.nextAt = stale ? null : nextOccurrence(job, now);
        const run: ScheduleRun = { id: randomUUID(), scheduleId: job.id, title: job.title, agentName: job.agentName, due,
          status: stale ? "failed" : missed ? "missed" : "running", ended: missed || stale ? now : null, read: false,
          result: stale ? changed().message : missed ? "错过执行时间超过 15 分钟，已跳过本次。" : "" };
        next.runs.unshift(run);
        return { job, run };
      });
      while (next.runs.length > maxRuns) next.runs.splice(next.runs.findLastIndex(r => r.status !== "running"), 1);
      await this.save(next);
      return claims.filter(c => c.run.status === "running").map(({ job, run }) => {
        const abort = new AbortController();
        if (this.stopped) abort.abort();
        const done = this.perform(job, run.id, abort.signal).finally(() => this.active.delete(run.id));
        this.active.set(run.id, { abort, done });
        return done;
      });
    });
    await Promise.all(started);
  }

  private async perform(job: Schedule, id: string, signal: AbortSignal) {
    let status: ScheduleRun["status"] = "complete", result = "";
    try {
      signal.throwIfAborted();
      result = await this.host.execute(job, id, signal);
      if (result.length > resultLimit) result = result.slice(0, resultLimit - 10) + "…（已截断）";
    } catch (error) {
      status = this.stopped ? "interrupted" : signal.aborted ? "cancelled" : "failed";
      result = this.stopped ? interrupted : signal.aborted ? "已停止，已执行的操作保留。"
        : error instanceof InputError ? error.message.slice(0, 500) : "运行失败，请检查模型、连接和助手的运行记录。";
    }
    await this.serial(async () => {
      const next = structuredClone(this.state);
      const run = next.runs.find(r => r.id === id)!;
      Object.assign(run, { status, result, ended: this.now() });
      next.runs = [run, ...next.runs.filter(r => r.id !== id)];
      await this.save(next);
    });
  }

  async close() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.chain;
    for (const task of this.active.values()) task.abort.abort();
    await Promise.all([...this.active.values()].map(task => task.done));
    await this.chain;
  }
}
