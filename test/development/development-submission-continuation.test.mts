import { callFixture, fixtureNumber } from "../helpers/m7-test-boundaries.mjs";
import type { ExecutionSession, SessionEvent } from "../../src/runtime/execution-port.mjs";
import type { DevelopmentExecutorPort } from "../../src/development/development.mjs";
import type { DevelopmentTask } from "../../src/contracts/development.mjs";
interface ContinuationPayload { requirements?: unknown; task?: DevelopmentTask; subjectHash?: string; submissionContinuation?: unknown }
interface ContinuationRequest { role: string; key: string; body: FixtureModelRequest; payload: ContinuationPayload; continuation?: unknown }
import { fixtureText } from "../helpers/m7-test-boundaries.mjs";
import { recordArray } from "../helpers/m7-test-boundaries.mjs";
import type { FixtureModelRequest } from "../helpers/m7-test-boundaries.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import type { SessionMessage } from "../../src/runtime/execution-port.mjs";
import { listeningAddress } from "../helpers/m7-test-boundaries.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmod, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevelopmentController } from "../../src/development/development.mjs";
import { createExecutionSession } from "../../src/runtime/execution-runtime.mjs";
import { createWorkRoundProjection } from "../../src/runtime/work-round-context.mjs";
import { developmentArchitecture, developmentPlan, developmentReview, developmentWork } from "../helpers/development.mjs";
import type { ExecutionOptions } from "../../src/runtime/execution-port.mjs";
import type { PathLike } from "fs";

const names: Record<string, string> = { planner: "submit_development_plan", developer: "submit_development_work", reviewer: "submit_development_review" };
const textOf = (content: unknown) => typeof content === "string" ? content
  : recordArray((content ?? [])).filter((item) => item.type === "text").map((item) => item.text).join("\n");

test("同轮重试以最近整批提交为界，保留签名消息、续交提醒与尚未配齐的工具批次", () => {
  const call = (name: string, id: string) => ({ type: "toolCall" as const, name, id, arguments: {} });
  const assistant = (...calls: ReturnType<typeof call>[]): SessionMessage => ({ role: "assistant", stopReason: "toolUse",
    content: [Object.assign({ type: "thinking" as const, thinking: "" }, { thinkingSignature: "test-signature" }), ...calls] });
  const receipt = (id: string): SessionMessage => ({ role: "toolResult", toolCallId: id, isError: true, content: "receipt" });
  const opening = { role: "user", content: "本轮材料" }, prior = [assistant(call("submit_old", "archived")), receipt("archived")];
  const project = createWorkRoundProjection(prior, ["submit_part", "submit_blocker"]);
  const reads = [assistant(call("read", "r")), receipt("r"), assistant(call("edit", "e")), receipt("e")];
  const first = [assistant(call("submit_part", "a"), call("read", "b")), receipt("a"), receipt("b")];
  const second = [assistant(call("submit_blocker", "c")), receipt("c")];
  const native = [...prior, opening, ...reads, ...first, ...second], original = structuredClone(native);
  const view = (messages: SessionMessage[]) => project(messages, opening.content);
  assert.deepEqual(view([...prior, opening, ...reads, ...first.slice(0, 2)]), [opening, ...reads, ...first.slice(0, 2)]);
  assert.deepEqual(view(native.slice(0, -1)), [opening, ...first, second[0]]);
  const latest = view(native);
  assert.deepEqual(latest, [opening, ...second]);
  assert.equal(latest[1], second[0], "保留最近一次原始签名消息对象");
  assert.deepEqual(createWorkRoundProjection(prior)(native, opening.content), [opening, ...reads, ...first, ...second]);
  const stop: SessionMessage = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "待续交" }] };
  const reminder = { role: "user", content: JSON.stringify({ submissionContinuation: { requiredTool: "submit_part" } }) };
  assert.deepEqual(view([...native, stop]), [opening, ...second, stop]);
  assert.deepEqual(view([...native, stop, reminder, ...reads]), [opening, stop, reminder, ...reads]);
  const opaque: SessionMessage = { role: "assistant", content: [{ type: "thinking", get thinking(): string { throw new Error("不应读取思考内容"); } }] };
  const compacted = [{ role: "compactionSummary" }, opaque, ...prior, receipt("orphan"), ...reads, stop, reminder];
  const recovered = createWorkRoundProjection([opaque, ...prior], ["submit_part"])(compacted, opening.content);
  assert.deepEqual(recovered, [{ role: "user", content: [{ type: "text", text: opening.content }] }, stop, reminder]);
  const archivedPacket = { role: "user", content: JSON.stringify({ requirements: ["前轮"] }) };
  assert.deepEqual(view([archivedPacket, ...reads, reminder]).slice(1), [...reads, reminder]);
  assert.deepEqual(native, original);
});

async function fixture(t: test.TestContext, { role = "planner", alwaysText = false, limits = {}, stopReason = "stop", cancel = false,
  changedArchitecture = false, accounted = true, rejectedFirst = false, draftBeforeText = false, lengthAfterReminder = false, structuredResults = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "neuma-development-continuation-")), dataDir = join(root, "data");
  const architecture = developmentArchitecture(), requests: ContinuationRequest[] = [], sessions: ({ "role": (string | undefined); "session": (ExecutionSession); "prompts": (unknown[]); "options": (ExecutionOptions); })[] = [], controllers: DevelopmentController[] = [];
  const abort = new AbortController(), attempts = new Map<string, number>(); let target: string | undefined, failedSubmission = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(String(Buffer.concat(chunks))), tools = body.tools.map((item: { function: { name: unknown; }; }) => item.function.name);
    const kind = Object.keys(names).find((key) => tools.includes(names[key]));
    assert.ok(kind);
    const users = body.messages.filter((message: { role: string; }) => message.role === "user").map((message: { content: unknown; }) => {
      try { return JSON.parse(String(textOf(message.content))); } catch { return {}; }
    });
    const payload = users.findLast((value: { requirements: unknown; task: unknown; subjectHash: unknown; }) => value.requirements || value.task || value.subjectHash) ?? {};
    const key = `${kind}:${payload.subjectHash ?? payload.task?.id ?? "plan"}`;
    const index = attempts.get(key) ?? 0; attempts.set(key, index + 1);
    if (kind === role && !target) target = key;
    requests.push({ role: kind, key, body, payload, continuation: users.findLast((value: { submissionContinuation?: unknown }) => value.submissionContinuation)?.submissionContinuation });
    const calls: { name: string; arguments: string }[] = [], shouldText = !structuredResults && key === target && (alwaysText || index === (draftBeforeText ? 1 : 0) || rejectedFirst && index === 1);
    if (cancel && key === target) abort.abort();
    if (changedArchitecture && key === target) architecture.version++;
    if (!shouldText) {
      if (kind === "planner") calls.push({ name: names.planner!, arguments: JSON.stringify(developmentPlan(architecture)) });
      else if (kind === "reviewer") calls.push({ name: names.reviewer!, arguments: JSON.stringify(developmentReview(payload.subjectHash)) });
      else {
        const latestUser = body.messages.findLastIndex((message: { role: string; content: unknown }) => {
          if (message.role !== "user") return false;
          try { return !JSON.parse(String(textOf(message.content))).formatCorrection; } catch { return true; }
        });
        const writes = body.messages.slice(draftBeforeText ? 0 : latestUser + 1).flatMap((message: { tool_calls: unknown; }) => message.tool_calls ?? [])
          .filter((call: { function: { name: string; }; }) => call.function.name === "write_code_file").length;
        const savedDraft = draftBeforeText && body.messages.some((message: { role: string; content: unknown }) =>
          message.role === "assistant" && textOf(message.content) === "已保存 main.mjs，等待正式提交。");
        const path = savedDraft ? undefined : payload.task.files[writes];
        calls.push(path ? { name: "write_code_file", arguments: JSON.stringify({ path,
          content: 'console.log(JSON.stringify({ok:true}));\n' }) }
          : { name: names.developer!, arguments: JSON.stringify(developmentWork(payload.task)) });
      }
    } else if (rejectedFirst && !failedSubmission) {
      failedSubmission = true;
      calls.push({ name: names[kind]!, arguments: JSON.stringify({ invalid: "rejected draft" }) });
    }
    const structured = structuredResults && calls.length === 1 && Object.values(names).includes(calls[0]!.name)
      ? JSON.stringify({ submission: { name: calls[0]!.name, arguments: JSON.parse(String(calls[0]!.arguments)) } }) : null;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ id: "continuation-fixture", object: "chat.completion.chunk", created: 1, model: "fixture-model",
      choices: [{ index: 0, delta: { role: "assistant", ...(calls.length && !structured ? { tool_calls: calls.map((call, index) => ({ index,
        id: `call-${requests.length}-${index}`, type: "function", function: call })) } : { content: structured ?? (draftBeforeText ? "已保存 main.mjs，等待正式提交。" : "已整理当前材料，稍后正式提交。") }) },
      finish_reason: calls.length && !structured ? "tool_calls" : key === target && (stopReason === "length" || lengthAfterReminder && index > 0) ? "length" : "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const config = { llmConfigured: true, chatUrl: `http://127.0.0.1:${listeningAddress(server).port}/v1/chat/completions`,
    model: "fixture-model", apiKey: "local-fixture-only" };
  // Only the controller and the model transport are under test; business execution is a declared fixed substitute.
  const executor = { async probe() { return { available: true, kind: "fixture" }; },
    async verify(options: Parameters<NonNullable<DevelopmentExecutorPort["verify"]>>[0]) {
      await readFile(join(options.snapshot.path, options.entrypoint));
      return { status: "passed", codeHash: options.snapshot.hash, summary: "固定模拟业务验收",
        results: options.cases.map((item) => ({ caseId: item.id, taskId: item.taskId, acceptanceId: item.acceptanceId,
          status: "passed", actual: JSON.parse(String(item.assertions[0]!.expectedJson)), input: item.input })) };
    } };
  const sessionFactory = async (options: ExecutionOptions) => {
    let session: ExecutionSession;
    const prompts: ((unknown))[] = [], kind = Object.keys(names).find((key) => options.customTools!.some((tool) => tool.name === names[key]));
    if (stopReason === "error" || stopReason === "aborted" || !accounted) {
      let listener: ((event: SessionEvent) => void) | undefined;
      session = { messages: [] as SessionMessage[], modelCallAccounting: accounted, subscribe(fn: (event: SessionEvent) => void) { listener = fn; return () => {}; },
        async prompt(message: unknown) {
          if (accounted) await callFixture(options.onModelCall!, options, []);
          session.messages!.push({ role: "assistant", stopReason, errorMessage: "fixed model interruption", content: "未提交" });
          listener?.({ type: "turn_end" });
        }, setAutoCompactionEnabled() {}, async abort() {}, dispose() {} };
    } else session = await createExecutionSession(options);
    const prompt = session.prompt.bind(session);
    session.prompt = async (message: string) => { prompts.push(JSON.parse(String(message))); return prompt(message); };
    sessions.push({ role: kind, session, prompts, options }); return session;
  };
  const controller = (overrides = {}) => {
    const instance = new DevelopmentController({ config, cwd: root, dataDir, executor, sessionFactory, limits: { ...limits, ...overrides },
      getArchitecture: async () => architecture });
    controllers.push(instance); return instance;
  };
  t.after(async () => {
    await Promise.all(controllers.map((value) => value.close()));
    for (const { session } of sessions) session.dispose();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    const unseal = async (path: string) => {
      await chmod(path, 0o700);
      for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await unseal(join(path, entry.name));
    };
    await unseal(root); await rm(root, { recursive: true, force: true });
  });
  return { controller, architecture, requests, sessions, signal: abort.signal, target: () => target };
}

for (const role of Object.keys(names)) test(`NEUMA 运行时 ${role}正常文字结束后在原会话收到一次反馈并正式提交`, { timeout: 15000 }, async (t) => {
  const f = await fixture(t, { role }), result = await f.controller().run(f.architecture);
  assert.equal(result.status, "completed", result.summary);
  const session = f.sessions.find((entry) => entry.role === role);
  assert.ok(session!.options.systemPrompt!.includes(`role=${role}，submitName=${names[role]}`));
  assert.match(session!.options.systemPrompt!, /结构化结果也是本阶段正式提交通道/u);
  const contract = session!.options.systemPrompt!.slice(session!.options.systemPrompt!.lastIndexOf("宿主提交契约："));
  if (session!.options.customTools!.some((tool) => tool.name === "submit_development_blocker")) assert.match(contract, /submit_development_blocker/u);
  else assert.doesNotMatch(contract, /submit_development_blocker/u);
  assert.equal(session!.prompts.length, 2); assert.equal(objectFields(session!.prompts[1]).requirements, undefined);
  const feedback = objectFields(session!.prompts[1]).submissionContinuation;
  assert.equal(objectFields(feedback).requiredTool, names[role]); assert.equal(objectFields(feedback).counting, "corrections_after_feedback"); assert.equal(objectFields(feedback).maximum, 3);
  assert.deepEqual(objectFields(feedback).modelBudget, { limit: null, used: 1, remaining: null, accountingOnly: true });
  assert.match(fixtureText(objectFields(feedback).instruction), /formatCorrection/);
  const second = f.requests.find((entry) => entry.key === f.target() && entry.continuation);
  assert.ok(recordArray(objectFields(second!.body).messages).some((message) => message.role === "assistant" && textOf(message.content).includes("稍后正式提交")));
  const reference = Object.values(result.sessions!).find((entry) => entry.file === session!.session.sessionFile!.split("/").at(-1));
  assert.equal(reference!.turns!, role === "developer" ? 3 : 2); assert.equal(reference!.submissionContinuations!, 1);
});

test("续接保留程序拒绝反馈而不重传完整需求，仍需重新正式提交", { timeout: 15000 }, async (t) => {
  const f = await fixture(t, { rejectedFirst: true }), result = await f.controller().run(f.architecture);
  assert.equal(result.status, "completed", result.summary);
  const prompts = f.sessions[0]!.prompts;
  assert.equal(prompts.length, 2); assert.equal(objectFields(prompts[1]).requirements, undefined);
  const feedback = objectFields(prompts[1]).submissionContinuation;
  assert.equal(objectFields(feedback).requiredTool, names.planner); assert.ok(fixtureNumber(objectFields(objectFields(feedback).submissionFeedback).rejected) >= 1);
  assert.ok(recordArray(objectFields(objectFields(feedback).submissionFeedback).issues).length > 0); assert.equal(objectFields(objectFields(feedback).modelBudget).used, 2);
  assert.equal(result.submissionCounts!.planner!.accepted, 1);
});

test("开发先保存代码再文字结束，续接直接提交同一草稿，不重写或丢失文件", { timeout: 15000 }, async (t) => {
  const f = await fixture(t, { role: "developer", draftBeforeText: true }), result = await f.controller().run(f.architecture);
  assert.equal(result.status, "completed", result.summary);
  const session = f.sessions.find((entry) => entry.role === "developer"), messages = session!.session.messages!;
  assert.equal(session!.prompts.length, 2); assert.equal(objectFields(objectFields(objectFields(session!.prompts[1]).submissionContinuation).modelBudget).used, 2);
  const writes = messages.filter((message) => message.role === "assistant")
    .flatMap((message) => typeof message.content === "string" ? [] : message.content ?? []).filter((item) => item.type === "toolCall" && item.name === "write_code_file");
  assert.equal(writes.length, 1);
  const resumed = f.requests.find(row => row.key === f.target() && row.continuation);
  assert.ok(resumed);
  assert.ok(!recordArray(resumed.body.messages).some(message => recordArray(message.tool_calls ?? []).some(call => objectFields(call.function).name === "write_code_file")));
  assert.equal(await readFile(join(result.package!.snapshot.path, "main.mjs"), "utf8"), 'console.log(JSON.stringify({ok:true}));\n');
});

for (const role of Object.keys(names)) test(`${role}收到反馈后纠正三次仍仅文字才停止并保留记录`, { timeout: 15000 }, async (t) => {
  const f = await fixture(t, { role, alwaysText: true }), result = await f.controller().run(f.architecture);
  assert.equal(result.status, "failed"); assert.equal(result.diagnostic!.reason, "repeated_tool_error");
  assert.equal(result.diagnostic!.role, role);
  assert.equal(f.requests.filter((entry) => entry.key === f.target()).length, 4);
  assert.equal(f.sessions.find((entry) => entry.role === role)!.prompts.length, 4);
  assert.equal(Object.values(result.sessions!).find((entry) => entry.role === role)!.turns, 4);
});

test("旧请求配置为一轮也允许三次格式纠错，重建后保留格式锁定", { timeout: 15000 }, async (t) => {
  const f = await fixture(t, { alwaysText: true, limits: { reviewerTurns: 1 } });
  const initial = await f.controller().run(f.architecture);
  assert.equal(initial.status, "failed"); assert.equal(initial.diagnostic!.reason, "repeated_tool_error");
  assert.equal(f.requests.length, 4); assert.equal(f.sessions[0]!.prompts.length, 4);
  const before = f.requests.length, resumed = await f.controller({ reviewerTurns: 12 }).run(f.architecture, { resume: true });
  assert.equal(resumed.status, "failed"); assert.equal(resumed.diagnostic!.reason, "repeated_tool_error");
  assert.equal(f.requests.length, before);
  const reference = Object.values(resumed.sessions!).find((entry) => entry.role === "planner");
  assert.equal(reference!.turns!, 4); assert.equal(reference!.limit!, undefined); assert.equal(reference!.submissionContinuations!, 3);
});

test("重启保留三次实际纠正、累计请求和同一个原生会话文件", { timeout: 15000 }, async (t) => {
  const f = await fixture(t, { alwaysText: true, limits: { reviewerTurns: 2 } });
  const initial = await f.controller().run(f.architecture), original = Object.values(initial.sessions!)[0];
  assert.equal(initial.diagnostic!.reason, "repeated_tool_error"); assert.equal(original!.turns!, 4);
  const resumed = await f.controller().run(f.architecture, { resume: true }), current = Object.values(resumed.sessions!)[0];
  assert.equal(resumed.diagnostic!.reason, "repeated_tool_error"); assert.equal(f.requests.length, 4);
  assert.equal(current!.turns!, 4); assert.equal(current!.file!, original!.file!); assert.equal(current!.submissionContinuations!, 3);
});

for (const stopReason of ["error", "aborted"]) test(`${stopReason}停止不触发提交续接`, { timeout: 15000 }, async (t) => {
  const f = await fixture(t, { stopReason }), result = await f.controller().run(f.architecture);
  assert.equal(result.status, "failed"); assert.equal(f.sessions[0]!.prompts.length, 1);
  assert.equal(Object.values(result.sessions!)[0]!.turns, 1);
  assert.equal(Object.values(result.sessions!)[0]!.submissionContinuations, undefined);
  assert.notEqual(result.diagnostic!.reason, "repeated_tool_error");
});

test("提醒后的原生length计入独立格式纠错，第三次实际纠正失败才停止", { timeout: 15000 }, async (t) => {
  const f = await fixture(t, { alwaysText: true, lengthAfterReminder: true }), result = await f.controller().run(f.architecture);
  assert.equal(result.status, "failed"); assert.equal(result.diagnostic!.reason, "repeated_tool_error");
  assert.equal(f.requests.length, 4); assert.equal(f.sessions[0]!.prompts.length, 4);
  assert.equal(Object.values(result.sessions!)[0]!.turns, 4);
});

test("真实取消和架构版本守卫都在续接前停止，不将技术中断改成业务缺口", { timeout: 15000 }, async (t) => {
  for (const options of [{ cancel: true }, { changedArchitecture: true }]) {
    const f = await fixture(t, options), result = await f.controller().run(f.architecture, { signal: f.signal });
    assert.equal(result.status, options.cancel ? "cancelled" : "blocked");
    assert.equal(f.requests.length, 1); assert.equal(f.sessions[0]!.prompts.length, 1);
    assert.notEqual(result.diagnostic!.reason, "repeated_tool_error");
  }
});

test("旧注入会话每次prompt只扣一轮，续接不因turn_end重复扣费", { timeout: 15000 }, async (t) => {
  const f = await fixture(t, { accounted: false }), result = await f.controller().run(f.architecture);
  assert.equal(result.diagnostic!.reason, "repeated_tool_error");
  assert.equal(f.sessions[0]!.prompts.length, 4); assert.equal(Object.values(result.sessions!)[0]!.turns, 4);
});

for (const role of Object.keys(names)) test(`通用结构化提交通道保留${role}真实工具工作和独立评审，无多余提交回合`, { timeout: 15000 }, async (t) => {
  const f = await fixture(t, { role, structuredResults: true, alwaysText: false }), result = await f.controller().run(f.architecture);
  assert.equal(result.status, "completed", result.summary);
  for (const entry of f.sessions) assert.equal(entry.prompts.length, 1);
  assert.ok(f.requests.some(entry => entry.role === "developer" && recordArray(objectFields(entry.body).messages).some((message) => recordArray(message.tool_calls ?? []).some((call) => objectFields(call.function).name === "write_code_file"))));
  assert.ok(result.plan && result.package);
});
