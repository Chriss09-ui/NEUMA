import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentStorage } from "../agents/agent-storage.mjs";
import { BrowserSelectionError, selectBrowser, type BrowserSelection, type SkippedBrowser } from "./browser-discovery.mjs";
import { ASSISTANT_TIMEOUT_MS } from "./activation-assistant-turn.mjs";
import { runBrowserPage, type BrowserRunReport } from "./browser-page.mjs";
import { withCandidateBrowserHost, type CandidateBrowserRuntime } from "./activation-browser-host.mjs";
import { candidateChecks, inspectCandidatePage, checkError, type BrowserCheckResult } from "./browser-page-checks.mjs";

type Observation = Omit<BrowserRunReport, "browser" | "result"> & { browser: BrowserSelection | null; checks: BrowserCheckResult[];
  skippedCandidates: SkippedBrowser[]; reason?: string; screenshotUnavailableReason?: string };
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
      const result = await runBrowserPage(host.url, { browser, screenshotPath: runtime.screenshotPath, screenshotOnFailureOnly: true,
        signal: runtime.signal, timeoutMs: Math.min(180_000, 22_000 + steps.length * 6_000) + (assistant ? ASSISTANT_TIMEOUT_MS + 12_000 + (assistant.expectPageChecks?.length ?? 0) * 6_000 : 0),
        beforeNavigate: async page => {
          page.setDefaultTimeout(5500);
          await page.context().route(/^https?:/, route => origins.has(new URL(route.request().url()).origin)
            ? route.continue() : route.abort("blockedbyclient"));
        },
      }, page => inspectCandidatePage(page, host, manifest.stateVersion, steps, report.checks, assistant));
      Object.assign(report, result);
      const faults = [result.pageErrors, result.consoleErrors, result.requestFailures, result.httpErrors].reduce((n, list) => n + list.length, 0);
      const health = report.checks.at(-1)!;
      health.status = faults ? "failed" : result.runError && !report.checks.some(row => row.status === "failed") ? "not_run" : "passed";
      health.detail = `浏览器记录 ${faults} 项错误`;
    });
  } catch (error) {
    report.ok = false; report.runError = checkError(error);
    if (error instanceof BrowserSelectionError) { report.skippedCandidates = error.skippedCandidates; report.reason = "browser_unavailable"; }
  } finally { report.elapsedMs = Math.round(performance.now() - started); }
  return report;
};

export async function recordActivationBrowser(runtime: CandidateBrowserRuntime, storage: AgentStorage, verifier: BrowserVerifier) {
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
  const passed = report.ok && !!report.browser && !runtime.signal.aborted && !errors && !report.runError
    && report.checks.length > 0 && report.checks.every(row => row.status === "passed");
  const failure = report.checks.find(row => row.status === "failed");
  const detail = failure?.kind === "助手回复" ? `助手回复检查失败：${failure.detail ?? ""}` : report.httpErrors[0] ? `资源返回 HTTP ${report.httpErrors[0].status}：${report.httpErrors[0].url}`
    : report.pageErrors[0] ? "页面脚本异常：" + report.pageErrors[0].message
    : report.consoleErrors[0] ? "控制台报错：" + report.consoleErrors[0].message
    : report.requestFailures[0] ? "资源请求失败：" + report.requestFailures[0].url
    : failure?.phase === "assistant" ? `助手动作后的页面 ${failure.selector} 未通过 ${failure.kind}：${failure.detail ?? ""}`
    : failure ? `${failure.kind}检查失败：${failure.detail ?? ""}` : report.runError ?? "验收未完成";
  const summary = passed ? "候选页面已通过真浏览器验收。" : report.reason === "browser_unavailable" ? "本机没有可用的验收浏览器，已拦住激活。"
    : "候选页面未通过真浏览器验收，已拦住激活。" + detail.split("\n")[0]!.slice(0, 400);
  if (!passed && !report.screenshots.length) report.screenshotUnavailableReason = report.browser
    ? "未能从浏览器取得页面截图。" : "浏览器未启动，没有页面可截图。";
  const pkg = candidate.record.package;
  const result = { adapterId: "host-browser", evidenceId, reportPath, deliveryId: candidate.record.id, packageId: runtime.packageId,
    deliveryVersion: candidate.deliveryVersion, codeHash: pkg.codeHash, planHash: pkg.planHash, architectureRef: candidate.record.architectureRef,
    checkedAt: new Date().toISOString(), status: passed ? "passed" : "failed", browserVerified: passed, browser: report.browser, summary };
  await storage.writeJson(id, `development/verification/${evidenceId}.json`, { schemaVersion: 1, ...report, ...result, ok: passed });
  return result;
}
