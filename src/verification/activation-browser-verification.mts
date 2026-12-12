import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { safeDiagnosticText } from "../projects/project-diagnostics.mjs";
import type { AgentStorage } from "../agents/agent-storage.mjs";
import { BrowserSelectionError, selectBrowser, type BrowserSelection, type SkippedBrowser } from "./browser-discovery.mjs";
import { ASSISTANT_TIMEOUT_MS } from "./activation-assistant-turn.mjs";
import { reviewActivationScreenshots, type VisualReviewModel, type VisualDefect } from "./activation-visual-review.mjs";
import { runBrowserPage, type BrowserRunReport } from "./browser-page.mjs";
import { withCandidateBrowserHost, type CandidateBrowserRuntime } from "./activation-browser-host.mjs";
import { candidateChecks, inspectCandidatePage, checkError, type BrowserCheckResult } from "./browser-page-checks.mjs";

type Observation = Omit<BrowserRunReport, "browser" | "result"> & { browser: BrowserSelection | null; checks: BrowserCheckResult[];
  skippedCandidates: SkippedBrowser[]; mountedFrameUrl?: string; reason?: string; screenshotUnavailableReason?: string };
export type BrowserVerifier = (runtime: CandidateBrowserRuntime & { screenshotPath: string }) => Promise<Observation>;
const emptyReport = (): Observation => ({ ok: false, browser: null, url: "", elapsedMs: 0, pageErrors: [], consoleErrors: [],
  consoleWarnings: [], requestFailures: [], httpErrors: [], screenshots: [], checks: [], skippedCandidates: [] });

export const verifyActivationBrowser: BrowserVerifier = async runtime => {
  const report = emptyReport(), started = performance.now();
  const manifest = runtime.candidate.manifest, steps = manifest.page!.browserChecks ?? [];
  const assistant = manifest.page!.assistantCheck;
  report.checks = candidateChecks(steps, assistant);
  try {
    const browser = await selectBrowser();
    report.browser = browser;
    report.skippedCandidates = browser.skippedCandidates;
    await withCandidateBrowserHost(runtime, async host => {
      const origins = new Set([new URL(host.url).origin, new URL(host.frameUrl).origin]);
      const captures: Buffer[] = [];
      const result = await runBrowserPage(host.url, { browser, screenshotPath: runtime.screenshotPath, screenshotOnFailureOnly: true,
        checksFailed: () => report.checks.some(row => row.status === "failed"),
        signal: runtime.signal, timeoutMs: Math.min(180_000, 22_000 + steps.length * 6_000) + (assistant ? ASSISTANT_TIMEOUT_MS + 12_000 + (assistant.expectPageChecks?.length ?? 0) * 6_000 : 0),
        beforeNavigate: async page => {
          page.setDefaultTimeout(5500);
          await page.context().route(/^https?:/, route => origins.has(new URL(route.request().url()).origin)
            ? route.continue() : route.abort("blockedbyclient"));
        },
      }, async page => {
        try { await inspectCandidatePage(page, host, manifest.stateVersion, steps, report.checks, assistant, captures); }
        catch (error) {
          // A recorded assertion can finish with a functioning page. Navigation, driver and mount failures stay run errors.
          const frame = page.frame({ url: host.frameUrl });
          if (/Protocol error|Target .*closed|Page crashed|browser.*disconnected/i.test(checkError(error))
            || !report.checks.some(row => row.status === "failed" && row.detail === checkError(error))
            || !frame || frame.parentFrame() !== page.mainFrame() || page.url() !== host.url
            || await page.locator("iframe").getAttribute("sandbox") !== "allow-scripts"
            || !await frame.evaluate(() => document.readyState === "complete")) throw error;
        }
        report.mountedFrameUrl = host.frameUrl;
      });
      Object.assign(report, result);
      // The isolated host accepts one turn. Keep its trace only on the failed reply or subsequent assistant assertion.
      const failure = report.checks.find(row => row.status === "failed");
      if (failure && host.requestTrace.length) failure.requestTrace = host.requestTrace;
      if (host.runtimeUnavailable) report.reason = "host_runtime_unavailable";
      else if (result.httpErrors.some(row => row.url === host.url + "/assistant" && row.status === 503)) report.reason = "assistant_unavailable";
      const faults = [result.pageErrors, result.consoleErrors, result.requestFailures, result.httpErrors].reduce((n, list) => n + list.length, 0);
      const health = report.checks.at(-1)!;
      health.status = faults ? "failed" : result.runError && !report.checks.some(row => row.status === "failed") ? "not_run" : "passed";
      health.detail = `浏览器记录 ${faults} 项错误`;
      if (result.ok && !report.reason && !runtime.signal.aborted && report.checks.every(row => row.status === "passed")) {
        const directory = runtime.screenshotPath.slice(0, -".png".length);
        await mkdir(directory, { mode: 0o700 });
        for (const [index, png] of captures.entries()) {
          const path = join(directory, index ? "assistant.png" : "page.png");
          await writeFile(path, png, { flag: "wx", mode: 0o600 });
          report.screenshots.push(path);
        }
      }
    });
  } catch (error) {
    report.ok = false; report.runError = checkError(error);
    if (error instanceof BrowserSelectionError) { report.skippedCandidates = error.skippedCandidates; report.reason = "browser_unavailable"; }
  } finally { report.elapsedMs = Math.round(performance.now() - started); }
  return report;
};

interface CandidateFailure { step: string; selector?: string; actionId?: string; phase?: string; error: string; visualDefects?: VisualDefect[] }
function candidateFailure(report: Observation, expected: BrowserCheckResult[]): CandidateFailure | undefined {
  if (!report.browser || report.reason || report.runError) return;
  const bridge = report.checks.find(row => row.kind === "页面桥握手");
  const frame = report.mountedFrameUrl ?? (bridge?.status === "passed" ? bridge.detail : undefined);
  if (!frame || !URL.canParse(frame) || !URL.canParse(report.url)) return;
  const origin = new URL(frame).origin;
  if (origin === new URL(report.url).origin) return;
  const candidateUrl = (url: string) => URL.canParse(url) && new URL(url).origin === origin && !url.endsWith("/neuma-frame-bridge.js");
  const assistantUrl = report.url + "/assistant";
  const replyMismatch = report.httpErrors.some(row => row.url === assistantUrl && row.status === 422);
  const errors: string[] = [], blockedRequests = new Set<string>();
  for (const row of report.httpErrors) {
    if (row.url === assistantUrl && row.status === 422) continue;
    if (!candidateUrl(row.url) || row.url === frame || row.status !== 404) return;
    errors.push("HTTP 404 " + new URL(row.url).pathname);
  }
  for (const row of report.requestFailures) {
    if (!candidateUrl(row.frameUrl) || !/BLOCKED_BY_CLIENT|CONTENT_BLOCKED|CSP/i.test(row.reason)) return;
    blockedRequests.add(row.url);
    errors.push(row.reason + " " + row.url);
  }
  for (const row of [...report.pageErrors, ...report.consoleErrors]) {
    if (replyMismatch && row.sourceUrl === assistantUrl) continue;
    if (!candidateUrl(row.sourceUrl) && !blockedRequests.has(row.sourceUrl)) return;
    errors.push(row.message);
  }
  const failure = report.checks.find(row => row.status === "failed" && row.kind !== "页面运行错误");
  if (failure) {
    if (!expected.some(row => row.kind === failure.kind && row.selector === failure.selector && row.phase === failure.phase && row.actionId === failure.actionId)) return;
    // Host handshake and composer errors alone do not establish a candidate defect.
    if (failure.kind === "页面桥握手" && !errors.length || failure.kind === "助手回复" && !replyMismatch
      && failure.detail !== "浮窗没有显示当前候选助手的完整回复。") return;
    if (failure.detail) errors.push(failure.detail);
  }
  const error = errors.map(message => safeDiagnosticText(message.split("\n")[0]).slice(0, 400)).filter(Boolean).sort((a, b) => a.length - b.length)[0];
  if (error) return { step: failure?.kind ?? "页面运行错误", ...(failure?.selector && { selector: failure.selector }),
    ...(failure?.actionId && { actionId: failure.actionId }), ...(failure?.phase && { phase: failure.phase }), error };
}

export async function recordActivationBrowser(runtime: CandidateBrowserRuntime, storage: AgentStorage, verifier: BrowserVerifier, model: VisualReviewModel) {
  const { candidate } = runtime, id = candidate.agent.id, evidenceId = "browser_" + randomUUID();
  const directory = await storage.directory(id, "development/verification", { create: true });
  const reportPath = join(directory, evidenceId + ".json"), started = performance.now();
  let report: Observation;
  try { report = await verifier({ ...runtime, screenshotPath: join(directory, evidenceId + ".png") }); }
  catch (error) {
    report = { ...emptyReport(), checks: candidateChecks(candidate.manifest.page!.browserChecks ?? [], candidate.manifest.page!.assistantCheck), elapsedMs: Math.round(performance.now() - started), runError: checkError(error),
      ...(error instanceof BrowserSelectionError ? { reason: "browser_unavailable", skippedCandidates: error.skippedCandidates } : {}) };
  }
  const errors = report.pageErrors.length + report.consoleErrors.length + report.requestFailures.length + report.httpErrors.length;
  const mechanicalPass = report.ok && !!report.browser && !runtime.signal.aborted && !errors && !report.runError && !report.reason
    && report.checks.length > 0 && report.checks.every(row => row.status === "passed");
  const page = candidate.manifest.page!;
  const visualReview = mechanicalPass
    ? await reviewActivationScreenshots(model, candidate.agent.draft, page, report.screenshots, directory, runtime.signal) : undefined;
  const passed = mechanicalPass && !runtime.signal.aborted && visualReview?.status !== "failed";
  const visualDefects = visualReview?.status === "failed" ? visualReview.defects : undefined;
  const first = visualDefects?.[0];
  const visualDetail = first && `截图 ${first.screenshot} 应有${first.expected}，实际${first.observed}。修正建议：${first.remedy}`;
  const failure = report.checks.find(row => row.status === "failed");
  const detail = failure?.kind === "助手回复" ? `助手回复检查失败：${failure.detail ?? ""}` : report.httpErrors[0] ? `资源返回 HTTP ${report.httpErrors[0].status}：${report.httpErrors[0].url}`
    : report.pageErrors[0] ? "页面脚本异常：" + report.pageErrors[0].message
    : report.consoleErrors[0] ? "控制台报错：" + report.consoleErrors[0].message
    : report.requestFailures[0] ? "资源请求失败：" + report.requestFailures[0].url
    : failure?.phase === "assistant" ? `助手动作后的页面 ${failure.selector} 未通过 ${failure.kind}：${failure.detail ?? ""}`
    : failure ? `${failure.kind}检查失败：${failure.detail ?? ""}` : report.runError ?? "验收未完成";
  const reviewNote = visualReview?.status === "unavailable" ? "截图复核服务未完成本轮判定。"
    : visualReview?.status === "inconclusive" ? "截图范围不足以判定。" : visualReview?.status === "not_run" ? "工作模型不支持图片输入。" : "";
  const summary = passed ? "候选页面已通过真浏览器验收。" + reviewNote : visualDetail ? "候选页面未通过截图复核。" + visualDetail
    : report.reason === "browser_unavailable" ? "本机没有可用的验收浏览器，已拦住激活。"
    : report.reason === "assistant_unavailable" ? "候选助手的模型或动作未完成验收，恢复运行环境后可重试。" + detail.split("\n")[0]!.slice(0, 400)
    : report.reason === "host_runtime_unavailable" ? "候选动作的隔离运行环境未完成验收，恢复后可重试。"
    : report.runError ? "浏览器验收运行中断，已拦住激活。" + report.runError.split("\n")[0]!.slice(0, 400)
    : "候选页面未通过真浏览器验收，已拦住激活。" + detail.split("\n")[0]!.slice(0, 400);
  if (!passed && !report.screenshots.length) report.screenshotUnavailableReason = report.browser
    ? "未能从浏览器取得页面截图。" : "浏览器未启动，没有页面可截图。";
  const pkg = candidate.record.package;
  const issue: CandidateFailure | undefined = passed || runtime.signal.aborted ? undefined
    : visualDetail && visualDefects ? { step: "截图复核", error: visualDetail, visualDefects }
    : candidateFailure(report, candidateChecks(page.browserChecks ?? [], page.assistantCheck));
  const result = { adapterId: "host-browser", evidenceId, reportPath, deliveryId: candidate.record.id, packageId: runtime.packageId,
    deliveryVersion: candidate.deliveryVersion, codeHash: pkg.codeHash, planHash: pkg.planHash, architectureRef: candidate.record.architectureRef,
    checkedAt: new Date().toISOString(), status: passed ? "passed" : "failed", browserVerified: passed, browser: report.browser, summary,
    ...(issue && { candidateFailure: issue }) };
  await storage.writeJson(id, `development/verification/${evidenceId}.json`, { schemaVersion: 1, ...report, ...result, ok: passed, ...(visualReview && { visualReview }) });
  return result;
}
