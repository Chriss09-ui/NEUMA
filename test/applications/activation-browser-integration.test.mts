import type { PrototypeAgents } from "../../src/agents/agent-prototype.mjs";
import type { DevelopmentRunRecord } from "../../src/development/development-controller-types.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, readFile } from "node:fs/promises";
import { BrowserSelectionError } from "../../src/verification/browser-discovery.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import { startDashboardApplicationFixture, DASHBOARD_AGENT_ID as id } from "../helpers/dashboard-application-fixture.mjs";
import { passingBrowserVerifier } from "../helpers/activation-browser.mjs";

test("激活按候选保存浏览器实证，失败和缺浏览器保留原线上版本，历史台账仍可读取", { timeout: 90_000 }, async t => {
  let outcome = "passed";
  const png = new URL("../../public/assets/brand/neuma-mark.png", import.meta.url);
  const skipped = [{ name: "不可用的测试候选", executablePath: "/fixture/browser", status: "skipped" as const, reason: "探活超时", probeMs: 23 }];
  const f = await startDashboardApplicationFixture({ browserVerifier: async options => {
    if (outcome === "unavailable") throw new BrowserSelectionError("无可用浏览器", skipped);
    const result = await passingBrowserVerifier(options);
    if (outcome === "failed") {
      await copyFile(png, options.screenshotPath);
      return { ...result, ok: false, screenshots: [options.screenshotPath], pageErrors: [{ message: "fixture error", sourceUrl: "fixture.js" }] };
    }
    return result;
  } }).catch((error: unknown) => {
    if (objectFields(error).reason !== "isolation_unavailable" || process.env.NEUMA_REQUIRE_ISOLATION === "1") throw error;
    t.skip("当前系统没有可用的动作隔离环境"); return null;
  });
  if (!f) return;
  t.after(f.close);
  const active = await f.agents.requireAgent(id), history = await f.agents.deliveryHistory(id);
  assert.equal(history[0]?.browserVerified, true);
  assert.equal(history[0]?.browser?.browserName, "测试替身");
  for (outcome of ["failed", "unavailable"]) {
    const result: Awaited<ReturnType<PrototypeAgents["develop"]>> = await f.agents.develop(id);
    assert.equal(result.development?.delivery, "blocked");
    const record: DevelopmentRunRecord = (await f.agents.readDevelopmentRun(result.development!.id))!;
    const check = objectFields(record.runtimeCheck);
    assert.equal(check.browserVerified, false);
    assert.equal(check.deliveryId, record.id);
    assert.equal(record.deliveries.at(-1)?.status, "blocked");
    assert.deepEqual(record.deliveries.at(-1)?.runtimeCheck, check);
    const report = JSON.parse(await readFile(String(check.reportPath), "utf8"));
    if (outcome === "failed") {
      assert.deepEqual(await readFile(report.screenshots[0]), await readFile(png));
      assert.match(report.summary, /页面脚本异常/);
    } else {
      assert.equal(report.browser, null);
      assert.deepEqual(report.skippedCandidates, skipped);
      assert.deepEqual(report.screenshots, []);
      assert.match(report.screenshotUnavailableReason, /未启动/);
    }
    assert.deepEqual((await f.agents.requireAgent(id)).developmentRef, active.developmentRef);
    assert.deepEqual(await f.agents.deliveryHistory(id), history);
  }
  const [{ browserVerified, browser, browserEvidenceId, ...legacy }] = [history[0]!];
  await f.agents.storage.writeJson(id, "application/deliveries.json", { version: 1, deliveries: [legacy] });
  assert.deepEqual(await f.agents.deliveryHistory(id), [legacy]);
  await assert.rejects(f.agents.rollbackDelivery(id, legacy.deliveryVersion), /没有可用的验收浏览器/);
  assert.deepEqual((await f.agents.requireAgent(id)).developmentRef, active.developmentRef);
});
