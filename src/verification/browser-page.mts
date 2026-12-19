import type { Page, Request } from "playwright-core";
import { runBrowserSession } from "./browser-session.mjs";
import { candidateMask } from "./browser-visibility.mjs";
import { selectBrowser, type BrowserChoice, type BrowserSelection } from "./browser-discovery.mjs";

interface PageMessage { message: string; sourceUrl: string }
interface Resource { frameUrl: string; url: string; resourceType: string }

export interface BrowserRunReport<T = void> {
  ok: boolean;
  browser: BrowserSelection;
  url: string;
  elapsedMs: number;
  pageErrors: PageMessage[];
  consoleErrors: PageMessage[];
  consoleWarnings: PageMessage[];
  requestFailures: (Resource & { reason: string })[];
  httpErrors: (Resource & { status: number })[];
  screenshots: string[];
  runError?: string;
  result?: T;
}

export type BrowserPageOptions = ({ browser: BrowserSelection; browserPath?: never; probeTimeoutMs?: never } | (BrowserChoice & { browser?: never })) & {
  viewport?: { width: number; height: number };
  reducedMotion?: "reduce" | "no-preference";
  timeoutMs?: number;
  beforeNavigate?: (page: Page) => Promise<void>;
  screenshotPath?: string;
  screenshotOnFailureOnly?: boolean;
  checksFailed?: () => boolean;
  signal?: AbortSignal;
  failFast?: boolean;
  isolated?: boolean;
};

function resource(request: Request): Resource {
  const url = request.url();
  let frameUrl = "";
  // 首次导航收到响应时 frame 可能尚未挂接。文档请求本身携带目标 frame 的 URL。
  if (request.isNavigationRequest()) frameUrl = url;
  else {
    try { frameUrl = request.frame().url(); }
    catch { frameUrl = request.serviceWorker()?.url() ?? ""; }
  }
  return { url, frameUrl, resourceType: request.resourceType() };
}

export async function runBrowserPage<T = void>(url: string, options: BrowserPageOptions = {}, inspect?: (page: Page) => Promise<T>): Promise<BrowserRunReport<T>> {
  const started = performance.now();
  const browser = options.browser ?? await selectBrowser(options);
  const report: BrowserRunReport<T> = { ok: false, browser, url, elapsedMs: 0,
    pageErrors: [], consoleErrors: [], consoleWarnings: [], requestFailures: [], httpErrors: [], screenshots: [] };
  const timeoutMs = options.timeoutMs ?? 15_000;
  const sessionStarted = performance.now();
  try {
    options.signal?.throwIfAborted();
    await runBrowserSession(browser, timeoutMs, async instance => {
      const context = await instance.newContext({ viewport: options.viewport ?? { width: 1440, height: 900 },
        ...(options.isolated && { serviceWorkers: "block", acceptDownloads: false }),
        reducedMotion: options.reducedMotion ?? "no-preference" });
      context.setDefaultTimeout(timeoutMs);
      const page = await context.newPage();
      const awaitingResponse = new Set<Request>();
      let collecting = true;
      let stop: (error: Error) => void;
      const failure = new Promise<never>((_, reject) => { stop = reject; });
      const record = <E,>(items: E[], entry: E) => {
        if (!collecting) return;
        items.push(entry);
        if (options.failFast) stop(new Error(JSON.stringify(entry)));
      };
      context.on("weberror", error => record(report.pageErrors, { message: error.error().message, sourceUrl: error.location().url }));
      context.on("console", event => {
        if (event.type() !== "error" && event.type() !== "warning") return;
        const entry = { message: event.text(), sourceUrl: event.location().url };
        if (event.type() === "error") record(report.consoleErrors, entry);
        else if (collecting) report.consoleWarnings.push(entry);
      });
      context.on("request", request => awaitingResponse.add(request));
      context.on("requestfailed", request => {
        awaitingResponse.delete(request);
        record(report.requestFailures, { ...resource(request), reason: request.failure()?.errorText ?? "" });
      });
      context.on("response", response => {
        awaitingResponse.delete(response.request());
        if (response.status() >= 400) record(report.httpErrors, { ...resource(response.request()), status: response.status() });
      });
      async function visit() {
        await options.beforeNavigate?.(page);
        await page.goto(url, { waitUntil: "load" });
        const value = await inspect?.(page);
        // load 不会等待 fetch。等已发出请求的响应头或失败，流式响应可以继续保持打开。
        await Promise.all(Array.from(awaitingResponse, request => request.response()));
        return value;
      }
      let completed = false;
      const abort = () => stop(new Error("浏览器验收已取消"));
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      // Leave time for the failure screenshot while a responsive page still exists.
      const timer = options.screenshotOnFailureOnly ? setTimeout(() => stop(new Error("浏览器页面验收超时")),
        Math.max(1, timeoutMs - (performance.now() - sessionStarted) - 3500)) : undefined;
      try {
        const value = await Promise.race([failure, visit()]);
        completed = !options.checksFailed?.();
        if (value !== undefined) report.result = value;
      } finally {
        options.signal?.removeEventListener("abort", abort);
        clearTimeout(timer);
        try {
          if (options.screenshotPath && (!options.screenshotOnFailureOnly || !completed || report.pageErrors.length ||
            report.consoleErrors.length || report.requestFailures.length || report.httpErrors.length)) {
            const frames = page.mainFrame().childFrames();
            await page.screenshot({ path: options.screenshotPath,
              ...(options.isolated && { ...candidateMask(frames.length ? frames : [page.mainFrame()]),
                style: "body[data-context-revision] > #candidate-assistant { visibility: hidden !important }" }) });
            report.screenshots.push(options.screenshotPath);
          }
        } finally { collecting = false; }
      }
    }, options.signal);
  } catch (error) { report.runError = error instanceof Error ? error.message : String(error); }
  report.elapsedMs = Math.round(performance.now() - started);
  report.ok = report.runError === undefined && !options.checksFailed?.() && ![report.pageErrors, report.consoleErrors, report.requestFailures, report.httpErrors].some(items => items.length);
  return report;
}
