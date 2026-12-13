import { copyFile, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Page, Response } from "playwright-core";
import { selectBrowser } from "../../src/verification/browser-discovery.mjs";
import { runBrowserPage } from "../../src/verification/browser-page.mjs";
import { assertRenderedVisibility } from "../../src/verification/browser-visibility.mjs";
import { candidateChecks, inspectFrameChecks, recordCheck } from "../../src/verification/browser-page-checks.mjs";
import { objectFields as fields } from "../../src/runtime/type-boundary.mjs";
import { buildFault, renderingProblem, JourneyFault, JourneyReport } from "./report.mjs";
import { validId, type JourneyScenario } from "./scenario.mjs";
import { getJson } from "./workspace.mjs";

declare const window: Window & { neuma: { state: { get(): Promise<{ stateVersion: number }> } } };
const post = (path: RegExp) => (res: Response) => res.request().method() === "POST" && path.test(new URL(res.url()).pathname);
export async function capture(page: Page, directory: string, name: string, report: JourneyReport) {
  const path = join(directory, name + ".png");
  await page.screenshot({ path, timeout: 3500 });
  report.evidence.screenshots.push(path);
}
async function sendTurn(page: Page, base: string, text: string, report: JourneyReport, signal: AbortSignal) {
  const input = page.locator("#main-message");
  await input.fill(text);
  const [reply] = await Promise.all([page.waitForResponse(post(/^\/api\/main\/conversations\/[\w-]+\/operations$/)), page.locator("#main-send").click()]);
  const op = fields(fields(await reply.json()).operation);
  if (!validId(op.ownerId) || !validId(op.operationId) || report.ids.conversationId && op.ownerId !== report.ids.conversationId)
    throw new Error("本轮主聊没有返回同一对话的回执。");
  report.ids.conversationId = op.ownerId;
  for (;;) {
    const view = fields(await getJson(base, "/api/main/conversations/" + op.ownerId + "/operations/" + op.operationId, signal));
    const snapshot = fields(view.snapshot);
    if (snapshot.status !== "running") {
      if (snapshot.status !== "complete") throw new Error(String(snapshot.error || "本轮需求消息未完成。"));
      const context = fields(snapshot.context);
      if (!validId(context.agentId) || context.type !== "requirements" || report.ids.agentId && context.agentId !== report.ids.agentId)
        throw new Error("这轮回复没有推进同一智能体的需求草稿。");
      report.ids.agentId = context.agentId;
      await page.waitForFunction(() => document.querySelector<HTMLButtonElement>("#main-send")?.disabled === false);
      return context;
    }
    await delay(160, undefined, { signal });
  }
}
async function activationEvidence(data: string, dir: string, report: JourneyReport, development: Record<string, unknown>) {
  const check = fields(development.runtimeCheck);
  if (check.adapterId !== "host-browser") return;
  if (!validId(report.ids.agentId) || !validId(check.evidenceId) || !/^browser_[a-f0-9-]{36}$/.test(check.evidenceId)) throw new Error("浏览器验收证据编号无效。");
  report.ids.evidenceId = check.evidenceId;
  const source = join(data, "agents", report.ids.agentId, "development/verification", check.evidenceId);
  const raw = fields(JSON.parse(await readFile(source + ".json", "utf8")));
  if (raw.evidenceId !== check.evidenceId || raw.deliveryVersion !== check.deliveryVersion || raw.deliveryId !== development.id
    || raw.browserVerified !== check.browserVerified) throw new Error("验收报告和研发回执指向不同交付。");
  if (Array.isArray(raw.screenshots) && raw.screenshots.length) {
    const targets: string[] = [];
    if (raw.screenshots.length > 2) throw new Error("候选截图数量无效。");
    for (const [i, path] of raw.screenshots.entries()) {
      const name = i ? "assistant.png" : "page.png";
      const legacy = raw.screenshots.length === 1 && typeof path === "string" && basename(path) === check.evidenceId + ".png";
      if (!legacy && (typeof path !== "string" || basename(path) !== name)) throw new Error("候选截图与验收阶段不符。");
      const target = join(dir, i ? "activation-assistant.png" : "activation.png");
      await copyFile(legacy ? source + ".png" : join(source, name), target);
      targets.push(target);
    }
    report.evidence.activationScreenshot = targets[0]!;
    report.evidence.activationScreenshots = targets;
    raw.screenshots = targets;
    if (raw.visualReview) fields(raw.visualReview).screenshots = targets;
  }
  report.observed.hostBrowserElapsedMs = raw.elapsedMs;
  report.evidence.activationReport = join(dir, "activation.json");
  raw.reportPath = report.evidence.activationReport;
  await writeFile(report.evidence.activationReport, JSON.stringify(raw, null, 2) + "\n", { flag: "wx" });
  if (check.browserVerified === false && Array.isArray(raw.checks)) {
    const problem = renderingProblem(raw.checks.find(row => fields(row).status === "failed"));
    if (problem) throw new JourneyFault("activation", problem);
  }
}
async function waitForBuild(page: Page, base: string, data: string, directory: string, report: JourneyReport, signal: AbortSignal) {
  const route = "/api/agents/" + report.ids.agentId;
  let sawDevelopment = false, packaging = false;
  for (;;) {
    const view = fields(await getJson(base, route + "/operations/" + report.ids.operationId, signal)), snapshot = fields(view.snapshot);
    const result = fields(snapshot.result), a = fields(result.architecture), d = fields(result.development);
    if (d.agentId === report.ids.agentId && validId(d.id)) {
      report.ids.developmentId = d.id;
      if (!sawDevelopment) {
        report.begin("development"); sawDevelopment = true;
        await capture(page, directory, "development", report);
      }
    }
    report.observed.progress = { architecture: a.status, development: d.status, phase: d.phase, summary: d.summary ?? a.summary };
    if (d.phase === "packaging" && !packaging) { report.begin("activation"); packaging = true; }
    if (snapshot.running === false) {
      await activationEvidence(data, directory, report, d);
      if (snapshot.interrupted || snapshot.error || a.status !== "passed" || d.status !== "completed" || d.delivery !== "ready") {
        throw buildFault(a, d, String(snapshot.error || "制作任务已停止。"));
      }
      if (!packaging) report.begin("activation");
      const current = fields(await getJson(base, route, signal));
      const app = fields(current.application), active = fields(fields(current.activeRuntime).development), check = fields(d.runtimeCheck);
      if (!validId(d.id) || d.id !== active.id || check.deliveryVersion !== d.id + ":" + fields(d.package).codeHash
        || app.deliveryVersion !== check.deliveryVersion || check.deliveryId !== d.id || check.browserVerified !== true || !report.ids.evidenceId
        || fields(active.runtimeCheck).evidenceId !== report.ids.evidenceId || app.pageReady !== true) throw new Error("活动页面、交付版本和浏览器验收回执未能对齐。");
      report.ids.deliveryVersion = String(app.deliveryVersion);
      report.observed.activation = { deliveryVersion: app.deliveryVersion, browserVerified: true, runtimeCheck: check };
      return app;
    }
    await delay(220, undefined, { signal });
  }
}

export async function runDesktop(base: string, data: string, dir: string, scenario: JourneyScenario, report: JourneyReport, signal: AbortSignal) {
  report.begin("browser");
  const browser = await selectBrowser({ signal }); report.browser = browser; signal.throwIfAborted();
  report.begin("desktop");
  let cause: unknown;
  const result = await runBrowserPage(base, { browser, timeoutMs: scenario.timeoutMs + 6500, signal,
    screenshotPath: join(dir, "failure.png"), screenshotOnFailureOnly: true,
    beforeNavigate: async page => {
      page.setDefaultTimeout(Math.min(scenario.timeoutMs, 30_000));
      if (scenario.mode === "mock") {
        const network = { blockedExternalRequests: 0 };
        report.observed.browserNetwork = network;
        await page.context().route(url => ["http:", "https:"].includes(url.protocol) && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), route => {
          network.blockedExternalRequests++;
          return route.abort("blockedbyclient");
        });
      }
    } }, async page => {
    try {
      const input = page.locator("#main-message");
      await input.waitFor();
      // Playwright considers an element visible even on the first transparent frame of workspace-in.
      await page.waitForFunction(() => {
        const message = document.querySelector<HTMLTextAreaElement>("#main-message");
        const chat = message?.closest(".page");
        return !!message && !message.disabled && !!chat && getComputedStyle(chat).opacity === "1";
      });
      await assertRenderedVisibility(input);
      await capture(page, dir, "desktop", report);
      let ready = false;
      for (const [i, text] of scenario.userTurns.entries()) {
        report.begin(i ? "preflight" : "requirements", "主聊第 " + (i + 1) + " 轮");
        const context = await sendTurn(page, base, text, report, signal);
        ready = context.status === "ready";
        report.steps.at(-1)!.detail = String(context.status);
        await capture(page, dir, "requirements-" + (i + 1), report);
        if (ready) {
          const assessment = fields(fields(context.consultation).lastAssessment);
          if (assessment.verdict !== "sufficient" || typeof assessment.id !== "string") throw new Error("就绪草稿缺少本轮需求预审的通过记录。");
          report.observed.preflight = { assessmentId: assessment.id, verdict: assessment.verdict, revision: fields(context.consultation).revision };
          if (!i) throw new Error("首轮已就绪，场景没有经过多轮澄清。");
          break;
        }
      }
      if (!ready) throw new JourneyFault("preflight", "剧本的用户话术已用完，需求草稿仍在等待补充。");
      report.begin("confirm");
      await Promise.all([page.waitForURL(url => url.hash === "#agent/" + report.ids.agentId, { timeout: scenario.timeoutMs }),
        page.getByRole("button", { name: "确认需求并开始制作", exact: true }).click()]);
      const current = fields(await getJson(base, "/api/agents/" + report.ids.agentId, signal));
      const op = fields(current.operationReference);
      if (op.domain !== "build" || op.ownerId !== report.ids.agentId || !validId(op.operationId)) throw new Error("确认后没有收到对应智能体的制作回执。");
      report.ids.operationId = op.operationId;
      const saved = fields(fields(await getJson(base, "/api/agents/" + op.ownerId + "/requirements", signal)).draft);
      if (saved.confirmed !== true || saved.conversationId !== report.ids.conversationId) throw new Error("已保存的需求确认和当前主聊不一致。");
      report.observed.confirmation = { confirmed: true, conversationId: saved.conversationId, status: saved.status };
      report.begin("architecture");
      await capture(page, dir, "architecture", report);
      const app = await waitForBuild(page, base, data, dir, report, signal);
      report.begin("page");
      await page.waitForURL(url => url.hash === "#agent/" + report.ids.agentId);
      const iframe = page.locator("#agent-application-frame-host iframe");
      if (!await iframe.isVisible()) {
        const tab = page.locator("#agent-view-application");
        await tab.waitFor(); await tab.click();
      }
      await iframe.waitFor();
      report.checks = candidateChecks(scenario.browserChecks);
      const frame = await (await iframe.elementHandle())?.contentFrame();
      if (!frame) throw new Error("已上线的托管页面没有挂载。");
      await recordCheck(report.checks[0]!, async () => {
        await assertRenderedVisibility(iframe);
        await frame.waitForFunction(() => !!window.neuma);
        if (frame.parentFrame() !== page.mainFrame() || new URL(frame.url()).origin === new URL(page.url()).origin
          || await iframe.getAttribute("sandbox") !== "allow-scripts allow-same-origin") throw new Error("工作台未打开真实跨源沙箱。");
        const stateUrl = new URL("/api/agents/" + report.ids.agentId + "/application/state", base);
        stateUrl.searchParams.set("deliveryVersion", report.ids.deliveryVersion!);
        const [receipt, state] = await Promise.all([page.waitForResponse(r => r.url() === stateUrl.href && r.request().method() === "GET"),
          frame.evaluate(() => window.neuma.state.get())]);
        if (!receipt.ok() || state.stateVersion !== fields(app.manifest).stateVersion) throw new Error("页面桥未能读取活动版本的状态。");
        report.checks[0]!.observed = { instanceId: new URL(frame.url()).pathname.split("/")[1]!, deliveryVersion: report.ids.deliveryVersion!, stateVersion: state.stateVersion };
      });
      await capture(page, dir, "page-before", report);
      await inspectFrameChecks(frame, scenario.browserChecks, report.checks);
      await capture(page, dir, "page-after", report);
    } catch (error) { cause = error; throw error; }
  });
  try { report.collect(result); } catch (error) {
    if (cause instanceof JourneyFault) throw cause;
    if (error instanceof JourneyFault) throw error;
    const problem = renderingProblem(report.checks.find(row => row.status === "failed"));
    if (problem) throw new JourneyFault("page", problem);
    if (signal.aborted) signal.throwIfAborted();
    throw cause ?? error;
  }
}
