import { hashValue } from "../../src/development/development-contract.mjs";
import { readDevelopmentRunRecord } from "../../src/development/development-record.mjs";
import { candidateChecks } from "../../src/verification/browser-page-checks.mjs";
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
    assert.ok(result.browser);
    result.browser.channel = "bundled";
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
  assert.equal(history[0]?.browser?.channel, "bundled");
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

test("历史托管交付按原计划摘要激活，仅执行基础体检；新包丢失冻结声明被拒绝", { timeout: 60_000 }, async t => {
  let seenLegacy = false;
  const f = await startDashboardApplicationFixture({ browserVerifier: async runtime => {
    const page = runtime.candidate.manifest.page!;
    if (!page.browserChecks && !page.assistantCheck) {
      seenLegacy = true;
      assert.deepEqual(candidateChecks([], page.assistantCheck).map(row => row.kind), ["页面桥握手", "主内容渲染", "隐藏状态", "页面运行错误"]);
    }
    return passingBrowserVerifier(runtime);
  } });
  t.after(f.close);
  const active = await f.agents.requireAgent(id);
  const current = (await f.agents.readDevelopmentRun(active.developmentRef!.id))!;
  const stripped = structuredClone(current);
  delete stripped.package!.application!.page!.assistantCheck;
  await assert.rejects(f.agents.activateDevelopment(stripped, AbortSignal.timeout(10_000)), /assistantCheck/);
  const legacy = structuredClone(current);
  for (const obj of [legacy.plan!.application!, legacy.package!.application!]) {
    delete obj.page!.browserChecks; delete obj.page!.assistantCheck;
  }
  delete legacy.package!.pageAcceptanceVersion;
  legacy.planHash = legacy.package!.planHash = hashValue(legacy.plan);
  const bytes = JSON.stringify(legacy);
  const restored = readDevelopmentRunRecord(JSON.parse(bytes));
  const result = await f.agents.activateDevelopment(restored, AbortSignal.timeout(10_000));
  assert.equal(result.delivery, "ready"); assert.ok(seenLegacy);
  assert.equal(hashValue(restored.plan), legacy.planHash);
  assert.equal(JSON.stringify(restored), bytes);
});

test("宿主验证浮窗展示回复异常时拦住激活但不误归因为候选代码缺陷", { timeout: 60_000 }, async t => {
  let failDrawer = false;
  const f = await startDashboardApplicationFixture({ browserVerifier: async runtime => {
    const result = await passingBrowserVerifier(runtime);
    if (!failDrawer) return result;
    const checks = result.checks.map(row => row.kind === "助手回复"
      ? { ...row, status: "failed" as const, detail: "浮窗没有显示当前候选助手的完整回复。" } : row);
    return { ...result, ok: false, url: "http://127.0.0.1:41001/session", mountedFrameUrl: "http://127.0.0.1:41002/frame/index.html", checks };
  } }).catch((error: unknown) => {
    if (objectFields(error).reason !== "isolation_unavailable" || process.env.NEUMA_REQUIRE_ISOLATION === "1") throw error;
    t.skip("当前系统没有可用的动作隔离环境"); return null;
  });
  if (!f) return;
  t.after(f.close);
  failDrawer = true;
  const result = await f.agents.develop(id);
  assert.equal(result.development?.delivery, "blocked");
  const record = (await f.agents.readDevelopmentRun(result.development!.id))!;
  const report = JSON.parse(await readFile(String(objectFields(record.runtimeCheck).reportPath), "utf8"));
  assert.equal(report.browserVerified, false);
  assert.equal(report.pendingEvidence, true);
  assert.equal(report.candidateFailure, undefined);
  assert.equal(record.reports.some(item => item.mode === "runtime"), false);
});
