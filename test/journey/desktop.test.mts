import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startDashboardApplicationFixture, DASHBOARD_AGENT_ID } from "../helpers/dashboard-application-fixture.mjs";
import { passingBrowserVerifier } from "../helpers/activation-browser.mjs";
import { runJourney } from "./cli.mjs";
import { dashboardScenario } from "./scenario.mjs";
import { testBrowser } from "../helpers/browser.mjs";
import { objectFields as fields } from "../../src/runtime/type-boundary.mjs";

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
      assert.ok(r.evidence.activationScreenshot); assert.equal(r.ids.deliveryVersion, undefined);
      assert.ok(receipt.checks.some((row: { kind: string; status: string }) => row.kind === "assert-hidden" && row.status === "failed"));
    } else {
      assert.equal(receipt.deliveryVersion, r.ids.deliveryVersion);
      const event = receipt.checks.find((row: { kind: string }) => row.kind === "同实例任务通知");
      const action = receipt.checks.find((row: { kind: string }) => row.kind === "助手动作");
      assert.equal(action.observed.actionId, "setPeriod"); assert.equal(event.observed.taskId, action.observed.taskId);
      assert.equal(receipt.checks.find((row: { kind: string }) => row.kind === "助手操作后画面更新").status, "passed");
      assert.deepEqual(r.errors, { pageErrors: [], consoleErrors: [], requestFailures: [], httpErrors: [] });
      assert.ok(r.checks.every(row => row.status === "passed"));
      const drawing = r.checks.find(row => row.selector === "#plot" && row.kind === "assert-changed")!.observed!;
      assert.match(String(drawing.beforeSha256), /^[a-f0-9]{64}$/); assert.notEqual(drawing.beforeSha256, drawing.afterSha256);
    }
    for (const path of [...r.evidence.screenshots, ...(defect ? [r.evidence.activationScreenshot!] : [])])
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
