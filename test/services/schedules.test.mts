import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextOccurrence, timing } from "../../src/services/schedule-time.mjs";
import { Schedules, type ScheduleHost } from "../../src/services/schedules.mjs";
import { receipt } from "../../src/runtime/conversation-controller.mjs";

const target = { agentId: "brief", agentName: "简报", delivery: "1:1:bound" };
const input = { action: "create", ...target, title: "早报", message: "整理本周记录",
  frequency: "daily", zone: "Asia/Shanghai", date: "2027-01-01", time: "08:00" };
const due = Date.parse("2027-01-01T00:00:00Z");
const day = 86400000;

async function setup(t: test.TestContext, execute: ScheduleHost["execute"] = async () => "今日简报") {
  const dir = await mkdtemp(join(tmpdir(), "neuma-schedules-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { dir, now: due - 60000, targets: [target] };
  const create = () => {
    const service = new Schedules(dir, { targets: () => env.targets, execute }, () => env.now);
    t.after(() => service.close());
    return service;
  };
  return { env, create };
}

test("按工作空间保存的时区计算时间，跨周末、夏令时空缺、重复时刻和半小时时差", () => {
  assert.equal(nextOccurrence(timing({ ...input, frequency: "weekdays" }), due), due + 3 * day);
  assert.equal(nextOccurrence(timing({ ...input, frequency: "weekly" }), due + day), due + 7 * day);
  assert.equal(nextOccurrence(timing({ ...input, frequency: "once" }), due), null);
  assert.equal(nextOccurrence(timing({ ...input, zone: "Asia/Kolkata" }), due), due + 150 * 60000);
  const rule = timing({ ...input, zone: "America/New_York", date: "2027-03-14", time: "02:30" });
  assert.equal(nextOccurrence(rule, due), Date.parse("2027-03-15T06:30:00Z"));
  const autumn = { ...rule, date: "2027-11-07", time: "01:30" };
  const first = Date.parse("2027-11-07T05:30:00Z");
  assert.equal(nextOccurrence(autumn, due), first);
  assert.equal(nextOccurrence(autumn, first), first + day + 3600000);
  for (const fields of [{ date: "2027-02-29" }, { frequency: "all" }, { time: "24:00" }, { zone: "Unknown/City" }])
    assert.throws(() => timing({ ...input, ...fields }));
});

test("同一时刻只执行一次，重启保留计划、回复和已读状态，旧页面不能把新通知标为已读", async t => {
  let calls = 0;
  const { env, create } = await setup(t, async (job, id) => {
    calls++;
    assert.equal(job.agentId, target.agentId);
    assert.equal(job.message, input.message);
    assert.ok(id.length >= 16);
    return "已整理";
  });
  const first = create();
  await first.start();
  await assert.rejects(first.change({ ...input, delivery: "stale" }), /版本/);
  await first.change(input);
  await first.tick();
  assert.equal(calls, 0);
  env.now = due;
  await Promise.all([first.tick(), first.tick()]);
  assert.equal(calls, 1);
  assert.equal(first.view().schedules[0]!.nextAt, due + day);
  const id = first.summary().latest;
  assert.ok(id && first.summary().unread === 1);
  await first.close();
  const next = create();
  await next.start();
  assert.equal(next.view().runs[0]!.result, "已整理");
  env.now += day;
  await next.tick();
  assert.equal(calls, 2);
  assert.equal((await next.change({ action: "read", ids: [id] })).unread, 1);
  await next.close();
  const reopened = create();
  await reopened.start();
  assert.equal(reopened.summary().unread, 1);
  assert.equal(reopened.view().runs[1]!.read, true);
});

test("暂停、恢复、编辑、删除和交付变更都以当前计划为准，超期跳过不补发", async t => {
  let calls = 0;
  const { env, create } = await setup(t, async () => { calls++; return "确认"; });
  const service = create();
  await service.start();
  const { id } = (await service.change(input)).schedules[0]!;
  await service.change({ action: "pause", id });
  env.now = due;
  await service.tick();
  assert.equal(calls, 0);
  assert.equal((await service.change({ action: "resume", id })).schedules[0]!.nextAt, due + day);
  env.now += day + 16 * 60000;
  await service.tick();
  assert.equal(service.view().runs[0]!.status, "missed");
  const edit = await service.change({ ...input, id, action: "edit", time: "09:00" });
  await assert.rejects(service.change({ action: "delete", id }), /已变化/);
  env.targets = [{ ...target, delivery: "different" }];
  env.now = due + day + 3600000;
  await service.tick();
  assert.equal(calls, 0);
  assert.equal(service.view().runs[0]!.status, "failed");
  assert.equal(service.view().schedules[0]!.nextAt, null);
  const deleted = await service.change({ action: "delete", id: edit.schedules[0]!.id });
  assert.equal(deleted.schedules.length, 0);
  assert.equal(deleted.unread, 2);
});

test("执行前写入占用记录，崩溃恢复不重放，取消时传递中止信号", async t => {
  const began = receipt<void>();
  let calls = 0;
  const { env, create } = await setup(t, async (_job, _id, signal) => {
    calls++;
    began.resolve();
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    signal.throwIfAborted();
    return "";
  });
  const first = create();
  await first.start();
  const { id } = (await first.change({ ...input, frequency: "once" })).schedules[0]!;
  env.now = due;
  const pending = first.tick();
  await began.promise;
  await assert.rejects(first.change({ action: "delete", id }), /停止/);
  const recovery = create();
  await recovery.start();
  await recovery.tick();
  assert.equal(recovery.view().runs[0]!.status, "interrupted");
  assert.equal(calls, 1);
  await recovery.close();
  await first.change({ action: "cancel", id: first.view().runs[0]!.id });
  await pending;
  assert.equal(first.view().runs[0]!.status, "cancelled");
  assert.equal(first.view().schedules[0]!.nextAt, null);
});

test("损坏的计划不执行、不重置，模型异常仅保存安全提示", async t => {
  const { env, create } = await setup(t, async () => { throw new Error("private failure details"); });
  const first = create();
  await first.start();
  await first.change(input);
  env.now = due;
  await first.tick();
  const run = first.view().runs[0]!;
  assert.equal(run.status, "failed");
  assert.doesNotMatch(run.result, /private/);
  await first.close();
  await writeFile(join(env.dir, "schedules.json"), JSON.stringify({ version: 0, schedules: [], runs: [] }));
  const service = create();
  await service.start();
  assert.throws(() => service.summary(), /记录无效/);
  await assert.rejects(service.change(input), /记录无效/);
});
