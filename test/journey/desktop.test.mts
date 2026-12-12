import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startDashboardApplicationFixture, DASHBOARD_AGENT_ID, DASHBOARD_APPLICATION_HTML } from "../helpers/dashboard-application-fixture.mjs";
import { fixtureJsonObject, fixtureText, type FixtureChatRequest } from "../helpers/http-model.mjs";
import { passingBrowserVerifier } from "../helpers/activation-browser.mjs";
import { runJourney } from "./cli.mjs";
import { dashboardScenario } from "./scenario.mjs";
import { testBrowser } from "../helpers/browser.mjs";
import { objectFields as fields } from "../../src/runtime/type-boundary.mjs";
import { BrowserSelectionError } from "../../src/verification/browser-discovery.mjs";
import { verifyActivationBrowser } from "../../src/verification/activation-browser-verification.mjs";

test("上线前页面缺陷交回开发并重验，额度用尽和运行环境故障保留活动版本", { timeout: 180_000 }, async t => {
  if (!await testBrowser(t)) return;
  const broken = DASHBOARD_APPLICATION_HTML.replace("</main>", '<button type="button" id="filter">应用</button><p hidden id="filtered">已筛选</p></main>');
  const fixed = broken.replace('id="filter"', 'id="filter" onclick="document.querySelector(\'#filtered\').hidden=false"');
  let mode = "fix";
  const handoffs: string[] = [];
  const page = { html: fixed, assistantCheck: { prompt: "解释当前指标。" },
    browserChecks: [{ kind: "click" as const, selector: "#filter" }, { kind: "assert-visible" as const, selector: "#filtered" }],
    async respond(body: FixtureChatRequest, names: string[]) {
      if (mode === "outage" && names.includes("run_application_action")) throw new Error("模拟上游中断");
      if (mode === "emptyReply" && names.includes("run_application_action")) return { reply: "…" };
      if (names.includes("submit_development_work") && !body.messages.some(row => row.role === "tool")) {
        const payload = fixtureJsonObject(fixtureText(body.messages.find(row => row.role === "user")?.content));
        if (String(fields(payload.task).id).startsWith("integration_")) {
          handoffs.push(JSON.stringify(payload.feedback));
          page.html = mode === "fix" ? fixed.replace("已筛选", "筛选已生效") : broken.replace("已筛选", "筛选结果 " + handoffs.length);
        }
      }
      return undefined;
    } };
  const f = await startDashboardApplicationFixture({ page, browserVerifier: async runtime => {
    if (mode === "missing") throw new BrowserSelectionError("没有可用浏览器", []);
    const result = await verifyActivationBrowser(runtime);
    if (mode === "crash") result.runError = "浏览器驱动未正常关闭";
    if (mode === "host") result.httpErrors.push({ frameUrl: result.url, url: result.url + "/instance", resourceType: "fetch", status: 500 });
    return result;
  } });
  t.after(f.close);
  const id = DASHBOARD_AGENT_ID, prior = (await f.agents.requireAgent(id)).developmentRef!;
  const develop = async () => {
    const result = await f.agents.develop(id);
    return (await f.agents.readDevelopmentRun(result.development!.id))!;
  };
  page.html = broken;
  const repaired = await develop();
  assert.equal(repaired.status, "completed", repaired.summary);
  const [failed, activated] = repaired.deliveries;
  assert.equal(failed?.status, "defective"); assert.equal(activated?.status, "activated");
  const evidence = fields(failed!.runtimeCheck);
  assert.equal(evidence.browserVerified, false);
  const firstReport = JSON.parse(await readFile(String(evidence.reportPath), "utf8"));
  const assertion = firstReport.checks.find((row: { status: string }) => row.status === "failed");
  assert.equal(firstReport.runError, undefined);
  assert.equal(handoffs.length, 1);
  for (const fact of [evidence.evidenceId, evidence.deliveryVersion, evidence.codeHash, assertion.kind, assertion.selector, assertion.detail])
    assert.ok(handoffs[0]!.includes(String(fact)), String(fact));
  const active = (await f.agents.requireAgent(id)).developmentRef!;
  assert.notDeepEqual(active, prior); assert.equal(active.codeHash, activated!.package.codeHash);
  assert.notEqual(active.codeHash, failed!.package.codeHash); assert.equal(fields(activated!.runtimeCheck).browserVerified, true);
  const history = await f.agents.deliveryHistory(id);
  mode = "emptyReply";
  const mismatch = await f.agents.activateDevelopment(repaired, AbortSignal.timeout(20_000));
  assert.equal(mismatch.repair?.results[0]?.step, "助手回复", mismatch.summary);
  for (mode of ["exhaust", "missing", "outage", "crash", "host"]) {
    handoffs.length = 0;
    page.html = mode === "missing" || mode === "outage" ? fixed : broken;
    const record = await develop();
    assert.equal(record.status, "blocked", record.summary);
    const budget = f.agents.development.limits.integrationRepairs;
    const count = mode === "exhaust" ? budget : 0;
    assert.equal(handoffs.length, count); assert.equal(record.budgets.integrationRepairs, budget - count);
    assert.deepEqual(record.deliveries.map(row => row.status), [...Array<string>(count).fill("defective"), "blocked"]);
    assert.equal(new Set(record.deliveries.map(row => row.package.codeHash)).size, count + 1);
    assert.deepEqual((await f.agents.requireAgent(id)).developmentRef, active);
    assert.deepEqual(await f.agents.deliveryHistory(id), history);
  }
});

test("空白工作台经两轮主聊、确认、实际制作与上线前验收后操作同版页面；缺陷候选留证并关闭全部服务", { timeout: 360_000 }, async t => {
  if (!await testBrowser(t)) return;
  const dir = await mkdtemp(join(tmpdir(), "neuma-journey-browser-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const bad = join(dir, "bad.json");
  await writeFile(bad, JSON.stringify({ ...dashboardScenario, userTurns: [dashboardScenario.userTurns[0], dashboardScenario.userTurns[1] + "切换到全年后隐藏展示比例图。"], browserChecks: [...dashboardScenario.browserChecks, { kind: "assert-hidden", selector: "#plot" }] }));
  for (const defect of [false, true]) {
    const { report: r, file, summary } = await runJourney(["--out", join(dir, defect ? "blocked" : "success"), ...(defect ? ["--scenario", bad] : [])], AbortSignal.timeout(170_000));
    assert.equal(r.ok, !defect, summary);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")).ids, r.ids);
    assert.deepEqual(r.steps.filter(row => row.detail).map(row => row.detail), ["needs_input", "ready"]);
    assert.ok(r.ids.agentId && r.ids.conversationId && r.ids.operationId && r.ids.developmentId && r.ids.evidenceId);
    const receipt = JSON.parse(await readFile(r.evidence.activationReport!, "utf8"));
    assert.equal(receipt.adapterId, "host-browser"); assert.equal(receipt.browserVerified, !defect);
    assert.equal(receipt.evidenceId, r.ids.evidenceId); assert.equal(receipt.deliveryId, r.ids.developmentId);
    if (defect) {
      assert.equal(r.diagnostic?.node, "上线前浏览器验收"); assert.match(summary, /仍可见/);
      assert.equal(receipt.visualReview, undefined);
      assert.ok(r.evidence.activationScreenshot); assert.equal(r.ids.deliveryVersion, undefined);
      assert.ok(receipt.checks.some((row: { kind: string; status: string }) => row.kind === "assert-hidden" && row.status === "failed"));
    } else {
      assert.equal(receipt.deliveryVersion, r.ids.deliveryVersion);
      assert.deepEqual(receipt.visualReview, { status: "passed", screenshots: r.evidence.activationScreenshots });
      const event = receipt.checks.find((row: { kind: string }) => row.kind === "同实例任务通知");
      const action = receipt.checks.find((row: { kind: string }) => row.kind === "助手动作");
      assert.equal(action.observed.actionId, "setPeriod"); assert.equal(event.observed.taskId, action.observed.taskId);
      assert.equal(receipt.checks.find((row: { kind: string }) => row.kind === "助手操作后画面更新").status, "passed");
      assert.deepEqual(r.errors, { pageErrors: [], consoleErrors: [], requestFailures: [], httpErrors: [] });
      assert.ok(r.checks.every(row => row.status === "passed"));
      const drawing = r.checks.find(row => row.selector === "#plot" && row.kind === "assert-changed")!.observed!;
      assert.match(String(drawing.beforeSha256), /^[a-f0-9]{64}$/); assert.notEqual(drawing.beforeSha256, drawing.afterSha256);
    }
    assert.equal(r.evidence.activationScreenshots?.length, defect ? 1 : 2);
    assert.equal(r.evidence.activationScreenshot, receipt.screenshots[0]);
    assert.deepEqual(receipt.screenshots, r.evidence.activationScreenshots);
    for (const path of [...r.evidence.screenshots, ...receipt.screenshots])
      assert.equal((await readFile(path)).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    const isolation = fields(r.observed.isolation);
    await assert.rejects(access(dirname(String(isolation.dataDirectory))), { code: "ENOENT" });
    for (const url of [isolation.serviceUrl, isolation.modelUrl, receipt.url])
      await assert.rejects(fetch(String(url), { signal: AbortSignal.timeout(1500) }));
  }
});


test("观察已激活版本只读获取同版资源和桥状态，实例关闭后保留原数据", { timeout: 60_000 }, async t => {
  if (!await testBrowser(t)) return;
  const fixture = await startDashboardApplicationFixture({ browserVerifier: passingBrowserVerifier }); t.after(fixture.close);
  const dir = await mkdtemp(join(tmpdir(), "neuma-observe-browser-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const requests: string[] = [];
  fixture.server.on("request", req => requests.push(req.method + " " + req.url));
  const state = await fixture.agents.applications.state(DASHBOARD_AGENT_ID);
  const result = await runJourney(["--live", "--observe", "--url", fixture.base, "--agent", DASHBOARD_AGENT_ID, "--out", dir], AbortSignal.timeout(30_000));
  assert.ok(result.report.ok, result.summary);
  assert.ok(result.report.checks.every(item => item.status === "passed"));
  assert.ok(requests.length && requests.every(line => line.startsWith("GET ")));
  assert.ok(requests.some(line => line.includes("/page-resource?")));
  assert.ok(requests.some(line => line.includes("/application/state?deliveryVersion=")));
  const activeVersion = result.report.ids.deliveryVersion!;
  const resource = "/application/page-resource?path=ui%2Findex.html&deliveryVersion=";
  await assert.rejects(fixture.api(fixture.route + resource + "stale"), /版本/);
  await assert.rejects(fixture.api(fixture.route + "/application/page-resource?path=actions.mjs&deliveryVersion=" + encodeURIComponent(activeVersion)), /清单/);
  const id = result.report.ids.developmentId!;
  assert.equal((await fixture.api(fixture.route + "/development?runId=" + id)).development.id, id);
  await assert.rejects(fixture.api(fixture.route + "/development?runId=missing"), /研发记录/);
  assert.deepEqual(await fixture.agents.applications.state(DASHBOARD_AGENT_ID), state);
  assert.deepEqual(await fixture.agents.applications.store.list(DASHBOARD_AGENT_ID), []);
});
