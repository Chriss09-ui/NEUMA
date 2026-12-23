import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import type { AssistantCheck, BrowserCheck } from "../../src/contracts/application.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import { candidateChecks, inspectCandidatePage, inspectFrameChecks } from "../../src/verification/browser-page-checks.mjs";
import { withCandidateBrowserHost } from "../../src/verification/activation-browser-host.mjs";
import { verifyActivationBrowser } from "../../src/verification/activation-browser-verification.mjs";
import { isolateBrowserPage, withBrowserSlot } from "../../src/verification/browser-queue.mjs";
import { bindPreviewTargets, observePreview, publicObservation } from "../../src/verification/page-preview.mjs";
import { capturePageFrame, renderedText } from "../../src/verification/browser-visibility.mjs";
import { runBrowserPage, type BrowserRunReport } from "../../src/verification/browser-page.mjs";
import { reviewActivationScreenshots } from "../../src/verification/activation-visual-review.mjs";
import { hashValue } from "../../src/development/development-contract.mjs";
import { validateDeliverySnapshot } from "../../src/development/development-release.mjs";
import { DASHBOARD_APPLICATION_HTML as dashboard, DASHBOARD_AGENT_ID as id, dashboardApplicationDraft, startDashboardApplicationFixture,
  dashboardApplicationDesign, dashboardApplicationPlan, DASHBOARD_APPLICATION_FILES, DASHBOARD_APPLICATION_SOURCE, DASHBOARD_METRICS } from "../helpers/dashboard-application-fixture.mjs";
import { testBrowser } from "../helpers/browser.mjs";
import { calculusPage, calculusSteps } from "../helpers/calculus-page.mjs";
import { validBrowserChecks } from "../../src/applications/browser-check-contract.mjs";
import { createExecutionSession } from "../../src/runtime/execution-runtime.mjs";
import { pageCheckSummary, readProbeImage, readProbeTrace } from "../../src/development/page-probe-record.mjs";
import { pageProbeTool, runPageProbe, verifiedPreview } from "../../src/development/page-probe.mjs";
import { probeFixture } from "../helpers/page-probe.mjs";
import { npmRegistry, tar } from "../helpers/npm-registry.mjs";
import { PageDependencies } from "../../src/services/page-dependencies.mjs";
import { DependencyCache } from "../../src/services/dependency-cache.mjs";
import { approvedPageCatalog } from "../../src/development/page-library-admission.mjs";
import { ENVIRONMENT_FILE, PAGE_OUTPUT } from "../../src/applications/page-build-contract.mjs";
import { passingReview, validDesign } from "../helpers/architecture.mjs";
import { requirementItems } from "../../src/architecture/architecture-contract.mjs";
import { ACCEPTANCE_ADAPTERS } from "../../src/verification/acceptance-contract.mjs";
import type { AcceptanceAdapterId } from "../../src/contracts/verification.mjs";
import { fixtureText, fixtureJsonObject, fixtureString, fixtureRequirements, type FixtureChatRequest } from "../helpers/http-model.mjs";

const click = (selector: string): BrowserCheck => ({ kind: "click", selector });
const range = (value: number): BrowserCheck => ({ kind: "range", selector: "#scale", value });
const changed: BrowserCheck = { kind: "assert-changed", selector: "#plot" };
const receivedImages = (body: FixtureChatRequest) => body.messages.reduce((count, message) => count + (Array.isArray(message.content)
  ? message.content.filter(part => part.type === "image_url").length : 0), 0);
test("独立探索只拿目标和控件，复位反例须干净重放、独立评审、修复并在正式候选回归", { timeout: 150_000 }, async t => {
  if (!await testBrowser(t)) return;
  const goal = "附图 y=x² 的切点可拖动、支持缩放，复位后 x=2 且斜率为 4。";
  const draft = dashboardApplicationDraft();
  draft.task.value += goal;
  const html = (defect: "reset" | "none") => calculusPage(defect).replace("</html>", dashboard.slice(dashboard.indexOf("<main>")));
  let observed = "", issue = "", corrected = false;
  const attachments: number[] = [];
  const page = { html: html("reset"), imageInput: true, async respond(body: FixtureChatRequest, names: string[]) {
    if (!names.length && receivedImages(body)) return { reply: JSON.stringify({ verdict: "pass" }) };
    const opening = fixtureText(body.messages.find(row => row.role === "user")?.content);
    if (names.includes("submit_architecture")) {
      const design = dashboardApplicationDesign(fixtureRequirements(fixtureJsonObject(opening).requirements));
      design.acceptance[0]!.expected += goal;
      return { name: "submit_architecture", args: design };
    }
    if (names.length === 1 && names.includes("probe_page")) {
      attachments.push(receivedImages(body));
      if (corrected) return { reply: "修复后的已确认回归交平台执行。" };
      const tool = body.messages.findLast(row => row.role === "tool");
      if (!tool) { observed = opening; return { name: "probe_page", args: { mode: "observe", image: "latest" } }; }
      const view = fixtureJsonObject(fixtureText(tool.content));
      if (view.mode !== "observe") return { reply: "实测结束。" };
      const target = (name: string) => Array.isArray(view.controls) && objectFields(view.controls.find(row => objectFields(row).name === name)).ref;
      // Offline fixture chooses an input. This checks evidence plumbing, not real model discovery rates.
      return { name: "probe_page", args: { mode: "act", sceneId: view.sceneId, state: view.state, acceptanceId: "valid",
        steps: [{ kind: "wheel", control: target("graph"), at: { x: .5, y: .5 }, deltaY: -160 },
          { kind: "drag", control: target("graph"), from: { x: 400 / 600, y: .125 }, to: { x: 250 / 600, y: .5 } },
          { kind: "click", control: target("reset") }, { kind: "assert-number", control: target("slope"), value: 4, tolerance: 0 }] } };
    }
    if (names.includes("submit_development_review")) {
      const packet = fixtureJsonObject(opening), findings = objectFields(packet.report).pageFindings;
      if (!corrected && Array.isArray(findings) && findings.length) {
        issue = String(objectFields(findings[0]).sceneId);
        corrected = true; page.html = html("none");
        return { name: "submit_development_review", args: { subjectHash: packet.subjectHash, verdict: "revise",
          issues: [{ id: issue, kind: "code", blocking: true, description: issue + " 复位未恢复约定的斜率 4", remedy: "复位时更新读数" }],
          summary: "修复复位读数" } };
      }
    }
    return undefined;
  } };
  const f = await startDashboardApplicationFixture({ page, draft });
  t.after(f.close);
  assert.match(observed, /斜率为 4/);
  assert.doesNotMatch(observed, /#graph|browserChecks|setPeriod|deltaY|pageTrials|\.mjs|\.html/);
  const record = (await f.agents.readDevelopmentRun((await f.agents.requireAgent(id)).developmentRef!.id))!;
  const log = record.pageProbes!;
  assert.ok(corrected, JSON.stringify([log.rounds, log.attempts.map(row => [row.role, row.status, row.summary]), f.model.errors]));
  assert.deepEqual(log.attempts.filter(row => row.role === "reproduction").map(row => row.status), ["failed", "passed"]);
  assert.deepEqual(attachments, [0, 1, 0]);
  assert.deepEqual(log.rounds.flatMap(round => round.calls.map(call => call.images)), attachments);
  assert.equal(record.plan!.application!.page!.browserChecks!.length, 2);
  assert.ok(record.package!.pageRegressionHash);
  const report = JSON.parse(await readFile(String(objectFields(record.runtimeCheck).reportPath), "utf8"));
  assert.equal(report.checks.filter((row: {sceneId:string;kind:string}) => row.sceneId === issue && row.kind === "assert-number").length, 1);
  assert.equal(report.browserVerified, true);
});
test("微积分预览在交付前发现旧斜率，压缩重启后重放并拦住错误切线，正式候选重验", { timeout: 150_000 }, async t => {
  const browser = await testBrowser(t); if (!browser) return;
  const html = (defect: Parameters<typeof calculusPage>[0]) => calculusPage(defect).replace("</script></html>",
    '</script><script>window.neuma.assistant.setContext({viewId:"graph",title:"切线",summary:"初始斜率4",values:{},selection:{}})</script></html>');
  let stage = 0, first = "", resumed = "", history = "", summaries = 0, crashed = false;
  let sessionFile = "", repairPacket = "";
  const attachments: number[] = [];
  const draft = dashboardApplicationDraft();
  draft.name.value = "切线实验室";
  draft.goal.value = "缩放曲线，拖动切点，向助手追问斜率。";
  draft.scenario.value = "观察二次函数的切线";
  draft.inputSource.value = "输入横坐标，或在图上缩放和拖动";
  draft.task.value = "让切点、切线与斜率同步，支持复位和助手解读";
  draft.deliverable.value = "带助手的交互曲线页面";
  draft.successCriteria.value = "y=x² 的切线经过切点，斜率为 2x，复位后 x=2";
  draft.interaction = { defaultEntry: "application", page: true, operations: ["缩放", "拖动", "复位"],
    inputs: "横坐标", results: "切点、斜率与切线", persistentData: "无", assistant: { enabled: true, purpose: "解释当前切线" } };
  const f = await startDashboardApplicationFixture({
    draft,
    prepare(agents) {
      agents.development.explorePages = false;
      agents.development.sessionFactory = async options => {
        const session = await createExecutionSession(options);
        if (options.workRound && !crashed) {
          sessionFile = session.sessionFile!;
          const prompt = session.prompt.bind(session);
          session.prompt = async (...args) => {
            await prompt(...args);
            await prompt("保留本轮进度，稍后再交接。");
            session.configureCompaction({ reserveTokens: 8192, keepRecentTokens: 20 });
            await session.compact();
            crashed = true;
            throw new Error("模拟预览压缩后进程中断");
          };
        }
        return session;
      };
    },
    async beforeResume(agents) {
      const run = (await agents.readDevelopmentRun((await agents.getDevelopment(id))!.id))!;
      assert.equal(crashed, true, run.summary);
      assert.equal(run.package, null);
      assert.equal(run.deliveries.length, 0);
      assert.equal(run.environment, undefined);
      const attempt = run.pageProbes!.attempts[0]!;
      assert.equal(attempt.status, "failed", attempt.summary);
      assert.equal(attempt.failedStep, 9);
      assert.match(attempt.summary, /-2.*4/);
      assert.equal(attempt.images.length, 2);
      first = attempt.id;
    },
    page: { imageInput: true, browserChecks: calculusSteps(), assistantCheck: { prompt: "初始斜率是多少？" },
      async respond(body, tools) {
        if (tools.includes("submit_architecture")) {
          const design = dashboardApplicationDesign(requirementItems(draft));
          design.interaction = { ...draft.interaction!, operations: true };
          design.instructions = "读取本轮页面的切点和斜率，按 y=x² 解读切线。";
          design.acceptance[0]!.expected += "。图上" + draft.successCriteria.value;
          return { name: "submit_architecture", args: design };
        }
        if (tools.includes("run_application_action")) return { reply: "初始斜率是 4。" };
        if (!tools.length && receivedImages(body)) return { reply: JSON.stringify({ verdict: "pass" }) };
        if (!tools.length) { summaries++; return { reply: JSON.stringify({ lesson: "直接输入正确，缩放后拖动读数滞留", next: "核对事件提交点" }) }; }
        if (!tools.includes("submit_development_work")) return undefined;
        const write = (defect: Parameters<typeof calculusPage>[0]) => ({ name: "write", args: { path: "ui/index.html", content: html(defect) } });
        const frozen = { name: "probe_page", args: { mode: "frozen" } };
        const files = Object.entries(DASHBOARD_APPLICATION_FILES);
        const step = stage++;
        if (step < files.length) {
          const [path, content] = files[step]!;
          return path === "ui/index.html" ? write("value") : { name: "write", args: { path, content } };
        }
        attachments.push(receivedImages(body));
        switch (step - files.length) {
          case 0: return { ...frozen, args: { ...frozen.args, image: "pair" } };
          case 1: return { reply: "直接输入正确，缩放后拖动读数滞留，核对事件提交点。" };
          case 2: return { reply: "继续核实。" };
          case 3: resumed = JSON.stringify(body.messages); return { name: "read_development_history", args: {
            requests: [{ section: "pageTrials", pointer: "/" + first }] } };
          case 4: history = fixtureText(body.messages.at(-1)?.content); return { name: "probe_page", args: { mode: "replay", sceneId: first } };
          case 5: return write("line");
          case 6: return { name: "submit_development_work", args: { summary: "读数已修复，提交验收", changedFiles: Object.keys(DASHBOARD_APPLICATION_FILES),
            knownIssues: [], nextAction: "", continue: false } };
          case 7: repairPacket = JSON.stringify(body.messages); return write("none");
          default: return { name: "submit_development_work", args: { summary: "已修复切线方向", changedFiles: ["ui/index.html"],
            knownIssues: [], nextAction: "", continue: false } };
        }
      } },
  });
  t.after(f.close);
  assert.equal(summaries, 1);
  assert.deepEqual(attachments, [0, 2, 0, 0, 0, 0, 0, 0, 0]);
  assert.doesNotMatch(await readFile(sessionFile, "utf8"), /data:image|iVBORw0KGgo/);
  assert.equal(resumed.split(first).length, 2, "首包须且仅须出现一份本任务页面证据");
  assert.match(resumed, /直接输入正确，缩放后拖动读数滞留.*核对事件提交点/);
  assert.match(history, /receipts.*assert-number.*预期 -2.*实测 4/);
  assert.doesNotMatch(history, /data:image|iVBORw0KGgo/);
  const record = (await f.agents.readDevelopmentRun((await f.agents.requireAgent(id)).developmentRef!.id))!;
  const trials = record.pageProbes!.attempts;
  assert.deepEqual(Object.values(record.sessions!).flatMap(session => session.previewImages ?? []), [2]);
  assert.deepEqual(trials.map(row => [row.status, row.failedStep]), [["failed", 9], ["failed", 9], ["failed", 10], ["passed", undefined]]);
  assert.equal(trials[1]!.parent, first);
  assert.equal(trials[0]!.sourceHash, trials[1]!.sourceHash);
  assert.equal(new Set(trials.map(item => item.buildHash)).size, 3);
  const report = JSON.parse(await readFile(String(objectFields(record.runtimeCheck).reportPath), "utf8"));
  const traces = await Promise.all(trials.map(async row => objectFields(await readProbeTrace(f.agents.storage, record, row))));
  for (const trace of traces) {
    assert.ok(Array.isArray(trace.receipts));
    assert.deepEqual(trace.receipts[1].observed, { expected: -2, actual: -2, tolerance: 0 });
  }
  assert.deepEqual(record.deliveries.map(row => row.status), ["defective", "activated"]);
  const blocked = JSON.parse(await readFile(String(objectFields(record.deliveries[0]!.runtimeCheck).reportPath), "utf8"));
  assert.equal(blocked.codeHash, trials[2]!.buildHash);
  assert.equal(blocked.browserVerified, false);
  assert.equal(blocked.checks.find((row: { status: string }) => row.status === "failed")?.kind, "assert-line");
  assert.match(repairPacket, /assert-line.*预期线段|预期线段.*assert-line/);
  const instances = traces.map(trace => objectFields(trace.mounted).instance);
  assert.equal(new Set([...instances, blocked.checks[0].observed.instanceId, report.checks[0].observed.instanceId]).size, 6);
  assert.equal(report.browserVerified, true);
  assert.equal(record.package!.codeHash, trials[3]!.buildHash);
  await assert.rejects(readProbeImage(f.agents.storage, record, "other", record.id, first, 0));
  await assert.rejects(readProbeImage(f.agents.storage, record, id, "other", first, 0));
  assert.equal((await readProbeImage(f.agents.storage, record, id, record.id, first, 0)).subarray(1, 4).toString(), "PNG");
  const response = await fetch(`${f.base}${f.route}/development?runId=${record.id}`);
  const { development } = await response.json();
  assert.equal(development.pageChecks.trials[0].repairedIn, 3);
  assert.deepEqual(development.pageChecks.trials.map((trial: { formal?: string }) => trial.formal), [undefined, undefined, "未通过", "已通过"]);
  assert.match(development.pageChecks.trials[0].detail, /预期 -2.*实测 4/);
  assert.match(development.pageChecks.trials[2].detail, /预期线段.*不超过 2 像素，实测最大偏差 [\d.]+ 像素/);
  assert.doesNotMatch(JSON.stringify(development.pageChecks), /#slope|#tangent|data:image|核对事件提交点|http:|private/);
  assert.equal(development.pageChecks.formal, "已通过");
  const url = `${f.base}${f.route}/development/${record.id}/${first}/0.png`;
  const loaded: string[] = [];
  const desktop = await runBrowserPage(f.url, { browser, timeoutMs: 24_000, viewport: { width: 1440, height: 900 } }, async page => {
    page.setDefaultTimeout(8500);
    page.on("request", request => { if (request.url().includes("/trial_")) loaded.push(request.url()); });
    await page.getByRole("button", { name: "切线实验室的设置" }).click();
    await page.getByText("需求与运行设置", { exact: true }).click();
    const panel = page.getByRole("region", { name: "智能体设置" });
    await panel.getByText(/页面检查.*正式验收已通过/).click();
    await panel.getByText(/开发复测 · 版本 1 · 未通过/).waitFor();
    const failure = panel.getByText(/开发试用 · 版本 1 · 未通过.*版本 3 已修复并复测/);
    await failure.waitFor();
    assert.equal(loaded.length, 0);
    await failure.click();
    await failure.locator("..").getByText(/第 10 步未通过，还有 3 步未确认/).waitFor();
    await failure.locator("..").getByText(/预期 -2.*实测 4/).waitFor();
    for (const label of ["操作前", "操作后"]) {
      const image = panel.getByRole("img", { name: "版本 1 · " + label });
      await image.scrollIntoViewIfNeeded();
      await image.evaluate(node => (node as HTMLImageElement).decode());
    }
    await failure.scrollIntoViewIfNeeded();
    assert.deepEqual(loaded.sort(), [url, url.replace("/0.png", "/1.png")]);
  });
  assert.equal(desktop.ok, true, desktop.runError ?? desktop.pageErrors[0]?.message);
  const image = await fetch(url);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(image.headers.get("cache-control"), "no-store");
  assert.equal(Buffer.from(await image.arrayBuffer()).subarray(1, 4).toString(), "PNG");
  for (const invalid of [url.replace(f.route, "/api/agents/another"), url.replace(first, "trial_" + "0".repeat(32)),
    url.replace(record.id, "dev_" + "0".repeat(32)), url.replace("/0.png", "/2.png")])
    assert.equal((await fetch(invalid)).status, 404);
  assert.equal((await fetch(url, { headers: { origin: "https://invalid.example" } })).status, 403);
  const directory = await f.agents.storage.directory(id, `development/probes/${record.id}`, { create: false });
  assert.equal(await verifiedPreview(f.agents.storage, record, record.snapshot!), true);
  assert.equal(await verifiedPreview(f.agents.storage, record, { ...record.snapshot!, hash: "f".repeat(64) }), false);
  const file = `${directory}/${trials[0]!.images[0]}.png`;
  await writeFile(file, Buffer.from("replaced"));
  assert.equal((await fetch(url)).status, 404);
  await writeFile(`${directory}/${trials.at(-1)!.events[0]}.json`, "replaced");
  await assert.rejects(verifiedPreview(f.agents.storage, record, record.snapshot!), /证据已变化/);
});
test("两个助手排队试用同一看板，取消已执行第一步的助手不影响另一位的浏览器和证据", { timeout: 60_000 }, async t => {
  if (!await testBrowser(t)) return;
  const first = await probeFixture(t, "first-dashboard");
  const { controller } = first;
  const second = await probeFixture(t, "second-dashboard", controller);
  const files = t.mock.method(controller, "previewFiles");
  async function probe({ record, ctx }: typeof first) {
    const tools = await controller.workspace.tools(record.agentId, record.id, { allowedFiles: Object.keys(DASHBOARD_APPLICATION_FILES) });
    for (const [path, content] of Object.entries(DASHBOARD_APPLICATION_FILES))
      await tools.find(tool => tool.name === "write_code_file")!.execute("write", { path, content });
    const source = await controller.workspace.snapshot(record.agentId, record.id);
    return runPageProbe(controller, ctx, { taskId: "ui", source, role: "developer", requestId: "same-request", input: { mode: "frozen" } });
  }
  const save = controller.save.bind(controller);
  let notifyMounted!: () => void, notifyQueued!: () => void;
  const mounted = new Promise<void>(resolve => { notifyMounted = resolve; });
  const queued = new Promise<void>(resolve => { notifyQueued = resolve; });
  t.mock.method(controller, "save", async (ctx: typeof first.ctx) => {
    await save(ctx);
    const row = ctx.record.pageProbes!.attempts.at(-1)!;
    if (ctx === first.ctx && row.pendingStep === 1) {
      notifyMounted();
      await queued;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    if (ctx === second.ctx && row.frontendOnly !== undefined && !row.environment) notifyQueued();
  });
  const stopping = probe(first);
  await Promise.race([mounted, stopping.then(result => assert.fail(result.row?.summary))]);
  const other = probe(second);
  await Promise.race([queued, other.then(result => assert.fail(result.row?.summary))]);
  const stopped = assert.rejects(stopping, { name: "AbortError" });
  first.abort.abort();
  await stopped;
  const { row } = await other;
  assert.equal(row?.status, "passed", row?.summary);
  assert.ok(row.images.length);
  const cancelled = first.log.attempts[0]!;
  assert.equal(cancelled.events.length, 1);
  assert.equal(cancelled.trace, undefined);
  assert.notEqual(cancelled.request, row.request);
  assert.notEqual(cancelled.environment, row.environment);
  const { agentId, id } = second.record;
  assert.ok((await readProbeImage(controller.storage, second.record, agentId, id, row.id, 0)).length);
  await assert.rejects(readProbeImage(controller.storage, first.record, agentId, id, row.id, 0));
  await assert.rejects(pageProbeTool(controller, second.ctx, { id: "ui" }).execute("other", { mode: "replay", sceneId: cancelled.id }), /不属于/);
  const workspaces = files.mock.calls.map(call => call.arguments[0].workspaceRoot);
  const hosts = workspaces.map(path => join(path, "../../.."));
  assert.equal(new Set(hosts).size, 2);
  assert.deepEqual(workspaces, [first, second].map(({ record }, i) => join(hosts[i]!, "agents", record.agentId, "workspace")));
  for (const host of hosts) await assert.rejects(readdir(host), { code: "ENOENT" });
});

test("连续两轮页面助手拒绝迟到的上轮通知，同一会话的正确修订、状态与各自通知才通过", { timeout: 120_000 }, async t => {
  if (!await testBrowser(t)) return;
  let carried = false, delayed = false;
  const f = await startDashboardApplicationFixture({ async browserVerifier(runtime) {
    const { stateVersion, page: manifest } = runtime.candidate.manifest;
    const steps = manifest!.browserChecks!, assistant = manifest!.assistantCheck!;
    const checks = candidateChecks(steps, assistant);
    await withBrowserSlot("activation", runtime.signal, () => withCandidateBrowserHost(runtime, async host => {
      await runBrowserPage(host.url, { isolated: true, signal: runtime.signal, timeoutMs: 35_000, async beforeNavigate(page) {
        await isolateBrowserPage(page, host);
        await page.addInitScript(() => {
          if (window.top !== window) return;
          // Keep the real task and reply. Deliver only an earlier completion to the frame during the follow-up.
          const send = MessagePort.prototype.postMessage;
          const completed = new Map<string, { taskId: string; sequence: number }>();
          MessagePort.prototype.postMessage = function (message, ...args: unknown[]) {
            if (message?.event === "tasks.changed" && message.data?.status === "completed") {
              const item = message.data;
              if (!completed.has(item.taskId)) completed.set(item.taskId, item);
              const prior = [...completed.values()][1];
              if (completed.size === 3 && item.taskId === [...completed.keys()][2] && prior) {
                message = { ...message, data: { ...prior, sequence: prior.sequence + 1 } };
                document.body.dataset.delayed = prior.taskId;
              }
            }
            Reflect.apply(send, this, [message, ...args]);
          };
        });
      } }, async page => {
        try { await inspectCandidatePage(page, host, stateVersion, steps, checks, assistant); }
        finally {
          const identifier = await page.locator("body").getAttribute("data-delayed");
          delayed = !!identifier && identifier === checks.find(row => row.kind === "同实例任务通知")?.observed?.taskId;
        }
      });
    }));
    const result = await verifyActivationBrowser(runtime);
    assert.deepEqual(checks.filter(row => row.kind === "同实例任务通知").map(row => row.status), ["passed", "failed"]);
    return result;
  }, page: {
    script: DASHBOARD_APPLICATION_FILES["ui/app.js"].replace("viewId:'overview'", "viewId:shownPeriod"),
    assistantCheck: { version: 2,
    prompt: "切换到月度", expectViewId: "year", expectReply: "12.84 万元", expectAction: "setPeriod",
    expectState: { key: "period", value: "month" }, expectPageChecks: [{ kind: "assert-text", selector: "#period-label", value: "月度" }],
    followUps: [{ prompt: "再切换到全年", expectViewId: "month", expectReply: "146.8 万元", expectAction: "setPeriod",
      expectState: { key: "period", value: "year" }, expectPageChecks: [{ kind: "assert-text", selector: "#period-label", value: "全年" }] }] },
    async respond(body, names) {
      if (names.includes("run_application_action") && body.messages.some(row => row.role === "user" && fixtureText(row.content).includes("再切换到全年")))
        carried = body.messages.some(row => row.role === "assistant" && fixtureText(row.content).includes("12.84 万元"));
      return undefined;
    } } });
  t.after(f.close);
  const active = await f.agents.requireAgent(id);
  const record = (await f.agents.readDevelopmentRun(active.developmentRef!.id))!;
  assert.equal(record.pageProbes?.attempts[0]?.status, "passed");
  assert.equal(record.pageProbes?.attempts[0]?.events.length, 2);
  const report = JSON.parse(await readFile(String(objectFields(record.runtimeCheck).reportPath), "utf8"));
  assert.equal(report.browserVerified, true, report.summary);
  const events = report.checks.filter((row: {kind:string}) => row.kind === "同实例任务通知");
  assert.equal(events.length, 2);
  assert.notEqual(events[0].observed.taskId, events[1].observed.taskId);
  assert.ok(events[1].observed.contextRevision > events[0].observed.contextRevision);
  assert.deepEqual(report.checks.flatMap((item: {observed?: {viewId?: string}}) => item.observed?.viewId ? [item.observed.viewId] : []),
    ["year", "month"]);
  assert.equal(carried, true);
  assert.equal(delayed, true);
});

test("多行长回复与纯问答后追问动作在真浏览器验收通过，动作后仍核对新修订", { timeout: 120_000 }, async t => {
  if (!await testBrowser(t)) return;
  const longMultilineReply = [
    "当前展示的是全年汇总视图，关键指标如下：",
    "",
    "1. 营业收入：146.8 万元",
    "   - 口径说明：  包含全年四个季度汇总",
    "2. 变化趋势：\r\n   - 整体保持平稳增长",
    ...Array.from({ length: 28 }, (_, i) => `- 补充说明第 ${i + 1} 条：用于核对长回复下浮窗滚动与收起按钮仍可点击`),
  ].join("\n");
  const f = await startDashboardApplicationFixture({ page: {
    script: DASHBOARD_APPLICATION_FILES["ui/app.js"].replace("viewId:'overview'", "viewId:shownPeriod"),
    assistantCheck: { version: 2,
      prompt: "请结合当前画面解释全年核心指标。", expectViewId: "year", expectReply: "146.8 万元",
      followUps: [
        { prompt: "请帮我切换到月度并说明数据。", expectViewId: "year", expectReply: "12.84 万元", expectAction: "setPeriod",
          expectState: { key: "period", value: "month" }, expectPageChecks: [{ kind: "assert-text", selector: "#period-label", value: "月度" }] },
        { prompt: "再说明一下当前月度视图结论。", expectViewId: "month", expectReply: "12.84 万元" },
      ] },
    async respond(body, names) {
      if (!names.includes("run_application_action")) return undefined;
      const last = body.messages.at(-1);
      if (last?.role === "user" && fixtureText(last.content).includes("解释全年核心指标"))
        return { reply: longMultilineReply };
      if (last?.role === "user" && fixtureText(last.content).includes("说明一下当前月度视图结论"))
        return { reply: "当前已停留在月度视图：\n\n- 营业收入  12.84 万元\n- 可继续核对明细" };
      if (last?.role === "tool")
        return { reply: "已切换到月度视图：\n\n1. 营业收入：12.84 万元\n   - 已同步刷新页面" };
      return undefined;
    } } });
  t.after(f.close);
  const active = await f.agents.requireAgent(id);
  const record = (await f.agents.readDevelopmentRun(active.developmentRef!.id))!;
  const report = JSON.parse(await readFile(String(objectFields(record.runtimeCheck).reportPath), "utf8"));
  assert.equal(report.browserVerified, true, report.summary);
  const snapshots = report.checks.filter((row: { kind: string }) => row.kind === "助手页面快照");
  assert.equal(snapshots.length, 3);
  assert.equal(snapshots[1].observed.revision, snapshots[0].observed.revision);
  assert.ok(snapshots[2].observed.revision > snapshots[1].observed.revision);
  assert.deepEqual(snapshots.map((row: { observed: { viewId: string } }) => row.observed.viewId), ["year", "year", "month"]);
});

test("必须用图核实的核心要求在模型无图片能力时保留候选和旧版", { timeout: 120_000 }, async t => {
  if (!await testBrowser(t)) return;
  const page: { html: string; requiredVisual?: string } = { html: dashboard };
  const f = await startDashboardApplicationFixture({ page });
  t.after(f.close);
  const old = (await f.agents.requireAgent(id)).developmentRef;
  page.requiredVisual = "全年指标与标签均无遮挡";
  page.html = dashboard.replace("<main>", "<main data-version='2'>");
  const next = await f.agents.develop(id);
  const record = (await f.agents.readDevelopmentRun(next.development!.id))!;
  const report = JSON.parse(await readFile(String(objectFields(record.runtimeCheck).reportPath), "utf8"));
  assert.equal(report.visualReview.status, "not_run");
  assert.equal(report.browserVerified, false);
  assert.match(report.summary, /视觉要求仍待验/);
  assert.equal(pageCheckSummary(record)?.formal, "待验");
  assert.match(JSON.stringify(pageCheckSummary(record)), /操作检查已通过.*模型不支持图片/);
  assert.deepEqual((await f.agents.requireAgent(id)).developmentRef, old);
  assert.notEqual(record.package?.codeHash, old?.codeHash);
});

test("截图张数或体积超限不发模型请求", async t => {
  const root = await mkdtemp(join(tmpdir(), "neuma-image-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "too-large.png");
  await writeFile(file, Buffer.alloc(2 * 1024 * 1024 + 1));
  const target = { model: "fixture", chatUrl: "http://127.0.0.1/v1/chat/completions" };
  const config = { ...target, llmConfigured: true, modelProfile: { schemaVersion: 1, target, api: "openai-completions",
    input: ["text", "image"], contextWindow: 16_384, maxOutputTokens: 2048, reasoning: false } };
  let opened = 0;
  for (const paths of [[file], [file, file, file]]) {
    const result = await reviewActivationScreenshots({ resolveModel: async () => ({ config }),
      sessionFactory() { opened++; throw new Error("超限图片不可请求模型"); } },
      dashboardApplicationDraft(), { entrypoint: "ui/index.html", resources: [] }, paths, root, new AbortController().signal);
    assert.deepEqual(result, { status: "unavailable", reason: "screenshots_unavailable", screenshots: paths });
  }
  assert.equal(opened, 0);
});
test("微积分真实手势分开核对斜率、切线方向和复位", { timeout: 60000 }, async t => {
  const steps = calculusSteps();
  const browser = await testBrowser(t); if (!browser) return;
  for (const defect of ["value", "line", "reset", "none"] as const) {
    const rows = candidateChecks(steps);
    const report: BrowserRunReport = await runBrowserPage("about:blank", { browser }, async page => {
      await page.setContent(calculusPage(defect));
      await inspectFrameChecks(page.mainFrame(), steps, rows);
    });
    assert.equal(rows.find(row => row.kind === "assert-changed")!.status, "passed", report.runError);
    const failure = rows.find(row => row.status === "failed");
    assert.equal(report.ok, defect === "none", report.runError);
    assert.equal(failure?.kind, defect === "none" ? undefined : defect === "line" ? "assert-line" : "assert-number", report.runError);
    if (defect === "value") assert.match(failure!.detail!, /-2.*4/);
    if (defect === "reset") assert.match(failure!.detail!, /4.*-2/);
  }
});

test("三维旋转投影和图表筛选在错误版拦截，正确对照通过", { timeout: 40_000 }, async t => {
  const browser = await testBrowser(t); if (!browser) return;
  const rotation: BrowserCheck[] = [
    { kind: "drag", selector: "#scene", from: { x: .25, y: .5 }, to: { x: .75, y: .5 } },
    { kind: "assert-changed", selector: "#scene" },
    { kind: "assert-number", selector: "#angle", value: 60, tolerance: .01 },
    // 60° around Y projects (1, .7, 0) to (241.1, 92.5) with a focal distance of 4.
    { kind: "assert-line", selector: "#edge", from: { x: .5, y: .5 }, to: { x: 241.1 / 400, y: 92.5 / 300 }, tolerance: 1 },
  ];
  const filtering: BrowserCheck[] = [click("#annual"), { kind: "assert-number", selector: "#sum", value: 37, tolerance: 0 },
    click("#monthly"), { kind: "assert-changed", selector: "#bar" }, { kind: "assert-number", selector: "#sum", value: 12, tolerance: 0 }];
  for (const faulty of [true, false]) {
    const scene = `<main>旋转角度 <output id="angle">0</output>
      <svg id="scene" width="400" height="300" style="display:block;touch-action:none">
        <rect width="400" height="300" fill="#eee"/><line id="edge" stroke="blue" stroke-width="4" x1="200" y1="150" x2="300" y2="80"/>
      </svg></main><script>
      let start;
      scene.onpointerdown=e=>{start=e.clientX;scene.setPointerCapture(e.pointerId)};
      scene.onpointermove=e=>{
        if(!e.isTrusted||e.buttons!==1)return;
        const yaw=(e.clientX-start)*.3, a=yaw*Math.PI/180*${faulty ? .5 : 1}, k=400/(4+Math.sin(a));
        angle.textContent=yaw;
        edge.setAttribute("x2",200+k*Math.cos(a));
        edge.setAttribute("y2",150-.7*k);
      }</script>`;
    const chart = `<main><button id="annual">全年</button><button id="monthly">本月</button>
      <svg width="200" height="30" id="bar"><rect id="column" width="12" height="20"/></svg><output id="sum">12</output>
      </main><script>annual.onclick=()=>{sum.textContent=37;column.setAttribute("width",37)};
      monthly.onclick=()=>{column.setAttribute("width",12);${faulty ? "" : "sum.textContent=12"}}</script>`;
    for (const [html, steps, failure] of [[scene, rotation, "assert-line"], [chart, filtering, "assert-number"]] as const) {
      assert.equal(validBrowserChecks(steps), true);
      const checks = candidateChecks(steps);
      const report: BrowserRunReport = await runBrowserPage("about:blank", { browser }, async page => {
        await page.setContent(html);
        await inspectFrameChecks(page.mainFrame(), steps, checks);
      });
      assert.equal(checks.find(row => row.kind === "assert-changed")?.status, "passed", report.runError);
      assert.equal(checks.find(row => row.status === "failed")?.kind, faulty ? failure : undefined, report.runError);
      assert.equal(report.ok, !faulty, report.runError);
    }
  }
});

test("控件重绘后拒绝沿用旧编号，隐藏区不进观察或图片，悬停按键和水平线可实测", async t => {
  const browser = await testBrowser(t); if (!browser) return;
  const directory = await mkdtemp(join(tmpdir(), "neuma-masked-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const screenshotPath = join(directory, "failure.png");
  const steps: BrowserCheck[] = [
    { kind: "hover", selector: "#move" }, { kind: "assert-text", selector: "#message", value: "就绪" },
    { kind: "press", selector: "#move", key: "Enter" }, { kind: "assert-number", selector: "#current", value: 12, tolerance: 0 },
    { kind: "assert-line", selector: "#level", from: { x: .25, y: .5 }, to: { x: .75, y: .5 }, tolerance: 1 },
  ];
  assert.equal(validBrowserChecks(steps), true);
  const report = await runBrowserPage("about:blank", { browser, isolated: true, screenshotPath }, async page => {
    await page.setContent('<iframe width="600" height="280"></iframe>');
    const frame = page.frames()[1]!;
    await frame.setContent(`<main id="public"><span data-private style="display:block;width:200px;height:25px">内部样本文字</span>
      <label><span data-private>内部样本标签</span>编号<input id="number" value="内部样本输入"></label>
      <span id="message">等待</span><button id="move" onmouseenter="message.textContent='就绪'"
        onclick="document.getElementById('value').textContent='12'">加一</button>
      <div id="current"><span id="value">11</span><span style="opacity:0">内部样本隐藏</span></div>
      <svg width="200" height="50"><line id="level" x1="10" y1="25" x2="190" y2="25" stroke="black"/></svg></main>`);
    const initial = await observePreview(frame, "sample");
    assert.doesNotMatch(JSON.stringify(publicObservation(initial)), /内部样本|selector/);
    assert.equal(await renderedText(frame.locator("#current")), "11");
    const before = await capturePageFrame(frame, 5000);
    await frame.locator("[data-private]").first().evaluate(el => { el.textContent = "换一段"; });
    assert.equal(before.equals(await capturePageFrame(frame, 5000)), true);
    const targets = await bindPreviewTargets(frame, steps);
    try {
      assert.equal(await targets.current(0), true);
      await inspectFrameChecks(frame, steps, candidateChecks(steps));
      assert.notEqual((await observePreview(frame, "sample")).state, initial.state);
      await frame.locator("#move").evaluate(el => el.replaceWith(el.cloneNode(true)));
      assert.equal(await targets.current(2), false);
    } finally { await targets.dispose(); }
    return frame.locator("[data-private]").first().boundingBox();
  });
  assert.equal(report.ok, true, report.runError);
  const box = report.result!;
  const pixel = await sharp(screenshotPath).extract({ left: Math.ceil(box.x) + 2, top: Math.ceil(box.y) + 2, width: 1, height: 1 })
    .removeAlpha().raw().toBuffer();
  assert.equal(pixel.toString("hex"), "adb6c5");
});

test("微积分检查拒绝无界位置、越界选择器和非有限容差", () => {
  for (const item of [
    { kind: "wheel", selector: "#graph", at: { x: 2, y: .3 }, deltaY: -1 },
    { kind: "drag", selector: "#graph", from: { x: 1, y: -1 }, to: { x: 0, y: .4 } },
    { kind: "press", selector: "#graph", key: "Meta+L" },
    { kind: "hover", selector: "body >> internal:control=enter-frame >> input" },
    { kind: "assert-number", selector: "#value", value: 1, tolerance: Infinity },
    { kind: "assert-number", selector: "#value", value: 1, tolerance: -1 },
  ]) assert.equal(validBrowserChecks([item]), false);
});
test("截图复核一次请求内区分图片能力、传输错误和证据不足", async () => {
  const png = fileURLToPath(new URL("../../public/assets/brand/neuma-mark.png", import.meta.url));
  const target = { model: "fixture", chatUrl: "http://127.0.0.1/v1/chat/completions" };
  const config = { ...target, llmConfigured: true, modelProfile: { schemaVersion: 1, target, api: "openai-completions",
    input: ["text", "image"], contextWindow: 16_384, maxOutputTokens: 2048, reasoning: false } };
  const outcomes = { unsupported: { status: "not_run", reason: "vision_unsupported" }, network: { status: "unavailable", reason: "model_error" },
    retry: { status: "unavailable", reason: "model_error" }, scope: { status: "inconclusive" } };
  for (const [mode, outcome] of Object.entries(outcomes)) {
    let sent = 0;
    const report = await reviewActivationScreenshots({ resolveModel: async () => ({ config }), sessionFactory: options => {
      assert.equal(options.sessionStorage, undefined);
      return { async prompt() {
        await options.onModelCall!(); sent++;
        if (mode === "network") throw new Error("ECONNRESET");
        if (mode === "retry") { await options.onModelCall!(); sent++; }
      }, messages: [mode === "unsupported" ? { role: "assistant", stopReason: "error", errorMessage: "This model does not support image input" }
        : { role: "assistant", stopReason: "stop" }], getLastAssistantText: () => '{"verdict":"inconclusive"}', abort() {}, dispose() {} };
    } }, dashboardApplicationDraft(), { entrypoint: "ui/index.html", resources: [] }, [png], dirname(png), new AbortController().signal);
    assert.deepEqual(report, { ...outcome, screenshots: [png] }, mode); assert.equal(sent, 1);
  }
});

const drawingCases: { name: string; hidden?: boolean; steps: BrowserCheck[]; failure?: RegExp }[] = [
  { name: "点击显示 SVG 后，滑块有了可比较的画面", hidden: true, steps: [click("#show"), range(1), changed] },
  { name: "连续操作中第一次已改变画面，第二次无效果", steps: [range(1), click("#noop"), changed] },
  { name: "两段操作先改变再还原画面", steps: [range(1), changed, range(0), changed] },
  { name: "第二段无效果时不能沿用第一段的变化", steps: [range(1), changed, click("#noop"), changed], failure: /可见但绘制未变/ },
  { name: "新段只显示目标，不能借用旧段的基线", steps: [range(1), changed, click("#hide"),
    { kind: "assert-hidden", selector: "#plot" }, click("#show"), changed], failure: /缺少操作前可见基线/ },
  { name: "首个动作前的断言缺基线", steps: [changed], failure: /缺少操作前可见基线/ },
  { name: "连续断言各自需要新的绘制变化", steps: [range(1), changed, changed], failure: /可见但绘制未变/ },
  { name: "重绘期间目标暂时隐藏后可继续验收", steps: [click("#redraw"), changed] },
  { name: "有基线但目标已移除时报告最终不可见", steps: [click("#remove"), changed], failure: /最终不可见.*未挂载/ },
];

for (const { name, hidden, steps, failure } of drawingCases) test("assert-changed " + name, async t => {
  const browser = await testBrowser(t); if (!browser) return;
  const checks = candidateChecks(steps);
  const report = await runBrowserPage("about:blank", { browser }, async page => {
    await page.setContent(`<main><svg id="plot" width="40" height="20" style="display:${hidden ? "none" : "block"}">
      <rect width="40" height="20"/></svg>
      <input id="scale" type="range" min="0" max="1" value="0" oninput="plot.style.fill=this.value==='1'?'blue':'black'">
      <button id="show" onclick="plot.style.display='block'">显示</button><button id="noop">保持</button>
      <button id="hide" onclick="plot.style.display='none'">隐藏</button><button id="remove" onclick="plot.remove()">移除</button>
      <button id="redraw" onclick="plot.style.display='none'; setTimeout(() => { plot.style.fill='blue'; plot.style.display='block' }, 350)">重绘</button>
    </main>`);
    await inspectFrameChecks(page.mainFrame(), steps, checks);
  });
  const changes = checks.filter(row => row.kind === "assert-changed");
  if (failure) {
    const last = changes.pop()!;
    assert.equal(last.status, "failed", report.runError);
    assert.match(last.detail ?? "", failure);
  }
  assert.equal(report.ok, !failure, report.runError);
  for (const row of changes) assert.equal(row.status, "passed", row.detail);
});

test("内置后台通过页面依赖申请、局部复评和封存后，候选与正式页面只读取同一版构建产物", {timeout:120_000},async t => {
  const browser = await testBrowser(t); if (!browser) return;
  const library = { name:"fixture-curve",version:"1.0.0" };
  const url = "https://registry.npmjs.org/fixture-curve/-/fixture-curve-1.0.0.tgz";
  const bytes = tar([["package/package.json", JSON.stringify(library)],["package/index.js","export const slope=x=>2*x"],
    ["package/LICENSE","MIT fixture license"]]);
  const dist = {tarball:url,integrity:"sha512-"+createHash("sha512").update(bytes).digest("base64")};
  const requirements = requirementItems(dashboardApplicationDraft()), base = dashboardApplicationDesign(requirements);
  const design = validDesign(requirements,{...base,schemaVersion:3,profile:"custom",
    execution:{language:"javascript",hosting:"builtin",reason:"本地绘制并读写受控状态"},
    selectionBasis:{capacity:"两个周期",process:"读取和切换",quality:"核对指标",requirementIds:requirements.map(r=>r.id),assumptions:[]}});
  let requested = false, approved = false, downloads = 0, attempts = 0;
  const f = await startDashboardApplicationFixture({prepare(agents) {
    const cache = new DependencyCache(agents.development.pageDependencies.cache.root, async input => {
      if (String(input)==="https://registry.npmjs.org/fixture-curve")
        return Response.json({versions:{"1.0.0":{...library,dist,license:"MIT"}}});
      assert.equal(String(input),url); downloads++; return new Response(new Uint8Array(bytes));
    });
    agents.development.pageDependencies = new PageDependencies(cache,scope => approvedPageCatalog(cache,scope));
  },async beforeResume(agents) {
    const waiting=await agents.getDevelopment(id);
    assert.equal(waiting?.status,"blocked",waiting?.summary);
    const proposal = waiting?.pageProposal;
    assert.ok(proposal,waiting?.summary);
    assert.equal(proposal.name,library.name); assert.equal(proposal.packages[0]?.source,url);
    const decision = {runId:waiting!.id,digest:proposal.digest,approved:true};
    await assert.rejects(agents.decidePageLibrary(id,{...decision,digest:"0".repeat(64)}));
    await agents.decidePageLibrary(id,decision);
    await assert.rejects(agents.decidePageLibrary(id,decision));
    approved=true;
  },page:{async respond(body,tools) {
    const content = body.messages.find(row => row.role === "user")?.content;
    if (tools.includes("submit_architecture")) return {name:"submit_architecture",args:design};
    if (tools.includes("submit_architecture_review")) return {name:"submit_architecture_review",
      args:passingReview(fixtureString(fixtureJsonObject(fixtureText(content)).candidateHash),design)};
    const calls = body.messages.flatMap(row => row.tool_calls ?? []);
    const written = calls.filter(call => call.function.name === "write").map(call => fixtureJsonObject(call.function.arguments).path);
    if (tools.includes("submit_development_plan")) {
      assert.ok(tools.includes("resolve_page_dependencies") && tools.includes("find_dependencies"));
      assert.ok(!tools.includes("resolve_service_dependencies"));
      const {cases,...index} = dashboardApplicationPlan(requirements,base);
      if (requested) {
        assert.ok(body.messages.some(row=>row.role==="user" && /dependencyRevision/.test(JSON.stringify(row.content))
          && /fixture-curve/.test(JSON.stringify(row.content))),"恢复的规划会话须收到开发者申请和范围");
        if (!approved) {
          if (calls.some(call=>call.function.name==="propose_page_dependency")) throw new Error("未暂停研发："+fixtureText(body.messages.at(-1)?.content));
          return {name:"propose_page_dependency",args:{...library,purpose:"绘制本地曲线"}};
        }
        const resolver = calls.find(call=>call.function.name === "resolve_page_dependencies");
        if (!resolver) return {name:"resolve_page_dependencies",args:{module:"ui/app.js",packages:[library]}};
        const answer = JSON.parse(fixtureText(body.messages.find(row=>row.tool_call_id === resolver.id)?.content).split("\n")[0]!);
        index.application.page!.build = answer.build;
      }
      const path = ["index.json","cases.json"].find(file=>!written.includes(file));
      return path ? {name:"write",args:{path,content:JSON.stringify(path === "cases.json" ? cases : {...index,schemaVersion:3,caseFiles:["cases.json"]})}}
        : {name:"submit_development_plan",args:{indexPath:"index.json"}};
    }
    if (tools.includes("submit_development_work")) {
      assert.ok(tools.includes("find_dependencies") && !tools.includes("resolve_page_dependencies"));
      if (approved) assert.ok(body.messages.some(message=>message.role==="user" &&
        /pageImports/.test(JSON.stringify(message.content)) && /fixture-curve/.test(JSON.stringify(message.content))));
      const files = {...DASHBOARD_APPLICATION_FILES,"ui/app.js":'import { slope } from "fixture-curve";document.body.dataset.slope=String(slope(2));\n'+DASHBOARD_APPLICATION_FILES["ui/app.js"]};
      if (!requested && written.length) {
        requested = true;
        return {name:"submit_development_work",args:{summary:"已保存后台入口",knownIssues:[],changedFiles:written,continue:false,nextAction:"等待页面组件",
          dependencyRequest:{target:"browser",module:"ui/app.js",packages:[library],reason:"绘制图形缺少曲线组件"}}};
      }
      const path = Object.keys(files).find(file=>!written.includes(file) && (!requested || file !== "actions.mjs"));
      if (path) return {name:"write",args:{path,content:files[path as keyof typeof files]}};
      attempts++;
      return {name:"submit_development_work",args:{summary:"已完成看板",changedFiles:written,continue:false,knownIssues:[],nextAction:""}};
    }
  }}});
  t.after(f.close);
  const active = await f.agents.requireAgent(id), run = (await f.agents.readDevelopmentRun(active.developmentRef!.id))!;
  assert.equal(downloads,1); assert.equal(attempts,1);
  assert.equal(run.libraryDecisions?.[0]?.approved,true);
  assert.ok(run.environment?.runtime?.includes("Node.js "+process.versions.node));
  assert.equal(run.environment?.packages[0]?.cached,false);
  assert.equal(run.environment?.packages[0]?.bytes,bytes.length);
  assert.equal(run.planAttempts.length,2);
  assert.deepEqual(run.planAttempts[0]!.plan.cases,run.planAttempts[1]!.plan.cases);
  assert.equal(run.handoffs[0]!.dependencyPlanHash,run.planAttempts[0]!.planHash);
  assert.notEqual(run.package!.codeHash,run.snapshot!.hash);
  assert.equal(run.package!.codeHash,run.acceptanceLedger!.binding.codeHash);
  const manifest = run.package!.application!.page!;
  assert.equal(manifest.entrypoint,PAGE_OUTPUT+"index.html");
  assert.ok(manifest.resources.every(file=>file.path.startsWith(PAGE_OUTPUT)));
  assert.ok(!manifest.build && !run.snapshot!.files.some(item=>item.path === ENVIRONMENT_FILE));
  const receipt = JSON.parse(await readFile(run.package!.snapshot.path+"/"+ENVIRONMENT_FILE,"utf8"));
  assert.equal(receipt.input.sourceHash,run.snapshot!.hash);
  assert.deepEqual(run.package!.release,{version:1,sourceHash:run.snapshot!.hash});
  const validate = (record:typeof run)=>validateDeliverySnapshot(f.agents.development.workspace,record,id);
  assert.equal((await validate(run)).hash,run.package!.codeHash);
  const altered = structuredClone(run);
  altered.package!.release!.sourceHash="1".repeat(64);
  await assert.rejects(validate(altered),/运行环境/);
  delete altered.package!.release;
  await assert.rejects(validate(altered),/运行环境/);
  const redirected = structuredClone(run);
  redirected.package!.application!.page!.resources=run.plan!.application!.page!.resources;
  await assert.rejects(validate(redirected));
  await assert.rejects(validate({...run,id:"other-run"}),/运行环境/);
  await assert.rejects(validate({...run,package:{...run.package!,codeHash:run.snapshot!.hash}}),/摘要/);
  assert.equal(receipt.browser.libraries[0].notices[0].text,"MIT fixture license");
  assert.equal(objectFields(run.runtimeCheck).browserVerified,true);
  const online = await runBrowserPage(f.url,{browser},async page=>{
    const frame = page.frameLocator("#agent-application-frame-host iframe");
    await frame.getByText(/可询问/).waitFor();
    assert.equal(await frame.locator("body").getAttribute("data-slope"),"4");
  });
  assert.ok(online.ok,JSON.stringify(online));
  assert.equal(downloads,1);
});

test("锁定纯 JS 多级依赖的托管服务通过页面、助手和截图验收后激活", { timeout: 120_000 }, async t => {
  if (process.platform !== "darwin" || process.arch !== "arm64") return t.skip("受管服务需要 Apple 芯片 Mac");
  const browser = await testBrowser(t); if (!browser) return;
  const root = { name: "@fixture/dashboard", version: "1.0.0" };
  const serviceFetch = npmRegistry([
    { ...root, dependencies: { metrics: "^2.0.0" }, exports: "./index.mjs", files: { "index.mjs": "export { default } from 'metrics';" } },
    { name: "metrics", version: "2.1.0", dependencies: { values: "~1.0.0" }, exports: "./index.cjs", files: { "index.cjs": "module.exports = require('values');" } },
    { name: "values", version: "1.0.2", files: { "index.js": "module.exports = " + JSON.stringify(DASHBOARD_METRICS) } },
  ]);
  const files: Record<string, string> = { ...DASHBOARD_APPLICATION_FILES,
    "actions.mjs": DASHBOARD_APPLICATION_SOURCE.replace(/^const metrics=.*;/, "import metrics from '@fixture/dashboard';"),
    "check.mjs": `import { readFileSync } from 'node:fs';
      console.log(JSON.stringify({ found: readFileSync(new URL('./ui/index.html', import.meta.url), 'utf8').includes('id="revenue"') }));` };
  const verification = (adapterId: AcceptanceAdapterId) => {
    const { stage, owner } = ACCEPTANCE_ADAPTERS[adapterId];
    return { stage, owner, adapterId };
  };
  const requirements = requirementItems(dashboardApplicationDraft()), base = dashboardApplicationDesign(requirements);
  const design = validDesign(requirements, { ...base, schemaVersion: 3, profile: "custom",
    execution: { language: "javascript", hosting: "managed", reason: "锁定指标数据依赖并通过动作提供给页面" },
    selectionBasis: { capacity: "两个周期", process: "按周期读取指标并保存筛选", quality: "按实际读数核对", requirementIds: requirements.map(r => r.id), assumptions: [] },
    acceptance: [...base.acceptance,
      { id: "resources", kind: "success", requirementIds: ["deliverable"], input: "页面资源", expected: "有收入读数元素", verification: verification("page-resources") },
      { id: "invalid", kind: "boundary", requirementIds: ["inputSource"], input: "缺少周期字段", expected: "入口拒绝", verification: verification("input-contract") },
      { id: "business", kind: "success", requirementIds: ["task"], input: "全年", expected: "在隔离宿主保存周期并返回全年收入", verification: verification("host-business") }] });
  let images = 0;
  const f = await startDashboardApplicationFixture({ serviceFetch, page: { imageInput: true, async respond(body, tools) {
    const content = body.messages.find(row => row.role === "user")?.content;
    if (Array.isArray(content) && content.some(part => part.type === "image_url")) {
      images = content.filter(part => part.type === "image_url").length;
      return { reply: JSON.stringify({ verdict: "pass" }) };
    }
    if (tools.includes("submit_architecture")) return { name: "submit_architecture", args: design };
    if (tools.includes("submit_architecture_review")) return { name: "submit_architecture_review",
      args: passingReview(fixtureString(fixtureJsonObject(fixtureText(content)).candidateHash), design) };
    const calls = body.messages.flatMap(row => row.tool_calls ?? []);
    const written = calls.filter(call => call.function.name === "write").map(call => fixtureJsonObject(call.function.arguments).path);
    if (tools.includes("submit_development_plan")) {
      const resolver = calls.find(call => call.function.name === "resolve_service_dependencies");
      if (!resolver) return { name: "resolve_service_dependencies", args: { packages: [root] } };
      const packages: unknown = JSON.parse(fixtureText(body.messages.find(row => row.tool_call_id === resolver.id)?.content).split("\n")[0]!);
      assert.ok(Array.isArray(packages) && packages.length === 3);
      const { cases, ...index } = dashboardApplicationPlan(requirements, base);
      index.tasks[0]!.files = Object.keys(files);
      index.tasks[0]!.acceptanceIds.push("resources", "invalid");
      index.application.page!.browserChecks!.push({ kind: "assert-text", selector: "#revenue", value: "1,468,000" });
      cases[0]!.assertions.push({ path: "metrics.revenue", expectedJson: "1468000" });
      cases.push({ id: "check_page", taskId: "dashboard", acceptanceId: "resources", kind: "node-check", entrypoint: "check.mjs",
        input: "", assertions: [{ path: "found", expectedJson: "true" }] },
        { id: "reject", taskId: "dashboard", acceptanceId: "invalid", kind: "input-rejection", actionId: "setPeriod",
          input: "{}", mocks: [], assertions: [{ path: "rejected", expectedJson: "true" }] });
      const plan = { ...index, schemaVersion: 3, runtime: "managed-service", caseFiles: ["cases.json"],
        activationChecks: [{ acceptanceId: "business", caseIds: ["case_valid"] }],
        application: { ...index.application, runtime: "managed-service", protocolVersion: 3, service: { schemaVersion: 1,
          language: "javascript", host: "managed", entrypoint: index.entrypoint, operations: index.application.actions,
          dependencies: { packages }, dataVersion: 1, capabilities: ["state.get", "state.set"] } } };
      const path = ["index.json", "cases.json"].find(file => !written.includes(file));
      return path ? { name: "write", args: { path, content: JSON.stringify(path === "index.json" ? plan : cases) } }
        : { name: "submit_development_plan", args: { indexPath: "index.json" } };
    }
    if (tools.includes("submit_development_work")) {
      const path = Object.keys(files).find(file => !written.includes(file));
      return path ? { name: "write", args: { path, content: files[path] } } : { name: "submit_development_work",
        args: { summary: "看板与服务已实现", changedFiles: Object.keys(files), knownIssues: [], nextAction: "", continue: false } };
    }
  } } });
  t.after(f.close);
  const active = await f.agents.requireAgent(id), record = (await f.agents.readDevelopmentRun(active.developmentRef!.id))!;
  assert.equal(active.execution?.kind, "managed-service");
  assert.equal(record.package?.application?.service?.dependencies.packages.length, 3);
  assert.deepEqual(new Set(record.acceptanceLedger!.items.filter(item => item.status === "passed").map(item => item.verification.adapterId)),
    new Set(["action", "page-resources", "input-contract", "host-business"]));
  const report = JSON.parse(await readFile(String(objectFields(record.runtimeCheck).reportPath), "utf8"));
  assert.equal(report.browserVerified, true);
  assert.equal(report.visualReview.status, "passed"); assert.equal(images, 2);
  const observed = (kind: string) => report.checks.find((row: { kind: string; status: string }) => row.kind === kind && row.status === "passed").observed;
  assert.ok(observed("action").taskId);
  assert.equal(observed("助手动作").taskId, observed("同实例任务通知").taskId);
  assert.match(observed("助手回复").reply, /12.84/);
  assert.equal((await f.agents.applications.store.list(id)).length, 0);
  const online = await runBrowserPage(f.url, { browser }, async page => {
    const frame = page.frameLocator("#agent-application-frame-host iframe");
    await frame.getByText(/可询问/).waitFor();
    await frame.locator("#period").selectOption("year");
    await frame.locator("#apply").click();
    await frame.getByText("已切换到全年").waitFor();
    await frame.locator("#assistant").click();
    await page.locator("#agent-message").fill("切换到月度");
    await page.locator("#agent-send").click();
    await frame.getByText("已切换到月度").waitFor();
    assert.match(await frame.locator("#revenue").innerText(), /128,400/);
  });
  assert.ok(online.ok, JSON.stringify(online));
  const tasks = (await f.api(f.route + "/tasks")).tasks;
  assert.equal(tasks.length, 2);
  const chat = tasks.find((row: { source: { kind: string } }) => row.source.kind === "conversation");
  assert.deepEqual(chat.result.metrics, DASHBOARD_METRICS.month);
  assert.equal(chat.source.applicationContext.deliveryVersion, report.deliveryVersion);
  assert.ok(tasks.some((row: { result: { metrics: { revenue: number } } }) => row.result.metrics.revenue === DASHBOARD_METRICS.year.revenue));
  assert.deepEqual(f.model.errors, []);
});

test("看板通过机械检查后，截图中的空白遮层退回开发；新快照复核通过才激活", { timeout: 180_000 }, async t => {
  if (!await testBrowser(t)) return;
  const defect = { screenshot: 1, expected: "全年收入和访问人数可见", observed: "整个看板被白色遮层覆盖", remedy: "移除覆盖看板的空白层" };
  const imagesSent: string[][] = [], handoffs: string[] = [];
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  let invalid = false;
  const page = { imageInput: true, assistantCheck: { prompt: "解释当前指标。" },
    html: dashboard.replace("</main>", '<div style="position:fixed;inset:0;background:white;z-index:9999;pointer-events:none"></div></main>'),
    async respond(body: FixtureChatRequest, tools: string[]) {
      const content = body.messages.find(row => row.role === "user")?.content;
      if (Array.isArray(content) && content.some(part => part.type === "image_url")) {
        assert.deepEqual(tools, []);
        assert.match(fixtureText(content), /全年/);
        const pngs = content.filter(part => part.type === "image_url").map(part => {
          const url = String(objectFields(part.image_url).url);
          assert.ok(url.startsWith("data:image/png;base64,iVBOR"));
          return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
        });
        imagesSent.push(pngs.map(hash));
        if (invalid) return { reply: JSON.stringify({ verdict: "fail", defects: [{ ...defect, screenshot: 99 }] }) };
        const stats = await sharp(pngs[0]).stats();
        const blank = stats.channels.slice(0, 3).every(channel => channel.min === 255);
        return { reply: JSON.stringify(blank ? { verdict: "fail", defects: [defect] } : { verdict: "pass" }) };
      }
      if (tools.includes("submit_development_work") && !body.messages.some(row => row.role === "tool")) {
        const payload = JSON.parse(fixtureText(content));
        if (String(payload.task.id).startsWith("integration_")) {
          handoffs.push(JSON.stringify(payload.feedback));
          page.html = dashboard;
        }
      }
    } };
  const f = await startDashboardApplicationFixture({ page });
  t.after(f.close);
  const active = await f.agents.requireAgent(id), record = (await f.agents.readDevelopmentRun(active.developmentRef!.id))!;
  const budget = f.agents.development.limits.integrationRepairs;
  assert.equal(record.budgets.integrationRepairs, budget - 1);
  assert.deepEqual(record.deliveries.map(row => row.status), ["defective", "activated"]);
  const reports = await Promise.all(record.deliveries.map(async row => JSON.parse(await readFile(String(objectFields(row.runtimeCheck).reportPath), "utf8"))));
  const [before, after] = reports;
  assert.deepEqual(before.visualReview.defects, [defect]);
  assert.deepEqual(before.checks.filter((row: { status: string }) => row.status !== "passed"), []);
  for (const key of ["pageErrors", "consoleErrors", "requestFailures", "httpErrors"]) assert.deepEqual(before[key], []);
  assert.equal(before.visualReview.status, "failed"); assert.equal(before.browserVerified, false);
  assert.equal(after.visualReview.status, "passed"); assert.equal(after.browserVerified, true);
  assert.equal(after.codeHash, active.developmentRef!.codeHash); assert.notEqual(after.codeHash, before.codeHash);
  assert.equal((await f.agents.deliveryHistory(id))[0]?.browserEvidenceId, after.evidenceId);
  const failure = record.reports.flatMap(row => row.results).find(row => row.caseId === "host_browser")!;
  assert.equal(failure.snapshotHash, before.codeHash); assert.equal(failure.deliveryVersion, before.deliveryVersion);
  assert.equal(failure.evidenceId, before.evidenceId); assert.deepEqual(failure.visualDefects, [defect]);
  assert.equal(handoffs.length, 1);
  for (const fact of [before.evidenceId, before.deliveryVersion, ...Object.values(defect).slice(1)]) assert.ok(handoffs[0]!.includes(String(fact)), String(fact));
  assert.deepEqual(imagesSent, await Promise.all(reports.map(async report =>
    [hash(await readFile(report.screenshots[0]))]))); // Both read-only assistant turns leave the pixels unchanged.

  invalid = true;
  const develop = async () => {
    const result = await f.agents.develop(id);
    const run = (await f.agents.readDevelopmentRun(result.development!.id))!;
    assert.equal(run.budgets.integrationRepairs, budget);
    assert.deepEqual(run.deliveries.map(row => row.status), ["activated"]);
    const report = JSON.parse(await readFile(String(objectFields(run.runtimeCheck).reportPath), "utf8"));
    assert.equal(report.candidateFailure, undefined);
    return report.visualReview;
  };
  const invalidReply = await develop();
  assert.equal(invalidReply.status, "unavailable"); assert.equal(invalidReply.reason, "invalid_response");

  const factory = f.agents.sessionFactory;
  let calls = 0, aborted = false, disposed = false;
  f.agents.sessionFactory = options => options.customTools?.length === 0 ? {
    async prompt(_text, attachments) {
      assert.ok(attachments?.images?.length); await options.onModelCall?.(); calls++;
      return new Promise<never>(() => {}); // A stalled provider can ignore cancellation.
    },
    abort() { aborted = true; }, dispose() { disposed = true; },
  } : factory(options);
  const timeout = await develop();
  assert.equal(timeout.status, "unavailable"); assert.equal(timeout.reason, "timeout");
  assert.equal(calls, 1); assert.ok(aborted && disposed);
});

type DashboardRevision = { html: string; browserChecks?: BrowserCheck[]; assistantCheck?: AssistantCheck };
test("候选看板在跨源沙箱通过交互后激活，SVG 静默错误和浏览器资源错误分别拦住新版", { timeout: 180_000 }, async t => {
  if (!await testBrowser(t)) return;
  const controls = `<input id="note" oninput="document.querySelector('#echo').textContent=this.value"><span id="echo"></span>
    <svg id="plot" viewBox="0 0 100 40" width="100" height="40"><circle id="dot" cx="20" cy="20" r="8"/></svg>
    <input type="range" id="scale" min="10" max="90" oninput="if(event.isTrusted) document.querySelector('#dot').setAttribute('cx',this.value)">
    <button id="hide" onclick="document.querySelector('#plot').style.display='none'">隐藏图形</button>`;
  const page: DashboardRevision = { html: dashboard.replace("<main>", "<main>" + controls).replace('<script src="app.js">', '<script type="module" src="app.js">'), browserChecks: [
    { kind: "wait-visible", selector: "#note" }, { kind: "fill", selector: "#note", value: "六月" },
    { kind: "assert-text", selector: "#echo", value: "六月" }, { kind: "assert-visible", selector: "#plot" }, { kind: "range", selector: "#scale", value: 75 },
    { kind: "assert-changed", selector: "#plot" }, { kind: "click", selector: "#hide" }, { kind: "assert-hidden", selector: "#plot" },
    { kind: "assert-text", selector: "#period-label", value: "月度" },
    { kind: "action", actionId: "setPeriod", input: { period: "year" } },
    { kind: "assert-text", selector: "#period-label", value: "全年" },
  ] };
  const { f, history, good, rejectedRevision } = await startDashboardRevisions(t, page);
  assert.equal(good.report.browserVerified, true);
  assert.equal(good.report.screenshots.length, 2);
  assert.deepEqual(good.report.visualReview, { status: "not_run", reason: "vision_unsupported", screenshots: good.report.screenshots });
  assert.equal(good.record.budgets.integrationRepairs, f.agents.development.limits.integrationRepairs);
  assert.equal(history[0]?.browserEvidenceId, good.report.evidenceId);
  assert.ok(good.report.checks.every((row: {status: string}) => row.status === "passed"));
  assert.equal(JSON.stringify(good.report).includes("requestTrace"), false);
  const observation = (kind: string) => good.report.checks.find((row: {kind: string}) => row.kind === kind).observed;
  assert.equal(observation("助手页面快照").instanceId, good.report.checks[0].observed.instanceId);
  assert.equal(observation("助手页面快照").revision, observation("同实例任务通知").contextRevision);
  assert.equal(observation("助手动作").taskId, observation("同实例任务通知").taskId);
  assert.equal(observation("助手动作").actionId, "setPeriod");
  assert.match(observation("助手回复").reply, /12.84/);
  const change = good.report.checks.find((row: {phase?: string; kind: string}) => row.phase === "assistant" && row.kind === "assert-changed").observed;
  assert.notEqual(change.beforeSha256, change.afterSha256);
  assert.deepEqual((await f.agents.library.listConversations(id)).conversations, []);
  assert.equal(f.agents.sessions.size, 0);
  const drawing = good.report.checks.find((row: {kind: string}) => row.kind === "assert-changed").observed;
  assert.match(drawing.beforeSha256, /^[a-f0-9]{64}$/);
  assert.match(drawing.afterSha256, /^[a-f0-9]{64}$/);
  assert.notEqual(drawing.beforeSha256, drawing.afterSha256);
  assert.equal(new URL(good.report.url).hostname, "127.0.0.1");
  assert.notEqual(new URL(good.report.checks[0].detail).origin, new URL(good.report.url).origin);
  assert.equal((await f.agents.applications.store.list(id)).length, 0);
  assert.equal((await f.agents.applications.state(id)).version, 0);
  assert.equal((await f.agents.applications.store.getState(id, { kind: "business" })).version, 0);
  for (const [kind, extra] of [["hidden", '<svg id="broken"></svg><script>document.querySelector("#broken").hidden=true</script>'],
    ["resource", '<script>console.error("看板资源加载异常")</script><img src="missing-graph.png">'],
    ["blank", ""], ["interaction", ""]] as const) {
    page.html = kind === "blank" ? '<!doctype html><main style="min-height:400px">正在加载…</main>' : dashboard.replace("</main>", extra + "</main>");
    delete page.browserChecks;
    if (kind === "interaction") page.browserChecks = [{ kind: "click", selector: "#apply" }, { kind: "assert-hidden", selector: "#apply" }];
    const report = await rejectedRevision();
    if (kind === "hidden") {
      assert.match(report.summary, /svg#broken.*hidden/);
      assert.deepEqual(report.pageErrors, []);
      assert.deepEqual(report.consoleErrors, []);
    } else if (kind === "resource") {
      assert.ok(report.httpErrors.some((row: {status: number; url: string}) => row.status === 404 && row.url.endsWith("/missing-graph.png")));
      assert.ok(report.consoleErrors.some((row: {message: string; sourceUrl: string}) => row.message.includes("看板资源加载异常") && row.sourceUrl.endsWith("index.html")));
    } else if (kind === "blank") assert.match(report.summary, /主内容区未出现可见内容/);
    else assert.match(report.summary, /assert-hidden.*仍可见/);
  }
});

test("候选看板独立核对助手问答、动作、请求上限和旧版激活", { timeout: 150_000 }, async t => {
  if (!await testBrowser(t)) return;
  const page: DashboardRevision = { html: dashboard, assistantCheck: { prompt: "解释当前看板的指标。" } };
  const { f, active, good: answer, rejectedRevision } = await startDashboardRevisions(t, page);
  assert.equal(answer.report.browserVerified, true, answer.report.summary);
  assert.equal(answer.report.screenshots.length, 1, "问答后画面相同，只保留一张 PNG");
  const reply = answer.report.checks.find((row: { kind: string }) => row.kind === "助手回复");
  assert.match(reply.observed.reply, /全年.*1468000/);
  assert.equal(reply.observed.modelRequests, 1);
  assert.deepEqual(await f.agents.applications.store.list(id), []);
  assert.deepEqual((await f.agents.library.listConversations(id)).conversations, []);
  for (const kind of ["replyOnly", "unchanged"] as const) {
    page.assistantCheck = { expectAction: "setPeriod",
      prompt: kind === "replyOnly" ? "解释当前指标。" : "把看板切换到全年。", expectPageChecks: [{ kind: "assert-text", selector: "#period-label", value: "全年" }] };
    const report = await rejectedRevision();
    if (kind === "replyOnly") assert.match(report.summary, /助手动作.*没有调用/);
    else assert.match(report.summary, /发话前所有期望结果已成立/);
    if (kind === "unchanged") {
      const failure = report.checks.find((row: { status: string }) => row.status === "failed");
      assert.equal(failure.requestTrace[0].actionStatus, "completed");
      assert.deepEqual(failure.requestTrace[0].tools, ["run_application_action"]);
      assert.equal(failure.requestTrace[1].status, "stop");
    }
  }
  const factory = f.agents.sessionFactory;
  let system = "", sent = 0;
  f.agents.sessionFactory = options => {
    if (!options.customTools?.some(tool => tool.name === "run_application_action")) return factory(options);
    assert.deepEqual(options.customTools.map(tool => tool.name), ["run_application_action"]);
    system = options.systemPrompt!;
    return { async prompt() {
      for (let retryAttempt = 0; retryAttempt < 5; retryAttempt++) { await options.onModelCall!({ retryAttempt }); sent++; }
    }, abort() {}, dispose() {} };
  };
  const limited = await f.agents.activateDevelopment(answer.record, AbortSignal.timeout(20_000));
  f.agents.sessionFactory = factory;
  assert.equal(sent, 4);
  assert.match(system, /run_application_action/);
  assert.match(system, /不可信/);
  assert.ok(system.includes(active.instructions));
  assert.doesNotMatch(system, /list_materials|read_material|web_search|web_fetch|workspace|资料|文件工具|联网|网页|工作目录/);
  const blocked = JSON.parse(await readFile(String(objectFields(limited.runtimeCheck).reportPath), "utf8"));
  assert.equal(blocked.reason, "assistant_unavailable");
  assert.equal(blocked.visualReview, undefined);
  assert.equal(blocked.candidateFailure, undefined);
  assert.ok(blocked.httpErrors.some((row: {status: number; url: string}) => row.status === 503 && row.url.endsWith("/assistant")));
  const failedReply = blocked.checks.find((row: { kind: string }) => row.kind === "助手回复");
  assert.equal(failedReply.status, "failed");
  assert.match(failedReply.detail, /最多 4 次模型请求/);
  assert.deepEqual(failedReply.requestTrace.at(-1), { requestIndex: 5, retryAttempt: 4, tools: [], status: "blocked" });
  const legacy = structuredClone(answer.record);
  delete legacy.package!.pageAcceptanceVersion;
  for (const app of [legacy.plan!.application!, legacy.package!.application!]) delete app.page!.assistantCheck;
  legacy.planHash = legacy.package!.planHash = hashValue(legacy.plan);
  const single = await f.agents.activateDevelopment(legacy, AbortSignal.timeout(20_000));
  assert.equal(single.delivery, "ready");
  const withoutAssistant = JSON.parse(await readFile(String(objectFields(single.runtimeCheck).reportPath), "utf8"));
  assert.equal(withoutAssistant.screenshots.length, 1);
  assert.equal(withoutAssistant.checks.some((row: { kind: string }) => row.kind === "助手回复"), false);
});

async function startDashboardRevisions(t: test.TestContext, page: DashboardRevision) {
  const f = await startDashboardApplicationFixture({ page });
  t.after(f.close);
  const active = await f.agents.requireAgent(id), history = await f.agents.deliveryHistory(id);
  const evidence = async (runId: string) => {
    const record = (await f.agents.readDevelopmentRun(runId))!, check = objectFields(record.runtimeCheck);
    assert.equal(check.codeHash, record.package!.codeHash);
    assert.equal(check.deliveryVersion, runId + ":" + check.codeHash);
    assert.deepEqual(check, record.deliveries.at(-1)?.runtimeCheck);
    assert.equal(dirname(String(check.reportPath)), await realpath(await f.agents.storage.directory(id, "development/verification")));
    const report = JSON.parse(await readFile(String(check.reportPath), "utf8"));
    t.diagnostic(JSON.stringify({ status: report.status, deliveryId: report.deliveryId, codeHash: report.codeHash, browser: report.browser,
      elapsedMs: report.elapsedMs, summary: report.summary, checks: report.checks.map((row: {kind: string; status: string}) => [row.kind, row.status]),
      pageErrors: report.pageErrors, consoleErrors: report.consoleErrors, httpErrors: report.httpErrors, requestFailures: report.requestFailures, screenshots: report.screenshots }));
    return { record, report, check };
  };
  const good = await evidence(active.developmentRef!.id);
  const rejectedRevision = async () => {
    const result = await f.agents.develop(id);
    assert.equal(result.development?.delivery, "blocked");
    const { report, record, check } = await evidence(result.development!.id);
    assert.equal(report.browserVerified, false);
    assert.equal(record.diagnostic?.reason, "activation_browser_failed");
    assert.equal(report.screenshots.length, 1);
    assert.equal(dirname(report.screenshots[0]), dirname(String(check.reportPath)));
    assert.equal((await readFile(report.screenshots[0])).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.deepEqual((await f.agents.requireAgent(id)).developmentRef, active.developmentRef);
    assert.deepEqual(await f.agents.deliveryHistory(id), history);
    assert.equal((await f.agents.applications.summary(id)).deliveryVersion, good.report.deliveryVersion);
    return report;
  };
  return { f, active, history, good, rejectedRevision };
}

test("拖动仅选中坐标文字时，静止的图不能通过绘制变化检查", async t => {
  const browser = await testBrowser(t); if (!browser) return;
  const steps: BrowserCheck[] = [{ kind: "drag", selector: "#plot", from: { x: .2, y: .5 }, to: { x: .8, y: .5 } }, changed];
  const checks = candidateChecks(steps);
  let selection = "";
  const report = await runBrowserPage("about:blank", { browser }, async page => {
    await page.setContent(`<main>静态坐标<svg id="plot" width="200" height="60">
      <text id="axis" x="20" y="35">0123456789</text></svg></main>
      <script>plot.onpointerup = () => getSelection().selectAllChildren(axis)</script>`);
    try { await inspectFrameChecks(page.mainFrame(), steps, checks); }
    finally { selection = await page.evaluate(() => String(window.getSelection())); }
  });
  assert.equal(selection, "0123456789", report.runError);
  assert.equal(checks.find(row => row.kind === "drag")?.status, "passed");
  assert.equal(checks.find(row => row.kind === "assert-changed")?.status, "failed");
  assert.match(report.runError ?? "", /绘制未变/);
});
