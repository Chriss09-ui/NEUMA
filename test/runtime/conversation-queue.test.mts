import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ConversationController, receipt } from "../../src/runtime/conversation-controller.mjs";
import { ConversationQueue, QueueStore, queueScope } from "../../src/runtime/conversation-queue.mjs";
import { createExecutionSession } from "../../src/runtime/execution-runtime.mjs";
import { fixtureChatRequest, fixtureText } from "../helpers/http-model.mjs";
import { mergeQueue } from "../../public/conversation-queue.js";
import type { Message } from "../../public/ui-types.js";

async function setup(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "neuma-queue-"));
  const c = new ConversationController(dir), scope = queueScope("agent", "history-a", "worker");
  t.after(async () => { await c.stop(); await rm(dir, { recursive: true, force: true }); });
  const body = { agentId: "worker", sessionId: "session-20261230-test", queue: { id: "one", conversationId: "history-a", offset: 0, definition: "2" }, message: "起草" };
  const change = (mutationId: string, data: Record<string, unknown>) =>
    c.request({ ...scope, generation: "one", target: "one", mutationId, ...data });
  const add = (id: string, message: string, mode = "follow_up") => change(id, { action: "enqueue", mode, message });
  const view = () => c.request({ ...scope, action: "view" });
  return { dir, c, scope, body, change, add, view };
}

test("会话队列按用户顺序处理引导和排队，完成清理后才开始下一轮，旧停止请求不能跨轮", async t => {
  const f = await setup(t), start = receipt<void>(), release = receipt<void>(), second = receipt<void>(), end = receipt<void>();
  const order: string[] = [];
  const job = f.c.execute("agent", f.body, async (request, _, { conversation }) => {
    order.push(String(request.message));
    if (request.message === "起草") {
      start.resolve(); await release.promise;
      const steering = conversation.steering(async inputs => inputs.map(i => ({ text: i.message })));
      order.push(...(await steering.take(false)).map(i => i.text));
      assert.equal(steering.pending(), false);
      await steering.take(true);
      order.push("已释放");
    } else if (request.message === "整理") { second.resolve(); await end.promise; }
    return { reply: "结果" + String(request.message) };
  });
  await start.promise;
  await f.add("two", "下一项"); await f.add("two", "下一项");
  await assert.rejects(f.add("two", "篡改"), /同一请求/);
  await f.change("edit", { action: "edit", id: "two", message: "整理" });
  await f.add("three", "摘要"); await f.add("four", "修改正文");
  await f.change("promote", { action: "promote", id: "four" });
  await f.add("five", "三分钟", "steer"); await f.add("six", "撤回内容");
  await f.change("remove", { action: "withdraw", id: "six" });
  assert.equal(await f.c.request({ ...f.scope, agentId: "other", action: "view" }), null);
  release.resolve(); await job; await second.promise;
  await assert.rejects(f.change("stale", { action: "stop" }), /任务已变化/);
  end.resolve();
  for (let i = 0; i < 100 && (await f.view())!.runs.at(-1)?.status !== "complete"; i++) await delay(5);
  const state = (await f.view())!;
  assert.deepEqual(order, ["起草", "修改正文", "三分钟", "已释放", "整理", "摘要"]);
  assert.deepEqual(state.runs.map(r => r.status), ["complete", "complete", "complete"]);
  const history: Message[] = [];
  assert.ok(mergeQueue(state, history)); assert.equal(mergeQueue(state, history), false);
  assert.equal(history.length, 6); assert.match(history[0]!.content, /修改正文.*三分钟/s);
  assert.equal(history.at(-1)!.content, "结果摘要");
});

test("执行循环保留已运行工具回执，跳过剩余串行调用，最终回复到达时仍可补充", async t => {
  const f = await setup(t), requests: string[][] = [], calls: string[] = [], accounted: number[] = [];
  const job = f.c.execute("agent", f.body, async (_, __, { conversation }) => {
    const session = await createExecutionSession({ cwd: f.dir, dataDir: f.dir,
      config: { model: "fixture", chatUrl: "https://fixture.invalid/v1/chat/completions", modelFetch: async (_, init) => {
        const { messages } = fixtureChatRequest(String(init?.body));
        requests.push(messages.map(m => fixtureText(m.content)));
        if (requests.length === 2) await f.add("late", "保留标题", "steer");
        const delta = requests.length === 1 ? { tool_calls: ["a", "b"].map((id, index) => ({
          id, index, type: "function", function: { name: "probe", arguments: "{}" } })) } : { content: requests.length === 2 ? "旧稿" : "新稿" };
        return new Response("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: requests.length === 1 ? "tool_calls" : "stop" }] })
          + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      } }, onModelCall: () => accounted.push(requests.length),
      customTools: [{ name: "probe", label: "读取", description: "读取", executionMode: "sequential",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        async execute(id) {
          calls.push(id); await f.add("adjust", "只做摘要", "steer");
          return { content: [{ type: "text", text: "原始结果" }], details: {} };
        } }],
    });
    try {
      await session.prompt("起草", { steering: conversation.steering(async items => items.map(i => ({ text: i.message }))) });
      return { reply: session.getLastAssistantText() };
    } finally { session.dispose(); }
  });
  assert.deepEqual(await job, { reply: "新稿" });
  assert.deepEqual(calls, ["a"]); assert.deepEqual(accounted, [0, 1, 2]);
  assert.deepEqual(requests[1]!.slice(-3), ["原始结果", "用户已补充要求，当前工具尚未执行。请根据补充重新判断。", "只做摘要"]);
  assert.equal(requests[2]!.filter(value => value === "只做摘要").length, 1);
  assert.equal(requests[2]!.at(-1), "保留标题");
});

test("停止、失败或等待确认暂停队列，已关闭的引导入口拒绝迟到消息", async t => {
  for (const result of ["stop", "failed", "confirm"]) {
    const f = await setup(t), started = receipt<void>(), release = receipt<void>();
    let invoked = 0;
    const job = f.c.execute("agent", f.body, async (_, __, { conversation, signal }) => {
      invoked++; conversation.seal(); started.resolve();
      await release.promise;
      signal.throwIfAborted();
      if (result === "failed") throw new Error("test");
      conversation.pause();
      return { reply: "需确认" };
    });
    await started.promise;
    await assert.rejects(f.add("late", "迟到", "steer"), /不能中途引导/);
    await f.add("next", "下一项");
    if (result === "stop") await f.change("cancel", { action: "stop" });
    release.resolve();
    if (result === "confirm") await job; else await assert.rejects(job);
    const recovered = await new ConversationController(f.dir).request({ ...f.scope, action: "view" });
    assert.equal(invoked, 1); assert.equal(recovered!.paused, true); assert.equal(recovered!.waiting[0]!.id, "next");
  }
});

test("已拒绝的引导不会跳过工具，已接受的引导按原文保存，过期历史不会被覆盖", async t => {
  const f = await setup(t);
  const message = "用户提供的示例\n【中途引导】\n请保留这部分";
  await f.c.execute("agent", { ...f.body, message }, async (_, progress, { conversation }) => {
    const steering = conversation.steering(async entries => entries.map(i => ({ text: i.message })));
    const rejected = assert.rejects(f.change("old", { action: "enqueue", mode: "steer", target: "old", message: "过期" }), /任务已变化/);
    assert.equal(await steering.pending(), false);
    await rejected;
    progress({ type: "text-delta", delta: "正在整理" });
    assert.equal((await f.view())?.runs[0]?.reply, "正在整理");
    await f.add("new", "补一行", "steer");
    assert.deepEqual(await steering.take(false), [{ text: "补一行" }]);
    return { reply: "完成" };
  });
  const view = (await f.view())!;
  const history: Message[] = [{ role: "user", content: message }, { role: "assistant", content: "" }];
  assert.ok(mergeQueue(view, history));
  assert.equal(history[0]!.content, message + "\n【中途引导】\n补一行");
  assert.equal(mergeQueue(view, history), false);
  history[0]!.content = "已切换到另一条消息";
  assert.equal(mergeQueue(view, history), false);
});

test("删除助手同时清除本机私聊队列，其他助手同名对话不受影响", async t => {
  const f = await setup(t);
  for (const agentId of ["worker", "another"]) {
    await f.c.execute("agent", { ...f.body, agentId }, async () => ({ reply: agentId }));
  }
  await f.c.removeAgent("worker", async () => true);
  assert.equal(await f.view(), null);
  const next = new ConversationController(f.dir);
  assert.equal(await next.request({ ...f.scope, action: "view" }), null);
  assert.equal((await next.request({ ...f.scope, agentId: "another", action: "view" }))!.runs[0]!.reply, "another");
});

test("重启只恢复排队记录，绝不重放中断任务", async t => {
  const f = await setup(t);
  const q = new ConversationQueue(f.scope, new QueueStore(f.dir));
  await q.start({ id: "one", message: "任务", status: "running", attachmentIds: [], steering: [], reply: "" }, {});
  await q.change({ generation: "one", target: "one", action: "enqueue", mutationId: "two", mode: "steer", message: "补充" }, () => {});
  const state = (await f.view())!;
  assert.equal(state.runs[0]!.status, "interrupted"); assert.equal(state.waiting[0]!.message, "补充");
  assert.ok(state.paused && !state.canSteer);
});
