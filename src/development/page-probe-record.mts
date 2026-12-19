import { Ajv } from "ajv";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InputError } from "../requirements/core.mjs";
import { errorField, objectFields } from "../runtime/type-boundary.mjs";
import type { AgentStoragePort } from "../runtime/storage-port.mjs";
import { hashValue } from "./development-contract.mjs";
import type { DevelopmentRunRecord, DevelopmentSummaryRecord } from "./development-controller-types.mjs";
import { hasBrowserProbe } from "../applications/page-build-contract.mjs";

export const probeLimits = Object.freeze({ actions: 6, batches: 4, steps: 24, activeMs: 120_000, modelCalls: 6, rounds: 3,
  pngBytes: 2 * 1024 * 1024, images: 24, traceBytes: 128 * 1024 });
export type ProbeRole = "developer" | "integration" | "explorer" | "reproduction";
export type ProbeStatus = "pending" | "unknown" | "passed" | "failed" | "blocked" | "deferred" | "stale";
export interface ProbeAttempt {
  id: string; role: ProbeRole; taskId: string; planHash: string; sourceHash: string; buildHash: string;
  key: string; request: string; intent: string; scene: string; mode: "frozen" | "observe" | "act" | "replay";
  status: ProbeStatus; summary: string; actions: number; kinds: string[]; events: string[]; elapsedMs: number;
  pendingStep?: number; failedStep?: number; trace?: string; images: string[]; parent?: string; frontendOnly?: boolean;
  acceptanceId?: string; hypothesis?: string; environment?: string; seal?: string;
}
export interface ProbeRequestUsage {
  status: "pending" | "completed" | "unknown" | "failed"; elapsedMs: number; retry: number;
  input?: number; output?: number; images: number;
}
export interface ExplorationRound {
  planHash: string; sourceHash: string; calls: ProbeRequestUsage[]; elapsedMs: number;
  status: "pending" | "completed" | "unknown" | "unavailable" | "limited"; note: string;
}
export interface PageProbeLog {
  version: 1; binding: string; attempts: ProbeAttempt[]; rounds: ExplorationRound[]; closed: string[]; seal: string;
}
type Owner = Pick<DevelopmentRunRecord, "agentId" | "id" | "architectureRef">;
export const probeBinding = (record: Owner) => hashValue({ agentId: record.agentId, runId: record.id, architecture: record.architectureRef });
export const newProbeId = () => "trial_" + randomUUID().replaceAll("-", "");
export function sealProbeLog(log: PageProbeLog) {
  log.seal = hashValue([log.version, log.binding, log.attempts, log.rounds, log.closed]);
  return log;
}
export function newProbeLog(owner: Owner) {
  return sealProbeLog({ version: 1, binding: probeBinding(owner), attempts: [], rounds: [], closed: [], seal: "" });
}
export function sealAttempt(record: Owner, row: ProbeAttempt) {
  delete row.seal;
  row.seal = hashValue([probeBinding(record), row]);
}

const hash = { type: "string", pattern: "^[0-9a-f]{64}$" }, id = { type: "string", pattern: "^trial_[a-f0-9]{32}$" };
const text = { type: "string", maxLength: 800 }, count = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const array = (items: object, maxItems?: number) => ({ type: "array", items, ...(maxItems && { maxItems }) });
const shape = (properties: Record<string, unknown>, optional: string[] = []) =>
  ({ type: "object", properties, required: Object.keys(properties).filter(key => !optional.includes(key)), additionalProperties: false });
const usage = shape({ status: { enum: ["pending", "completed", "unknown", "failed"] }, elapsedMs: count, retry: count,
  input: count, output: count, images: { ...count, maximum: 2 } }, ["input", "output"]);
const round = shape({ planHash: hash, sourceHash: hash, calls: array(usage, probeLimits.modelCalls), elapsedMs: count,
  status: { enum: ["pending", "completed", "unknown", "unavailable", "limited"] }, note: text });
const attempt = shape({ id, role: { enum: ["developer", "explorer", "integration", "reproduction"] }, taskId: text,
  planHash: hash, sourceHash: hash, buildHash: hash, key: hash, scene: hash, request: hash, intent: hash,
  mode: { enum: ["frozen", "observe", "act", "replay"] },
  status: { enum: ["pending", "unknown", "passed", "failed", "blocked", "deferred", "stale"] },
  summary: text, actions: { ...count, maximum: 6 }, kinds: array({ type: "string", maxLength: 32 }, 40),
  events: array(hash, 40), elapsedMs: count, pendingStep: count, failedStep: count, trace: hash, images: array(hash, 2),
  parent: id, frontendOnly: { type: "boolean" }, acceptanceId: text, hypothesis: text, environment: hash, seal: hash },
["pendingStep", "failedStep", "trace", "parent", "frontendOnly", "acceptanceId", "hypothesis", "environment", "seal"]);
const valid = new Ajv().compile<PageProbeLog>(shape({ version: { const: 1 }, binding: hash, closed: array(id), seal: hash,
  attempts: array(attempt), rounds: array(round, probeLimits.rounds) }));

export function checkProbeLog(record: DevelopmentSummaryRecord) {
  const log = record.pageProbes;
  const invalid = () => new InputError("页面试用记录与当前助手、批次、步骤或额度不符，请保留原记录。");
  if (log === undefined) {
    if (hasBrowserProbe(record.architecture) && objectFields(objectFields(objectFields(record.architecture).design).interaction).page === true) throw invalid();
    return;
  }
  if (!hasBrowserProbe(record.architecture) || !valid(log) || log.binding !== probeBinding(record)
    || log.seal !== sealProbeLog({ ...log }).seal
    || log.rounds.some(round => round.calls.filter(call => call.status === "pending").length > 1
      || round.status !== "pending" && round.calls.some(call => call.status === "pending"))
    || new Set(log.rounds.map(round => round.sourceHash)).size !== log.rounds.length
    || log.rounds.reduce((sum, round) => sum + round.calls.length, 0) > probeLimits.modelCalls) throw invalid();
  const seen = new Map<string, ProbeAttempt>(), charges = new Map<string, { batches: number; steps: number }>();
  for (const row of log.attempts) {
    const { seal, ...body } = row;
    const parent = row.parent && seen.get(row.parent);
    if (seen.has(row.id) || !!row.parent !== (row.mode === "act" || row.mode === "replay")
      || row.parent && (!parent || parent.taskId !== row.taskId || parent.planHash !== row.planHash
        || row.role !== parent.role && row.role !== "reproduction" || row.mode === "act" && parent.sourceHash !== row.sourceHash)
      || row.events.length > row.kinds.length || row.failedStep !== undefined && row.failedStep + 1 !== row.events.length
      || row.status === "pending" && row !== log.attempts.at(-1)
      || row.mode === "act" && !row.actions || row.mode !== "act" && row.actions !== 0
      || row.pendingStep !== undefined && (row.pendingStep !== row.events.length || row.pendingStep >= row.kinds.length)
      || row.status === "passed" && (row.events.length !== row.kinds.length || !row.trace || row.pendingStep !== undefined || row.failedStep !== undefined)
      || (row.status === "pending" ? seal !== undefined : seal !== hashValue([log.binding, body]))) throw invalid();
    if (row.role === "explorer" && row.mode === "act") {
      const total = charges.get(row.sourceHash) ?? { batches: 0, steps: 0 };
      total.steps += row.actions;
      if (++total.batches > probeLimits.batches || total.steps > probeLimits.steps) throw invalid();
      charges.set(row.sourceHash, total);
    }
    seen.set(row.id, row);
  }
  if (log.closed.some(id => !seen.has(id)) || new Set(log.closed).size !== log.closed.length
    || new Set(log.attempts.flatMap(row => row.images)).size > probeLimits.images) throw invalid();
}

const stepNames: Record<string, string> = { click: "点击", range: "调整滑块", fill: "填写", hover: "悬停", press: "按键",
  wheel: "滚轮缩放", drag: "拖动", action: "后台动作", "wait-visible": "等待显示", "assert-visible": "确认显示",
  "assert-hidden": "确认隐藏", "assert-text": "核对文字", "assert-number": "核对读数", "assert-line": "核对图线",
  "assert-changed": "核对画面变化" };
const roleNames = { developer: "开发试用", integration: "整合检查", explorer: "独立探索", reproduction: "独立复测" };
const outcomes = { pending: "检查中", passed: "通过", failed: "未通过", stale: "版本或页面已变化",
  deferred: "留待整合", blocked: "环境待恢复", unknown: "结果未确认" };

function publicDetail(row: ProbeAttempt) {
  if (row.status === "failed") {
    if (row.failedStep === undefined) return "页面未能正常构建或运行。";
    const kind = row.kinds[row.failedStep];
    const measurement = kind === "assert-number" ? row.summary.match(/预期 [-+.\dEe]+ ± [-+.\dEe]+，实测 (?:[-+.\dEe]+|不是单个可见数值)/u)
      : kind === "assert-line" ? row.summary.match(/预期线段距两个参照点均不超过 [-+.\dEe]+ 像素，实测最大偏差 [-+.\dEe]+ 像素/u) : null;
    if (measurement) return measurement[0];
    return kind === "assert-hidden" ? "预期隐藏，实测仍然可见。" : kind === "assert-visible" ? "预期显示，未观察到可见内容。"
      : kind === "assert-changed" ? "预期画面变化，未确认可见变化。" : "本步操作或结果未达到预期，后续步骤未测。";
  }
  if (row.status === "blocked") return row.summary.startsWith("没有可用的后台浏览器") ? "请恢复浏览器安装后继续本批次。"
    : "请检查本机依赖和隔离服务，再继续本批次。";
  if (row.status === "deferred" && !row.frontendOnly) return "页面资源尚未组装齐全，整合后再检查。";
  if (row.frontendOnly) return "后台动作待整合验证。";
  if (row.status === "unknown" || row.status === "pending") return row.pendingStep === undefined
    ? "仅保留已确认的步骤。" : `第 ${row.pendingStep + 1} 步尚未确认。`;
  if (row.status === "stale") return "页面发生变化，需要重新检查。";
  return row.mode === "observe" ? "已读取可见控件，尚未验证操作。" : "本次路径已通过，正式验收单独判定。";
}

export function pageCheckSummary(record: DevelopmentSummaryRecord) {
  const log = record.pageProbes;
  if (!log) return;
  const receipt = (pkg: DevelopmentSummaryRecord["package"], value: unknown) => {
    const check = objectFields(value), ref = objectFields(check.architectureRef), id = objectFields(pkg).id;
    if (pkg && typeof id === "string" && check.adapterId === "host-browser" && check.deliveryId === record.id
      && check.packageId === id && check.codeHash === pkg.codeHash && check.planHash === pkg.planHash
      && ref.version === record.architectureRef.version && ref.candidateHash === record.architectureRef.candidateHash) return check;
  };
  const verdict = (check: ReturnType<typeof receipt>) => !check || check.pendingEvidence ? "待验"
    : check.browserVerified === true && check.status === "passed" ? "已通过"
      : check.browserVerified === false && check.status === "failed" ? "未通过" : "待验";
  const versions = [...new Set(log.attempts.map(row => row.sourceHash))];
  const version = (row: ProbeAttempt) => versions.indexOf(row.sourceHash) + 1;
  const trials = log.attempts.map((row, index) => {
    const repair = row.status === "failed" && log.attempts.slice(index + 1).find(other =>
      other.planHash === row.planHash && other.sourceHash !== row.sourceHash && other.scene === row.scene
      && other.status === "passed" && (!other.frontendOnly || row.frontendOnly));
    const title = row.role === "developer" && row.mode === "replay" ? "开发复测" : roleNames[row.role];
    const delivery = record.deliveries?.findLast(({ package: pkg }) => pkg.planHash === row.planHash && pkg.codeHash === row.buildHash
      && (pkg.release?.sourceHash ?? pkg.codeHash) === row.sourceHash);
    return { id: row.id, version: version(row), title, detail: publicDetail(row),
      ...(delivery && { formal: verdict(receipt(delivery.package, delivery.runtimeCheck)) }),
      status: outcomes[row.status === "pending" && record.status !== "running" ? "unknown" : row.status],
      ...(repair && { repairedIn: version(repair) }), steps: row.kinds.map(kind => stepNames[kind] ?? "页面操作"),
      confirmed: row.failedStep ?? row.events.length, ...(row.failedStep !== undefined && { failedStep: row.failedStep + 1 }),
      images: row.trace ? row.images.length : 0 };
  });
  const latest = log.attempts.findLast(row => row.planHash === record.planHash);
  const last = log.rounds.find(round => round.sourceHash === latest?.sourceHash && round.planHash === record.planHash);
  const check = record.package?.planHash === record.planHash ? receipt(record.package, record.runtimeCheck) : undefined;
  const formal = verdict(check);
  const visual = check?.visualStatus === "passed" ? "截图复核已通过" : check?.visualStatus === "failed" ? "截图复核未通过"
    : check?.visualStatus === "not_run" ? "模型不支持图片，未做截图复核" : "截图复核尚无结论";
  const verification = check?.mechanicalPassed === true
    ? `操作检查已通过，${visual}${check.pendingEvidence ? "，核心视觉要求仍待验" : ""}。` : undefined;
  const exploration = !last ? log.rounds.length >= probeLimits.rounds ? "达到上限，本版未测" : "未进行"
    : ({ pending: "进行中", completed: "已结束", unknown: "结果未确认",
    unavailable: "本次未执行", limited: "达到上限，仍有未测项" })[last.status];
  return { trials, formal, exploration, ...(verification && { verification }) };
}

export function interruptProbes(record: DevelopmentRunRecord) {
  const log = record.pageProbes;
  if (!log) return;
  for (const row of log.attempts) if (row.status === "pending") {
    row.status = "unknown";
    row.summary = row.pendingStep === undefined ? "试用中断，仅保留已确认的步骤。" : `第 ${row.pendingStep + 1} 步结果未知，须在干净环境重建。`;
    sealAttempt(record, row);
  }
  for (const round of log.rounds) if (round.status === "pending") {
    round.status = "unknown"; round.note = "独立复测中断，原请求保留计数，不自动重发。";
    for (const call of round.calls) if (call.status === "pending") call.status = "unknown";
  }
  sealProbeLog(log);
}

type Format = "png" | "json";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
async function evidencePath(storage: AgentStoragePort, record: Owner, sha: string, format: Format, create = false) {
  if (!/^dev_[0-9a-f]{32}$/.test(record.id) || !/^[0-9a-f]{64}$/.test(sha)) throw new InputError("无效的页面试用证据引用");
  const directory = await storage.directory(record.agentId, "development/probes/" + record.id, { create });
  return join(directory, sha + "." + format);
}
async function readBytes(storage: AgentStoragePort, record: Owner, sha: string, format: Format) {
  const file = await open(await evidencePath(storage, record, sha, format), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const invalid = () => new InputError("试用证据已变化或不可读取，请重新核实当前版本");
  try {
    const info = await file.stat(), limit = format === "png" ? probeLimits.pngBytes : probeLimits.traceBytes;
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > limit) throw invalid();
    const bytes = Buffer.alloc(info.size);
    if ((await file.read(bytes)).bytesRead !== info.size || digest(bytes) !== sha || (await file.stat()).size !== info.size) throw invalid();
    if (format === "png" && bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw invalid();
    return bytes;
  } finally { await file.close(); }
}
export async function saveProbeEvidence(storage: AgentStoragePort, record: DevelopmentRunRecord, value: object) {
  const png = Buffer.isBuffer(value), bytes = png ? value : Buffer.from(JSON.stringify(value));
  const sha = digest(bytes), format = png ? "png" : "json";
  if (!bytes.length || bytes.length > (png ? probeLimits.pngBytes : probeLimits.traceBytes)) throw new InputError("试用证据超出本机大小限制");
  try { await writeFile(await evidencePath(storage, record, sha, format, true), bytes, { flag: "wx", mode: 0o600 }); }
  catch (error) { if (errorField(error, "code") !== "EEXIST") throw error; }
  await readBytes(storage, record, sha, format);
  return sha;
}

export async function readProbeTrace(storage: AgentStoragePort, record: DevelopmentRunRecord, row: ProbeAttempt): Promise<unknown> {
  if (!row.trace || !record.pageProbes?.attempts.includes(row)) throw new InputError("本批次没有该试用轨迹");
  const trace = JSON.parse((await readBytes(storage, record, row.trace, "json")).toString("utf8"));
  if (trace?.version !== 1 || trace.id !== row.id || trace.key !== row.key || hashValue(trace.binding) !== row.key
    || trace.binding.owner !== probeBinding(record) || trace.binding.request !== row.request || trace.binding.scene !== row.scene
    || trace.binding.sourceHash !== row.sourceHash || trace.binding.buildHash !== row.buildHash
    || trace.binding.planHash !== row.planHash || trace.binding.taskId !== row.taskId || trace.status !== row.status
    || row.environment && hashValue([trace.binding, trace.mounted]) !== row.environment
    || hashValue(trace.steps) !== row.scene || hashValue(trace.events) !== hashValue(row.events) || hashValue(trace.images) !== hashValue(row.images))
    throw new InputError("试用轨迹与本批次记录不一致。");
  const receipts = [];
  for (const [index, sha] of row.events.entries()) {
    const event = JSON.parse((await readBytes(storage, record, sha, "json")).toString("utf8"));
    if (event?.version !== 1 || event.id !== row.id || event.key !== row.key || event.index !== index || event.kind !== row.kinds[index]
      || event.environment !== row.environment || event.status !== (index === row.failedStep ? "failed" : "passed"))
      throw new InputError("试用步骤与已保存的回执不一致。");
    receipts.push({ step: index + 1, kind: event.kind, status: event.status, observed: event.observed, detail: event.detail });
  }
  return { ...trace, receipts };
}
export async function readProbeImage(storage: AgentStoragePort, record: DevelopmentRunRecord, agentId: string, runId: string, trial: string, index: number) {
  checkProbeLog(record);
  const row = record.pageProbes?.attempts.find(item => item.id === trial);
  if (record.agentId !== agentId || record.id !== runId || !row?.trace || !Number.isInteger(index) || !row.images[index])
    throw new InputError("此助手的指定批次没有这张试用截图");
  await readProbeTrace(storage, record, row);
  return readBytes(storage, record, row.images[index], "png");
}
