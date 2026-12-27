import { BrowserSelectionError, type SkippedBrowser, type BrowserSelection } from "../../src/verification/browser-discovery.mjs";
import type { BrowserRunReport } from "../../src/verification/browser-page.mjs";
import type { BrowserCheckResult } from "../../src/verification/browser-page-checks.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";

const nodes = {
  setup: ["程序/环境", "启动隔离服务", "核对本机配置和临时目录后再运行。"],
  browser: ["程序/环境", "探活桌面浏览器", process.platform === "linux" ? "核对系统版 Chrome 或 Chromium 的沙箱和本机回环权限。" : "核对本机回环权限。源码版缺少专用无头浏览器时，运行 npx playwright-core install chromium --only-shell。"],
  desktop: ["交付/页面", "打开桌面工作台", "按截图核对工作台加载和主聊入口。"],
  requirements: ["需求", "主聊澄清", "按当前草稿的追问补齐用户话术。"],
  preflight: ["需求", "需求预审", "打开原对话，核对预审指出的待确认事项。"],
  confirm: ["需求", "确认需求并开始制作", "核对草稿是否待确认，以及本轮正式确认回执。"],
  architecture: ["架构", "架构设计与评审", "打开原架构记录，按对应评审或设计反馈处理。"],
  development: ["研发", "开发与验收", "打开本次研发记录，按最后一次工具或验收回执处理。"],
  planning: ["研发", "研发规划", "打开这次规划的最后一稿和退回意见，核对被退回的用例与分工。"],
  selfTest: ["研发", "研发自测", "核对失败用例、实际输出和规划回执，再决定修复代码或用例。"],
  activation: ["交付/页面", "上线前浏览器验收", "查看候选验收报告和截图，修复页面后重新验收。"],
  page: ["交付/页面", "打开页面操作", "对照截图、页面控件和资源地址检查已上线的版本。"],
  observe: ["程序/环境", "读取本机服务记录", "核对服务地址、智能体和任务编号后重新观察。"],
  output: ["程序/环境", "保存自测报告", "选择可写的仓库外目录后重试。"],
  replay: ["程序/环境", "匹配模型回放", "核对该次请求的角色、提示词和工具，确认改动符合预期后重新录制样本。"],
  recording: ["程序/环境", "录制模型交互", "核对上游响应和脱敏检查，再用新的仓库外文件录制。"],
} as const;
export type Node = keyof typeof nodes;
type Ids = { agentId?: string; conversationId?: string; operationId?: string; developmentId?: string; evidenceId?: string; deliveryVersion?: string };
export function diagnosis(node: Node, problem: string, action?: string) {
  const [layer, location, suggestion] = nodes[node];
  return { layer, node: location, problem: problem.split("\n")[0]!.slice(0, 600), action: action ?? suggestion };
}
export class JourneyFault extends Error {
  constructor(readonly node: Node, message: string) { super(message); }
}
const str = (v: unknown) => typeof v === "string" ? v : "";
export function renderingProblem(row: unknown) {
  const { kind, selector, detail } = objectFields(row);
  if (typeof selector !== "string" || typeof detail !== "string") return;
  if (kind === "assert-hidden" && detail.includes("实际仍可见")) return "按场景应隐藏的元素 " + selector + " 仍可见。";
  if (kind === "assert-changed" && detail.includes("绘制未变化")) return "操作后 " + selector + " 的画面没有变化。";
  if (kind === "assert-visible" && detail.includes("实际不可见") || kind === "wait-visible" && detail.includes("超时"))
    return "页面没有显示场景要求的元素 " + selector + "。";
}
export function buildFault(architecture: unknown, development: unknown, fallback: string) {
  const a = objectFields(architecture), d = objectFields(development), info = objectFields(d.diagnostic), check = objectFields(d.runtimeCheck);
  if (/没有可用的验收浏览器/.test(str(check.summary))) return new JourneyFault("browser", "本机没有可用于上线前验收的浏览器。");
  if (info.reason === "activation_browser_failed" || check.adapterId === "host-browser" && check.browserVerified === false)
    return new JourneyFault("activation", str(check.summary) || str(d.summary) || "候选页面未通过上线前浏览器验收。");
  if (d.id) {
    if (info.reason === "content_rejection_limit" && info.owner === "plan" && Number.isSafeInteger(info.attempts))
      return new JourneyFault("planning", "规划稿累计被退回 " + info.attempts + " 次，本次制作已经停止。");
    const selfTest = /self[_-]?test|case_arbitration/.test([info.reason, info.phase, d.phase].join(" "));
    return new JourneyFault(selfTest ? "selfTest" : d.phase === "planning" ? "planning" : "development", str(d.summary) || fallback);
  }
  if (a.status === "needs_input") return new JourneyFault("preflight", str(objectFields(a.handoff).question) || str(a.summary) || fallback);
  return new JourneyFault("architecture", str(a.summary) || fallback);
}
export class JourneyReport {
  readonly schemaVersion = 1;
  readonly startedAt = new Date().toISOString();
  ok = false;
  elapsedMs = 0;
  scenario = "";
  ids: Ids = {};
  steps: { node: Node; label: string; status: "running" | "passed" | "failed"; elapsedMs: number; ids: Ids; detail?: string }[] = [];
  browser: BrowserSelection | null = null;
  browserElapsedMs = 0;
  outputWarning?: string;
  skippedCandidates?: SkippedBrowser[];
  checks: BrowserCheckResult[] = [];
  errors: Pick<BrowserRunReport, "consoleErrors" | "pageErrors" | "requestFailures" | "httpErrors"> = { pageErrors: [], consoleErrors: [], requestFailures: [], httpErrors: [] };
  evidence: { activationReport?: string; activationScreenshot?: string; activationScreenshots?: string[]; screenshots: string[] } = { screenshots: [] };
  observed: Record<string, unknown> = {};
  diagnostic?: ReturnType<typeof diagnosis>;
  observation?: ReturnType<typeof diagnosis>;
  private get current() { return this.steps.at(-1); }
  constructor(readonly mode: string) {}
  begin(node: Node, label: string = nodes[node][1]) {
    this.end();
    this.steps.push({ node, label, status: "running", elapsedMs: Date.now(), ids: {} });
  }
  end(failed = false) {
    const row = this.current;
    if (row?.status === "running") { row.status = failed ? "failed" : "passed"; row.elapsedMs = Date.now() - row.elapsedMs; row.ids = { ...this.ids }; }
  }
  fail(error: unknown) {
    const node = error instanceof JourneyFault ? error.node : this.current?.node ?? "setup";
    if (!this.current || this.current.node !== node) this.begin(node);
    this.end(true);
    if (error instanceof BrowserSelectionError) this.skippedCandidates = error.skippedCandidates;
    const raw = error instanceof Error ? error.message : String(error);
    const problem = /Timeout.*exceeded|timed out|timeout.*aborted/i.test(raw) ? "在规定时间内没有等到" + nodes[node][1] + "完成。"
      : raw === "fetch failed" ? "连接本机服务失败。" : raw;
    this.diagnostic = diagnosis(node, problem);
    this.ok = false;
  }
  finish() { this.end(); this.ok = !this.diagnostic; this.elapsedMs = Date.now() - Date.parse(this.startedAt); }
  collect(result: BrowserRunReport) {
    this.browser = result.browser; this.browserElapsedMs = result.elapsedMs;
    const health = this.checks.find(row => row.kind === "页面运行错误");
    if (health) health.status = [result.pageErrors, result.consoleErrors, result.httpErrors, result.requestFailures].some(list => list.length) ? "failed" : "passed";
    for (const key of ["pageErrors", "consoleErrors", "requestFailures", "httpErrors"] as const) Object.assign(this.errors, { [key]: result[key] });
    this.evidence.screenshots.push(...result.screenshots);
    if (result.ok) return;
    const http = result.httpErrors[0], script = result.pageErrors[0], consoleError = result.consoleErrors[0], network = result.requestFailures[0];
    if (http || script || consoleError || network) throw new JourneyFault("page", http ? "页面资源返回 HTTP " + http.status + "，地址为 " + http.url
      : script ? "页面脚本报错，" + script.message : consoleError ? "页面控制台报错，" + consoleError.message : "页面资源加载失败，" + network!.url);
    throw new Error(result.runError ?? "浏览器未完成页面检查");
  }
}
export function renderReport(report: JourneyReport, file: string) {
  const d = report.diagnostic ?? report.observation;
  const lines = d ? ["1. 出在哪一层　" + d.layer, "2. 出在哪个节点　" + d.node, "3. 到底错了什么　" + d.problem, "4. 建议怎么处理　" + d.action]
    : [report.mode === "observe" ? "只读观察完成。" : "桌面旅程通过，已核对上线版本和页面实际绘制变化。"];
  if (typeof report.observed.summary === "string") lines.push(report.observed.summary);
  if (report.outputWarning) lines.push(report.outputWarning);
  for (const [key, value] of Object.entries(report.ids)) lines.push(key + "　" + value);
  if (report.browser) lines.push("浏览器　" + report.browser.browserName + "（" + report.browser.channel + "）");
  for (const path of report.evidence.screenshots) lines.push("截图　" + path);
  for (const path of report.evidence.activationScreenshots ?? (report.evidence.activationScreenshot ? [report.evidence.activationScreenshot] : []))
    lines.push("候选页面截图　" + path);
  lines.push("报告　" + file, "耗时　" + (report.elapsedMs / 1000).toFixed(1) + " 秒");
  return lines.join("\n");
}
