import test from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { DevelopmentStore } from "../../src/development/development-store.mjs";
import { hashValue } from "../../src/development/development-contract.mjs";
import { readDevelopmentRunRecord } from "../../src/development/development-record.mjs";
import { createPlatformSnapshot } from "../../src/architecture/platform-contract.mjs";
import { withBrowserSlot } from "../../src/verification/browser-queue.mjs";
import { newProbeId, pageCheckSummary, probeLimits, saveProbeEvidence, sealAttempt, sealProbeLog } from "../../src/development/page-probe-record.mjs";
import { pageProbeTool, runPageProbe } from "../../src/development/page-probe.mjs";
import { explorePage, pageFindings } from "../../src/development/page-exploration.mjs";
import { probeFixture as fixture } from "../helpers/page-probe.mjs";

for (const boundary of ["reserved", "executing", "evidence", "committed"]) test("试用原批次中断恢复 · " + boundary, async t => {
  const { root, controller, ctx, source, record, log, start } = await fixture(t);
  const row = start();
  log.rounds.push({ sourceHash: source.hash, planHash: record.planHash!, status: "pending", calls: [
    { status: "pending", retry: 0, elapsedMs: 0, images: 0 }], note: "", elapsedMs: 0 });
  if (boundary !== "reserved") row.pendingStep = 0;
  await controller.save(ctx);
  if (boundary === "evidence" || boundary === "committed") {
    const sha = await saveProbeEvidence(controller.storage, record, { kind: "click", result: "synthetic" });
    if (boundary === "committed") {
      delete row.pendingStep;
      row.events.push(sha);
      await controller.save(ctx);
    }
  }
  const reloaded = new DevelopmentStore({ dataDir: root });
  const stored = readDevelopmentRunRecord(await reloaded.getRun(record.id));
  const attempt = stored.pageProbes!.attempts[0]!, round = stored.pageProbes!.rounds[0]!;
  assert.equal(stored.status, "interrupted");
  assert.equal(attempt.id, row.id);
  assert.equal(attempt.status, "unknown");
  assert.equal(attempt.pendingStep, boundary === "executing" || boundary === "evidence" ? 0 : undefined);
  assert.equal(attempt.events.length, boundary === "committed" ? 1 : 0);
  assert.equal(round.status, "unknown");
  assert.deepEqual(round.calls.map(item => item.status), ["unknown"]);
  assert.equal(stored.revision, record.revision + 1);
  await assert.rejects(reloaded.save(record), /版本|变化|更新/);
  assert.equal((await reloaded.getRun(record.id))!.status, "interrupted");
  const altered = structuredClone(stored);
  altered.pageProbes!.rounds[0]!.calls = [];
  assert.throws(() => readDevelopmentRunRecord(altered), /试用/);
  const missing = structuredClone(stored);
  delete missing.pageProbes;
  assert.throws(() => readDevelopmentRunRecord(missing), /试用/);
  assert.throws(() => readDevelopmentRunRecord({ ...stored, agentId: "another" }), /试用/);
  const old = structuredClone(missing);
  old.architecture.platformSnapshot = createPlatformSnapshot({ version: 3 });
  assert.equal(readDevelopmentRunRecord(old).pageProbes, undefined);
});

test("资源未齐转整合，重复调用不重复试用，取消与旧角色均不能写入", async t => {
  const { controller, ctx, abort, source, log, record } = await fixture(t);
  const options = { taskId: "ui", source, role: "developer" as const, requestId: "first", input: { mode: "frozen" as const } };
  const first = await runPageProbe(controller, ctx, options);
  assert.equal(first.row?.status, "deferred");
  assert.equal((await runPageProbe(controller, ctx, options)).row?.id, first.row!.id);
  await assert.rejects(runPageProbe(controller, ctx, { ...options, input: { mode: "observe" } }), /同一试用/);
  await assert.rejects(runPageProbe(controller, ctx, { ...options, taskId: "other" }), /当前研发/);
  await assert.rejects(runPageProbe(controller, ctx, { ...options, source: { ...source, agentId: "someone" } }), /当前研发/);
  const tool = pageProbeTool(controller, ctx, { id: "ui" });
  record.currentTaskId = "other";
  await assert.rejects(tool.execute("late", { mode: "close", sceneId: first.row!.id }), /当前研发/);
  assert.deepEqual(log.closed, []);
  record.currentTaskId = "ui";
  await tool.execute("end", { mode: "close", sceneId: first.row!.id });
  assert.deepEqual(readDevelopmentRunRecord(await controller.store.getRun(record.id)).pageProbes!.closed, [first.row!.id]);
  abort.abort();
  await assert.rejects(runPageProbe(controller, ctx, { ...options, requestId: "after" }), { name: "AbortError" });
  assert.equal(log.attempts.length, 1);
});

test("详情按当前计划和交付包核对正式结果，换版后不沿用旧探索", async t => {
  const { record, log, start } = await fixture(t);
  const row = start();
  const pkg = { id: "package-1", codeHash: row.buildHash, planHash: row.planHash };
  const check = { adapterId: "host-browser", deliveryId: record.id, packageId: pkg.id,
    planHash: pkg.planHash, codeHash: pkg.codeHash, architectureRef: record.architectureRef, browserVerified: true, status: "passed" };
  const view = { ...record, package: pkg, runtimeCheck: check };
  assert.equal(pageCheckSummary(view)?.formal, "已通过");
  for (const wrong of [{ packageId: "package-2" }, { architectureRef: { ...record.architectureRef, version: 99 } }])
    assert.equal(pageCheckSummary({ ...view, runtimeCheck: { ...check, ...wrong } })?.formal, "待验");
  assert.equal(pageCheckSummary({ ...view, planHash: hashValue("new") })?.formal, "待验");
  for (let i = 0; i < probeLimits.rounds; i++) log.rounds.push({ status: "completed", planHash: row.planHash,
    sourceHash: hashValue(i), calls: [], elapsedMs: 0, note: "" });
  assert.match(pageCheckSummary(record)!.exploration, /上限.*本版未测/);
});

test("控件、输入及角色在快照与工具调用之前校验", async t => {
  const { controller, ctx, log } = await fixture(t);
  const tool = pageProbeTool(controller, ctx, { id: "ui" }, "explorer");
  const act = { mode: "act", state: "a".repeat(64), sceneId: newProbeId() };
  const snapshot = t.mock.method(controller.workspace, "snapshot");
  assert.deepEqual(tool.parameters.properties!.mode!.enum, ["observe", "act", "close"]);
  const fill = { control: "c1", kind: "fill", value: "对照输入" };
  for (const bad of [{ mode: "frozen" }, { mode: "replay", sceneId: act.sceneId }, { mode: "observe", url: "https://invalid.example" },
    { ...act, steps: Array(7).fill(fill) }, { ...act, steps: [{ ...fill, selector: "#target" }] },
    { ...act, steps: [{ kind: "press", control: "c1", key: "Meta+L" }] },
    { ...act, steps: [{ kind: "assert-number", control: "c2", value: 4, tolerance: 0 }] },
    ...["/tmp/source", "file:///tmp/a", "https://invalid.example", "javascript:alert(0)", "<script>", "$(command)"]
      .map(value => ({ ...act, steps: [{ ...fill, value }] }))])
    await assert.rejects(tool.execute("x", bad), /控件编号/);
  assert.equal(snapshot.mock.callCount(), 0);
  assert.equal(log.attempts.length, 0);
});

test("复现须来自另一个隔离实例，锁、测试数据、视口、运行时和浏览器必须一致", async t => {
  const { controller, start, record, source, log } = await fixture(t);
  const observation = start(), trial = start(), replay = start();
  const steps = [{ kind: "assert-text", selector: "#result", value: "全年" }];
  const base = { browser: "chromium/1", instance: "first" };
  const environment = { locks: hashValue("approved"), runtime: ["darwin", "arm64", "26"], fixture: "empty", viewport: { width: 1440, height: 900 } };
  Object.assign(observation, { role: "explorer", mode: "observe", kinds: [], status: "passed", trace: hashValue("observed") });
  sealAttempt(record, observation);
  async function write(row: typeof trial, mounted: typeof base, scope: typeof environment) {
    const original = row === trial;
    Object.assign(row, { role: original ? "explorer" : "reproduction", mode: original ? "act" : "replay", actions: Number(original),
      request: hashValue(row.id), status: "failed", scene: hashValue(steps), summary: "未显示期望文字", failedStep: 0,
      kinds: ["assert-text"], acceptanceId: record.architecture.design.acceptance[0]!.id, parent: original ? observation.id : trial.id });
    const binding = { ...scope, owner: log.binding, request: row.request, scene: row.scene, planHash: row.planHash,
      taskId: row.taskId, sourceHash: row.sourceHash, buildHash: row.buildHash };
    row.key = hashValue(binding);
    row.environment = hashValue([binding, mounted]);
    const ref = { id: row.id, version: 1, key: row.key, status: row.status };
    row.events = [await saveProbeEvidence(controller.storage, record, { ...ref, environment: row.environment, index: 0, kind: row.kinds[0] })];
    row.trace = await saveProbeEvidence(controller.storage, record, { ...ref, binding, mounted, steps, images: [], events: row.events });
    sealAttempt(record, row);
    sealProbeLog(log);
  }
  const findings = () => pageFindings(controller.storage, record, source.hash);
  const clean = { ...base, instance: "second" };
  await write(trial, base, environment);
  await write(replay, clean, environment);
  assert.equal((await findings()).length, 1);
  for (const changed of [base, { ...clean, browser: "chromium/2" }]) {
    await write(replay, changed, environment);
    assert.deepEqual(await findings(), []);
  }
  for (const change of [{ fixture: "another" }, { locks: hashValue("different") },
    { viewport: { width: 1600, height: 900 } }, { runtime: ["darwin", "arm64", "28"] }]) {
    await write(replay, clean, { ...environment, ...change });
    assert.deepEqual(await findings(), []);
  }
});

test("独立探索只登记已获准的六次请求，含重试，不因换版或恢复而补发", async t => {
  const { controller, ctx, source, log, start, record } = await fixture(t);
  const row = start();
  row.status = "passed"; row.events = [hashValue("ok")]; row.trace = hashValue("trace"); sealAttempt(record, row); sealProbeLog(log);
  let sent = 0, directory = "", first = "";
  controller.sessionFactory = async options => {
    directory = options.cwd;
    first = options.systemPrompt!;
    assert.deepEqual(options.customTools!.map(tool => tool.name), ["probe_page"]);
    return { modelCallAccounting: true, async prompt() {
      for (let i = 0; i < 8; i++) {
        await options.onModelCall!({ retryAttempt: i % 2 });
        const saved = readDevelopmentRunRecord(await controller.store.getRun(record.id));
        assert.equal(saved.pageProbes!.rounds[0]!.calls.length, sent + 1);
        sent++;
      }
    }, abort() {}, dispose() {} };
  };
  await explorePage(controller, ctx, source);
  assert.equal(sent, probeLimits.modelCalls);
  assert.ok(!first.includes("setPeriod"));
  assert.equal(log.rounds[0]!.status, "limited");
  assert.equal(log.rounds[0]!.calls.at(-1)?.status, "unknown");
  await assert.rejects(readdir(directory), { code: "ENOENT" });
  await explorePage(controller, ctx, source);
  for (let i = 1; i <= 4; i++) {
    const next = start();
    next.sourceHash = hashValue(i); next.buildHash = next.sourceHash;
    next.status = "passed"; next.events = row.events; next.trace = row.trace!; sealAttempt(record, next); sealProbeLog(log);
    await explorePage(controller, ctx, { ...source, hash: next.sourceHash });
  }
  assert.equal(log.rounds.length, probeLimits.rounds);
  assert.equal(sent, probeLimits.modelCalls);
});

test("取消独立测试后立即回收会话和目录，迟到的模型请求与控件操作不能继续", { timeout: 5000 }, async t => {
  const { controller, ctx, source, log, start, record, abort } = await fixture(t);
  const row = start();
  row.status = "passed"; row.events = [hashValue("ok")]; row.trace = hashValue("trace"); sealAttempt(record, row); sealProbeLog(log);
  let stopped = 0, disposed = 0, directory = "", late!: () => Promise<void>;
  let notify!: () => void;
  const entered = new Promise<void>(resolve => { notify = resolve; });
  controller.sessionFactory = async options => {
    directory = options.cwd;
    late = async () => {
      await assert.rejects(async () => options.onModelCall!(), { name: "AbortError" });
      await assert.rejects(options.customTools![0]!.execute("late", { mode: "observe" }), { name: "AbortError" });
    };
    return { modelCallAccounting: true, async prompt() {
      await options.onModelCall!();
      notify();
      return new Promise<never>(() => {});
    }, abort() { stopped++; }, dispose() { disposed++; } };
  };
  const running = explorePage(controller, ctx, source);
  await entered;
  abort.abort();
  await assert.rejects(running, { name: "AbortError" });
  await late();
  await assert.rejects(readdir(directory), { code: "ENOENT" });
  assert.deepEqual([stopped, disposed, log.attempts.length], [1, 1, 1]);
  assert.deepEqual(log.rounds[0]!.calls.map(row => row.status), ["unknown"]);
  assert.equal(log.rounds[0]!.status, "unknown");
});

for (const stop of ["connection", "exploration"] as const) test("独立探索中途关闭后不再受理重试、操作和图片 · " + stop, async t => {
  const { controller, ctx, source, log, start, record } = await fixture(t);
  const row = start();
  row.status = "passed"; row.events = [hashValue("ok")]; row.trace = hashValue("trace"); sealAttempt(record, row); sealProbeLog(log);
  let sent = 0, operated = false;
  controller.sessionFactory = async options => ({ modelCallAccounting: true, async prompt() {
    await options.onModelCall!();
    sent++;
    if (stop === "connection") controller.config.llmConfigured = false;
    else controller.explorePages = false;
    try {
      await options.customTools![0]!.execute("new", { mode: "observe" });
      operated = true;
    } catch { /* 调用方仍会尝试重连。 */ }
    await options.onModelCall!({ retryAttempt: 1 });
    sent++;
  }, abort() {}, dispose() {} });
  await explorePage(controller, ctx, source);
  assert.deepEqual({ sent, operated, attempts: log.attempts.length }, { sent: 1, operated: false, attempts: 1 });
  assert.deepEqual(log.rounds[0]!.calls.map(call => call.status), ["unknown"]);
  assert.equal(log.rounds[0]!.status, "unavailable");
});

test("无法逐次记账的会话不能发起独立测试，释放后不重开", async t => {
  const { controller, ctx, source, log, start, record } = await fixture(t);
  const row = start();
  row.status = "passed"; row.events = [hashValue("ok")]; row.trace = hashValue("trace"); sealAttempt(record, row); sealProbeLog(log);
  let asked = 0, closed = 0;
  controller.sessionFactory = async () => ({ async prompt() { asked++; }, abort() {}, dispose() { closed++; } });
  await explorePage(controller, ctx, source);
  await explorePage(controller, ctx, source);
  assert.deepEqual([asked, closed, log.rounds.length], [0, 1, 1]);
  assert.equal(log.rounds[0]!.status, "unavailable");
});

test("浏览器队列只跑一个实例，停止一个助手不取消另一个，正式验收优先且等待清理", async () => {
  const order: string[] = [], a = new AbortController(), b = new AbortController(), c = new AbortController();
  let begun!: () => void;
  const entered = new Promise<void>(resolve => { begun = resolve; });
  const first = withBrowserSlot("preview", a.signal, async () => {
    order.push("A"); begun();
    try { await new Promise<void>((_, reject) => a.signal.addEventListener("abort", () => reject(a.signal.reason), { once: true })); }
    finally { await Promise.resolve(); order.push("A cleaned"); }
  });
  await entered;
  const second = withBrowserSlot("preview", b.signal, async () => { order.push("B"); });
  const removed = withBrowserSlot("preview", c.signal, async () => { order.push("C"); });
  const release = withBrowserSlot("activation", b.signal, async () => { order.push("formal"); });
  c.abort(); await assert.rejects(removed, { name: "AbortError" });
  a.abort(); await assert.rejects(first, { name: "AbortError" });
  await Promise.all([second, release]);
  assert.deepEqual(order, ["A", "A cleaned", "formal", "B"]);
});
