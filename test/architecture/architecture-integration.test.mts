import type { ExecutionOptions } from "../../src/runtime/execution-port.mjs";
import { fixtureDeferred, callFixture } from "../helpers/m7-test-boundaries.mjs";
import type { FixtureTool } from "../helpers/m7-test-boundaries.mjs";
import type { ExecutionSession, SessionMessage } from "../../src/runtime/execution-port.mjs";
import type { AgentDefinition } from "../../src/agents/prototype-port.mjs";
import { fixtureTools } from "../helpers/m7-test-boundaries.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrototypeAgents } from "../../src/agents/agent-prototype.mjs";
import { LEGACY_CAPABILITIES, PUBLIC_TOOL_IDS, designHash } from "../../src/architecture/architecture-contract.mjs";
import { createRequestHandler, type RequestHandler } from "../../src/server.mjs";
import { InputError, ProviderError } from "../../src/requirements/core.mjs";
import { validDraft, validDesign, passingReview } from "../helpers/architecture.mjs";
import type { RequirementItem } from "../../src/contracts/architecture.mjs";



import type { RequirementDraft } from "../../public/ui-types.js";

const input = (id = "weekly", goal = "整理周报") => ({ id, name: "周报助手", draft: validDraft(goal) });
const turn = (agentId = "weekly", sessionId = "architecture-session-12345") => ({ agentId, sessionId, message: "整理本周进展" });
const EXPECTED_PRIVATE_TOOLS = [...PUBLIC_TOOL_IDS, "web_search", "web_fetch", "draw_flowchart"] as const;
const FILE_CAPABILITIES = ["conversation", "list_workspace_files", "read_workspace_file", "write_workspace_file"]
  .map((id) => ({ id, status: "available", reason: "处理用户提供的文本并保存专属目录产物" }));

const deferred = () => fixtureDeferred<void>();

function rejectedReview(hash: string) {
  const review = passingReview(hash);
  review.verdict = "insufficient";
  review.checks.find((item) => item.id === "feasibility")!.passed = false;
  review.issues = [{ id: "missing_evidence", blocking: true, description: "关键能力缺少证据", remedy: "补充能力验证" }];
  review.summary = "关键证据不足，不能通过架构检查。";
  return review;
}

interface ArchitectureFixtureRecord { role: string; options: ExecutionOptions; tools: Record<string, FixtureTool>; prompts: string[]; aborted: boolean; disposed: boolean; release?: (() => void) | undefined; session?: ExecutionSession }
interface ArchitectureFixtureScript {
  before?: (record: ArchitectureFixtureRecord, payload: unknown) => unknown | Promise<unknown>;
  design?: (payload: { requirements: readonly RequirementItem[] }) => unknown | Promise<unknown>;
  review?: (payload: { candidateHash: string }) => unknown | Promise<unknown>;
}
function fakeSessions(records: ArchitectureFixtureRecord[], script: ArchitectureFixtureScript) {
  return async (options: ExecutionOptions) => {
    const tools = fixtureTools(options.customTools);
    const role = tools.submit_architecture ? "designer" : tools.submit_architecture_review ? "reviewer" : "runtime";
    const record: ArchitectureFixtureRecord = { role, options, tools, prompts: [], aborted: false, disposed: false };
    const session = {
      messages: [] as SessionMessage[], subscribe() { return () => {}; },
      async prompt(message: string) {
        record.prompts.push(message);
        const payload = role === "runtime" ? message : JSON.parse(message);
        await script.before?.(record, payload);
        if (role === "designer") {
          const design = script.design ? script.design(payload) : validDesign(payload.requirements);
          await tools.submit_architecture!.execute("design-fixture", design);
        } else if (role === "reviewer") {
          const review = script.review ? script.review(payload) : passingReview(payload.candidateHash);
          await tools.submit_architecture_review!.execute("review-fixture", review);
        }
        session.messages.push({ role: "assistant", stopReason: record.aborted ? "aborted" : "stop" });
      },
      getLastAssistantText: () => "已按提供的记录整理周报。",
      async abort() { record.aborted = true; record.release?.(); },
      dispose() { record.disposed = true; },
    };
    record.session = session;
    records.push(record);
    return session;
  };
}

async function fixture(t: test.TestContext, script: ArchitectureFixtureScript = {}, seed?: (dataDir: string) => unknown | Promise<unknown>) {
  const root = await mkdtemp(join(tmpdir(), "neuma-architecture-integration-"));
  const records: ArchitectureFixtureRecord[] = [];
  const options = { config: { llmConfigured: true }, cwd: root, dataDir: join(root, "data"),
    sessionFactory: fakeSessions(records, script) };
  if (seed) { await mkdir(options.dataDir); await seed(options.dataDir); }
  const agents = new PrototypeAgents(options);
  t.after(async () => { await agents.close(); await rm(root, { recursive: true, force: true }); });
  return { agents, root, options, records };
}

class ResponseSink extends EventEmitter {
  text = "";
  writableEnded = false;
  destroyed = false;
declare status: number;
  declare headers: Record<string, string>;
  writeHead(status: number, headers: Record<string, string>) { this.status = status; this.headers = headers; }
  write(content: string) { this.text += content; }
  end(content = "") { this.text += content; this.writableEnded = true; }
  events() { return this.text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)); }
}

function api(agents: PrototypeAgents) {
  return createRequestHandler({ config: {}, providers: {}, prototypeAgents: agents,
    projects: { dispose: async () => {} }, projectAgent: { dispose: async () => {} } });
}

async function invoke(handler: RequestHandler, method: string, url: string, body: { architectureRepair?: { version: number; checkpointHash: string; stageKey: string; }; id?: string; name?: string; draft?: RequirementDraft; agentId?: string; sessionId?: string; message?: string; }|undefined = undefined, streaming = false) {
  const headers: Record<string, string> = body === undefined ? {} : { "content-type": "application/json" };
  const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url, headers });
  if (streaming) request.headers.accept = "application/x-ndjson";
  const response = new ResponseSink();
  await handler(request, response);
  return response;
}

test("构建API显式转交局部修复授权，未绑定真实失败节点的授权在模型调用前拒绝", async t => {
  const { agents, records } = await fixture(t);
  const architectureRepair = { version: 4, checkpointHash: "a".repeat(64), stageKey: "demo_generation" };
  const rejected = await invoke(api(agents), "POST", "/api/agents/build", { ...input(), architectureRepair });
  assert.equal(rejected.status, 400); assert.match(JSON.parse(rejected.text).error, /授权/u);
  assert.equal(records.length, 0);
  const actualDesign = agents.architecture.design;
  const injectedDesign = async (...args: Parameters<typeof actualDesign>) => { const [definition, options] = args;
    assert.deepEqual(options!.architectureRepair, architectureRepair);
    return { agentId: definition.id, status: "failed", delivery: "blocked" };
  };
  Reflect.set(agents.architecture, "design", injectedDesign);
  const forwarded = await invoke(api(agents), "POST", "/api/agents/build", { ...input(), architectureRepair }, true);
  assert.equal(forwarded.events().at(-1).type, "done");
  assert.equal(records.length, 0);
});

test("独立评估未通过或存在关键未知时，不保存新的 Agent 执行定义", async (t) => {
  for (const [label, script, expectedStatus] of [
    ["评估未通过", { review: (payload: { candidateHash: string; }) => rejectedReview(payload.candidateHash) }, "needs_evidence"],
    ["程序发现关键未知", { design: (payload: { requirements: readonly RequirementItem[]; }) => validDesign(payload.requirements, {
      unknowns: [{ question: "依赖能力是否可用", blocking: true, resolution: "完成真实验证" }],
    }) }, "needs_changes"],
  ] as const) {
    await t.test(label, async (subtest) => {
      const { agents, options } = await fixture(subtest, script);
      const result = await agents.build(input());
      assert.equal(result.agent, null);
      assert.equal(result.architecture!.status, expectedStatus);
      assert.equal(result.architecture!.delivery, "blocked");
      assert.equal(await agents.get("weekly"), null);
      assert.equal((await agents.getArchitecture("weekly"))!.status, expectedStatus);
      await assert.rejects(readFile(join(options.dataDir, "agents/weekly/definition.json")), { code: "ENOENT" });
      await assert.rejects(agents.prompt(turn()), /先创建/);
    });
  }
});

test("新架构失败保留旧定义、记忆、资料和文件，API与后端继续运行精确批准的旧版本", async (t) => {
  const script: ArchitectureFixtureScript = { design: (payload: { requirements: readonly RequirementItem[]; }) => validDesign(payload.requirements, { capabilities: FILE_CAPABILITIES }) };
  const { agents, records, options } = await fixture(t, script);
  const first = await agents.build(input());
  const profile = { name: "我的周报", description: "保留的展示资料", icon: "📝" };
  await agents.setMemory("weekly", "偏好简短中文");
  await agents.setProfile("weekly", profile);
  await agents.prompt(turn());
  const runtime = records.find((record) => record.role === "runtime");
  await runtime!.tools.write_workspace_file!.execute("file", { file: "weekly.md", content: "已保存的产物" });
  script.before = async (record: { role: string; }) => { if (record.role === "designer") throw new Error("模拟模型连接失败"); };
  await assert.rejects(agents.build(input("weekly", "新的工作目标")), ProviderError);
  const handler = api(agents);
  const inspected = JSON.parse((await invoke(handler, "GET", "/api/agents/weekly")).text);
  assert.equal(inspected.agent.revision, first.agent!.revision);
  assert.deepEqual(inspected.agent.draft, first.agent!.draft);
  assert.deepEqual(inspected.agent.profile, profile);
  assert.equal(inspected.agent.memory, "偏好简短中文");
  assert.equal(inspected.architecture.version, first.architecture!.version + 1);
  assert.equal(inspected.architecture.status, "failed");
  assert.equal(inspected.architecture.draft.goal.value, "新的工作目标");
  assert.equal((await agents.file("weekly", "weekly.md")).content, "已保存的产物");
  assert.equal(inspected.activeRuntime.architecture.version, first.architecture!.version);
  assert.equal(inspected.activeRuntime.architecture.candidateHash, first.agent!.architectureRef!.candidateHash);
  assert.equal((await agents.prompt(turn())).status, "complete");
  const response = await invoke(handler, "POST", "/api/agents/turn", turn());
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(response.text).status, "complete");
  const restored = new PrototypeAgents(options);
  t.after(() => restored.close());
  assert.equal((await restored.getArchitecture("weekly"))!.status, "failed");
  assert.equal((await restored.getMemory("weekly")).memory, "偏好简短中文");
  assert.equal((await restored.getActiveRuntime("weekly"))!.architecture.version, first.architecture!.version);
  assert.equal((await restored.prompt(turn())).status, "complete");
});

test("相同需求的旧 prototype 必须经过新设计和评估，不能复用未评估指令", async (t) => {
  const definition = input();
  const createdAt = "2026-10-03T00:00:00.000Z";
  const legacy = { ...definition, fingerprint: designHash({ name: definition.name, draft: definition.draft }),
    instructions: "旧版未评估指令", mode: "prototype", status: "ready", revision: 4,
    createdAt, updatedAt: createdAt, memory: "旧记忆", profile: { name: "旧昵称", description: "", icon: "" } };
  const { agents, records } = await fixture(t, {}, async (dataDir: string) => {
    await writeFile(join(dataDir, "agents.json"), JSON.stringify({ version: 1, agents: [legacy] }));
  });
  assert.equal(await agents.getArchitecture("weekly"), null);
  assert.equal((await agents.get("weekly"))!.status, "needs_architecture");
  await assert.rejects(agents.prompt(turn()), /尚未生成可运行定义/);
  assert.equal(records.length, 0);
  assert.equal((await agents.getMemory("weekly")).memory, "旧记忆");
  const result = await agents.build(definition);
  assert.deepEqual(records.map((record) => record.role), ["designer", "reviewer"]);
  assert.equal(result.agent!.mode, "designed");
  assert.equal(result.agent!.revision, 5);
  assert.notEqual(result.agent!.instructions, legacy.instructions);
  assert.equal(result.agent!.createdAt, createdAt);
  assert.equal(result.agent!.memory, "旧记忆");
  assert.deepEqual(result.agent!.profile, legacy.profile);
  assert.equal(result.architecture!.status, "passed");
  assert.equal(result.architecture!.delivery, "ready");
  await agents.build(definition);
  assert.equal(records.length, 2);
});

test("缺少 mode 的历史定义也不能直跑，重启仍须正式架构评估", async (t) => {
  const definition = input();
  const legacy = { ...definition, fingerprint: designHash({ name: definition.name, draft: definition.draft }),
    instructions: "未经评估的临时指令", status: "ready", revision: 1 };
  const { agents, options, records } = await fixture(t, {}, async (dataDir: string) => {
    await writeFile(join(dataDir, "agents.json"), JSON.stringify({ version: 1, agents: [legacy] }));
  });
  await assert.rejects(agents.prompt(turn()), /尚未生成可运行定义/);
  assert.equal((await agents.get("weekly"))!.status, "needs_architecture");
  const restored = new PrototypeAgents(options); t.after(() => restored.close());
  await assert.rejects(restored.prompt(turn()), /尚未生成可运行定义/);
  assert.equal((await restored.get("weekly"))!.instructions, legacy.instructions);
  assert.equal(records.length, 0);
});

test("持久化与重启保持需求、Agent ID、候选哈希和评估绑定，普通对话继承公共材料工具", async (t) => {
  const definition = input();
  const { agents, options, records } = await fixture(t);
  const result = await agents.build(definition);
  assert.deepEqual(result.agent!.draft, definition.draft);
  assert.deepEqual(result.architecture!.draft, definition.draft);
  assert.equal(result.architecture!.agentId, definition.id);
  assert.equal(result.architecture!.candidateHash, designHash(result.architecture!.design));
  assert.equal(result.architecture!.review!.candidateHash, result.architecture!.candidateHash);
  assert.equal(result.agent!.architectureRef!.candidateHash, result.architecture!.candidateHash);
  assert.equal(result.agent!.architectureRef!.version, result.architecture!.version);
  const definitions = JSON.parse(await readFile(join(options.dataDir, "agents/weekly/definition.json"), "utf8"));
  const architectures = JSON.parse(await readFile(join(options.dataDir, "agents/weekly/architecture.json"), "utf8"));
  assert.equal(definitions.agent.id, architectures.records[0].agentId);
  assert.equal(definitions.agent.fingerprint, architectures.records[0].sourceFingerprint);
  const restored = new PrototypeAgents(options);
  t.after(() => restored.close());
  const reply = await restored.prompt(turn());
  assert.equal(reply.status, "complete");
  const runtime = records.find((record) => record.role === "runtime");
  assert.deepEqual(runtime!.options.customTools!.map((tool) => tool.name), EXPECTED_PRIVATE_TOOLS);
  assert.deepEqual((await restored.get("weekly"))!.toolIds, []);
});

test("历史正式定义继承公共材料工具，旧目录、指令与执行绑定无需重建", async (t) => {
  const { agents, options, records } = await fixture(t);
  const original = await agents.build(input());
  const legacy = { ...original.architecture!, capabilitySnapshot: structuredClone(LEGACY_CAPABILITIES) };
  delete legacy.capabilityCatalogVersion;
  await agents.architecture.save(legacy);
  await agents.close();
  const restored = new PrototypeAgents(options); t.after(() => restored.close());
  assert.equal((await restored.prompt(turn())).status, "complete");
  assert.deepEqual(records.find((record) => record.role === "runtime")!.options.customTools!.map((tool) => tool.name), EXPECTED_PRIVATE_TOOLS);
  const compatible = await restored.build(input());
  assert.equal(compatible.agent!.revision, original.agent!.revision);
  assert.equal(compatible.agent!.instructions, original.agent!.instructions);
  assert.deepEqual(compatible.agent!.toolIds, original.agent!.toolIds);
  assert.deepEqual(compatible.agent!.architectureRef, original.agent!.architectureRef);
  assert.deepEqual(compatible.agent!.developmentRef, original.agent!.developmentRef);
  assert.deepEqual(compatible.agent!.execution, original.agent!.execution);
  assert.equal(compatible.architecture!.candidateHash, original.architecture!.candidateHash);
  assert.equal(compatible.architecture!.version, original.architecture!.version);
  assert.deepEqual(compatible.architecture!.capabilitySnapshot, LEGACY_CAPABILITIES);
  assert.equal(compatible.architecture!.capabilityCatalogVersion, undefined);
  assert.deepEqual(records.map((record) => record.role), ["designer", "reviewer", "runtime"]);
});

test("指令或工具白名单被改变后不能运行或复用，必须重新设计并评估", async (t) => {
  for (const [label, mutate] of [
    ["工作指令", (agent: { instructions: string; }) => { agent.instructions = "未经评估的新指令"; }],
    ["工具权限", (agent: Pick<AgentDefinition, "toolIds">) => { agent.toolIds = ["write_workspace_file"]; }],
  ] as const) {
    await t.test(label, async (subtest) => {
      const { agents, records } = await fixture(subtest);
      const initial = await agents.build(input());
      mutate(agents.agents.get("weekly")!);
      await assert.rejects(agents.prompt(turn()), /尚未生成可运行定义/);
      const rebuilt = await agents.build(input());
      assert.equal(rebuilt.agent!.revision, initial.agent!.revision + 1);
      assert.equal(rebuilt.architecture!.version, initial.architecture!.version + 1);
      assert.deepEqual(records.map((record) => record.role), ["designer", "reviewer", "designer", "reviewer"]);
      assert.deepEqual<NonNullable<NonNullable<NonNullable<typeof rebuilt>["agent"]>>["toolIds"]>(rebuilt.agent!.toolIds, []);
      assert.equal(rebuilt.agent!.instructions, rebuilt.architecture!.design!.instructions);
    });
  }
});

test("JSON 和流 API 保留未通过或待研发状态，架构通过不冒充可运行 Agent", async (t) => {
  for (const [label, script, status, delivery] of [
    ["评估未通过", { review: (payload: { candidateHash: string; }) => rejectedReview(payload.candidateHash) }, "needs_evidence", "blocked"],
    ["方案通过但待研发", { design: (payload: { requirements: readonly RequirementItem[]; }) => validDesign(payload.requirements, {
      profile: "custom", rationale: "专门处理能力尚需研发，先完成方案评估。",
      capabilities: [{ id: "custom_processor", status: "needs_development", reason: "需要实现专门处理模块" }],
    }) }, "passed", "needs_development"],
  ] as const) {
    await t.test(label, async (subtest) => {
      const { agents } = await fixture(subtest, script);
      const handler = api(agents);
      for (const streaming of [false, true]) {
        const response = await invoke(handler, "POST", "/api/agents/build", input(), streaming);
        assert.equal(response.status, 200);
        const result = streaming ? response.events().at(-1).result : JSON.parse(response.text);
        if (streaming) assert.equal(response.events().at(-1).type, "done");
        assert.equal(result.agent, null);
        assert.equal(result.architecture.status, status);
        assert.equal(result.architecture.delivery, delivery);
        assert.notEqual(result.architecture.buildable, true);
      }
      const inspected = JSON.parse((await invoke(handler, "GET", "/api/agents/weekly")).text);
      assert.equal(inspected.agent, null);
      assert.equal(inspected.architecture.status, status);
      assert.equal(inspected.architecture.delivery, delivery);
    });
  }
});

test("构建期间取消已有会话和新设计，保留已写文件与旧定义且不保存新版本", async (t) => {
  const designStarted = deferred(), runtimeStarted = deferred();
  let slowDesign = false, slowRuntime = false;
  const script: ArchitectureFixtureScript = {
    design: (payload: { requirements: readonly RequirementItem[]; }) => validDesign(payload.requirements, { capabilities: FILE_CAPABILITIES }),
    before: async (record) => {
      if (record.role === "runtime" && slowRuntime) {
        await record.tools.write_workspace_file!.execute("file", { file: "before-cancel.md", content: "取消前已保存" });
        const waiting = new Promise<void>((done) => { record.release = done; });
        runtimeStarted.resolve!(); await waiting;
      }
      if (record.role === "designer" && slowDesign) {
        const waiting = new Promise<void>((done) => { record.release = done; });
        designStarted.resolve!(); await waiting;
      }
    },
  };
  const { agents, records } = await fixture(t, script);
  const initial = await agents.build(input());
  slowRuntime = true;
  const pendingTurn = agents.prompt(turn());
  const rejectedTurn = assert.rejects(pendingTurn, (error) => error instanceof ProviderError && error.diagnostic.reason === "cancelled");
  await runtimeStarted.promise;
  slowDesign = true;
  const controller = new AbortController();
  const pendingBuild = agents.build(input("weekly", "更新需求"), { signal: controller.signal });
  const rejectedBuild = assert.rejects(pendingBuild, (error) => error instanceof ProviderError && error.diagnostic.reason === "cancelled");
  await designStarted.promise;
  assert.deepEqual(await agents.cancel(turn().sessionId), { cancelled: true });
  await rejectedTurn;
  controller.abort();
  await rejectedBuild;
  assert.equal((await agents.file("weekly", "before-cancel.md")).content, "取消前已保存");
  assert.equal((await agents.get("weekly"))!.revision, initial.agent!.revision);
  assert.equal((await agents.getArchitecture("weekly"))!.status, "cancelled");
  assert.equal((await agents.getArchitecture("weekly"))!.delivery, "blocked");
  assert.equal(records.filter((record) => record.aborted && record.disposed).length, 2);
});

test("同时构建同一 Agent ID 只接受一次，第二次不能越过异步检查进入设计", async (t) => {
  const started = deferred(), hold = deferred();
  const { agents, records } = await fixture(t, { before: async (record) => {
    if (record.role === "designer") { record.release = hold.resolve; started.resolve!(); await hold.promise; }
  } });
  const pending = Promise.allSettled([agents.build(input()), agents.build(input())]);
  await started.promise;
  await new Promise(setImmediate);
  hold.resolve!();
  const results = await pending;
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const rejected = results.find((result) => result.status === "rejected");
  assert.match(rejected!.reason.message, /正在创建/);
  assert.deepEqual(records.map((record) => record.role), ["designer", "reviewer"]);
  assert.equal((await agents.get("weekly"))!.revision, 1);
  assert.equal((await agents.getArchitecture("weekly"))!.version, 1);
});

test("并发构建在保存需求前互斥，被拒绝的不同版本不能覆盖已接受需求", async (t) => {
  const saving = deferred(), release = deferred();
  const { agents, options } = await fixture(t);
  t.after(() => release.resolve!());
  const save = agents.library.saveRequirement.bind(agents.library);
  let calls = 0;
  agents.library.saveRequirement = async (...args) => {
    calls++; saving.resolve!(); await release.promise;
    return save(...args);
  };
  const accepted = input("weekly", "已接受目标");
  const pending = agents.build(accepted);
  await saving.promise;
  await assert.rejects(agents.build(input("weekly", "被拒绝目标")), /正在创建/);
  assert.equal(calls, 1);
  release.resolve!();
  await pending;
  const persisted = JSON.parse(await readFile(join(options.dataDir, "agents/weekly/requirements.json"), "utf8"));
  assert.deepEqual(persisted.draft, accepted.draft);
});

test("删除会取消尚在读取架构的构建，不能在删除结束后重新生成定义", async (t) => {
  const reading = deferred(), release = deferred();
  const { agents, records, options } = await fixture(t);
  t.after(() => release.resolve!());
  const get = agents.getArchitecture.bind(agents);
  agents.getArchitecture = async (...args) => {
    const value = await get(...args); reading.resolve!(); await release.promise;
    return value;
  };
  const pending = agents.build(input());
  const cancelled = assert.rejects(pending, (error) => error instanceof ProviderError && error.diagnostic.reason === "cancelled");
  await reading.promise;
  const removing = agents.remove("weekly");
  await new Promise(setImmediate);
  assert.equal(agents.builds.get("weekly")!.controller.signal.aborted, true);
  release.resolve!();
  await Promise.all([cancelled, removing]);
  assert.equal(await agents.get("weekly"), null);
  assert.equal(await agents.architecture.get("weekly"), null);
  assert.equal(records.length, 0);
  assert.deepEqual(await agents.getRequirements(), { requirements: [] });
  await assert.rejects(readFile(join(options.dataDir, "agents/weekly/definition.json")), { code: "ENOENT" });
});

test("需求保存失败或未配置模型时释放构建锁，修正后可重试", async (t) => {
  const { agents } = await fixture(t);
  const save = agents.library.saveRequirement.bind(agents.library);
  agents.library.saveRequirement = async () => { throw new InputError("模拟保存失败"); };
  await assert.rejects(agents.build(input()), /保存失败/);
  assert.equal(agents.builds.size, 0);
  agents.library.saveRequirement = save;
  agents.config.llmConfigured = false;
  await assert.rejects(agents.build(input()), (error) => error instanceof ProviderError && error.diagnostic.reason === "not_configured");
  assert.equal(agents.builds.size, 0);
  agents.config.llmConfigured = true;
  assert.equal((await agents.build(input())).agent!.status, "ready");
  assert.equal(agents.builds.size, 0);
});

test("定义先保存但激活失败或取消时恢复旧定义，保留期间更新的记忆和展示资料", async (t) => {
  for (const stop of ["error", "cancel"]) {
    await t.test(stop, async (subtest) => {
      const { agents, options } = await fixture(subtest);
      const initial = await agents.build(input());
      await agents.setMemory("weekly", "旧记忆");
      const controller = new AbortController();
      const markReady = agents.architecture.markReady.bind(agents.architecture);
      const profile = { name: "更新中的展示名称", description: "应当保留", icon: "📝" };
      agents.architecture.markReady = async (record) => {
        assert.equal((await agents.get("weekly"))!.revision, initial.agent!.revision + 1,
          "进入激活步骤前应先保存被 blocked 架构约束的新定义");
        assert.equal((await agents.getArchitecture("weekly"))!.delivery, "blocked");
        await agents.setMemory("weekly", "激活期间编辑的记忆");
        await agents.setProfile("weekly", profile);
        if (stop === "error") throw new Error("模拟审核记录持久化失败");
        const activated = await markReady(record);
        controller.abort();
        return activated;
      };
      await assert.rejects(agents.build(input("weekly", "新需求"), { signal: controller.signal }), ProviderError);
      const retained = await agents.get("weekly");
      assert.equal(retained!.revision, initial.agent!.revision);
      assert.equal(retained!.instructions, initial.agent!.instructions);
      assert.deepEqual(retained!.draft, initial.agent!.draft);
      assert.deepEqual(retained!.architectureRef, initial.agent!.architectureRef);
      assert.equal(retained!.memory, "激活期间编辑的记忆");
      assert.deepEqual(retained!.profile, profile);
      const architecture = await agents.getArchitecture("weekly");
      assert.equal(architecture!.status, stop === "cancel" ? "cancelled" : "failed");
      assert.equal(architecture!.delivery, "blocked");
      assert.equal((await agents.getActiveRuntime("weekly"))!.architecture.version, initial.architecture!.version);
      assert.equal((await agents.prompt(turn())).status, "complete");
      const restarted = new PrototypeAgents(options); subtest.after(() => restarted.close());
      assert.deepEqual(await restarted.get("weekly"), retained);
      assert.equal((await restarted.prompt(turn())).status, "complete");
    });
  }
});

test("新定义落盘到激活之间重启，架构仍是 blocked 而不会提前声明已交付", async (t) => {
  const { agents, options } = await fixture(t);
  const reachedActivation = deferred(), release = deferred();
  const markReady = agents.architecture.markReady.bind(agents.architecture);
  agents.architecture.markReady = async (record) => {
    reachedActivation.resolve!(); await release.promise;
    return markReady(record);
  };
  const pending = agents.build(input());
  try {
    await reachedActivation.promise;
    const definitions = JSON.parse(await readFile(join(options.dataDir, "agents/weekly/definition.json"), "utf8"));
    const architectures = JSON.parse(await readFile(join(options.dataDir, "agents/weekly/architecture.json"), "utf8"));
    assert.equal(definitions.agent.id, "weekly");
    assert.equal(architectures.records[0].delivery, "blocked");
    const restarted = new PrototypeAgents(options); t.after(() => restarted.close());
    await assert.rejects(restarted.prompt(turn()), /尚未生成可运行定义/);
  } finally { release.resolve!(); }
  assert.equal((await pending).architecture!.delivery, "ready");
});

test("删除定义落盘失败时保留架构记录，旧 prototype 不得重新绕过审核", async (t) => {
  const definition = input();
  const legacy = { ...definition, fingerprint: designHash({ name: definition.name, draft: definition.draft }),
    instructions: "旧版未评估指令", mode: "prototype", status: "ready", revision: 1,
    createdAt: "2026-10-03T00:00:00.000Z", updatedAt: "2026-10-03T00:00:00.000Z" };
  const { agents, options } = await fixture(t, { review: (payload: { candidateHash: string; }) => rejectedReview(payload.candidateHash) }, async (dataDir: string) => {
    await writeFile(join(dataDir, "agents.json"), JSON.stringify({ version: 1, agents: [legacy] }));
  });
  await agents.build(definition);
  const architectureBefore = await agents.getArchitecture("weekly");
  await assert.rejects(agents.prompt(turn()), /尚未生成可运行定义/);
  const commit = agents.commit.bind(agents);
  agents.commit = async () => { throw new InputError("模拟定义文件无法保存"); };
  await assert.rejects(agents.remove("weekly"), /无法保存/);
  agents.commit = commit;
  assert.equal((await agents.get("weekly"))!.mode, "prototype");
  assert.deepEqual(await agents.getArchitecture("weekly"), architectureBefore);
  await assert.rejects(agents.prompt(turn()), /尚未生成可运行定义/);
  const restarted = new PrototypeAgents(options); t.after(() => restarted.close());
  assert.deepEqual(await restarted.getArchitecture("weekly"), architectureBefore);
  await assert.rejects(restarted.prompt(turn()), /尚未生成可运行定义/);
});

test("正在等待审核快照的任务不能在 Agent 删除完成后用旧定义启动", async (t) => {
  const { agents, records } = await fixture(t);
  await agents.build(input());
  const reading = deferred(), release = deferred();
  const getVersion = agents.architecture.getVersion.bind(agents.architecture);
  agents.architecture.getVersion = async (id, version) => {
    const snapshot = await getVersion(id, version);
    reading.resolve!(); await release.promise;
    return snapshot;
  };
  const pending = agents.prompt(turn());
  const rejected = assert.rejects(pending, InputError);
  await reading.promise;
  await agents.remove("weekly");
  release.resolve!();
  await rejected;
  assert.equal(await agents.get("weekly"), null);
  assert.equal(records.filter((record) => record.role === "runtime").length, 0);
  assert.equal(agents.sessions.size, 0);
});
