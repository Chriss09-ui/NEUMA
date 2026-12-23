import assert from "node:assert/strict";
import test from "node:test";
import type { NeumaTool, SessionEvent } from "../../src/runtime/execution-port.mjs";
import { InputError } from "../../src/requirements/core.mjs";
import { CandidateAssistantMismatch, CandidateConversation, runCandidateAssistant, type CandidateSessionFactory } from "../../src/verification/activation-assistant-turn.mjs";
import { callFixture } from "../helpers/m7-test-boundaries.mjs";

const action = "run_application_action";

for (const mode of ["old-task", "old-revision", "changed-instance", "wrong-view", "wrong-answer", "wrong-state", "valid"]) {
  test("页面追问逐轮核对新任务、状态和答案 · " + mode, async () => {
    const conversation = new CandidateConversation();
    const original = { instanceId: "frame", deliveryVersion: "v1", revision: 1,
      snapshot: { viewId: "year", title: "看板", summary: "全年" } };
    let context = original, calls = 0, opened = 0, disposed = 0;
    const tasks: { id: string; actionId: string; status: string; source: { kind: string; applicationContext: typeof context } }[] = [];
    const tool: NeumaTool = { name: action, label: "切换", description: "", parameters: {}, async execute() {
      const id = tasks.length && mode === "old-task" ? tasks[0]!.id : "task-" + tasks.length;
      tasks.push({ id, actionId: "switch", status: "completed", source: { kind: "conversation", applicationContext: context } });
      return { content: [{ type: "text", text: '{"status":"completed"}' }], details: {} };
    } };
    const application = { conversationContext: async () => ({ context, prompt: "当前视图" }),
      agents: { storage: { directory: async () => "workspace" } }, tools: async () => [tool],
      store: { list: async () => tasks, getState: async () => ({ state: { period: tasks.length === 2 && mode !== "wrong-state" ? "year" : "month" } }) } };
    const open: CandidateSessionFactory = async ({ onModelCall, customTools }) => {
      opened++;
      const messages: { role: string; stopReason: string }[] = [];
      return { messages, async prompt() {
        await onModelCall!(); calls++;
        await customTools![0]!.execute(String(calls), {});
        messages.push({ role: "assistant", stopReason: "stop" });
      }, getLastAssistantText: () => calls === 1 ? "月度数量为 4" : mode === "wrong-answer" ? "全年数量为 12.5" : "全年数量为 12",
      abort() {}, dispose() { disposed++; } };
    };
    const run = (period: "month" | "year") => callFixture(runCandidateAssistant, undefined,
      [application, "demo", period, context, "data", open, new AbortController().signal, () => false, [],
        { conversation, stateVersion: 1, expected: { prompt: period, expectAction: "switch", expectState: { key: "period", value: period },
          expectReply: period === "month" ? "4" : "12", expectViewId: period === "month" ? "year" : "month" } }]);
    try {
      assert.equal((await run("month")).taskId, "task-0");
      context = { ...original, instanceId: mode === "changed-instance" ? "other" : original.instanceId,
        revision: mode === "old-revision" ? 1 : 2, snapshot: { ...original.snapshot, viewId: mode === "wrong-view" ? "year" : "month" } };
      if (mode === "valid") assert.equal((await run("year")).taskId, "task-1");
      else await assert.rejects(run("year"), CandidateAssistantMismatch);
      assert.equal(conversation.previous?.revision, mode === "valid" ? 2 : 1);
      assert.equal(calls, ["old-revision", "changed-instance", "wrong-view"].includes(mode) ? 1 : 2);
    } finally { await conversation.close(); }
    assert.equal(opened, 1);
    assert.equal(disposed, 1);
  });
}
type Script = (request: (retryAttempt?: number) => Promise<void>, execute: () => Promise<unknown>, emit: (event: SessionEvent) => void) => Promise<void>;

function fixture(script: Script, outcome: "completed" | "failed" | "throw" = "completed") {
  const counts = { sent: 0, executed: 0, aborted: 0, disposed: 0 };
  const context = { instanceId: "instance", deliveryVersion: "v1", revision: 3, snapshot: { title: "看板", viewId: "main", summary: "" } };
  const tool: NeumaTool = { name: action, label: "切换", description: "", parameters: {}, async execute() {
    counts.executed++;
    if (outcome === "throw") throw new Error("private-action-error");
    const text = outcome === "failed" ? "private-unstructured-result" : JSON.stringify({ status: outcome, result: "private-result" });
    return { content: [{ type: "text", text }], details: {} };
  } };
  const application = {
    conversationContext: async () => ({ context, prompt: "private-context" }),
    agents: { storage: { directory: async () => "workspace" } },
    tools: async () => [tool, { ...tool, name: "resume_application_task" }],
    store: { list: async () => counts.executed ? [{ id: "task", actionId: "switch", status: outcome,
      source: { kind: "conversation", applicationContext: context } }] : [] },
  };
  const open: CandidateSessionFactory = async ({ onModelCall, customTools }) => {
    assert.deepEqual(customTools?.map(tool => tool.name), [action]);
    let emit: (event: SessionEvent) => void;
    return {
      subscribe(listener) { emit = listener; return () => {}; },
      async prompt() {
        await script(async (retryAttempt = 0) => { await onModelCall!({ retryAttempt }); counts.sent++; },
          () => customTools![0]!.execute("private-call", { input: "private-input" }), event => emit(event));
      },
      messages: [{ role: "assistant", stopReason: "stop" }], getLastAssistantText: () => "本轮已完成。",
      abort() { counts.aborted++; }, dispose() { counts.disposed++; },
    };
  };
  const run = () => callFixture(runCandidateAssistant, undefined,
    [application, "demo", "private-prompt", context, "data", open, new AbortController().signal, () => outcome === "failed"]);
  return { run, counts };
}

for (const total of [3, 4]) test(`候选助手重试后只执行一个动作，第 ${total} 次请求正常回复`, async () => {
  const { run, counts } = fixture(async (request, execute) => {
    await request(); await request(1); await execute();
    await request();
    if (total === 4) await request(1);
  });
  const result = await run();
  assert.equal(result.modelRequests, total);
  assert.equal(result.taskId, "task");
  assert.equal(Object.hasOwn(result, "requestTrace"), false);
  assert.deepEqual(counts, { sent: total, executed: 1, aborted: 0, disposed: 1 });
});

test("第 5 次请求在发送前被拒绝，失败轨迹保留重试、动作和拦截，不保留正文", async () => {
  const { run, counts } = fixture(async (request, execute, emit) => {
    await request();
    emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "private-error" } });
    await request(1); await execute(); await request(); await request(1); await request(2);
  });
  await assert.rejects(run(), (error: unknown) => {
    assert.ok(error instanceof InputError);
    assert.match(error.message, /最多 4 次模型请求.*重试.*动作/);
    assert.deepEqual(error.requestTrace, [
      { requestIndex: 1, retryAttempt: 0, tools: [], status: "error" },
      { requestIndex: 2, retryAttempt: 1, tools: [action], status: "toolUse", actionStatus: "completed" },
      { requestIndex: 3, retryAttempt: 0, tools: [], status: "error" },
      { requestIndex: 4, retryAttempt: 1, tools: [], status: "error" },
      { requestIndex: 5, retryAttempt: 2, tools: [], status: "blocked" },
    ]);
    return true;
  });
  assert.equal(counts.sent, 4);
  assert.equal(counts.executed, 1);
});

test("即使模型捕获第二次动作被拒的错误并正常收尾，也不能通过验收", async () => {
  const { run, counts } = fixture(async (request, execute) => {
    await request(); await execute(); await request();
    await assert.rejects(execute(), /只能执行一次/);
    await request();
  });
  await assert.rejects(run(), (error: unknown) => {
    assert.ok(error instanceof InputError);
    assert.match(error.message, /只能执行一次/);
    assert.ok(Array.isArray(error.requestTrace) && error.requestTrace[1].actionBlocked);
    return true;
  });
  assert.equal(counts.executed, 1);
});

test("45 秒是包含重试的整轮期限，模型不响应中止时也能返回轨迹并释放会话", async t => {
  const deadline = new AbortController();
  const timer = t.mock.method(AbortSignal, "timeout", (ms: number) => { assert.equal(ms, 45_000); return deadline.signal; });
  const { run, counts } = fixture(async request => {
    await request(); await request(1);
    deadline.abort();
    await new Promise<never>(() => {});
  });
  await assert.rejects(run(), (error: unknown) => {
    assert.ok(error instanceof InputError);
    assert.match(error.message, /45 秒/);
    assert.ok(Array.isArray(error.requestTrace) && error.requestTrace[1].status === "timeout");
    return true;
  });
  assert.equal(timer.mock.callCount(), 1);
  assert.deepEqual(counts, { sent: 2, executed: 0, aborted: 1, disposed: 1 });
});

test("模型异常和未注册工具只保留安全状态，动作异常与候选任务失败仍分别归因", async () => {
  const model = fixture(async (request, _execute, emit) => {
    await request();
    emit({ type: "message_end", message: { role: "assistant", stopReason: "toolUse",
      content: [{ type: "toolCall", id: "private-call", name: "private-name", arguments: "private-args" }] } });
    emit({ type: "tool_execution_end", isError: true });
    await request();
    throw new Error("private-model-error");
  });
  await assert.rejects(model.run(), (error: unknown) => {
    assert.ok(error instanceof InputError);
    assert.doesNotMatch(error.message, /private/);
    assert.deepEqual(error.requestTrace, [
      { requestIndex: 1, retryAttempt: 0, tools: ["unregistered"], status: "toolUse", toolError: true },
      { requestIndex: 2, retryAttempt: 0, tools: [], status: "error" },
    ]);
    return true;
  });
  for (const outcome of ["throw", "failed"] as const) {
    const { run } = fixture(async (request, execute) => { await request(); await execute(); await request(); }, outcome);
    await assert.rejects(run(), (error: unknown) => {
      assert.ok(error instanceof InputError);
      assert.equal(error instanceof CandidateAssistantMismatch, outcome === "failed");
      assert.ok(Array.isArray(error.requestTrace) && error.requestTrace[0].actionStatus === "failed");
      assert.doesNotMatch(error.message + JSON.stringify(error.requestTrace), /private/);
      return true;
    });
  }
});

test("纯问答首轮停留在同一视图时，追问允许沿用当前修订；切换视图、回退或动作后未升版本仍拒绝", async () => {
  const conversation = new CandidateConversation();
  let context = { instanceId: "frame", deliveryVersion: "v1", revision: 3,
    snapshot: { viewId: "year", title: "看板", summary: "全年" } };
  let calls = 0;
  const tasks: { id: string; actionId: string; status: string; source: { kind: string; applicationContext: typeof context } }[] = [];
  const tool: NeumaTool = { name: action, label: "切换", description: "", parameters: {}, async execute() {
    tasks.push({ id: "task-" + tasks.length, actionId: "switch", status: "completed", source: { kind: "conversation", applicationContext: context } });
    return { content: [{ type: "text", text: '{"status":"completed"}' }], details: {} };
  } };
  const application = { conversationContext: async () => ({ context, prompt: "当前视图" }),
    agents: { storage: { directory: async () => "workspace" } }, tools: async () => [tool],
    store: { list: async () => tasks, getState: async () => ({ state: { period: "month" } }) } };
  const open: CandidateSessionFactory = async ({ onModelCall, customTools }) => {
    const messages: { role: string; stopReason: string }[] = [];
    return { messages, async prompt(text: string) {
      await onModelCall!(); calls++;
      if (text.includes("切换到月度")) await customTools![0]!.execute(String(calls), {});
      messages.push({ role: "assistant", stopReason: "stop" });
    }, getLastAssistantText: () => calls === 1 ? "当前全年指标说明。\n\n- 收入 146.8 万元" : calls === 2 ? "已切换到月度。\n\n- 收入 12.84 万元" : "月度视图确认。",
    abort() {}, dispose() {} };
  };
  const runTurn = (expected: { prompt: string; expectViewId: string; expectReply: string; expectAction?: string }) =>
    callFixture(runCandidateAssistant, undefined,
      [application, "demo", expected.prompt, context, "data", open, new AbortController().signal, () => false, [],
        { conversation, stateVersion: 1, expected }]);
  try {
    // Turn 1: read-only Q&A (no expectAction)
    const first = await runTurn({ prompt: "解释当前画面", expectViewId: "year", expectReply: "146.8 万元" });
    assert.equal(first.taskId, undefined);
    // Reject revision going backwards after read-only Q&A
    context = { ...context, revision: 2 };
    await assert.rejects(runTurn({ prompt: "切换到月度", expectViewId: "year", expectReply: "12.84 万元", expectAction: "switch" }), CandidateAssistantMismatch);
    // Reject viewId change without a newer revision
    context = { ...context, revision: 3, snapshot: { ...context.snapshot, viewId: "month" } };
    await assert.rejects(runTurn({ prompt: "继续看月度", expectViewId: "month", expectReply: "月度" }), CandidateAssistantMismatch);
    // Turn 2: same instance, same viewId, same revision after read-only Q&A -> allowed!
    context = { ...context, revision: 3, snapshot: { ...context.snapshot, viewId: "year" } };
    const second = await runTurn({ prompt: "切换到月度", expectViewId: "year", expectReply: "12.84 万元", expectAction: "switch" });
    assert.equal(second.taskId, "task-0");
    // Turn 3 after an action turn MUST still require a strictly newer revision
    context = { ...context, revision: 3, snapshot: { ...context.snapshot, viewId: "month" } };
    await assert.rejects(runTurn({ prompt: "确认月度结果", expectViewId: "month", expectReply: "月度视图" }), CandidateAssistantMismatch);
    context = { ...context, revision: 4, snapshot: { ...context.snapshot, viewId: "month" } };
    const third = await runTurn({ prompt: "确认月度结果", expectViewId: "month", expectReply: "月度视图" });
    assert.equal(third.revision, 4);
  } finally { await conversation.close(); }
});
