import type { DevelopmentInput, DevelopmentRecord } from "../contracts/storage.mjs";
import type { AgentStoragePort } from "../runtime/storage-port.mjs";
import { isPlainRecord, isInteger, errorField, objectFields } from "../runtime/type-boundary.mjs";
import { readdir } from "node:fs/promises";
import { InputError } from "../requirements/core.mjs";
import { hashValue } from "./development-contract.mjs";
import { AgentStorage } from "../agents/agent-storage.mjs";
import { readDevelopmentRunRecord } from "./development-record.mjs";
import { interruptProbes } from "./page-probe-record.mjs";

function safeId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(value)) throw new InputError("研发记录标识无效");
  return value;
}

function checkedRecord(value: unknown, options: { stored: true }): DevelopmentRecord;
function checkedRecord(value: unknown, options?: { stored?: false }): DevelopmentInput;
function checkedRecord(value: unknown, { stored = false } = {}): DevelopmentInput | DevelopmentRecord {
  if (!isPlainRecord(value)) throw new InputError("研发记录必须为对象");
  safeId(value.id); safeId(value.agentId);
  if (value.version !== undefined && (!isInteger(value.version) || value.version < 1)) throw new InputError("研发版本无效");
  if (typeof value.status !== "string" || !value.status.trim()) throw new InputError("研发记录缺少状态");
  if (stored && (!isInteger(value.revision) || value.revision < 1
    || typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt))
    || typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt)))) throw new InputError("研发记录版本或时间无效");
  hashValue(value);
  return structuredClone(value) as DevelopmentInput | DevelopmentRecord;
}

export class DevelopmentStore {
  readonly storage: AgentStoragePort;
  records = new Map<string, DevelopmentRecord>();
  persistence: Promise<void>;
  readonly ready: Promise<void>;
  constructor({ dataDir, storage }: { dataDir: string; storage?: AgentStoragePort }) {
    if (typeof dataDir !== "string" || !dataDir || dataDir.includes("\0")) throw new InputError("研发存储目录无效");
    this.storage = storage ?? new AgentStorage({ dataDir });
    this.persistence = Promise.resolve();
    this.ready = this.load();
    this.ready.catch(() => {});
  }

  async directory(agentId: string, { create = false } = {}) { return this.storage.directory(agentId, "development/records", { create }); }

  async write(record: DevelopmentRecord) {
    try {
      await this.storage.writeJson(record.agentId, `development/records/${record.id}.json`, record);
    } catch {
      throw new InputError("研发记录未能保存，请检查本机存储后重试；已有记录保留");
    }
  }

  async load() {
    await this.storage.ready;
    const records = new Map<string, DevelopmentRecord>();
    for (const agentId of await this.storage.agentIds()) {
      if (await this.storage.readJson(agentId, "deleted.json")) continue;
      let directory, entries;
      try {
        directory = await this.directory(agentId);
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (errorField(error, "code") === "ENOENT") continue;
        throw new InputError("研发记录目录无法读取，请保留原文件并检查后重试");
      }
      for (const entry of entries.filter((item) => item.name.endsWith(".json") && !item.name.startsWith(".pending-"))) {
        try {
          if (!entry.isFile() || entry.isSymbolicLink()) throw new Error("invalid record file");
          safeId(entry.name.slice(0, -5));
          const record = checkedRecord(await this.storage.readJson(agentId, `development/records/${entry.name}`), { stored: true });
          if (entry.name !== `${record.id}.json` || record.agentId !== agentId || records.has(record.id)) throw new Error("invalid identity");
          records.set(record.id, record);
        } catch {
          throw new InputError("研发记录已损坏或无法读取，请保留原文件并修复后重试");
        }
      }
    }
    for (const record of records.values()) {
      if (record.status !== "running") continue;
      if (record.pageProbes !== undefined) interruptProbes(readDevelopmentRunRecord(record));
      record.status = "interrupted";
      record.summary = "上次研发在完成前中断，已保留进度和预算，可核实检查点后继续。";
      record.updatedAt = new Date().toISOString();
      record.revision++;
      await this.write(record);
    }
    this.records = records;
  }

  queue<T>(operation: () => T | PromiseLike<T>): Promise<T> {
    const task = this.persistence.then(async () => { await this.ready; return operation(); });
    this.persistence = task.then(() => {}, () => {});
    return task;
  }

  create<T extends DevelopmentInput>(value: T): Promise<Omit<T, "revision" | "createdAt" | "updatedAt"> & { revision: number; createdAt: string; updatedAt: string }>;
  create(value: unknown): Promise<DevelopmentRecord>;
  create(value: unknown) {
    const snapshot = checkedRecord(value);
    return this.queue(async () => {
      if (this.records.has(snapshot.id)) throw new InputError("这个研发批次已经存在");
      const latest = Math.max(0, ...[...this.records.values()].map((record) => Date.parse(record.createdAt)));
      const now = new Date(Math.max(Date.now(), latest + 1)).toISOString();
      const saved = { ...snapshot, revision: 1, createdAt: now, updatedAt: now };
      await this.write(saved);
      this.records.set(saved.id, saved);
      return structuredClone(saved);
    });
  }

  save<T extends DevelopmentRecord>(value: T, options?: { expectedRevision?: unknown }): Promise<Omit<T, "revision" | "createdAt" | "updatedAt"> & { revision: number; createdAt: string; updatedAt: string }>;
  save(value: unknown, options?: { expectedRevision?: unknown }): Promise<DevelopmentRecord>;
  save(value: unknown, { expectedRevision = objectFields(value).revision }: { expectedRevision?: unknown } = {}) {
    const snapshot = checkedRecord(value);
    if (expectedRevision !== undefined && (!isInteger(expectedRevision) || expectedRevision < 1)) throw new InputError("研发记录的预期版本无效");
    return this.queue(async () => {
      const current = this.records.get(snapshot.id);
      if (!current) throw new InputError("研发批次不存在，不能保存迟到结果");
      if (current.agentId !== snapshot.agentId || current.version !== snapshot.version) throw new InputError("研发批次的 Agent 或版本绑定不能改变");
      if (expectedRevision !== undefined && expectedRevision !== current.revision) {
        const error = new InputError("研发记录已更新，不能覆盖较新的状态");
        Object.assign(error, { code: "DEVELOPMENT_REVISION_CONFLICT" });
        throw error;
      }
      const saved = { ...snapshot, revision: current.revision + 1, createdAt: current.createdAt, updatedAt: new Date().toISOString() };
      await this.write(saved);
      this.records.set(saved.id, saved);
      return structuredClone(saved);
    });
  }

  async get(agentId: string) { return (await this.list(agentId))[0] ?? null; }

  async getRun(id: string) {
    safeId(id); await this.ready; await this.persistence;
    return structuredClone(this.records.get(id) ?? null);
  }

  async list(agentId: string) {
    safeId(agentId); await this.ready; await this.persistence;
    return structuredClone([...this.records.values()].filter((record) => record.agentId === agentId)
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt)));
  }

  remove(agentId: string) {
    safeId(agentId);
    return this.queue(async () => {
      const records = [...this.records.values()].filter((record) => record.agentId === agentId);
      for (const record of records) {
        try { await this.storage.removeFile(agentId, `development/records/${record.id}.json`); }
        catch { throw new InputError("研发记录未能移除，已保留尚未移除的记录和工作目录"); }
        this.records.delete(record.id);
      }
    });
  }
}
