import { lstat, mkdtemp, realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AgentStorage, agentId, discardStaging } from "./agent-storage.mjs";
import { AgentLibrary } from "./agent-library.mjs";
import { readAgentDefinition, type PrototypeAgents } from "./agent-prototype.mjs";
import type { AgentDefinition } from "./prototype-port.mjs";
import { ArchitectureDesigner } from "../architecture/architecture.mjs";
import { requiresDevelopment } from "../architecture/architecture-contract.mjs";
import { checkedPassedArchitecture, checkedStoredArchitectureRecord } from "../architecture/architecture-storage-boundary.mjs";
import { validateApplicationManifest } from "../applications/application-contract.mjs";
import { readDevelopmentRunRecord } from "../development/development-record.mjs";
import { validateDeliverySnapshot } from "../development/development-release.mjs";
import { DevelopmentStore } from "../development/development-store.mjs";
import { DevelopmentWorkspace, validateCodePath, writeSnapshotDirectory } from "../development/development-workspace.mjs";
import { validateRequirementReceipt } from "../requirements/consultation.mjs";
import { InputError } from "../requirements/core.mjs";
import { isArray, isRecord, objectFields } from "../runtime/type-boundary.mjs";

const invalid = () => new InputError("托管包与已交付的助手版本不一致，请重新核对。");
const conflict = () => new InputError("虚拟机上已有相同编号的助手或保留记录，未覆盖。");

export function hostingCandidates(agents: PrototypeAgents) {
  return [...agents.agents.values()].map(agent => ({
    id: agent.id, name: agent.profile?.name ?? agent.name, revision: agent.revision,
    blocked: agent.execution?.kind === "managed-service" ? "专属后台暂不支持 Linux"
      : agents.builds.has(agent.id) || agents.removing.has(agent.id) ? "正在更新"
      : agent.dataRecoveryRequired || !agent.architectureRef ? "等待恢复或交付" : ""
  }));
}

// Only the active delivery and its proof travel. Never walk the user's agent directory.
export async function exportDelivery(agents: PrototypeAgents, id: string, revision: unknown) {
  const original = agents.agents.get(agentId(id));
  if (!original || original.revision !== revision || agents.builds.has(id) || agents.removing.has(id)
    || original.execution?.kind === "managed-service") throw new InputError("助手已变化或不支持部署，请刷新后重试。");
  const active = await agents.getActiveRuntime(id);
  if (!active) throw new InputError("助手尚无可运行的交付版本。");
  const records = [active.architecture];
  while (records[0]!.instructionRevision) {
    const parent = await agents.architecture.getVersion(id, records[0]!.version - 1);
    if (!parent) throw invalid();
    records.unshift(parent);
  }
  const saved = await agents.storage.readJson(id, "requirements.json");
  const confirmationReceipt = saved?.name === original.name && isDeepStrictEqual(saved.draft, original.draft)
    && validateRequirementReceipt(original.draft, saved.confirmationReceipt) ? saved.confirmationReceipt : undefined;
  const agent = structuredClone(original);
  agent.memory = "";
  delete agent.dataMigrationRef;
  const files: Record<string, string> = Object.create(null);
  const run = agent.developmentRef ? await agents.readDevelopmentRun(agent.developmentRef.id) : null;
  if (run?.package) {
    await agents.development.workspace.validateSnapshot(run.package.snapshot, id, contents => {
      for (const [path, data] of contents) files[validateCodePath(path)] = data.toString("base64");
    });
  }
  if (original !== agents.agents.get(id) || agents.removing.has(id)) throw invalid();
  return { version: 1, agent, records, confirmationReceipt, run, files };
}

async function stageProgram(storage: AgentStorage, agent: AgentDefinition, input: unknown, files: unknown, signal: AbortSignal) {
  if (!agent.execution) {
    if (agent.developmentRef || input !== null) throw invalid();
    return null;
  }
  const run = readDevelopmentRunRecord(input), pkg = run.package, ref = agent.developmentRef;
  if (!ref || !pkg || !isRecord(files) || !/^[a-zA-Z0-9][\w-]{0,79}$/.test(run.id) || run.id !== ref.id
    || run.agentId !== agent.id || run.status !== "completed" || !["ready", "needs_connection"].includes(run.delivery)
    || pkg.runtime !== agent.execution.kind || pkg.buildId !== run.id || !isDeepStrictEqual(pkg.architectureRef, agent.architectureRef)
    || !isDeepStrictEqual(run.architectureRef, agent.architectureRef) || run.planHash !== ref.planHash
    || pkg.codeHash !== ref.codeHash || !/^[a-f0-9]{64}$/.test(pkg.codeHash) || pkg.snapshot.hash !== pkg.codeHash
    || pkg.entrypoint !== agent.execution.entrypoint || !["node-action", "node-json"].includes(agent.execution.kind)
    || Object.keys(files).length !== pkg.snapshot.files.length || pkg.snapshot.files.length > 401) throw invalid();
  const contents = new Map<string, Buffer>();
  for (const file of pkg.snapshot.files) {
    const path = validateCodePath(file.path), value = files[path];
    if (typeof value !== "string" || contents.has(path) || value.length > 3 * 1024 * 1024) throw invalid();
    const bytes = Buffer.from(value, "base64");
    if (bytes.length !== file.size || bytes.toString("base64") !== value) throw invalid();
    contents.set(path, bytes);
  }
  const snapshots = await storage.directory(agent.id, "development/snapshots", { create: true });
  pkg.snapshot.path = join(snapshots, pkg.codeHash);
  await writeSnapshotDirectory(pkg.snapshot.path, { files: pkg.snapshot.files, contents }, signal);
  const workspace = new DevelopmentWorkspace({ dataDir: storage.dataDir, storage });
  const snapshot = await validateDeliverySnapshot(workspace, run, agent.id);
  if (agent.execution.kind === "node-action") {
    const manifest = validateApplicationManifest(pkg.application, { snapshot, stored: true });
    if (manifest.runtime !== agent.execution.kind) throw invalid();
  } else if (run.delivery !== "ready" || pkg.application) throw invalid();
  return run;
}

export async function receiveDelivery(agents: PrototypeAgents, payload: unknown, signal: AbortSignal) {
  const data = objectFields(payload);
  if (data.version !== 1 || !isArray(data.records) || !data.records.length) throw invalid();
  const agent = readAgentDefinition(data.agent, true), id = agentId(agent.id);
  const records = data.records.map(checkedStoredArchitectureRecord), active = records.at(-1)!;
  checkedPassedArchitecture(records[0]);
  if (agent.status !== "ready" || agent.memory || agent.dataMigrationRef || active.delivery !== "ready"
    || records.some((record, i) => record.agentId !== id || record.status !== "passed" || record.delivery !== "ready"
      || i > 0 && (!record.instructionRevision || records[i - 1]!.version + 1 !== record.version))
    || !agents.approvedDefinition(agent, active) || active.name !== agent.name || !isDeepStrictEqual(agent.draft, active.draft)
    || requiresDevelopment(active.design) !== Boolean(agent.execution)) throw invalid();
  const designer = agents.architecture, store = agents.development.store;
  if (!(designer instanceof ArchitectureDesigner)) throw invalid();
  const diskIds = async () => (await agents.storage.agentIds()).includes(id);
  const initialExisting = agents.agents.get(id);
  if (!initialExisting && await diskIds()) throw conflict();
  if (initialExisting) {
    if (agent.revision <= initialExisting.revision)
      throw new InputError(`远端已是版本 ${initialExisting.revision}，仅支持部署更高版本以升级。`);
    const snapshot = await agents.activitySnapshot();
    const busy = snapshot.activities.some(item => item.agentId === id && (item.status === "running" || item.status === "queued"))
      || [...agents.applications.running.values()].some(({ task }) => task.agentId === id);
    if (busy) throw new InputError("远端助手正在执行任务，请等待完成后再升级版本。");
  }
  const temp = await mkdtemp(join(agents.storage.dataDir, ".vm-deploy-"));
  try {
    const storage = new AgentStorage({ dataDir: temp });
    const library = new AgentLibrary({ dataDir: temp, storage });
    const receipt = data.confirmationReceipt;
    if (receipt !== undefined && !validateRequirementReceipt(agent.draft, receipt)) throw invalid();
    await library.saveRequirement(id, { name: agent.name, draft: agent.draft }, { confirmationReceipt: receipt });
    const requirementDoc = await storage.readJson(id, "requirements.json");
    await storage.writeJson(id, "definition.json", { version: 1, agent });
    await storage.writeJson(id, "architecture.json", { version: 1, records });
    const staged = new ArchitectureDesigner({ storage, dataDir: temp, cwd: temp, config: {} });
    await staged.ready;
    const run = await stageProgram(storage, agent, data.run, data.files, signal);
    const target = join(await realpath(agents.storage.dataDir), "agents", id);
    if (run?.package) {
      const pkg = run.package;
      const path = join(target, "development", "snapshots", pkg.codeHash);
      for (const item of [pkg.snapshot, run.snapshot, run.verifiedSnapshot, ...run.deliveries.map(d => d.package.snapshot)])
        if (item?.hash === pkg.codeHash) item.path = path;
      await storage.writeJson(id, "development/records/" + run.id + ".json", run);
    }
    const development = new DevelopmentStore({ storage, dataDir: temp });
    await development.ready;
    const source = await storage.directory(id);
    // Publish a complete directory (fresh deploy) or upgrade in place while preserving cloud memory, workspace, history and schedules.
    await agents.changeService(id, activeSignal => agents.library.queue(id, () => store.queue(async () => {
      const publish = Promise.all([agents.persistence, designer.persistence]).then(async () => {
        const current = agents.agents.get(id);
        if (!current) {
          if (await diskIds() || run && store.records.has(run.id)) throw conflict();
          activeSignal.throwIfAborted();
          await rename(source, target);
          for (const [key, record] of staged.records) designer.records.set(key, record);
          for (const [key, record] of development.records) store.records.set(key, record);
          agents.agents.set(id, agent);
          return;
        }
        if (agent.revision <= current.revision)
          throw new InputError(`远端已是版本 ${current.revision}，仅支持部署更高版本以升级。`);
        if (run && store.records.has(run.id) && store.records.get(run.id)?.agentId !== id) throw conflict();
        const snapshot = await agents.activitySnapshot();
        const busy = snapshot.activities.some(item => item.agentId === id && (item.status === "running" || item.status === "queued"))
          || [...agents.applications.running.values()].some(({ task }) => task.agentId === id);
        if (busy) throw new InputError("远端助手正在执行任务，请等待完成后再升级版本。");
        activeSignal.throwIfAborted();
        if (run?.package) {
          const codeHash = run.package.codeHash;
          const snapshotsDir = await agents.storage.directory(id, "development/snapshots", { create: true });
          const destSnapshot = join(snapshotsDir, codeHash);
          const alreadyPresent = await lstat(destSnapshot).then(() => true, () => false);
          if (!alreadyPresent) await rename(join(source, "development", "snapshots", codeHash), destSnapshot);
          await agents.storage.writeJson(id, "development/records/" + run.id + ".json", run);
        }
        const merged = new Map<number, typeof records[number]>();
        for (const record of designer.records.values()) if (record.agentId === id) merged.set(record.version, record);
        for (const record of staged.records.values()) merged.set(record.version, record);
        const mergedRecords = [...merged.values()].sort((a, b) => a.version - b.version);
        const upgraded: AgentDefinition = { ...agent, memory: current.memory ?? "" };
        await agents.storage.writeJson(id, "architecture.json", { version: 1, records: mergedRecords });
        if (requirementDoc) await agents.storage.writeJson(id, "requirements.json", requirementDoc);
        await agents.storage.writeJson(id, "definition.json", { version: 1, agent: upgraded });
        for (const [key, record] of staged.records) designer.records.set(key, record);
        for (const [key, record] of development.records) store.records.set(key, record);
        agents.agents.set(id, upgraded);
      });
      agents.persistence = designer.persistence = publish.catch(() => {});
      await publish;
    })), { signal });
    return { id, revision: agent.revision, upgraded: Boolean(initialExisting) };
  } finally { await discardStaging(temp); }
}
