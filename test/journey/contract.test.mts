import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, symlink, writeFile, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { buildFault, JourneyFault, JourneyReport, renderReport } from "./report.mjs";
import { dashboardScenario, outputDirectory, parseJourneyArgs, parseScenario, readScenario } from "./scenario.mjs";
import { getJson, withJourneyService } from "./workspace.mjs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { runJourney } from "./cli.mjs";

test("场景校验固定用户多轮交互、绘制观察和实盘预算，样本引用不会意外启动付费运行", async t => {
  const base = dashboardScenario;
  assert.deepEqual(parseScenario({ ...base, replaySample: "dashboard/v1" }), { ...base, replaySample: "dashboard/v1" });
  for (const patch of [{ userTurns: ["只有一轮"] }, { timeoutMs: 1_800_001 }, { browserChecks: [{ kind: "click", selector: "#ok" }] },
    { browserChecks: [{ kind: "range", selector: "#scale", value: "80" }, { kind: "assert-changed", selector: "#plot" }] }, { unsafeFlag: true }])
    assert.throws(() => parseScenario({ ...base, ...patch }));
  const dir = await mkdtemp(join(tmpdir(), "neuma-scenario-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "scenario.json");
  await writeFile(path, JSON.stringify({ ...base, mode: "live" }));
  await assert.rejects(readScenario(path, "mock"), /--live/);
  assert.equal((await readScenario(path, "live")).mode, "live");
  await writeFile(path, JSON.stringify({ ...base, mode: "live", replaySample: "future" }));
  await assert.rejects(readScenario(path, "live"), /样本/);
});

test("只读模式和隔离实盘的参数互斥，拒绝真实数据目录及指向它的输出链接", async t => {
  const args = ["--live", "--observe", "--agent", "agent_1"];
  assert.deepEqual(parseJourneyArgs([...args, "--operation", "op1", "--dev", "dev1", "--no-page-check"]),
    { mode: "observe", url: "http://127.0.0.1:3000", agent: "agent_1", operation: "op1", dev: "dev1", pageCheck: false });
  assert.deepEqual(parseJourneyArgs(["--live", "--scenario", "live.json"]), { mode: "live", scenario: "live.json" });
  for (const invalid of [["--live"], ["--url", "http://127.0.0.1"], [...args, "--scenario", "live.json"], [...args, "--url", "http://example.org"],
    ["--observe", "--agent", "agent_1"], ["--live", "--scenario", "a", "--data-dir", ".neuma"], [...args, "--dev", "../outside"]])
    assert.throws(() => parseJourneyArgs(invalid));
  const dir = await mkdtemp(join(tmpdir(), "neuma-output-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const data = join(dir, ".neuma"), link = join(dir, "reports");
  await mkdir(data); await symlink(data, link, "dir");
  for (const parent of [data, link]) await assert.rejects(outputDirectory(join(parent, "new")), /业务目录/);
  await mkdir(join(dir, "repo", ".git"), { recursive: true });
  await assert.rejects(outputDirectory(join(dir, "repo", "report")), /仓库/);
  assert.deepEqual(await readdir(data), []);
});

test("四步诊断按停点归属，编号在处理建议之后", () => {
  const examples = [
    [new JourneyFault("preflight", "用户尚未说明输入。"), "需求", "需求预审"],
    [buildFault({ status: "failed", summary: "第二个模块未交稿。" }, {}, ""), "架构", "架构设计与评审"],
    [buildFault({}, { id: "d", phase: "planning", summary: "规划稿用尽退回次数。" }, ""), "研发", "研发规划"],
    [buildFault({}, { id: "d", diagnostic: { reason: "repeated_self_test_failure" }, summary: "用例仍失败。" }, ""), "研发", "研发自测"],
    [buildFault({}, { runtimeCheck: { adapterId: "host-browser", browserVerified: false, summary: "图形不可见。" } }, ""), "交付/页面", "上线前浏览器验收"],
    [buildFault({}, { runtimeCheck: { summary: "本机没有可用的验收浏览器，已拦住激活。" } }, ""), "程序/环境", "探活桌面浏览器"],
  ] as const;
  for (const [failure, layer, node] of examples) {
    const r = new JourneyReport("mock"); r.ids.agentId = "agent_1"; r.fail(failure); r.finish();
    assert.equal(r.diagnostic?.layer, layer); assert.equal(r.diagnostic?.node, node);
    const [where, stage, why, what, id] = renderReport(r, "report").split("\n");
    assert.ok(where?.endsWith(layer) && stage?.endsWith(node) && why?.endsWith(failure.message) && what?.includes(r.diagnostic.action) && id?.endsWith("agent_1"));
  }
});

test("失败时关闭两台隔离服务并清理本轮数据，查询拒绝重定向", async t => {
  const signal = AbortSignal.timeout(20_000);
  let data = "", urls: string[] = [];
  await assert.rejects(withJourneyService(dashboardScenario, signal, async (app, model) => {
    data = app.dataDir; urls = [app.url, model!.config.chatUrl];
    assert.deepEqual((await getJson(app.url, "/api/health", signal) as { state: string }).state, "ready");
    throw new Error("中断旅程");
  }), /中断旅程/);
  for (const url of urls) await assert.rejects(fetch(url, { signal }));
  await assert.rejects(access(dirname(data)), { code: "ENOENT" });
  let forwarded = false;
  const server = createServer((req, res) => {
    if (req.url === "/forbidden") forwarded = true;
    res.writeHead(req.url === "/api/health" ? 302 : 200, { location: "/forbidden" }); res.end();
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done)); t.after(() => server.close());
  await assert.rejects(getJson("http://127.0.0.1:" + (server.address() as AddressInfo).port, "/api/health", signal));
  assert.equal(forwarded, false);
});

test("观察空服务仅发 GET，读取草稿不初始化主聊存储或恢复旧任务", async t => {
  const dir = await mkdtemp(join(tmpdir(), "neuma-readonly-")); t.after(() => rm(dir, { recursive: true, force: true }));
  await withJourneyService(dashboardScenario, AbortSignal.timeout(15_000), async app => {
    const methods: string[] = [];
    app.server.on("request", req => methods.push(req.method!));
    const result = await runJourney(["--live", "--observe", "--no-page-check", "--url", app.url, "--agent", "missing", "--out", dir], AbortSignal.timeout(8000));
    assert.equal(result.report.ok, false); assert.match(result.summary, /找不到/);
    assert.ok(methods.length > 0 && methods.every(method => method === "GET"));
    await assert.rejects(access(join(app.dataDir, "main")), { code: "ENOENT" });
  });
});
