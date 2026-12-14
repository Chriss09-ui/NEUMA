import { callFixture, fixtureSchema, fixtureText, listeningAddress } from "../helpers/m7-test-boundaries.mjs";
import type { ExecutionSession, SessionMessage, SessionFactory } from "../../src/runtime/execution-port.mjs";
import type { ToolResult } from "../../src/contracts/tools.mjs";
import { fixtureChatRequest } from "../helpers/http-model.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import { fixtureTools, type FixtureTool } from "../helpers/m7-test-boundaries.mjs";
import { failureFields } from "../helpers/failure-fields.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevelopmentController } from "../../src/development/development.mjs";
import { createDevelopmentPlanningBlocker, samePlanningBlocker, isPlanningBlockerOutcome } from "../../src/development/development-planning-blocker.mjs";
import { developmentRevisionReference } from "../../src/architecture/architecture-development-revision.mjs";
import { compactDevelopmentContext } from "../../src/development/development-context.mjs";
import { hashValue } from "../../src/development/development-contract.mjs";
import { createExecutionSession } from "../../src/runtime/execution-runtime.mjs";
import { runtimeCapabilityContract } from "../../src/runtime/runtime-capability-contract.mjs";
import { ACCEPTANCE_ADAPTER_GUIDE } from "../../src/verification/acceptance-contract.mjs";
import { developmentArchitecture } from "../helpers/development.mjs";
import type { ExecutionOptions } from "../../src/runtime/execution-port.mjs";
import type { RequirementDraft } from "../../public/ui-types.js";
import type { RequirementItem,ArchitectureBase,ArchitectureReview } from "../../src/contracts/architecture.mjs";


function argumentsFor(contract: unknown, design: {instructions: string}, kind = "architecture") {
  return { subjectHash: objectFields(contract).subjectHash, summary: "当前方案存在需要先核实的技术阻断", issues: [{ id: "technical_boundary", kind,
    description: "已有交付承诺与当前可验证能力需要重新核对", remedy: "保留原需求和验收，由架构核对所列事实后继续",
    references: [{ source: "design", path: "/instructions", quote: design.instructions }] }] };
}

function record() {
  const architecture = developmentArchitecture();
  return { id: "dev_blocker", agentId: architecture.agentId, architecture,
    architectureRef: { version: architecture.version, candidateHash: architecture.candidateHash }, phase: "planning", status: "running",
    plan: null, planHash: null, tasks: [], feedback: null };
}

test("规划阻断仅接受当前完整来源绑定与逐字路径证据，不接受模型伪造的宿主结果", () => {
  const current = record(), blocker = createDevelopmentPlanningBlocker(current, { acceptanceAdapterGuide: ACCEPTANCE_ADAPTER_GUIDE });
  const value = argumentsFor(blocker.context, current.architecture.design), report = blocker.submit(value);
  assert.equal(report.role, "planner"); assert.equal(report.trust, "untrusted-reference"); assert.equal(report.status, "blocked");
  assert.equal(report.source.designHash, current.architectureRef.candidateHash); assert.equal(report.issues[0]!.blocking, true);
  assert.equal(objectFields(report).review, undefined); assert.equal(isPlanningBlockerOutcome({ report }), false);
  assert.ok(samePlanningBlocker({ ...current, status: "blocked", feedback: { report } }, current.architecture, ACCEPTANCE_ADAPTER_GUIDE));
  assert.ok(callFixture(samePlanningBlocker, undefined, [{ ...current, status: "blocked", plan: { summary: "已有冻结计划" }, planHash: "saved-plan",
    tasks: [{ id: "existing", status: "verified" }], feedback: { report } }, current.architecture, ACCEPTANCE_ADAPTER_GUIDE]));
  for (const change of [
    (input: { subjectHash: string; }) => { input.subjectHash = "0".repeat(64); },
    (input: { issues: { references: { quote: string; }[]; }[]; }) => { input.issues[0]!.references[0]!.quote = "不存在的原文"; },
    (input: { issues: { references: { path: string; }[]; }[]; }) => { input.issues[0]!.references[0]!.path = "/missing"; },
    (input: { issues: { references: { path: string; }[]; }[]; }) => { input.issues[0]!.references[0]!.path = "/__proto__/constructor"; },
    (input: { issues: { references: { path: string; }[]; }[]; }) => { input.issues[0]!.references[0]!.path = "/~2"; },
    (input: { issues: { kind: string; }[]; }) => { input.issues[0]!.kind = "code"; },
    (input: { summary: string; }) => { input.summary = " "; },
    (input: ReturnType<typeof argumentsFor>) => { input.issues.push(structuredClone(input.issues[0]!)); },
  ]) {
    const input = structuredClone(value); callFixture(change, undefined, [input]); assert.throws(() => blocker.submit(input), /规划阻断尚未接受/);
  }
  for (const change of [
    (item: { agentId: string; }) => { item.agentId += "_other"; }, (item: { id: string; }) => { item.id += "_other"; },
    (item: { architectureRef: { version: number; }; }) => { item.architectureRef.version++; }, (item: { architecture: { sourceFingerprint: string; }; }) => { item.architecture.sourceFingerprint = "changed"; },
    (item: { architecture: { requirements: { text: string; }[]; }; }) => { item.architecture.requirements[0]!.text += " changed"; },
    (item: { architecture: { design: { instructions: string; }; }; }) => { item.architecture.design.instructions += " changed"; },
    (item: { architecture: { platformHash: string; }; }) => { item.architecture.platformHash = "0".repeat(64); },
    (item: { architecture: { runtimeCapabilities: { changed: boolean; }; }; }) => { item.architecture.runtimeCapabilities = { changed: true }; },
    (item: { architecture: { confirmedRequirementContext: { changed: boolean; }; }; }) => { item.architecture.confirmedRequirementContext = { changed: true }; },
    (item: { architecture: { deferredVerifications: { changed: boolean; }; }; }) => { item.architecture.deferredVerifications = { changed: true }; },
  ]) {
    const changed = structuredClone(current); callFixture(change, undefined, [changed]); assert.throws(() => blocker.submit(value, changed), /版本已变化/);
  }
  const changed = structuredClone(report); changed.summary += " changed";
  assert.equal(samePlanningBlocker({ ...current, status: "blocked", feedback: { report: changed } }, current.architecture, ACCEPTANCE_ADAPTER_GUIDE), false);
  const environment = blocker.submit(argumentsFor(blocker.context, current.architecture.design, "environment"));
  assert.equal(samePlanningBlocker({ ...current, status: "blocked", feedback: { report: environment } }, current.architecture, ACCEPTANCE_ADAPTER_GUIDE), false);
});

test("显示信息变化的恢复兼容仍核对实质内容、原冻结来源和原报告证据", () => {
  const current = record(), blocker = createDevelopmentPlanningBlocker(current, { acceptanceAdapterGuide: ACCEPTANCE_ADAPTER_GUIDE });
  const report = blocker.submit(argumentsFor(blocker.context, current.architecture.design));
  const saved = { ...current, status: "blocked", feedback: { report } };
  const displayed = { ...structuredClone(current.architecture), summary: "当前状态说明", updatedAt: "2026-11-14T12:00:00.000Z" };
  assert.equal(samePlanningBlocker(saved, displayed, ACCEPTANCE_ADAPTER_GUIDE), true);
  const mutations: [string, (value: typeof displayed) => void][] = [
    ["版本", value => { value.version++; }],
    ["需求", value => { value.requirements[0]!.text += "新增真实要求"; }],
    ["设计", value => { value.design.instructions += "新增真实行为"; }],
    ["嵌套设计摘要", value => { Object.assign(value.design, { summary: "新增设计职责" }); }],
    ["嵌套更新时间", value => { Object.assign(value.design, { updatedAt: "2026-11-15T00:00:00.000Z" }); }],
    ["候选摘要", value => { value.candidateHash = "0".repeat(64); }],
    ["平台契约", value => { Object.assign(value, { platformHash: "0".repeat(64) }); }],
    ["运行能力", value => { Object.assign(value, { runtimeCapabilities: { changed: true } }); }],
    ["确认需求上下文", value => { Object.assign(value, { confirmedRequirementContext: { changed: true } }); }],
    ["待验证义务", value => { Object.assign(value, { deferredVerifications: { changed: true } }); }],
  ];
  for (const [name, mutate] of mutations) {
    const changed = structuredClone(displayed); mutate(changed);
    assert.equal(samePlanningBlocker(saved, changed, ACCEPTANCE_ADAPTER_GUIDE), false, name);
  }
  assert.equal(samePlanningBlocker(saved, displayed, { ...ACCEPTANCE_ADAPTER_GUIDE, changed: true }), false, "验收适配说明变化也不能复用");

  // A display-only difference is tolerated on the current view, not when validating the stored source itself.
  const damagedSource = structuredClone(saved);
  Object.assign(damagedSource.architecture, { summary: "修改了报告所绑定的原冻结对象" });
  assert.equal(samePlanningBlocker(damagedSource, displayed, ACCEPTANCE_ADAPTER_GUIDE), false);
  const damagedReport = structuredClone(saved);
  damagedReport.feedback.report.issues[0]!.references[0]!.quote = "原文没有的证据";
  const { reportHash: _oldHash, ...body } = damagedReport.feedback.report;
  damagedReport.feedback.report.reportHash = hashValue(body);
  assert.equal(samePlanningBlocker(damagedReport, displayed, ACCEPTANCE_ADAPTER_GUIDE), false, "重算报告摘要不能跳过原引用校验");
});

test("小型阻断契约保留在首包绑定，完整大schema仍分页且不复制平台说明", () => {
  const current = record(), blocker = createDevelopmentPlanningBlocker(current, { acceptanceAdapterGuide: ACCEPTANCE_ADAPTER_GUIDE });
  const prompt = compactDevelopmentContext({ architectureRef: current.architectureRef, design: current.architecture.design,
    planSchema: { long: "x".repeat(100000) }, planningBlockerContract: blocker.context }, 8000);
  assert.deepEqual(prompt.planningBlockerContract, blocker.context);
  assert.deepEqual(blocker.parameters.properties.subjectHash.enum, [blocker.context.subjectHash]);
  assert.equal(prompt.contextSections!.find((entry) => entry.section === "planningBlockerContract")!.delivery, "full");
  assert.equal(prompt.contextSections!.find((entry) => entry.section === "planSchema")!.delivery, "paged");
});

interface CapturedSession {
  tools: Record<string, FixtureTool>; options: ExecutionOptions; payload?: Record<string, unknown>; reply?: ToolResult;
  session?: ExecutionSession & {messages: SessionMessage[]};
}
interface FixtureOptions { kind?: string; sessionFactory?: SessionFactory;
  onPrompt?: (input: {controller: DevelopmentController; captured: CapturedSession; text: string}) => Promise<unknown>;
}
async function fixture(t: test.TestContext, { kind = "architecture", onPrompt, sessionFactory }: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "neuma-planning-blocker-")), sessions: CapturedSession[] = [], probes: boolean[] = [];
  let architecture = developmentArchitecture({ sourceFingerprint: "fixed-source", runtimeCapabilities: runtimeCapabilityContract() });
  const config = { config: { llmConfigured: true }, cwd: root, dataDir: join(root, "data"),
    getArchitecture: async () => architecture,
    executor: { async probe() { probes.push(true); return { available: true, kind: "synthetic" }; },
      async verify() { assert.fail("阻断后不能执行代码"); } },
    sessionFactory: sessionFactory ?? (async (options: ExecutionOptions) => {
      const tools = fixtureTools(options.customTools);
      const captured: CapturedSession = { tools, options }; sessions.push(captured);
      const session = { messages: [] as SessionMessage[], subscribe: () => () => {}, dispose() {}, async abort() {}, async prompt(text: string) {
        captured.payload = JSON.parse(text);
        if (onPrompt) return onPrompt({ controller, captured, text });
        captured.reply = await tools.submit_development_blocker!.execute("blocked", argumentsFor(captured.payload!.planningBlockerContract, architecture.design, kind));
      } }; captured.session = session; return session;
    }) };
  const controller = new DevelopmentController(config);
  t.after(async () => { await controller.close(); await rm(root, { recursive: true, force: true }); });
  return { root, controller, config, sessions, probes, get architecture() { return architecture; }, changeArchitecture(value: typeof architecture) { architecture = value; } };
}

test("无合法计划即可正式受阻，显示说明和更新时间变化后恢复仍零新请求且原记录不变", async (t) => {
  const f = await fixture(t), first = await f.controller.run(f.architecture);
  assert.equal(first.status, "blocked"); assert.equal(first.phase, "planning"); assert.equal(first.plan, null);
  assert.equal(first.pendingPlan, undefined); assert.deepEqual<NonNullable<typeof first>["planAttempts"]>(first.planAttempts, []); assert.deepEqual<NonNullable<typeof first>["reviews"]>(first.reviews, []);
  assert.equal(objectFields(first.feedback!.report).type, "planning-blocker"); assert.equal(first.diagnostic!.trust, "untrusted-reference");
  assert.equal(first.planning.turns, 1); assert.deepEqual(first.budgets, { corrections: 6, planRevisions: 1, integrationRepairs: 2 });
  assert.equal(f.sessions.length, 1); assert.equal(f.sessions[0]!.reply!.terminate, true);
  assert.ok(Object.values(first.sessions!).every((reference) => reference.pendingResult === undefined));
  const reference = developmentRevisionReference(first, f.architecture);
  assert.deepEqual(reference.feedback!.report, first.feedback!.report); assert.equal(reference.plan, null);
  const oldHash = hashValue(first);
  const displayed = { ...structuredClone(f.architecture), summary: "同一方案的最新状态说明", updatedAt: "2026-11-14T12:00:00.000Z" };
  f.changeArchitecture(displayed);
  const resumed = await f.controller.run(f.architecture, { resume: true });
  assert.equal(f.sessions.length, 1, "展示信息变化不能让模型重做原任务"); assert.equal(f.probes.length, 1);
  assert.equal(hashValue(resumed), oldHash);
  const restarted = new DevelopmentController(f.config); t.after(() => restarted.close());
  assert.equal(hashValue(await restarted.run(f.architecture, { resume: true })), oldHash);
  assert.equal(f.sessions.length, 1);
  await assert.rejects(f.sessions[0]!.tools.submit_development_blocker!.execute("late", argumentsFor(f.sessions[0]!.payload!.planningBlockerContract, f.architecture.design)), /已提交或失效|失效/);
  const next = { ...structuredClone(f.architecture), version: f.architecture.version + 1 };
  f.changeArchitecture(next); const newer = await f.controller.run(next);
  assert.equal(newer.architectureRef.version, next.version); assert.notEqual(newer.id, first.id);
  assert.equal(f.sessions.length, 2);
  assert.equal(hashValue(await f.controller.store.getRun(first.id)), oldHash);
});

test("纯环境意见恢复仍执行原环境探测并可继续规划", async (t) => {
  const f = await fixture(t, { kind: "environment" }), first = await f.controller.run(f.architecture);
  assert.equal(first.status, "blocked");
  const resumed = await f.controller.run(f.architecture, { resume: true });
  assert.equal(resumed.status, "blocked"); assert.equal(f.probes.length, 2); assert.equal(f.sessions.length, 2);
  assert.equal(resumed.planning.turns, 2); assert.equal(resumed.id, first.id);
});

test("取消前未接受阻断，晚到或无证据的文字阻断不能代替正式结果", async (t) => {
  const abort = new AbortController();
  const f = await fixture(t, { onPrompt: async ({ captured }) => {
    abort.abort();
    await captured.tools.submit_development_blocker!.execute("cancelled", argumentsFor(captured.payload!.planningBlockerContract, f.architecture.design));
  } });
  const cancelled = await f.controller.run(f.architecture, { signal: abort.signal });
  assert.equal(cancelled.status, "cancelled"); assert.equal(cancelled.feedback, null);
  const plain = await fixture(t, { onPrompt: async ({ captured }) => {
    captured.session!.messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "方案受阻，不能规划。" }] });
  } });
  const failed = await plain.controller.run(plain.architecture);
  assert.equal(failed.status, "failed"); assert.equal(failed.feedback, null); assert.equal(failed.diagnostic!.reason, "repeated_tool_error");
});

test("报告已保存而工具尚未返回时中断，重启不用WeakSet或pendingResult恢复也不再付费", async (t) => {
  const f = await fixture(t), architecture = f.architecture;
  const saved = f.controller.save.bind(f.controller);
  let persisted;
  f.controller.save = async (ctx) => {
    await saved(ctx);
    if (ctx.record.status === "blocked") {
      persisted = await f.controller.store.getRun(ctx.record.id);
      throw new Error("synthetic crash after durable blocker save");
    }
  };
  const initial = record(); initial.architecture = architecture;
  const created = await f.controller.store.create({ ...initial, name: architecture.name, version: 1, delivery: "blocked", summary: "规划",
    planning: { turns: 0 }, budgets: { corrections: 6, planRevisions: 1, integrationRepairs: 2 }, planAttempts: [], reviews: [], reports: [],
    handoffs: [], deliveries: [], sessions: {}, currentTaskId: null, package: null });
  const ctx = { record: created, signal: new AbortController().signal, writes: Promise.resolve(), handles: new Set(), onProgress() {} };
  callFixture(f.controller.active.set, f.controller.active, [created.agentId, ctx]);
  await f.controller.workspace.create(created.agentId, created.id);
  await assert.rejects(callFixture(f.controller.plan, f.controller, [ctx]), (error) => failureFields(error).diagnostic?.reason === "api_error");
  f.controller.active.delete(created.agentId); f.controller.save = saved;
  assert.equal(persisted!.status, "blocked"); assert.ok(persisted!.feedback.report);
  assert.ok(Object.values(persisted!.sessions).every((reference) => objectFields(reference).pendingResult === undefined));
  const restarted = new DevelopmentController(f.config); t.after(() => restarted.close());
  const result = await restarted.run(architecture, { resume: true });
  assert.equal(hashValue(result), hashValue(persisted)); assert.equal(f.sessions.length, 1);
});

test("NEUMA 运行时混合读取与阻断同批提交后不产生额外模型请求，沿用原生循环与原预算", { timeout: 15000 }, async (t) => {
  let calls = 0, serverError;
  const server = createServer(async (request, response) => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = fixtureChatRequest(Buffer.concat(chunks).toString("utf8")); calls++;
      assert.equal(calls, 1, "正式阻断后不能额外发送确认请求");
      const schema = body.tools!.find((tool: { function: { name: string; }; }) => tool.function.name === "submit_development_blocker")!.function;
      const parameters = fixtureSchema(objectFields(schema).parameters);
      const content = body.messages.findLast((message: { role: string; }) => message.role === "user")!.content;
      const payload = JSON.parse(typeof content === "string" ? content : content!.filter((item) => item.type === "text").map((item) => item.text).join("\n"));
      const contract = payload.planningBlockerContract;
      assert.deepEqual(parameters.properties!.subjectHash!.enum, [contract.subjectHash]);
      const args = argumentsFor(contract, payload.design);
      const tools = [{ name: "read_development_context", args: { section: "requirements", offset: 0, limit: 1000 } },
        { name: "submit_development_blocker", args }];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ id: "blocker", choices: [{ index: 0, delta: { role: "assistant", tool_calls: tools.map((tool, index) => ({
        index, id: `blocker_${index}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) },
      })) }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
    } catch (error) { serverError = error; response.writeHead(500); response.end("fixture failure"); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const f = await fixture(t, { sessionFactory: async (options: ExecutionOptions) => {
    const session = await createExecutionSession({ ...options, config: { llmConfigured: true, apiKey: "fixture-only", model: "fixture-model",
      chatUrl: `http://127.0.0.1:${listeningAddress(server).port}/v1/chat/completions` } });
    session.setAutoRetryEnabled(false); return session;
  } });
  const result = await f.controller.run(f.architecture);
  if (serverError) throw serverError;
  assert.equal(result.status, "blocked"); assert.equal(calls, 1); assert.equal(result.planning.turns, 1);
  assert.equal(result.diagnostic!.reason, "planning_blocked"); assert.equal(objectFields(result.feedback!.report).role, "planner");
});
