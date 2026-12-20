import { fixtureDeferred, fixtureText } from "../helpers/m7-test-boundaries.mjs";
import { InputError } from "../../src/requirements/core.mjs";
import type { NeumaTool, AssistantSessionMessage } from "../../src/runtime/execution-port.mjs";
import type { SessionMessage, ExecutionOptions } from "../../src/runtime/execution-port.mjs";
interface FixtureReply { content?: string; status?: number; tool?: { name: string; arguments: string }; usage?: unknown }
import { recordArray } from "../helpers/m7-test-boundaries.mjs";
import type { FixtureModelRequest } from "../helpers/m7-test-boundaries.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import { listeningAddress } from "../helpers/m7-test-boundaries.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { createExecutionSession, classifyModelFailure, requestBudget } from "../../src/runtime/execution-runtime.mjs";
import { dispatchTools } from "../../src/runtime/tool-dispatch.mjs";
import type { RuntimeSession } from "../../src/runtime/execution-runtime.mjs";

async function fixture(t: test.TestContext, respond: (body: FixtureModelRequest, turn: number) => FixtureReply | Promise<FixtureReply> = () => ({ content: "完成" })) {
  const root = await mkdtemp(join(tmpdir(), "neuma-session-state-")), requests: FixtureModelRequest[] = [], sessions: ((RuntimeSession))[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(String(Buffer.concat(chunks))); requests.push(body);
    const result = await respond(body, requests.length);
    if (result.status) { response.writeHead(result.status, { "content-type": "application/json" }); return response.end(JSON.stringify({ error: { message: "temporary rate limit" } })); }
    const tool = result.tool;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture-model",
      choices: [{ index: 0, delta: { role: "assistant", ...(tool ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: "function", function: tool }] } : { content: result.content ?? "完成" }) },
        finish_reason: tool ? "tool_calls" : "stop" }], ...(result.usage ? { usage: result.usage } : {}) })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(async () => { for (const session of sessions) session.dispose(); await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())); await rm(root, { recursive: true, force: true }); });
  const config = { chatUrl: `http://127.0.0.1:${listeningAddress(server).port}/v1/chat/completions`, model: "fixture-model", apiKey: "private-key-fixture" };
  const create = async (options: Partial<ExecutionOptions> = {}) => {
    const session = await createExecutionSession({ config, cwd: root, dataDir: join(root, "data"), systemPrompt: "受控测试角色", customTools: [], ...options });
    sessions.push(session); return session;
  };
  return { root, requests, create, config };
}

test("群上下文预算用模型窗口和目标的较小值，固定开销与输出均只扣一次", () => {
  assert.deepEqual(requestBudget(1050000, 256000, 131072, 32000), { window: 1050000, target: 256000,
    output: 131072, fixed: 32000, input: 256000 });
  assert.equal(requestBudget(262144, 256000, 15360, 32000).input, 245760);
  assert.equal(requestBudget(32768, 256000, 7168, 22000).input, 24576);
  assert.equal(requestBudget(1050000, "model", 131072, 32000).input, 917904);
  for (const fixed of [6144, 6145, 9000]) assert.throws(() => requestBudget(8192, 6144, 256, fixed), /系统与工具/);
  assert.throws(() => requestBudget(1024, 256000, 256, 0), /可用输入 0/);
});

test("群上下文摘要不带业务工具，业务重试重读设置，逐次先预留再发送和结算", async t => {
  const { requests, create } = await fixture(t, (_body, n) => n === 1 ? { content: '{"keep":[0]}' }
    : n === 2 ? { status: 429 } : { content: "完成", usage: { prompt_tokens: 121, completion_tokens: 15, total_tokens: 136 } });
  const log: unknown[] = [], sizes: number[] = [];
  let summarized = "";
  const session = await create({
    customTools: [{ name: "business", label: "业务", description: "示例", parameters: { type: "object", properties: {} },
      async execute() { throw new Error("摘要禁止业务工具"); } }],
    onModelCall(event) { log.push([event?.purpose, event?.retryAttempt, requests.length, event?.estimated! <= event?.budget?.input!]); },
    requestProjection: {
      target: () => requests.length < 2 ? 6000 : 5000,
      async select(input) {
        sizes.push(input.budget.input);
        if (!summarized) summarized = await input.summarize("仅摘要片段");
        return input.messages;
      },
      async settled({ status, usage }) { log.push([status, requests.length, usage?.input]); }
    }
  });
  await session.prompt("这是业务指令");
  assert.equal(summarized, '{"keep":[0]}'); assert.equal(requests.length, 3);
  assert.deepEqual(sizes, [6000, 5000]);
  assert.deepEqual(log.slice(0, 1), [["compaction", 0, 0, true]]);
  assert.deepEqual(log.slice(2), [["agent", 0, 1, true], ["failed", 2, undefined], ["agent", 1, 2, true], ["completed", 3, 121]]);
  assert.doesNotMatch(JSON.stringify(requests[0]), /business|这是业务指令/);
  assert.match(JSON.stringify(requests[2]), /business/);
  assert.doesNotMatch(JSON.stringify(session.messages), /仅摘要片段/);
});

test("群上下文在图片注入后检查总预算，原始会话不追加图片或重复工作", async t => {
  const { requests, create, config } = await fixture(t, (_body, n) => n === 1 ? { tool: { name: "read_page", arguments: "{}" } } : { content: "完成" });
  const events: { images: number; estimate: number; budget: number }[] = [];
  let runs = 0;
  const session = await create({ config: { ...config, modelProfile: { schemaVersion: 1,
    target: { chatUrl: config.chatUrl, model: config.model }, api: "openai-completions",
    contextWindow: 8192, maxOutputTokens: 1024, reasoning: false, input: ["text", "image"] } }, maxOutputTokens: 1024,
    customTools: [{ name: "read_page", label: "读取", description: "读取页面", parameters: { type: "object", properties: {} },
      async execute() { runs++; return { content: [{ type: "text", text: "图表一" }], details: {} }; },
      async requestImages() { return [Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64")]; } }],
    onModelCall(event) { events.push({ images: event?.images ?? 0, estimate: event!.estimated!, budget: event!.budget!.input }); },
    requestProjection: { target: () => 256000, async select(input) { return input.messages; }, async settled() {} } });
  await session.prompt("请看图");
  assert.equal(runs, 1); assert.equal(requests.length, 2);
  assert.deepEqual(events.map(e => e.images), [0, 1]);
  assert.ok(events.every(event => event.budget === 6144 && event.estimate <= event.budget));
  assert.ok(events[1]!.estimate >= events[0]!.estimate + 2048);
  assert.match(JSON.stringify(requests[1]), /image_url/); assert.doesNotMatch(JSON.stringify(session.messages), /base64/);
});

test("提供方回传的非缓存、缓存读写共同校准下一轮，不沿用其他会话估计", async t => {
  const { create } = await fixture(t, (_body, n) => n === 1 ? { content: "确认", usage: {
    prompt_tokens: 400, prompt_tokens_details: { cached_tokens: 380 }, completion_tokens: 2, total_tokens: 402
  } } : { content: "完成" });
  const estimates: number[] = [];
  const options: Partial<ExecutionOptions> = { onModelCall(event) { estimates.push(event!.estimated!); },
    requestProjection: { target: () => 20000, async select(input) { return input.messages; }, async settled() {} } };
  const session = await create(options);
  await session.prompt("首次"); await session.prompt("继续");
  await (await create(options)).prompt("首次");
  assert.ok(estimates[0]! < 400);
  assert.ok(estimates[1]! > 400);
  assert.equal(estimates[0], estimates[2]);
});

test("群上下文超限和预留失败均不出站，预留后撤权或取消有且只有一份真实状态", async t => {
  const { requests, create } = await fixture(t);
  for (const mode of ["over", "persist", "revoked", "abort"]) {
    const statuses: string[] = [];
    let admitted = 0;
    const session = await create({ onModelCall() {
      if (mode === "persist") throw new Error("保存失败");
      admitted++; if (mode === "abort") void session.abort();
    }, beforeModelRequest() { if (mode === "revoked") throw new Error("已撤销"); },
    requestProjection: { target: () => 4000, async select(input) { return input.messages; },
      async settled({ status }) { statuses.push(status); } } });
    await session.prompt(mode === "over" ? "必要指令".repeat(4000) : "开始").catch(() => {});
    assert.equal(requests.length, 0, mode);
    assert.equal(admitted, ["over", "persist"].includes(mode) ? 0 : 1);
    assert.deepEqual(statuses, mode === "revoked" ? ["denied"] : mode === "abort" ? ["cancelled"] : []);
  }
});

test("同任务恢复记录模型能力摘要的变更，保留原生历史与宿主累计预算", async (t) => {
  const { root, requests, create, config } = await fixture(t);
  const storage = { directory: join(root, "profile-history"), binding: { run: "run-1", role: "developer" } };
  const profile = { schemaVersion: 1, target: { chatUrl: config.chatUrl, model: config.model }, api: "openai-completions",
    contextWindow: 8192, maxOutputTokens: 1024, reasoning: false, input: ["text"] };
  let charged = 0;
  const options = { config: { ...config, modelProfile: profile }, maxOutputTokens: 512, onModelCall() {
    if (charged >= 2) throw new Error("累计额度已用尽");
    charged++;
  } };
  const session = await create({ ...options, sessionStorage: storage });
  await session.prompt("同一任务首轮");
  const file = session.sessionFile!, firstHash = session.modelProfileHash;
  const entries = async () => (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(String(line)));
  const profiles = async () => (await entries()).filter((entry) => entry.customType === "neuma.model-profile.v1");
  assert.equal((await profiles()).length, 1);
  session.dispose();
  const resumedStorage = { ...storage, file: basename(file!) };
  const unchanged = await create({ ...options, sessionStorage: resumedStorage });
  assert.equal((await profiles()).length, 1, "同能力恢复不添加重复记录");
  unchanged.dispose();
  const updated = await create({ ...options, config: { ...config, modelProfile: { ...profile, contextWindow: 16384 } }, sessionStorage: resumedStorage });
  assert.notEqual(updated.modelProfileHash, firstHash);
  assert.equal(updated.sessionBindingHash, session.sessionBindingHash);
  const audit = await profiles();
  assert.deepEqual(audit.map((entry) => entry.data.profileHash), [firstHash, updated.modelProfileHash]);
  assert.ok(audit.every((entry) => entry.data.bindingHash === session.sessionBindingHash));
  assert.doesNotMatch(JSON.stringify(audit), /private-key-fixture|chatUrl|127\.0\.0\.1/);
  await updated.prompt("调整模型能力后继续原任务");
  assert.ok(recordArray(objectFields(requests[1]).messages).some((message) => message.role === "user" && JSON.stringify(message.content).includes("同一任务首轮")));
  assert.doesNotMatch(JSON.stringify(requests), /neuma.model-profile|profileHash/);
  await assert.rejects(updated.prompt("不能刷新预算"), /累计额度已用尽/);
  assert.equal(charged, 2); assert.equal(requests.length, 2);
});

test("小上下文能力配置使用运行时实际余量，过小声明在请求前拒绝", async (t) => {
  const { create, config, requests } = await fixture(t);
  const profile = { schemaVersion: 1, target: { chatUrl: config.chatUrl, model: config.model }, api: "openai-completions",
    contextWindow: 8192, maxOutputTokens: 1024, reasoning: false, input: ["text"], compat: { maxTokensField: "max_tokens" } };
  for (const contextWindow of [4096, 8191]) await assert.rejects(create({ config: { ...config,
    modelProfile: { ...profile, contextWindow } }, maxOutputTokens: 512 }), /至少 8192/);
  assert.equal(requests.length, 0);
  for (const contextWindow of [8192, 16384]) {
    const session = await create({ config: { ...config, modelProfile: { ...profile, contextWindow } }, maxOutputTokens: 512 });
    await session.prompt("完成固定的本地测试");
    const settings = session.compaction;
    assert.ok(settings.reserveTokens + settings.keepRecentTokens + 512 < contextWindow);
    assert.equal(objectFields(requests.at(-1)).max_tokens, 512);
  }
  assert.equal(requests.length, 2);
});

test("NEUMA 会话保存、恢复完整历史，绑定只以摘要保存且文件保持私有", async (t) => {
  const { root, requests, create } = await fixture(t);
  const storage = { directory: join(root, "private-sessions"), binding: { run: "run-1", role: "developer", subject: "binding-private-fixture" } };
  const session = await create({ sessionStorage: storage });
  assert.equal(session.modelCallAccounting, false);
  await session.prompt("第一轮已确认的任务");
  const file = session.sessionFile!;
  assert.ok(file!.endsWith!(".jsonl"));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(storage.directory)).mode & 0o777, 0o700);
  const saved = await readFile(file, "utf8");
  assert.match(saved, /neuma.session-binding.v1/);
  assert.doesNotMatch(saved, /binding-private-fixture|private-key-fixture/);
  session.dispose();
  const resumed = await create({ sessionStorage: { ...storage, file: basename(file!), binding: { subject: "binding-private-fixture", role: "developer", run: "run-1" } } });
  assert.equal(resumed.sessionFile, file);
  assert.equal(resumed.sessionBindingHash, session.sessionBindingHash);
  await resumed.prompt("继续同一任务");
  assert.ok(recordArray(objectFields(requests.at(-1)).messages).some((message) => message.role === "user" && JSON.stringify(message.content).includes("第一轮已确认的任务")));
  assert.ok(recordArray(objectFields(requests.at(-1)).messages).some((message) => message.role === "assistant" && message.content === "完成"));
  assert.doesNotMatch(JSON.stringify(requests), /binding-private-fixture|neuma.session-binding/);
  assert.equal(requests.length, 2);
});

test("恢复拒绝错误绑定、缺失文件和目录外或符号链接记录，不悄悄创建新历史", async (t) => {
  const { root, requests, create } = await fixture(t);
  const storage = { directory: join(root, "sessions"), binding: { run: "run-1", role: "reviewer", subject: "snapshot-1" } };
  const session = await create({ sessionStorage: storage });
  await session.prompt("评审确定代码版本");
  const name = basename(session.sessionFile!); session.dispose();
  await assert.rejects(create({ sessionStorage: { ...storage, file: name, binding: { ...storage.binding, subject: "snapshot-2" } } }), /绑定不匹配/);
  await assert.rejects(create({ sessionStorage: { ...storage, file: "missing.jsonl" } }), /不存在/);
  await assert.rejects(create({ sessionStorage: { ...storage, file: "../outside.jsonl" } }), /允许目录/);
  await writeFile(join(storage.directory, "empty.jsonl"), "");
  await assert.rejects(create({ sessionStorage: { ...storage, file: "empty.jsonl" } }), /记录无效/);
  assert.equal(await readFile(join(storage.directory, "empty.jsonl"), "utf8"), "");
  await symlink(session.sessionFile!, join(storage.directory, "linked.jsonl"));
  await assert.rejects(create({ sessionStorage: { ...storage, file: "linked.jsonl" } }), /记录无效/);
  const other = join(root, "outside"); await mkdir(other);
  await symlink(other, join(root, "linked-directory"));
  await assert.rejects(create({ sessionStorage: { ...storage, directory: join(root, "linked-directory") } }), /目录无效/);
  assert.equal(requests.length, 1);
});

test("第一次模型响应未完成前也保存用户请求与绑定，可恢复而不重建摘要", async (t) => {
  const { root, requests, create } = await fixture(t);
  const storage = { directory: join(root, "interrupted"), binding: { run: "run-1", role: "developer" } };
  const stop = new Error("业务预算不足，禁止网络请求");
  const session = await create({ sessionStorage: storage, onModelCall: async () => { throw stop; } });
  assert.equal(session.modelCallAccounting, true);
  await assert.rejects(session.prompt("尚未得到第一轮模型回复"), (error) => error === stop);
  const file = session.sessionFile!; assert.match(await readFile(file, "utf8"), /尚未得到第一轮模型回复/);
  session.dispose();
  const resumed = await create({ sessionStorage: { ...storage, file: basename(file!) } });
  await resumed.prompt("继续尚未完成的工作");
  assert.equal(requests.length, 1);
  assert.ok(recordArray(objectFields(requests[0]).messages).some((message) => message.role === "user" && JSON.stringify(message.content).includes("尚未得到第一轮模型回复")));
});

test("创建后尚未开始首轮就取消，已经登记的原生会话引用仍能严格恢复", async (t) => {
  const { root, requests, create } = await fixture(t);
  const storage = { directory: join(root, "before-prompt"), binding: { run: "run-1", role: "planner" } };
  const session = await create({ sessionStorage: storage });
  const file = session.sessionFile!;
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.match(await readFile(file, "utf8"), /neuma.session-binding.v1/);
  await session.abort(); session.dispose();
  assert.equal(requests.length, 0);
  const resumed = await create({ sessionStorage: { ...storage, file: basename(file!) } });
  assert.equal(resumed.sessionFile, file);
  assert.equal(resumed.messages.filter((message) => message.role === "user").length, 0);
  await resumed.prompt("第一次有效请求");
  assert.equal(requests.length, 1);
});

test("多轮对话和压缩均在模型请求前扣除预算，拒绝后不发起网络重试", async (t) => {
  const charged: ({ "purpose": (string | undefined); "retryAttempt": (unknown); "sent": (number); })[] = [], { requests, create } = await fixture(t);
  let denyCompaction = false;
  const stop = new Error("connection failure must never trigger retry for a denied business budget");
  const session = await create({ onModelCall: async (entry) => {
    if (denyCompaction && entry!.purpose === "compaction") throw stop;
    charged.push({ purpose: entry!.purpose, retryAttempt: entry!.retryAttempt, sent: requests.length });
  } });
  await session.prompt("首轮任务" + "x".repeat(2000));
  await session.prompt("第二轮任务" + "x".repeat(2000));
  session.configureCompaction({ reserveTokens: 8192, keepRecentTokens: 20 });
  const result = await session.compact();
  assert.ok(result); assert.match(result.summary, /完成/);
  assert.deepEqual(charged.map((item) => item.purpose), ["agent", "agent", "compaction"]);
  assert.deepEqual(charged.map((item) => item.sent), [0, 1, 2]);
  await session.prompt("压缩后继续的工作" + "x".repeat(2000));
  denyCompaction = true;
  const beforeCompaction = requests.length;
  await assert.rejects(session.compact(), (error) => error === stop);
  assert.equal(requests.length, beforeCompaction);
  const denied = await create({ onModelCall: async () => { throw stop; } });
  const before = requests.length;
  await assert.rejects(denied.prompt("预算已耗尽"), (error) => error === stop);
  assert.equal(requests.length, before);
  assert.equal(denied.autoRetryEnabled, false);
  await assert.rejects(denied.prompt("不能靠再问重置预算"), (error) => error === stop);
  assert.equal(requests.length, before);
});

test("本地拒发保留原异常，事件不归接口故障，公开诊断不含任意异常正文", async t => {
  const { requests, create } = await fixture(t), stop = new Error("fixture-private-credential-must-not-leak"), events: SessionMessage[] = [];
  Reflect.set(stop, "requestAdmission", { source: "real_test_guard", reason: "request_limit", used: 2, limit: 2,
    privateField: "fixture-private-credential-must-not-leak" });
  let calls = 0;
  const session = await create({ onModelCall: async () => { calls++; throw stop; } });
  session.subscribe(event => { if (event.type === "message_end" && event.message?.role === "assistant") events.push(event.message); });
  assert.equal(session.modelRequestRejection, undefined);
  await assert.rejects(session.prompt("受控拒发"), error => error === stop);
  assert.equal(requests.length, 0); assert.equal(calls, 1);
  assert.equal(classifyModelFailure(events.at(-1)!.errorMessage).reason, "request_blocked");
  assert.deepEqual(session.modelRequestRejection, { reason: "request_blocked", requestSent: false,
    source: "real_test_guard", causeReason: "request_limit", used: 2, limit: 2, purpose: "agent", retryAttempt: 0 });
  const copy = objectFields(session.modelRequestRejection); copy.causeReason = "not-real";
  assert.equal(objectFields(session.modelRequestRejection).causeReason, "request_limit");
  assert.doesNotMatch(JSON.stringify({ events, rejection: session.modelRequestRejection }), /fixture-private-credential|privateField/u);
  assert.equal(session.autoRetryEnabled, false);
  await assert.rejects(session.prompt("不能再次发出"), error => error === stop);
  assert.equal(calls, 1); assert.equal(requests.length, 0);
});

test("未声明来源和原因的本地策略异常不猜测为预算耗尽或泄露字段", async t => {
  const { requests, create } = await fixture(t), stop = new Error("fixture-private-policy" );
  Reflect.set(stop, "requestAdmission", { source: "fixture-private-source", reason: "fixture-private-reason", used: "fixture-private-used", limit: -1 });
  const session = await create({ onModelCall: async () => { throw stop; } });
  await assert.rejects(session.prompt("未知本地策略"), error => error === stop);
  assert.equal(requests.length, 0);
  assert.deepEqual(session.modelRequestRejection, { reason: "request_blocked", requestSent: false,
    source: "model_call_policy", causeReason: "policy_blocked", purpose: "agent", retryAttempt: 0 });
  assert.doesNotMatch(JSON.stringify(session.modelRequestRejection), /fixture-private/u);
});

test("原生自动重试公开重试序号，宿主可以分别记录交互预算与网络尝试", async (t) => {
  const calls: ({ "purpose": (unknown); "retryAttempt": (unknown); })[] = [], { requests, create } = await fixture(t, (_body: unknown, count: number) => count === 1 ? { status: 429 } : { content: "连接恢复" });
  const session = await create({ onModelCall: async (event) => { const { purpose, retryAttempt } = event!; return calls.push({ purpose, retryAttempt }); } });
  await session.prompt("读取当前任务");
  assert.equal(requests.length, 2);
  assert.deepEqual(calls, [{ purpose: "agent", retryAttempt: 0 }, { purpose: "agent", retryAttempt: 1 }]);
});

test("最终回复超过压缩阈值时先结束，仅在下次提问前生成摘要", async t => {
  const purposes: string[] = [];
  const { requests, create } = await fixture(t, (_body, count) => count === 1
    ? { content: "已完成第一轮回答", usage: { prompt_tokens: 20995, completion_tokens: 5, total_tokens: 21000 } }
    : { content: count === 2 ? "首轮摘要" : "第二轮回答" });
  const session = await create({ onModelCall: event => { assert.ok(event?.purpose); purposes.push(event.purpose); } });
  session.configureCompaction({ reserveTokens: 12288, keepRecentTokens: 1 });
  await session.prompt("第一轮问题");
  assert.equal(requests.length, 1); assert.equal(session.getLastAssistantText(), "已完成第一轮回答");
  await session.prompt("第二轮问题");
  assert.deepEqual(purposes, ["agent", "compaction", "agent"]);
  assert.equal(session.getLastAssistantText(), "第二轮回答");
});

test("分裂轮压缩的前一摘要重试结束后，后一独立摘要重新扣模型回合", async (t) => {
  const calls: ({ "purpose": (unknown); "retryAttempt": (unknown); })[] = [], { requests, create } = await fixture(t, (_body: unknown, count: number) => count === 3 ? { status: 429 }
    : { content: count === 1 ? "旧轮回复" + "x".repeat(2000) : count === 2 ? "当前回复" + "x".repeat(500) : "已整理当前摘要" });
  const session = await create({ onModelCall: async (event) => { const { purpose, retryAttempt } = event!; return calls.push({ purpose, retryAttempt }); } });
  await session.prompt("旧轮任务" + "x".repeat(2000));
  await session.prompt("当前任务" + "x".repeat(2000));
  session.configureCompaction({ reserveTokens: 8192, keepRecentTokens: 20 });
  await session.compact();
  assert.equal(requests.length, 5, "两次普通请求和两次摘要，首个摘要另有一次网络重试");
  assert.deepEqual(calls, [{ purpose: "agent", retryAttempt: 0 }, { purpose: "agent", retryAttempt: 0 },
    { purpose: "compaction", retryAttempt: 0 }, { purpose: "compaction", retryAttempt: 1 }, { purpose: "compaction", retryAttempt: 0 }]);
});

test("压缩只剩一个模型回合时，前一摘要的成功重试不能让后一摘要绕过预算", async (t) => {
  let compactCalls = 0;
  const calls: ({ "purpose": (unknown); "retryAttempt": (unknown); })[] = [], stop = new Error("压缩模型回合已用完");
  const { requests, create } = await fixture(t, (_body: unknown, count: number) => count === 3 ? { status: 429 }
    : { content: count === 1 ? "旧轮回复" + "x".repeat(2000) : count === 2 ? "当前回复" + "x".repeat(500) : "已整理当前摘要" });
  const session = await create({ onModelCall: async (event) => { const { purpose, retryAttempt } = event!;
    calls.push({ purpose, retryAttempt });
    if (purpose === "compaction" && retryAttempt === 0 && ++compactCalls > 1) throw stop;
   } });
  await session.prompt("旧轮任务" + "x".repeat(2000));
  await session.prompt("当前任务" + "x".repeat(2000));
  session.configureCompaction({ reserveTokens: 8192, keepRecentTokens: 20 });
  await assert.rejects(session.compact(), (error) => error === stop);
  assert.equal(requests.length, 4, "只发送首个摘要及其网络重试，第二摘要在发送前被预算拒绝");
  assert.deepEqual(calls.slice(-3), [{ purpose: "compaction", retryAttempt: 0 }, { purpose: "compaction", retryAttempt: 1 },
    { purpose: "compaction", retryAttempt: 0 }]);
  assert.equal(session.autoRetryEnabled, false);
});

test("参数解析前后只记录类型，结构拒绝反馈不再重传整份参数", async (t) => {
  const submitted: unknown[] = [];
  const diagnostics: ((unknown))[] = [], rejected: ({ "toolName": (unknown); "casesType": ("string" | "number" | "bigint" | "boolean" | "symbol" | "undefined" | "object" | "function"); })[] = [], charged: ((unknown))[] = [];
  const { requests, create } = await fixture(t, (_body, count) => count > 2 ? { content: "结束" } : ({ tool: { name: "submit_plan", arguments: count === 1
    ? JSON.stringify({ cases: "[1,private-value-fixture", private_dynamic_field: "do-not-echo-fixture" })
    : '{"cases":[1,2]' }, usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } }));
  const session = await create({ onModelCall: async (event) => { const { purpose } = event!; return charged.push(purpose); }, onToolDiagnostic: (entry: unknown) => diagnostics.push(entry),
    toolErrorResult: ({ toolName, args }) => { rejected.push({ toolName, casesType: typeof objectFields(args).cases });
      return { content: [{ type: "text", text: "plan.cases [type]：请填写数组。" }], details: { reason: "type" } }; },
    customTools: [{ name: "submit_plan", label: "提交", description: "提交计划", parameters: { type: "object", properties: { cases: { type: "array", items: { type: "integer" } } }, required: ["cases"], additionalProperties: false },
      async execute(_id, args) { submitted.push(args); return { content: [{ type: "text", text: "已保存" }], details: {}, terminate: true }; } }] });
  await session.prompt("提交测试材料");
  assert.equal(requests.length, 2);
  assert.deepEqual(submitted, [{ cases: [1, 2] }]);
  assert.deepEqual(session.messages.filter(m => m.role === "toolResult").map(m => m.isError), [true, false]);
  const feedback = recordArray(objectFields(requests[1]).messages).find((message) => message.role === "tool")!.content;
  assert.match(fixtureText(feedback), /plan.cases/); assert.doesNotMatch(fixtureText(feedback), /private-value|do-not-echo|Received arguments|private_dynamic_field/);
  assert.deepEqual(rejected, [{ toolName: "submit_plan", casesType: "string" }]);
  assert.equal(diagnostics.length, 2);
  assert.equal(objectFields(objectFields(diagnostics[0]).raw).validJson, true);
  assert.equal(objectFields(objectFields(objectFields(objectFields(objectFields(diagnostics[0]).raw).shape).fields)[0]).type, "string");
  assert.equal(objectFields(objectFields(objectFields(objectFields(diagnostics[0]).parsed).fields)[0]).type, "string");
  assert.equal(objectFields(diagnostics[0]).rawStopReason, "tool_calls");
  assert.deepEqual(objectFields(diagnostics[0]).usage, { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 });
  assert.equal(objectFields(objectFields(diagnostics[1]).raw).validJson, false);
  assert.equal(objectFields(objectFields(objectFields(objectFields(diagnostics[1]).parsed).fields)[0]).type, "array");
  assert.doesNotMatch(JSON.stringify(diagnostics), /private-value|do-not-echo|Received arguments|private_dynamic_field/);
  assert.deepEqual(charged, ["agent", "agent"]);
});

test("未提供错误格式化器时，工具校验错误仍给出安全的具体字段反馈", async (t) => {
  let executed = 0;
  const { requests, create } = await fixture(t, (_body: unknown, count: number) => count === 1 ? { tool: { name: "submit_plan", arguments: '{"cases":"private-value-fixture"}' } } : { content: "等待修正" });
  const session = await create({ customTools: [{ name: "submit_plan", label: "提交", description: "提交", parameters: { type: "object", properties: { cases: { type: "array" } }, required: ["cases"] },
    async execute() { executed++; return { content: [], details: {} }; } }] });
  await session.prompt("提交");
  assert.equal(executed, 0);
  assert.equal(session.messages.find(m => m.role === "toolResult")?.isError, true);
  const feedback = recordArray(objectFields(requests.at(-1)).messages).find((message) => message.role === "tool")!.content;
  assert.match(fixtureText(feedback), /结构校验/); assert.doesNotMatch(fixtureText(feedback), /private-value|Received arguments/);
  const parsed = JSON.parse(String(feedback));
  assert.equal(parsed.executed, false); assert.equal(parsed.issues[0].path, "submit_plan.cases");
  assert.equal(parsed.issues[0].expectedType, "array"); assert.equal(parsed.issues[0].receivedType, "string");
});

test("默认工具字段反馈进入下一真实本地请求，修改后仅执行一次", async t => {
  const executed: unknown[] = [];
  const { requests, create } = await fixture(t, (_body, count) => count > 2 ? { content: "结束" } : count === 1
    ? { tool: { name: "edit-cases", arguments: JSON.stringify({ changes: [{ op: "PRIVATE_VALUE", index: 200 }], PRIVATE_KEY: "PRIVATE_VALUE" }) } }
    : { tool: { name: "edit-cases", arguments: JSON.stringify({ changes: [{ op: "replace", index: 3 }] }) } });
  const session = await create({ customTools: [{ name: "edit-cases", label: "修改", description: "固定本地参数测试", parameters: {
    type: "object", properties: { changes: { type: "array", items: { type: "object", properties: {
      op: { type: "string", enum: ["add", "replace", "remove", "move"] }, index: { type: "integer", maximum: 199 },
    }, required: ["op", "index"], additionalProperties: false } } }, required: ["changes"], additionalProperties: false },
    async execute(_id, args) { executed.push(args);
      return { content: [{ type: "text", text: "已执行" }], details: {}, terminate: true }; } }] });
  await session.prompt("固定本地协议测试");
  assert.equal(requests.length, 2);
  assert.deepEqual(executed, [{ changes: [{ op: "replace", index: 3 }] }]);
  assert.deepEqual(session.messages.filter(m => m.role === "toolResult").map(m => m.isError), [true, false]);
  const feedback = recordArray(objectFields(requests[1]).messages).find((message) => message.role === "tool")!.content, result = JSON.parse(String(feedback));
  assert.deepEqual(result.issues.find((issue: { path: string; }) => issue.path === "edit-cases.changes[0].op").allowedValues, ["add", "replace", "remove", "move"]);
  assert.deepEqual(result.issues.find((issue: { path: string; }) => issue.path === "edit-cases.changes[0].index").constraints, { maximum: 199 });
  assert.doesNotMatch(fixtureText(feedback), /PRIVATE_|Received arguments/u);
});

test("原参数只绑定本轮唯一调用，在兼容转换前检查。重复、缺失、越权与截断均不执行", async () => {
  const executed: [string, unknown][] = [], checks: string[] = [];
  const tools = ["strict", "legacy"].map<NeumaTool>(name => ({ name, label: name, description: name, executionMode: "sequential",
    parameters: { type: "object", properties: { input: { type: "string" } }, required: ["input"] },
    async execute(id, args) {
      executed.push([id, args]);
      return { content: [], details: {} };
    } }));
  const options: ExecutionOptions = { config: {}, cwd: ".", dataDir: ".", customTools: tools,
    rawInputValidators: { strict: ({ args, toolCallId }) => {
      checks.push(toolCallId);
      return { valid: typeof objectFields(args).input === "string" };
    } } };
  const call = (name: string, id: string, input: unknown) => ({ type: "toolCall" as const, name, id, arguments: { input } });
  const run = async (message: AssistantSessionMessage, allowed = tools) => {
    const receipts: SessionMessage[] = [];
    await dispatchTools(message, allowed, options, new AbortController().signal, () => {}, value => receipts.push(value));
    return receipts.map(item => item.isError);
  };
  const first = { role: "assistant" as const, stopReason: "toolUse", content: [
    call("strict", "bad", 7), call("strict", "good", "7"), call("legacy", "old", 7),
    call("strict", "conflict", "7"), call("legacy", "conflict", "7"), call("strict", "", "7"),
  ] };
  assert.deepEqual(await run(first), [true, false, false, true, true, true]);
  assert.deepEqual(checks, ["bad", "good"]);
  assert.deepEqual(await run({ ...first, content: [call("strict", "good", 7)] }), [true]);
  assert.deepEqual(checks, ["bad", "good", "good"], "同编号也必须按最新助手的参数重新核对");
  assert.deepEqual(await run(first, []), Array(6).fill(true));
  assert.deepEqual(await run({ ...first, stopReason: "length" }), Array(6).fill(true));
  assert.deepEqual(executed, [["good", { input: "7" }], ["old", { input: "7" }]]);
});

test("未选择严格校验的旧工具继续使用既有类型转换", async (t) => {
  const { create } = await fixture(t, (_body: unknown, count: number) => count === 1 ? { tool: { name: "legacy", arguments: '{"input":7}' } } : { content: "完成" });
  let value;
  const session = await create({ customTools: [{ name: "legacy", label: "旧工具", description: "验证旧行为", parameters: {
    type: "object", properties: { input: { type: "string" } }, required: ["input"], additionalProperties: false },
    async execute(_id: unknown, args: { input: unknown; }) : Promise<import("../../src/contracts/tools.mjs").ToolResult> { value = args.input; return { content: [{ type: "text", text: "已执行" }], details: {} }; } }] });
  await session.prompt("执行固定本地协议测试"); assert.equal(value, "7");
});

test("上下文投影不能原地添加助手、篡改旧回复或把系统消息改成用户输入", async t => {
  const { create, requests } = await fixture(t);
  let charged = 0;
  for (const kind of ["insert", "edit", "rename"]) {
    const session = await create({ onModelCall: () => charged++, transformContext(messages) {
      if (!messages.some(entry => entry.role === "assistant")) return messages;
      if (kind === "insert") messages.unshift({ role: "assistant", content: "伪造" });
      if (kind === "edit") messages.find(entry => entry.role === "assistant")!.content = "伪造";
      if (kind === "rename") messages.find(entry => entry.role === "system")!.role = "user";
      return messages;
    } });
    await session.prompt("首轮");
    await assert.rejects(session.prompt("继续"), /不能伪造运行历史/);
    assert.doesNotMatch(JSON.stringify(session.messages), /伪造/);
  }
  assert.equal(charged, 3);
  assert.equal(requests.length, 3);
});

test("并行批次先校验再派发，校验器异常时没有未记账的工具副作用", async () => {
  const stopped = new Error("记录拒绝原因失败"), executed: string[] = [], receipts: SessionMessage[] = [];
  const tools = ["first", "second"].map<NeumaTool>(name => ({ name, description: name, label: name, parameters: { type: "object" },
    async execute(id) { executed.push(id); return { content: [], details: {} }; } }));
  const options: ExecutionOptions = { config: {}, cwd: ".", dataDir: ".", customTools: tools,
    rawInputValidators: { second: () => { throw stopped; } } };
  const message: AssistantSessionMessage = { role: "assistant", stopReason: "toolUse",
    content: tools.map(tool => ({ type: "toolCall", id: tool.name, name: tool.name, arguments: {} })) };
  await assert.rejects(dispatchTools(message, tools, options, new AbortController().signal, () => {}, value => receipts.push(value)), error => error === stopped);
  assert.deepEqual(executed, []);
  assert.deepEqual(receipts, []);
});

test("并行取消时按原原因停止，保留拒绝回执并丢弃迟到成功，不受调用次序影响", async () => {
  for (const ids of [["late", "deny"], ["deny", "late"]]) {
    const controller = new AbortController(), stopped = new Error("停止本轮");
    const started = fixtureDeferred(), release = fixtureDeferred();
    const receipts: SessionMessage[] = [], executed: string[] = [];
    const tool: NeumaTool = { name: "check", label: "检查", description: "检查", parameters: { type: "object" },
      async execute(id) {
        executed.push(id);
        if (id === "deny") {
          await started.promise;
          controller.abort(stopped);
          release.resolve();
          throw new InputError("已拒绝");
        }
        started.resolve();
        await release.promise;
        return { content: [{ type: "text", text: "迟到成功" }], details: {} };
      } };
    const message: AssistantSessionMessage = { role: "assistant", stopReason: "toolUse",
      content: ids.map(id => ({ type: "toolCall", id, name: tool.name, arguments: {} })) };
    await assert.rejects(dispatchTools(message, [tool], { config: {}, cwd: ".", dataDir: "." },
      controller.signal, () => {}, row => receipts.push(row)), error => error === stopped);
    assert.deepEqual(executed.sort(), ["deny", "late"]);
    assert.deepEqual(receipts.map(row => [row.toolCallId, row.isError, row.content]), [
      ["deny", true, [{ type: "text", text: "已拒绝" }]],
    ]);
  }
});

test("发送与执行都遵守同一轮开放的工具子集，未授权调用只返回失败回执", async t => {
  const { create, requests } = await fixture(t, (_body, turn) => turn === 1
    ? { tool: { name: "write", arguments: "{}" } } : { content: "已停止" });
  let executed = 0;
  const session = await create({ customTools: ["read", "write"].map(name => ({
    name, label: name, description: name, parameters: { type: "object" },
    async execute() { executed++; return { content: [], details: {} }; },
  })), toolAvailability: () => ["read"] });
  await session.prompt("仅可读");
  assert.equal(executed, 0);
  assert.deepEqual(requests.map(r => r.tools?.map(tool => tool.function.name)), [["read"], ["read"]]);
  assert.equal(session.messages.find(m => m.role === "toolResult")?.isError, true);
  assert.equal(session.getLastAssistantText(), "已停止");
});

for (const work of [true, false]) test((work ? "研发" : "普通") + "上下文溢出且无可压缩的历史时保留失败，不重复请求", async t => {
  const { root, create, config, requests } = await fixture(t);
  let count = 0;
  const session = await create({ ...(work && { workRound: { progress: () => ({ taskId: "work" }) },
    sessionStorage: { directory: join(root, "work"), binding: { task: "work" } } }), config: { ...config, modelFetch: async () => {
    count++;
    return new Response('{"error":{"message":"context length exceeded"}}', { status: 400 });
  } } });
  await session.prompt(work ? '{"task":"一个短任务"}' : "一个短任务");
  const last = session.messages.at(-1);
  assert.equal(last?.stopReason, "error");
  assert.equal(classifyModelFailure(last?.errorMessage).reason, "api_context");
  assert.equal(count, 1);
  assert.equal(requests.length, 0);
});

test("连续压缩保留早期来源，后一次失败不覆盖上次经验，改写原文后禁止使用失配记录", async t => {
  const { root, requests, create } = await fixture(t, (_body, turn) => {
    if (turn === 1) return { content: "首轮唯一对照记录" };
    if (turn === 3) return { content: JSON.stringify({ lesson: "直接输入正常", next: "排查拖动" }) };
    if (turn === 6) return { content: "非结构结果" };
    return { content: "后续结果" };
  });
  const storage = { directory: join(root, "two-checkpoints"), binding: { role: "developer", task: "calc" } };
  const options: Partial<ExecutionOptions> = { workRound: { progress: () => ({ status: "failed" }) },
    transformContext: rows => rows.slice(rows.findLastIndex(row => row.role === "user" && JSON.stringify(row.content).includes("contextSections"))) };
  const session = await create({ sessionStorage: storage, ...options });
  session.configureCompaction({ reserveTokens: 8192, keepRecentTokens: 1 });
  for (const task of ["首次", "追加"]) {
    await session.prompt(JSON.stringify({ contextSections: [], task }));
    await session.prompt("下一步");
    await session.compact();
  }
  const file = session.sessionFile!;
  session.dispose();
  const raw = await readFile(file, "utf8");
  const entries = raw.trim().split("\n").map(line => JSON.parse(line));
  const checkpoints = entries.filter(row => row.type === "compaction");
  assert.equal(checkpoints.length, 2);
  assert.equal(checkpoints[1].work.first, checkpoints[0].work.first);
  assert.equal(checkpoints[1].work.gap, true);
  const sessionStorage = { ...storage, file: basename(file) };
  const restored = await create({ ...options, sessionStorage });
  await restored.prompt('{"contextSections":[],"task":"继续"}');
  const wire = JSON.stringify(requests.at(-1)?.messages);
  assert.equal(wire.split("直接输入正常").length, 2);
  assert.match(wire, /部分早期说明未压缩成功/);
  restored.dispose();
  await writeFile(file, (await readFile(file, "utf8")).replace("首轮唯一对照记录", "被替换的对照记录"));
  const changed = await create({ ...options, sessionStorage });
  await assert.rejects(changed.prompt('{"contextSections":[]}'), /来源不一致/);
  assert.equal(requests.length, 7);
});

for (const mode of ["retry", "timeout", "cancel", "revoke"] as const) test("研发摘要请求前记账和来源隔离 · " + mode, async t => {
  let fetches = 0, projecting = 0, started = false;
  const order: string[] = [], outcomes: unknown[] = [];
  const { root, requests, create, config } = await fixture(t, (_body, turn) => {
    if (turn === 1) return { content: "对照甲发现循环使用旧值" };
    if (turn === 2) return { content: "最新回复", usage: { prompt_tokens: 24000, completion_tokens: 4, total_tokens: 24004 } };
    if (mode === "retry" && turn === 3) return { status: 429 };
    if (mode === "retry" && turn === 4) return { content: JSON.stringify({ lesson: "对照甲曾通过", next: "重测" }),
      usage: { prompt_tokens: 121, completion_tokens: 13, total_tokens: 134 } };
    return { content: "收到" };
  });
  let notify!: () => void;
  const waiting = new Promise<void>(resolve => { notify = resolve; });
  const session = await create({
    sessionStorage: { directory: join(root, "work"), binding: { role: "developer", task: "calc" } },
    config: { ...config, llmIdleTimeoutMs: mode === "timeout" ? 150 : 3000, modelFetch: async (input, init) => {
      fetches++;
      order.push("fetch");
      if (started && fetches === 3 && (mode === "timeout" || mode === "cancel")) {
        notify();
        return new Promise<Response>(() => {});
      }
      return fetch(input, init);
    } },
    workRound: { progress: () => ({ current: "最新读数错误", status: "failed" }), onSummary: result => { outcomes.push(result); } },
    transformContext: rows => { projecting++; return rows; },
    onModelCall: event => { started = event?.purpose === "compaction"; order.push(event!.purpose + "/" + event!.retryAttempt); },
    beforeModelRequest: () => { if (started && mode === "revoke") throw new InputError("连接已撤销"); },
  });
  session.configureCompaction({ reserveTokens: 12288, keepRecentTokens: 1 });
  await session.prompt('{"contextSections":[],"task":"同一任务","privateNote":"不许送入摘要"}');
  await session.prompt("继续排查");
  const task = session.prompt("核对最新情况");
  if (mode === "cancel") {
    const stopped = task.catch(() => {});
    await waiting; await session.abort(); await stopped;
  } else if (mode === "revoke") await assert.rejects(task);
  else await task;
  assert.equal(projecting, 3);
  assert.deepEqual(order.slice(0, 5), ["agent/0", "fetch", "agent/0", "fetch", "compaction/0"]);
  const raw = await readFile(session.sessionFile!, "utf8");
  assert.ok(raw.includes("对照甲发现循环使用旧值"));
  if (mode === "cancel" || mode === "revoke") {
    assert.equal(fetches, mode === "revoke" ? 2 : 3);
    assert.equal(requests.length, 2);
    assert.doesNotMatch(raw, /"type":"compaction"/);
    if (mode === "revoke") assert.equal(session.modelRequestRejection?.purpose, "compaction");
    return;
  }
  const wire = JSON.stringify(requests.at(-1)?.messages);
  assert.equal(wire.split("最新读数错误").length, 2);
  assert.doesNotMatch(wire, /对照甲发现循环使用旧值/);
  if (mode === "timeout") {
    assert.match(wire, /部分早期说明未压缩成功/);
    assert.equal(fetches, 4);
    assert.equal(objectFields(outcomes[0]).status, "unknown");
  } else {
    assert.doesNotMatch(JSON.stringify(requests[2]!.messages), /不许送入摘要/);
    assert.deepEqual(order.slice(5), ["fetch", "compaction/1", "fetch", "agent/0", "fetch"]);
    assert.equal(wire.split("对照甲曾通过").length, 2);
    assert.match(wire, /冲突时以最新实测为准/);
    assert.deepEqual(outcomes.map(value => { const row = objectFields(value); return [row.status, row.retry, row.input, row.output, row.images]; }),
      [["failed", 0, undefined, undefined, 0], ["completed", 1, 121, 13, 0]]);
  }
});
