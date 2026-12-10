import test from "node:test";
import assert from "node:assert/strict";
import { readFile, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import type { AssistantCheck, BrowserCheck } from "../../src/contracts/application.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import { DASHBOARD_APPLICATION_HTML as dashboard, DASHBOARD_AGENT_ID as id, startDashboardApplicationFixture } from "../helpers/dashboard-application-fixture.mjs";
import { testBrowser } from "../helpers/browser.mjs";

test("候选看板在跨源沙箱通过交互后激活，SVG 静默错误和浏览器资源错误分别拦住新版", { timeout: 120_000 }, async t => {
  if (!await testBrowser(t)) return;
  const controls = `<input id="note" oninput="document.querySelector('#echo').textContent=this.value"><span id="echo"></span>
    <svg id="plot" viewBox="0 0 100 40" width="100" height="40"><circle id="dot" cx="20" cy="20" r="8"/></svg>
    <input type="range" id="scale" min="10" max="90" oninput="if(event.isTrusted) document.querySelector('#dot').setAttribute('cx',this.value)">
    <button id="hide" onclick="document.querySelector('#plot').style.display='none'">隐藏图形</button>`;
  const page: { html: string; browserChecks?: BrowserCheck[]; assistantCheck?: AssistantCheck } = { html: dashboard.replace("<main>", "<main>" + controls).replace('<script src="app.js">', '<script type="module" src="app.js">'), browserChecks: [
    { kind: "wait-visible", selector: "#note" }, { kind: "fill", selector: "#note", value: "六月" },
    { kind: "assert-text", selector: "#echo", value: "六月" }, { kind: "assert-visible", selector: "#plot" }, { kind: "range", selector: "#scale", value: 75 },
    { kind: "assert-changed", selector: "#plot" }, { kind: "click", selector: "#hide" }, { kind: "assert-hidden", selector: "#plot" },
    { kind: "assert-text", selector: "#period-label", value: "月度" },
    { kind: "action", actionId: "setPeriod", input: { period: "year" } },
    { kind: "assert-text", selector: "#period-label", value: "全年" },
  ] };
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
  assert.equal(good.report.browserVerified, true);
  assert.equal(history[0]?.browserEvidenceId, good.report.evidenceId);
  assert.ok(good.report.checks.every((row: {status: string}) => row.status === "passed"));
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
  delete page.browserChecks;
  for (const [kind, extra] of [["hidden", '<svg id="broken"></svg><script>document.querySelector("#broken").hidden=true</script>'],
    ["resource", '<script>console.error("看板资源加载异常")</script><img src="missing-graph.png">'],
    ["blank", ""], ["interaction", ""], ["replyOnly", ""], ["unchanged", ""]] as const) {
    page.html = kind === "blank" ? '<!doctype html><main style="min-height:400px">正在加载…</main>' : dashboard.replace("</main>", extra + "</main>");
    delete page.browserChecks;
    if (kind === "interaction") page.browserChecks = [{ kind: "click", selector: "#apply" }, { kind: "assert-hidden", selector: "#apply" }];
    if (kind === "replyOnly" || kind === "unchanged") page.assistantCheck = { expectAction: "setPeriod",
      prompt: kind === "replyOnly" ? "解释当前指标。" : "把看板切换到全年。", expectPageChecks: [{ kind: "assert-text", selector: "#period-label", value: "全年" }] };
    const result = await f.agents.develop(id);
    assert.equal(result.development?.delivery, "blocked");
    const { report, record, check } = await evidence(result.development!.id);
    assert.equal(report.browserVerified, false);
    assert.equal(record.diagnostic?.reason, "activation_browser_failed");
    assert.equal(report.screenshots.length, 1);
    assert.equal(dirname(report.screenshots[0]), dirname(String(check.reportPath)));
    assert.equal((await readFile(report.screenshots[0])).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    if (kind === "hidden") {
      assert.match(report.summary, /svg#broken.*hidden/);
      assert.deepEqual(report.pageErrors, []);
      assert.deepEqual(report.consoleErrors, []);
    } else if (kind === "resource") {
      assert.ok(report.httpErrors.some((row: {status: number; url: string}) => row.status === 404 && row.url.endsWith("/missing-graph.png")));
      assert.ok(report.consoleErrors.some((row: {message: string; sourceUrl: string}) => row.message.includes("看板资源加载异常") && row.sourceUrl.endsWith("index.html")));
    } else if (kind === "blank") assert.match(report.summary, /主内容区未出现可见内容/);
    else if (kind === "replyOnly") assert.match(report.summary, /助手动作.*没有调用/);
    else if (kind === "unchanged") assert.match(report.summary, /发话前所有期望结果已成立/);
    else assert.match(report.summary, /assert-hidden.*仍可见/);
    assert.deepEqual((await f.agents.requireAgent(id)).developmentRef, active.developmentRef);
    assert.deepEqual(await f.agents.deliveryHistory(id), history);
    assert.equal((await f.agents.applications.summary(id)).deliveryVersion, good.report.deliveryVersion);
  }
  page.assistantCheck = { prompt: "解释当前看板的指标。" };
  const qa = await f.agents.develop(id);
  const answer = await evidence(qa.development!.id);
  assert.equal(answer.report.browserVerified, true, answer.report.summary);
  const reply = answer.report.checks.find((row: { kind: string }) => row.kind === "助手回复");
  assert.match(reply.observed.reply, /全年.*1468000/);
  assert.equal(reply.observed.modelRequests, 1);
  assert.deepEqual(await f.agents.applications.store.list(id), []);
  assert.deepEqual((await f.agents.library.listConversations(id)).conversations, []);
});
