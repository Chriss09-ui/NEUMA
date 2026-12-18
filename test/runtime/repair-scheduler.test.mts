import test from "node:test";
import assert from "node:assert/strict";
import { applyRepairUpdates, validateRepairResult, createRepairCheckpoint, runRepairSchedule, readReviewTaskCheckpoint, runReviewTaskSchedule, readRepairCheckpoint,
  readDevelopmentTaskCheckpoint, runDevelopmentTaskSchedule, createDevelopmentTaskCheckpoint, findDependencyCycle,
  reconcileDevelopmentTaskSchedule, repairHash } from "../../src/runtime/repair-scheduler.mjs";
import type { RepairCheckpoint, RepairIssue, RepairWorker } from "../../src/runtime/repair-scheduler.mjs";
import { createFormatRecovery, noteFormatRejection } from "../../src/runtime/format-recovery.mjs";
import { InputError } from "../../src/requirements/core.mjs";

const issue = (id: string, path: string, owner = id): RepairIssue => ({ id, paths: [path], owner, description: `修复${id}`, remedy: "保留原要求" });

test("同一补丁按顺序追加用例，独立替换仍指向原索引", () => {
  const base = { cases: [{ id: "old" }, { id: "keep" }] };
  const group = createDevelopmentTaskCheckpoint("plan", base, [
    { ...issue("pair", "/cases/-"), paths: ["/cases/-", "/cases/0"] }]).groups[0]!;
  const updates = [{ path: "/cases/-", value: { id: "first" } }, { path: "/cases/0", value: { id: "revised" } },
    { path: "/cases/-", value: { id: "second" } }, { path: "/cases/-", value: { id: "third" } }];
  const patch = validateRepairResult({ baseHash: repairHash(base), issueIds: ["pair"], summary: "补齐配套用例", updates }, group, base);
  const result = applyRepairUpdates(base, patch.updates) as typeof base;
  assert.deepEqual(result.cases.map(item => item.id), ["revised", "keep", "first", "second", "third"]);
  result.cases[2]!.id = "changed";
  assert.deepEqual(patch.updates[0]!.value, { id: "first" });
  assert.deepEqual(base.cases, [{ id: "old" }, { id: "keep" }]);
});

test("追加只认数组或末尾的明确授权，整数组及父子字段不能在同一补丁中重叠", () => {
  const base = { cases: [{ id: "old" }], plan: { cases: [] }, object: { "-": "existing" } };
  const reject = (allowed: string, paths: string[], error: RegExp) => {
    const group = createDevelopmentTaskCheckpoint("plan", base, [issue("fix", allowed)]).groups[0]!;
    assert.throws(() => validateRepairResult({ baseHash: repairHash(base), issueIds: ["fix"], summary: "修复",
      updates: paths.map(path => ({ path, value: [] })) }, group, base), error);
  };
  reject("/cases/0", ["/cases/-"], /授权/);
  reject("/plan", ["/plan/cases/-"], /授权/);
  reject("/object/-", ["/object/-"], /修复路径不存在/);
  reject("/cases", ["/cases", "/cases/-"], /覆盖/);
  reject("/cases", ["/cases/0", "/cases"], /覆盖/);
  reject("/cases", ["/cases/0", "/cases/0"], /覆盖/);
  reject("/cases/0", ["/cases/0/id", "/cases/0"], /覆盖/);
});

test("同一数组的末尾和整数组授权跨波追加，重放已收补丁时每项只出现一次", async () => {
  const base = { cases: ["old"] }, binding = "plan";
  let checkpoint = createDevelopmentTaskCheckpoint(binding, base, [
    issue("first", "/cases/-"), issue("second", "/cases/-"), issue("third", "/cases")]);
  const options = { binding, base, save: async (value: typeof checkpoint) => { checkpoint = readDevelopmentTaskCheckpoint(value); } };
  const result = await runDevelopmentTaskSchedule({ ...options, checkpoint, run: async worker => {
    await worker.onSession(`${worker.group.id}.jsonl`); await worker.onCall();
    await worker.submit({ baseHash: worker.baseHash, issueIds: worker.group.issueIds, summary: "追加一例",
      updates: [{ path: "/cases/-", value: worker.group.issueIds[0] }] });
  } });
  assert.deepEqual(checkpoint.groups.map(group => group.wave), [1, 2, 3]);
  assert.deepEqual(result, { cases: ["old", "first", "second", "third"] });
  assert.deepEqual(await runDevelopmentTaskSchedule({ ...options, checkpoint,
    run: async () => assert.fail("已提交的组应直接重放") }), result);
});

test("缺包申请和代码补丁互斥，分组回放保留申请与计数且不修改源码",async()=>{
  const base={files:{"plot.js":"const x=2;"}}, binding="plot";
  let checkpoint=createDevelopmentTaskCheckpoint(binding,base,[issue("plot","/files/plot.js")]);
  const dependencyRequest={target:"browser",module:"plot.js",packages:[{name:"d3-scale"}],reason:"绘图缺少坐标换算"};
  const patch={baseHash:repairHash(base),issueIds:["plot"],summary:"补充比例尺",dependencyRequest,updates:[]};
  const group=checkpoint.groups[0]!;
  assert.throws(()=>validateRepairResult({...patch,updates:[{path:"/files/plot.js",value:""}]},group,base));
  const plan={cases:[]};
  assert.throws(()=>validateRepairResult({...patch,baseHash:repairHash(plan)},group,plan));
  const options={binding,base,save:async (value:typeof checkpoint)=>{checkpoint=readDevelopmentTaskCheckpoint(value);}};
  const original=await runDevelopmentTaskSchedule({...options,checkpoint,run:async worker=>{
    await worker.onSession("plot.jsonl");
    await worker.onCall();
    await worker.submit(patch);
  }});
  assert.deepEqual(original,base);
  assert.deepEqual(checkpoint.groups[0]!.result?.dependencyRequest,dependencyRequest);
  assert.deepEqual(await runDevelopmentTaskSchedule({...options,checkpoint,run:async()=>assert.fail("已收到申请")}),base);
  assert.equal(checkpoint.calls,1);
});
test("无限请求调度在结果已提交后明确拒绝续请求，不误报额度也不增加用量", async () => {
  const base = { value: null }, binding = "submitted-result";
  let checkpoint = createDevelopmentTaskCheckpoint(binding, base, [issue("value", "/value")]);
  await runDevelopmentTaskSchedule({ checkpoint, binding, base, save: async value => { checkpoint = value; }, run: async worker => {
    await worker.onSession("result.jsonl"); await worker.onCall();
    await worker.submit({ baseHash: worker.baseHash, issueIds: worker.group.issueIds, summary: "有效结果", updates: [{ path: "/value", value: "done" }] });
    await assert.rejects(worker.onCall(), /已提交有效结果/);
  } });
  assert.equal(checkpoint.calls, 1); assert.equal(checkpoint.callLimit, null); assert.ok(checkpoint.groups[0]!.result);
});
async function submit(worker: RepairWorker<number | null>, value: unknown, sessionFile = worker.group.sessionFile ?? `${worker.group.id}.jsonl`) {
  await worker.onSession(sessionFile); await worker.onCall();
  await worker.submit({ baseHash: worker.baseHash, issueIds: worker.group.issueIds, summary: "局部修改，等待独立验证",
    updates: [{ path: worker.group.paths[0]!, value }] });
}

function reseal<T extends { hash: string }>(checkpoint: T) {
  const { hash: _hash, ...body } = checkpoint;
  checkpoint.hash = repairHash(body);
  return checkpoint;
}

const ring = { cycleGroups: ["repair_3", "repair_4"], waitingEdges: [
  { groupId: "repair_3", dependsOn: "repair_4" }, { groupId: "repair_4", dependsOn: "repair_3" }] };

function legacySchedule() {
  const binding = "overlapping-owners", base = { root: 0, ready: 0, a: 0, b: 0, tail: 0 };
  const issues = Object.keys(base).map((id, i) => ({ ...issue(id, `/${id}`), afterOwners: [[], ["root"], ["ready"], ["a"], ["b"]][i]! }));
  const quota = createRepairCheckpoint(binding, base, issues, 3, 2);
  // Reproduce the old sealed edge list, before any worker has been dispatched.
  quota.issues[1]!.afterOwners = ["root", "root"];
  quota.issues[2]!.afterOwners = ["ready", "b"];
  quota.groups[2]!.dependsOn = ["repair_2", "repair_4"];
  return { binding, base, issues, previous: readDevelopmentTaskCheckpoint(reseal(quota)) };
}

test("新检查点封存前拒绝循环，只列出环内的组和等待边", () => {
  const { binding, base, previous } = legacySchedule();
  assert.throws(() => createDevelopmentTaskCheckpoint(binding, base, previous.issues), error => {
    assert.ok(error instanceof InputError);
    assert.deepEqual(error.diagnostic, { reason: "repair_dependency_cycle", ...ring });
    return true;
  });
});

async function completedBeforeDeadlock() {
  const fixture = legacySchedule(), { binding, base } = fixture;
  let previous = fixture.previous;
  await assert.rejects(runDevelopmentTaskSchedule({ checkpoint: previous, binding, base, retryInvalidMerge: true,
    save: async state => { previous = state; },
    validateCandidate(candidate) {
      if (previous.groups[0]!.result && (candidate as typeof base).root === -1) throw new InputError("已收补丁未通过合并校验");
    },
    run: async worker => {
      const first = worker.group.id === "repair_1" && !worker.group.history?.length;
      if (first) {
        await worker.onSession("repair_1.jsonl"); await worker.onCall();
        const recovery = createFormatRecovery();
        noteFormatRejection(recovery, "submit_repair_patch", 1, repairHash("bad path"), [{ path: "updates", reason: "path", remedy: "核对授权路径" }]);
        await worker.onFormatRecovery!(recovery);
      }
      await submit(worker, first ? -1 : 1);
    },
  }), error => {
    assert.ok(error instanceof InputError);
    assert.deepEqual(error.diagnostic, { reason: "repair_dependency_cycle", ...ring });
    return true;
  });
  return { ...fixture, previous };
}

test("旧循环只改排未启动组，原波次、会话、纠正与合并退回凭据可在后续保存中复验", async () => {
  const { previous, base, binding, issues } = await completedBeforeDeadlock();
  const original = JSON.stringify(previous);
  assert.deepEqual(previous.groups.map(group => group.wave), [1, 2, 0, 0, 0]);
  assert.equal(previous.groups[0]!.history?.length, 1);
  let current = reconcileDevelopmentTaskSchedule(previous, binding, base, issues);
  assert.equal(JSON.stringify(current.previousSchedule), original);
  assert.equal(JSON.stringify(current.groups.slice(0, 2)), JSON.stringify(previous.groups.slice(0, 2)));
  assert.deepEqual(current.issues[1]!.afterOwners, ["root", "root"]);
  assert.deepEqual(current.groups.slice(2).map(group => group.dependsOn), [["repair_2"], ["repair_3"], ["repair_4"]]);
  assert.equal(findDependencyCycle(current.groups), null);
  const started: string[] = [];
  const result = await runDevelopmentTaskSchedule({ checkpoint: current, binding, base,
    save: async state => { current = readDevelopmentTaskCheckpoint(state); },
    run: async worker => { started.push(worker.group.id); await submit(worker, 2); } });
  assert.deepEqual(started, ["repair_3", "repair_4", "repair_5"]);
  assert.deepEqual(result, { root: 1, ready: 1, a: 2, b: 2, tail: 2 });
  assert.equal(current.calls, previous.calls + 3);
  assert.equal(JSON.stringify(current.previousSchedule), original);
  assert.equal(JSON.stringify(previous), original);
  assert.equal(JSON.stringify(current.groups.slice(0, 2)), JSON.stringify(previous.groups.slice(0, 2)));

  // Real revalidation can later reopen a completed wave. Reading every write must accept its archived receipt.
  await runDevelopmentTaskSchedule({ checkpoint: current, binding, base, retryInvalidMerge: true,
    save: async state => { current = readDevelopmentTaskCheckpoint(state); },
    validateCandidate(candidate) { if ((candidate as typeof base).ready === 1) throw new InputError("重新校验后退回"); },
    run: worker => submit(worker, 2, worker.group.sessionFile ?? `rebased-${worker.group.id}.jsonl`) });
  assert.deepEqual(current.groups[1]!.history?.[0]?.result, previous.groups[1]!.result);
  assert.equal(JSON.stringify(current.previousSchedule), original);
});

test("改排拒绝无环来源、不同绑定或问题，以及需要改写已启动组的提案", async () => {
  const { previous, base, binding, issues } = await completedBeforeDeadlock();
  const acyclic = createDevelopmentTaskCheckpoint(binding, base, previous.issues.map(issue => ({ ...issue, afterOwners: [] })));
  assert.throws(() => reconcileDevelopmentTaskSchedule(acyclic, binding, base, issues), /没有循环依赖/);
  assert.throws(() => reconcileDevelopmentTaskSchedule(previous, "other", base, issues), /绑定/);
  assert.throws(() => reconcileDevelopmentTaskSchedule(previous, binding, { ...base, a: 1 }, issues), /基底/);
  assert.throws(() => reconcileDevelopmentTaskSchedule(previous, binding, base, issues.map(row => ({ ...row, remedy: "替换" }))), /原问题/);
  assert.throws(() => reconcileDevelopmentTaskSchedule(previous, binding, base, issues.map(row => row.id === "ready" ? { ...row, afterOwners: [] } : row)), /已启动/);
  const allocated = structuredClone(previous);
  Object.assign(allocated.groups[3]!, { wave: 3, inputHash: repairHash(base) });
  assert.throws(() => reconcileDevelopmentTaskSchedule(reseal(allocated), binding, base, issues), /未启动组没有循环依赖/);
});

test("两份封印分别校验，外层重新封印也不能抹去原成果、次数、环路或更换依赖", async () => {
  const { previous, base, binding, issues } = await completedBeforeDeadlock();
  const migrated = reconcileDevelopmentTaskSchedule(previous, binding, base, issues);
  const rejected = (change: (state: RepairCheckpoint<null>) => void) => {
    const state = structuredClone(migrated);
    change(state);
    assert.throws(() => readDevelopmentTaskCheckpoint(reseal(state)), InputError);
  };
  rejected(state => { state.previousSchedule!.hash = "bad seal"; });
  rejected(state => { state.bindingHash = repairHash("different"); });
  rejected(state => { state.groups[0]!.result!.summary = "替换已收结果"; });
  rejected(state => { delete state.groups[0]!.formatRecovery; });
  rejected(state => { state.groups[0]!.history = []; });
  rejected(state => { state.groups[0]!.calls--; state.calls--; });
  rejected(state => { state.groups[1]!.sessionFile = "replacement.jsonl"; });
  rejected(state => { state.issues[2]!.description = "另一问题"; });
  rejected(state => { state.groups.reverse(); });
  rejected(state => { delete state.previousQuota; });
  rejected(state => { state.groups[2]!.dependsOn.push("repair_4"); state.issues[2]!.afterOwners!.push("b"); });
  rejected(state => { state.groups[4]!.dependsOn = []; state.issues[4]!.afterOwners = []; });
  rejected(state => { state.previousSchedule = createDevelopmentTaskCheckpoint(binding, base, issues); delete state.previousQuota; });
});

test("研发升级真实旧调度停点，保存原额度与已完成组，原子累计超过旧请求上限", async () => {
  const base = { a: "old", b: "old" }, binding = "development-upgrade";
  let legacy = createRepairCheckpoint(binding, base, [issue("a", "/a"), issue("b", "/b")], 1, 2);
  await assert.rejects(runRepairSchedule({ checkpoint: legacy, binding, base, save: async value => { legacy = value; }, run: async worker => {
    if (worker.group.issueIds.includes("a")) return submit(worker, "done-a");
    await worker.onSession("b.jsonl"); await worker.onCall(); throw new Error("controlled interruption");
  } }), /controlled interruption/);
  const original = structuredClone(legacy);
  let current = readDevelopmentTaskCheckpoint(legacy);
  const groups: string[] = [];
  const result = await runDevelopmentTaskSchedule({ checkpoint: current, binding, base, save: async value => { current = value; }, run: async worker => {
    groups.push(worker.group.id); assert.equal(worker.group.sessionFile, "b.jsonl"); assert.equal(worker.group.calls, 1);
    for (let index = 0; index < 15; index++) await worker.onCall();
    await worker.submit({ baseHash: worker.baseHash, issueIds: worker.group.issueIds, summary: "沿原会话完成读取与修复", updates: [{ path: "/b", value: "done-b" }] });
  } });
  assert.deepEqual(result, { a: "done-a", b: "done-b" }); assert.deepEqual(groups, [original.groups[1]!.id]);
  assert.equal(current.calls, 17); assert.equal(current.callLimit, null); assert.equal(current.groupCallLimit, null);
  assert.deepEqual(current.previousQuota, original); assert.deepEqual(legacy, original);
  assert.deepEqual(current.groups[0], original.groups[0]); assert.deepEqual(readDevelopmentTaskCheckpoint(current), current);
});

test("十个独立问题动态分派，最多三个子Agent同时工作，全部补丁合并", async () => {
  const base = Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`field${n}`, "before"]));
  const issues = Object.keys(base).map(key => issue(key, `/${key}`));
  let checkpoint = createRepairCheckpoint("batch", base, issues, 3), active = 0, maximum = 0;
  const output = await runRepairSchedule({ checkpoint, binding: "batch", base, save: async value => { checkpoint = value; },
    run: async worker => {
      active++; maximum = Math.max(maximum, active);
      await submit(worker, "after"); active--;
    } });
  assert.deepEqual(output, Object.fromEntries(Object.keys(base).map(key => [key, "after"])));
  assert.equal(maximum, 3); assert.equal(checkpoint.calls, 10);
  assert.equal(checkpoint.groups.filter(group => group.result).length, 10);
});

test("研发分组检查点仍是一波三组，任务进程一次只执行一个会话", async () => {
  const base = { a: "old", b: "old", c: "old" };
  const issues = ["a", "b", "c"].map(id => issue(id, `/${id}`));
  let checkpoint = createDevelopmentTaskCheckpoint("serial-wave", base, issues);
  assert.equal(checkpoint.concurrency, 3);
  let active = 0, maximum = 0;
  const result = await runDevelopmentTaskSchedule({ checkpoint, binding: "serial-wave", base, save: async value => { checkpoint = value; },
    run: async worker => {
      active++; maximum = Math.max(maximum, active);
      await new Promise(resolve => setImmediate(resolve));
      await submit(worker, "done");
      active--;
    } });
  assert.equal(maximum, 1);
  assert.equal(checkpoint.concurrency, 3);
  assert.deepEqual(result, { a: "done", b: "done", c: "done" });
});

test("新版本可完整调度二百个独立问题，旧版本容量与预算保持不变", async () => {
  const base = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`field_${index}`, "old"]));
  const issues = Object.keys(base).map(key => issue(key, `/${key}`));
  assert.throws(() => createRepairCheckpoint("legacy", base, issues, 3), /问题或额度/);
  let checkpoint = createRepairCheckpoint("large", base, issues, 3, 2);
  const originalLimit = checkpoint.callLimit;
  const result = await runRepairSchedule({ checkpoint, binding: "large", base, save: async next => { checkpoint = next; },
    run: worker => submit(worker, "fixed") });
  assert.deepEqual(result, Object.fromEntries(Object.keys(base).map(key => [key, "fixed"])));
  assert.equal(checkpoint.calls, 200); assert.equal(checkpoint.callLimit, originalLimit);
  assert.equal(readRepairCheckpoint(checkpoint).groups.filter(group => group.result).length, 200);
  assert.equal(createRepairCheckpoint("legacy", base, issues.slice(0, 100), 3).callLimit, 120);
});

test("分项合法但合并超额时自动退回原组，在原额度内修正并保留旧提案", async () => {
  const base = { a: 1, b: 1 };
  let checkpoint = createRepairCheckpoint("combined", base, [issue("a", "/a"), issue("b", "/b")], 3, 2);
  const result = await runRepairSchedule({ checkpoint, binding: "combined", base, retryInvalidMerge: true,
    save: async value => { checkpoint = value; },
    validateCandidate: (value, final) => { const row = value as typeof base; if (final && row.a + row.b > 10) throw new Error("合计必须不超过10"); },
    run: worker => submit(worker, worker.group.history?.length ? 4 : 8) });
  assert.deepEqual(result, { a: 4, b: 4 }); assert.equal(checkpoint.calls, 4);
  assert.ok(checkpoint.groups.every(group => group.calls === 2 && group.history?.[0]?.result?.updates[0]?.value === 8));
});

test("同一模块十个问题分成有界子任务，重叠字段按已合并版本顺序修复", async () => {
  const base = { instructions: "原要求" }, issues = Array.from({ length: 10 }, (_, n) => issue(`i${n}`, "/instructions", "same"));
  let checkpoint = createRepairCheckpoint("batch", base, issues, 3);
  const assignments: string[][] = [];
  const output = await runRepairSchedule({ checkpoint, binding: "batch", base, save: async value => { checkpoint = value; },
    run: async worker => {
      assignments.push(worker.group.issueIds);
      await submit(worker, (worker.base as typeof base).instructions + ":" + worker.group.issueIds.join(","));
    } });
  assert.deepEqual(assignments.map(ids => ids.length), [3, 3, 3, 1]);
  assert.deepEqual(output, { instructions: "原要求:i0,i1,i2:i3,i4,i5:i6,i7,i8:i9" });
});

test("中断保留同层成功补丁，恢复仅继续失败子会话且累计额度不归零", async () => {
  const base = { a: "old", b: "old" }, issues = [issue("a", "/a"), issue("b", "/b")];
  let checkpoint = createRepairCheckpoint("batch", base, issues, 3);
  const options = { binding: "batch", base, save: async (value: typeof checkpoint) => { checkpoint = value; } };
  await assert.rejects(runRepairSchedule({ ...options, checkpoint, run: async worker => {
    if (worker.group.issueIds[0] === "a") return submit(worker, "new-a");
    await worker.onSession("b.jsonl"); await worker.onCall(); throw new Error("连接中断");
  } }), /连接中断/);
  assert.equal(checkpoint.calls, 2);
  const resumed: string[] = [];
  const output = await runRepairSchedule({ ...options, checkpoint: readRepairCheckpoint(JSON.parse(JSON.stringify(checkpoint))), run: async worker => {
    resumed.push(worker.group.issueIds[0]!); assert.equal(worker.group.sessionFile, "b.jsonl"); assert.equal(worker.group.calls, 1);
    await submit(worker, "new-b");
  } });
  assert.deepEqual(resumed, ["b"]); assert.deepEqual(output, { a: "new-a", b: "new-b" }); assert.equal(checkpoint.calls, 3);
});

test("越界补丁与不完整问题回执被拒，保存失败后阻止后续调用", async () => {
  const base = { a: "old", b: "protected" };
  let checkpoint = createRepairCheckpoint("batch", base, [issue("a", "/a")], 3);
  await assert.rejects(runRepairSchedule({ checkpoint, binding: "batch", base, save: async value => {
    if (value.calls) throw new Error("保存失败"); checkpoint = value;
  }, run: async worker => {
    await worker.onSession("a.jsonl");
    await assert.rejects(worker.submit({ baseHash: worker.baseHash, issueIds: ["a"], summary: "越界", updates: [{ path: "/b", value: "changed" }] }), /越过/);
    await assert.rejects(worker.submit({ baseHash: worker.baseHash, issueIds: [], summary: "遗漏", updates: [] }), /全部问题/);
    await assert.rejects(worker.onCall(), /保存失败/); await worker.onCall();
  } }), /保存失败/);
  assert.equal(checkpoint.calls, 0); assert.equal(base.b, "protected");
});

test("不同文件仍按显式任务依赖等待，下游读取上游修复后的版本", async () => {
  const base = { upstream: "old", downstream: "old" };
  const checkpoint = createRepairCheckpoint("batch", base, [
    { ...issue("downstream", "/downstream"), afterOwners: ["upstream"] }, issue("upstream", "/upstream")], 3);
  const order: string[] = [];
  const result = await runRepairSchedule({ checkpoint, binding: "batch", base, save: async () => {}, run: async worker => {
    const id = worker.group.issueIds[0]!; order.push(id);
    if (id === "downstream") assert.equal((worker.base as typeof base).upstream, "new");
    await submit(worker, "new");
  } });
  assert.deepEqual(order, ["upstream", "downstream"]); assert.deepEqual(result, { upstream: "new", downstream: "new" });
});

test("业务校验拒绝的补丁不标完成，恢复只修未完成组并保留真实用量", async () => {
  const base = { a: "old", b: "old" };
  let checkpoint = createRepairCheckpoint("validated", base, [issue("a", "/a"), issue("b", "/b")], 3);
  const options = { binding: "validated", base, save: async (value: typeof checkpoint) => { checkpoint = value; },
    validateCandidate: (candidate: unknown) => { assert.notEqual((candidate as typeof base).a, "", "必填字段不能为空"); } };
  await assert.rejects(runRepairSchedule({ ...options, checkpoint, run: worker => submit(worker, worker.group.issueIds[0] === "a" ? "" : "new-b") }), /必填字段/u);
  assert.equal(checkpoint.groups.filter(group => group.result).length, 1);
  assert.equal(checkpoint.calls, 2);
  const resumed: string[] = [];
  const result = await runRepairSchedule({ ...options, checkpoint, run: async worker => {
    resumed.push(worker.group.issueIds[0]!); assert.equal(worker.group.calls, 1); await submit(worker, "new-a");
  } });
  assert.deepEqual(resumed, ["a"]); assert.deepEqual(result, { a: "new-a", b: "new-b" }); assert.equal(checkpoint.calls, 3);
});

test("旧已提交坏补丁退回原组，消费旧基底的下游保留历史后重绑而不清零", async () => {
  const base = { a: "old", b: "old" };
  let checkpoint = createRepairCheckpoint("legacy", base, [issue("a", "/a"), { ...issue("b", "/b"), afterOwners: ["a"] }], 3);
  const options = { binding: "legacy", base, save: async (value: typeof checkpoint) => { checkpoint = value; } };
  await runRepairSchedule({ ...options, checkpoint, run: worker => submit(worker, worker.group.issueIds[0] === "a" ? "" : "new-b") });
  const previous = structuredClone(checkpoint), resumed: string[] = [];
  const result = await runRepairSchedule({ ...options, checkpoint, validateCandidate: value => {
    assert.notEqual((value as typeof base).a, "", "必填字段不能为空");
  }, run: async worker => {
    resumed.push(worker.group.issueIds[0]!); assert.equal(worker.group.calls, 1);
    if (worker.group.issueIds[0] === "b") {
      assert.equal(worker.group.sessionFile, null); assert.equal(worker.group.history!.length, 1);
      await assert.rejects(worker.onSession(previous.groups[1]!.sessionFile!), /进度/u);
      await worker.onSession("rebased-b.jsonl"); await worker.onCall();
      await worker.submit({ baseHash: worker.baseHash, issueIds: worker.group.issueIds, summary: "核对新上游", updates: [{ path: "/b", value: "verified-b" }] });
    } else await submit(worker, "verified-a");
  } });
  assert.deepEqual(resumed, ["a", "b"]); assert.deepEqual(result, { a: "verified-a", b: "verified-b" });
  assert.equal(checkpoint.calls, 4); assert.deepEqual(checkpoint.groups[0]!.history![0]!.result, previous.groups[0]!.result);
  assert.deepEqual(readRepairCheckpoint(checkpoint), checkpoint);
});


test("已用三次的旧分组经原校验迁移并在原会话续做，其他修复调度拒绝该策略", async () => {
  const base = { field: "pending" }, issues = [issue("inspect", "/field")];
  let previous = createRepairCheckpoint("review", base, issues, 3);
  await assert.rejects(runRepairSchedule({ checkpoint: previous, binding: "review", base, save: async state => { previous = state; },
    run: async worker => {
      await worker.onSession("review.jsonl");
      for (let i = 0; i < 3; i++) await worker.onCall();
      throw new Error("connection interrupted");
    } }), /connection interrupted/);
  const original = structuredClone(previous);
  assert.throws(() => readReviewTaskCheckpoint({ ...previous, calls: 0 }));
  let migrated = readReviewTaskCheckpoint(previous);
  assert.throws(() => readRepairCheckpoint(migrated));
  const merged = await runReviewTaskSchedule({ checkpoint: migrated, binding: "review", base, save: async state => { migrated = state; },
    run: async worker => {
      assert.equal(worker.group.sessionFile, "review.jsonl");
      assert.equal(worker.group.calls, 3); assert.equal(worker.group.rejection, undefined);
      await worker.onCall(); await worker.onCall(1);
      await worker.submit({ baseHash: worker.baseHash, issueIds: ["inspect"], summary: "核对完成", updates: [{ path: "/field", value: "done" }] });
    } });
  assert.deepEqual(merged, { field: "done" }); assert.equal(migrated.calls, 4);
  assert.deepEqual(previous, original);
});
