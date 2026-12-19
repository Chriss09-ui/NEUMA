import { parseArgs } from "node:util";
import { resolve, basename, dirname, sep, join, extname } from "node:path";
import { realpath, lstat, mkdir, mkdtemp, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { validBrowserChecks } from "../../src/applications/browser-check-contract.mjs";
import type { BrowserCheck } from "../../src/contracts/application.mjs";
import { validateCodePath } from "../../src/development/development-workspace.mjs";
import { isPlainRecord } from "../../src/runtime/type-boundary.mjs";

export interface JourneyScenario {
  name: string;
  mode: "mock" | "live";
  userTurns: string[];
  browserChecks: BrowserCheck[];
  timeoutMs: number;
  replaySample?: string;
}
export const dashboardScenario: JourneyScenario = {
  name: "经营看板桌面旅程", mode: "mock", timeoutMs: 180_000,
  userTurns: ["帮我创建一个经营数据看板助手。", "我复盘时想在 NEUMA 页面查看固定演示数据的营业收入、访问人数和转化率。用月度和全年两个统计周期，可输入复盘备注和拖动展示比例，保存当前筛选，能让助手解释当前页面并切换周期。不需要连接外部系统。"],
  browserChecks: [{ kind: "assert-text", selector: "#period-label", value: "月度" },
    { kind: "fill", selector: "#note", value: "季度复盘" }, { kind: "assert-text", selector: "#echoNote", value: "季度复盘" },
    { kind: "range", selector: "#scale", value: 80 }, { kind: "assert-changed", selector: "#plot" },
    { kind: "click", selector: "#apply" }, { kind: "assert-text", selector: "#status", value: "已切换到月度" }, { kind: "action", actionId: "setPeriod", input: { period: "year" } },
    { kind: "assert-text", selector: "#period-label", value: "全年" }, { kind: "assert-changed", selector: "#revenue" }],
};

export function parseScenario(input: unknown): JourneyScenario {
  if (!isPlainRecord(input) || Object.keys(input).some(key => !["name", "mode", "userTurns", "browserChecks", "timeoutMs", "replaySample"].includes(key)))
    throw new Error("场景字段无效");
  const { name, mode, userTurns, browserChecks, timeoutMs = 180_000, replaySample } = input;
  if (typeof name !== "string" || !name.trim() || name.length > 120 || mode !== "mock" && mode !== "live") throw new Error("请填写场景名称和模式");
  if (!Array.isArray(userTurns) || userTurns.length < 2 || userTurns.length > 20
    || !userTurns.every(turn => typeof turn === "string" && turn.trim() && [...turn].length <= 12_000)) throw new Error("场景需要 2 至 20 轮非空用户话术");
  if (!validBrowserChecks(browserChecks) || !browserChecks.some(step => ["click", "range", "fill", "action", "press", "hover", "wheel", "drag"].includes(step.kind))
    || !browserChecks.some(step => step.kind === "assert-changed")) throw new Error("页面检查需要有效的交互和绘制变化断言");
  if (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 1_800_000) throw new Error("超时预算必须在 10 秒至 30 分钟之间");
  if (replaySample !== undefined && (typeof replaySample !== "string" || !replaySample.trim() || replaySample.length > 512)) throw new Error("录制样本引用无效");
  return { name, mode, userTurns, browserChecks, timeoutMs, ...(replaySample === undefined ? {} : { replaySample }) };
}
export const validId = (id: unknown): id is string => typeof id === "string" && /^[\w-]{1,100}$/.test(id);
type Options = { mode: "mock"; scenario?: string; out?: string } | { mode: "live"; scenario: string; recordSample?: string; out?: string }
  | { mode: "replay"; replay: string; out?: string }
  | { mode: "observe"; url: string; agent: string; operation?: string; dev?: string; pageCheck: boolean; out?: string };
export function parseJourneyArgs(args: string[]): Options {
  const { values: v } = parseArgs({ args, options: { live: { type: "boolean" }, observe: { type: "boolean" }, "no-page-check": { type: "boolean" },
    replay: { type: "string" }, "record-sample": { type: "string" },
    url: { type: "string" }, agent: { type: "string" }, operation: { type: "string" }, dev: { type: "string" }, scenario: { type: "string" }, out: { type: "string" } } });
  const out = v.out === undefined ? {} : { out: v.out };
  if (v.out !== undefined && !v.out.trim()) throw new Error("输出目录不能为空");
  if (v["record-sample"] !== undefined && (!v.live || v.observe || !v.scenario?.trim() || !v["record-sample"].trim()))
    throw new Error("录制需要 --live --scenario 和显式样本目标文件");
  if (v.replay !== undefined) {
    if (!v.replay.trim() || Object.keys(v).some(k => k !== "replay" && k !== "out")) throw new Error("--replay 只接受样本文件和可选的 --out");
    return { mode: "replay", replay: v.replay, ...out };
  }
  if (v.observe) {
    if (!v.live || v.scenario !== undefined || !validId(v.agent) || [v.operation, v.dev].some(id => id !== undefined && !validId(id))) throw new Error("只读观察需要 --live --observe --agent，有效的定位编号，且不能指定场景");
    if (!URL.canParse(v.url ?? "http://127.0.0.1:3000")) throw new Error("观察地址格式无效");
    const url = new URL(v.url ?? "http://127.0.0.1:3000");
    if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.toString() !== url.origin + "/") throw new Error("观察地址必须是本机 HTTP 服务根地址");
    return { mode: "observe", url: url.origin, agent: v.agent, pageCheck: !v["no-page-check"], ...out,
      ...(v.operation ? { operation: v.operation } : {}), ...(v.dev ? { dev: v.dev } : {}) };
  }
  if ([v.url, v.agent, v.operation, v.dev, v["no-page-check"]].some(x => x !== undefined)) throw new Error("现有服务参数仅供 --live --observe 使用");
  if (v.live && v.scenario?.trim()) return { mode: "live", scenario: v.scenario, ...(v["record-sample"] && { recordSample: v["record-sample"] }), ...out };
  if (!v.live && v.scenario?.trim()) return { mode: "mock", scenario: v.scenario, ...out };
  if (v.live || v.scenario !== undefined) throw new Error("隔离实盘需要显式传入 --live --scenario 文件");
  return { mode: "mock", ...out };
}
export type JourneyOptions = ReturnType<typeof parseJourneyArgs>;

async function canonical(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // A dangling link may start resolving after mkdir. Reject it before creating anything.
    if (await lstat(path).catch(() => null)) throw new Error("目标包含失效链接");
    return join(await canonical(dirname(path)), basename(path));
  }
}
export async function safePath(input: string) {
  const path = resolve(input), actual = await canonical(path);
  if ([path, actual].some(p => p.split(sep).some(part => [".neuma", ".git"].includes(part.toLowerCase()) || /^\.env(?:\.|$)/i.test(part)))) throw new Error("自测文件不能放在业务目录或受保护目录");
  return actual;
}
export async function readScenario(path: string, mode: JourneyScenario["mode"]) {
  const file = await safePath(path);
  validateCodePath(basename(file));
  const stat = await lstat(file);
  if (extname(file) !== ".json" || basename(file).startsWith(".") || !stat.isFile() || stat.nlink !== 1 || stat.size > 256_000)
    throw new Error("请提供普通的场景 JSON 文件");
  const scenario = parseScenario(JSON.parse(await readFile(file, "utf8")));
  if (scenario.replaySample !== undefined && mode === "live") throw new Error("回放样本与 --live 互斥");
  if (!scenario.replaySample && scenario.mode !== mode) throw new Error("场景模式与命令不符，真实模型需要显式传入 --live");
  return scenario;
}
export async function artifactParent(input: string) {
  const path = await safePath(input);
  for (let p = path; ; p = dirname(p)) {
    if (await access(join(p, ".git")).then(() => true, () => false)) throw new Error("请选择仓库以外的报告目录");
    if (p === dirname(p)) break;
  }
  return path;
}
export async function outputDirectory(requested?: string) {
  const path = await artifactParent(requested ?? tmpdir());
  if (!requested) return mkdtemp(join(path, "neuma-journey-report-"));
  await mkdir(path, { recursive: true, mode: 0o700 });
  return path;
}
