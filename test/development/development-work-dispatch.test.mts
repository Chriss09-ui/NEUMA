import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { ValueSchema } from "../../src/contracts/application.mjs";
import { ASSISTANT_CHECK_SCHEMA, BROWSER_CHECKS_SCHEMA, historicalBrowserFields } from "../../src/applications/browser-check-contract.mjs";
import type { DevelopmentCase, FixtureNode } from "../../src/contracts/development.mjs";
import type { NeumaTool, SessionFactory, SessionMessage } from "../../src/runtime/execution-port.mjs";
import { DevelopmentController } from "../../src/development/development.mjs";
import { DevelopmentExecutor } from "../../src/development/development-executor.mjs";
import { designHash } from "../../src/architecture/architecture-contract.mjs";
import { developmentArchitecture, developmentReview, developmentWork, developmentJevResponse, developmentIssue } from "../helpers/development.mjs";
import { noteDevelopmentRejection } from "../../src/development/development-policy.mjs";
import { validDesign, passingReview } from "../helpers/architecture.mjs";
import { fixtureTools, toolText, listeningAddress } from "../helpers/m7-test-boundaries.mjs";
import { fixtureChatRequest, type FixtureChatRequest } from "../helpers/http-model.mjs";
import { createExecutionSession } from "../../src/runtime/execution-runtime.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import { openExecutionHistory } from "../../src/runtime/execution-history.mjs";
import { createDevelopmentTaskCheckpoint, repairHash, runDevelopmentTaskSchedule } from "../../src/runtime/repair-scheduler.mjs";
import { runDevelopmentParts, type DevelopmentPart } from "../../src/development/development-dispatch.mjs";
import { outlineSchema, planningCaseDispatch, validatePlanningOutline } from "../../src/development/development-planning-dispatch.mjs";
import { PLAN_V3_SCHEMA } from "../../src/development/development-contract.mjs";
import { submissionIssues } from "../../src/development/development-diagnostics.mjs";
import { planningCaseAllowances } from "../../src/development/development-planning-capacity.mjs";
import { planningAdmissionFacts } from "../../src/development/development-fixtures.mjs";
import { developmentSessionBinding } from "../../src/development/development-sessions.mjs";
import type { TaskProgress, PassedDevelopmentArchitecture, DevelopmentContext } from "../../src/development/development-controller-types.mjs";

function fixtureCases(id: string, payload: Record<string, unknown>): { cases: DevelopmentCase[]; activationCases: DevelopmentCase[] } {
  const assignment = objectFields(payload.caseAssignments), prefix = `g${id.slice("cases_".length)}_`;
  const cases = (assignment.rows as { taskId: string; acceptanceId: string }[]).map((row, index): DevelopmentCase => {
    const n = assignment.activation ? 99 : Number(row.acceptanceId.slice("acceptance_".length)) + 1;
    return { id: `${prefix}${index}`, ...(row.taskId ? { taskId: row.taskId } : {}), acceptanceId: row.acceptanceId, kind: "action", actionId: "echo",
      mocks: [], input: JSON.stringify({ n }), assertions: [{ path: "n", expectedJson: String(n) }] };
  });
  return assignment.activation ? { cases: [], activationCases: cases } : { cases, activationCases: [] };
}

async function fixture(t: test.TestContext, interrupt = false, activation = false, objection = false, rejectOutline = false,
  legacy?: { url: string; part: string; current?: boolean }, inputConflict = false,
  checkCasePart?: (part: ReturnType<typeof fixtureCases>, submit: Pick<NeumaTool, "execute">, id: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "neuma-development-dispatch-")), executor = new DevelopmentExecutor();
  const availability = await executor.probe();
  if (!availability.available) { await rm(root, { recursive: true, force: true }); t.skip(availability.reason); return; }
  const requirements = Array.from({ length: 30 }, (_, index) => ({ id: `requirement_${index}`, text: `第${index + 1}项：输出实际整数值，不存储业务状态` }));
  const design: PassedDevelopmentArchitecture["design"] = validDesign(requirements, { schemaVersion: 2, profile: "custom", connections: [],
    interaction: { defaultEntry: "conversation", page: false, operations: true, inputs: "整数对象", results: "原整数", persistentData: "不保存" },
    acceptance: Array.from({ length: 12 }, (_, index) => ({ id: `acceptance_${index}`, kind: "success" as const,
      requirementIds: requirements.slice(index < 6 ? 0 : 15, index < 6 ? 15 : 30).map(row => row.id), input: String(index + 1), expected: `返回整数${index + 1}` })) });
  if (activation) {
    Object.assign(design, { schemaVersion: 3, execution: { language: "javascript", hosting: "builtin", reason: "独立整数动作" } });
    design.acceptance = design.acceptance.map(row => ({ ...row, verification: { stage: "development", owner: "generated-code", adapterId: "action" } }));
    design.acceptance.push({ id: "activation_check", kind: "success", requirementIds: requirements.map(row => row.id), input: "99", expected: "启用前真实验证整数返回值",
      verification: { stage: "activation", owner: "platform", adapterId: "host-business" } });
  }
  if (inputConflict) Object.assign(design.acceptance[0]!, { input: '{"n":"bad"}', expected: "返回明确的非整数错误",
    verification: { stage: "development", owner: "generated-code", adapterId: "action" } });
  const candidateHash = designHash(design), architecture = developmentArchitecture({ requirements, design, candidateHash, contractVersion: activation ? 3 : 2, review: passingReview(candidateHash) });
  const shape: ValueSchema = { type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false };
  const outline = { plan: { schemaVersion: (activation ? 3 : 2) as 2 | 3, summary: "分成两个有依赖的可运行增量", runtime: "node-action" as const, entrypoint: "main.mjs",
    application: { protocolVersion: 2 as const, runtime: "node-action" as const, entrypoint: "main.mjs", page: null, stateVersion: 1, evidenceIds: [],
      actions: [{ id: "echo", title: "返回整数", inputSchema: shape, outputSchema: shape, connectionIds: [] }] },
    tasks: [0, 1].map(index => ({ id: `task_${index}`, title: `整数增量${index}`, description: "用冻结的不同输入验证公开动作",
      requirementIds: requirements.slice(index * 15, index * 15 + 15).map(row => row.id), acceptanceIds: design.acceptance.slice(index * 6, index * 6 + 6).map(row => row.id),
      dependsOn: index ? ["task_0"] : [], files: ["main.mjs"] })) },
    actionOwners: [{ actionId: "echo", taskId: "task_0", acceptanceId: "acceptance_0" }],
    activationScopes: activation ? [{ acceptanceId: "activation_check", executionScope: "shared" as const }] : [] };
  const calls: { id: string; mode?: string; subjectHash?: string; reviewRound?: unknown; scope?: { kind: string; ids: string[] } }[] = [], failures: string[] = [];
  const caseAllowances: { capacity: number; expandedBytes: number; materialBytes: number }[] = [];
  let interrupted = false, active = 0, maxActive = 0, legacyEnabled = Boolean(legacy);
  const factory: SessionFactory = async options => {
    const tools = fixtureTools(options.customTools);
    const scoped = Boolean(tools.submit_development_plan_part || tools.submit_development_review_part);
    if (legacyEnabled && objectFields(objectFields(options.sessionStorage?.binding).scope).partId === legacy!.part) {
      // Reproduce the old adapter boundary: malformed container text reaches SDK validation unchanged.
      const native = await createExecutionSession({ ...options, config: { ...options.config, chatUrl: legacy!.url, model: "local-model", apiKey: "local-only" },
        customTools: legacy?.current ? options.customTools ?? [] : (options.customTools ?? []).map(tool => ({ ...tool, prepareArguments: (value: unknown) => value })) });
      native.setAutoRetryEnabled(false); return native;
    }
    const binding = objectFields(options.sessionStorage?.binding), session = { messages: [] as SessionMessage[],
      ...(scoped ? { sessionFile: options.sessionStorage!.file ?? join(options.sessionStorage!.directory, `${String(binding.bindingHash).slice(0, 20)}.jsonl`) } : {}),
      setAutoCompactionEnabled() {}, async abort() {}, dispose() {}, async prompt(message: string) {
        const payload = objectFields(JSON.parse(message)), assignment = objectFields(payload.workAssignment), id = String(assignment.id ?? "developer");
        if (legacy?.current) assert.deepEqual(payload.executionConfig, { schemaVersion: activation ? 3 : 2,
          runtime: "node-action", protocolVersion: 2, language: "javascript", hosting: "builtin" }, "用例、开发和评审使用同一已批准配置");
        calls.push({ id, ...(typeof payload.mode === "string" ? { mode: payload.mode, subjectHash: String(payload.subjectHash) } : {}),
          ...(payload.reviewRound ? { reviewRound: payload.reviewRound } : {}), ...(payload.reviewScope ? { scope: payload.reviewScope as { kind: string; ids: string[] } } : {}) });
        active++; maxActive = Math.max(maxActive, active);
        try {
          await new Promise<void>(resolve => setImmediate(resolve));
          if (scoped) {
            const page = JSON.parse(toolText(await tools.read_development_context!.execute("guide", { section: "roleGuide", limit: 10000 })));
            const guide = JSON.parse(page.text) as string;
            const terminal = tools.submit_development_plan_part ? "submit_development_plan_part" : "submit_development_review_part";
            assert.ok(guide.includes(terminal));
            assert.doesNotMatch(guide, /\bsubmit_development_plan\b|\bsubmit_development_review\b|save_plan_cases|save_plan_json/);
            for (const text of [guide, options.systemPrompt!]) {
              if (id.startsWith("cases_")) assert.doesNotMatch(text, /actionOwners|planningFiles|submit_development_blocker|planningBlockerContract|resolve_service_/);
              if (id === "outline") assert.doesNotMatch(text, /planningFiles|resolve_service_dependencies|resolve_service_image/);
              if (payload.mode === "plan") assert.doesNotMatch(text, /probe_action/);
            }
          }
          if (tools.submit_development_plan_part) {
            const testCapabilities = objectFields(payload.testCapabilities);
            assert.ok(Array.isArray(testCapabilities.mockableTools) && testCapabilities.mockableTools.includes("web.fetch"));
            assert.match(String(testCapabilities.guide), /待开发代码/);
            const page = JSON.parse(toolText(await tools.read_development_context!.execute("capabilities", { section: "testCapabilities", limit: 10000 })));
            assert.deepEqual(JSON.parse(page.text), testCapabilities, "骨架和用例节点读取同一份真实工具说明");
            if (id.startsWith("cases_")) {
              assert.match(String(assignment.instruction), /两数组都提交/);
              assert.doesNotMatch(options.systemPrompt!, /仅返回activationCases|仅返回cases/);
              const { capacity, expandedBytes, materialBytes } = objectFields(payload.caseAssignments);
              caseAllowances.push({ capacity: Number(capacity), expandedBytes: Number(expandedBytes), materialBytes: Number(materialBytes) });
              const schema = objectFields(tools.submit_development_plan_part.parameters);
              const fields = objectFields(schema.properties), activation = objectFields(payload.caseAssignments).activation;
              assert.equal(objectFields(fields[activation ? "activationCases" : "cases"]).maxItems, capacity);
              assert.equal(objectFields(fields[activation ? "cases" : "activationCases"]).maxItems, 0);
              const capability = objectFields(objectFields(objectFields(objectFields(objectFields(objectFields(schema.properties).cases).items).properties).mocks).items).properties;
              assert.match(String(objectFields(objectFields(capability).capability).description), /web\.fetch/);
            }
            if (id === "outline") {
              const submitted = structuredClone(outline);
              if (inputConflict && calls.filter(row => row.id === "outline").length > 1) {
                submitted.plan.application.actions[0]!.inputSchema.properties!.n = {};
                submitted.plan.application.actions[0]!.outputSchema = { type: "object", properties: { n: { type: "integer" }, error: { type: "string" } }, required: [], additionalProperties: false };
              }
              if (rejectOutline && !interrupted) { interrupted = true; submitted.actionOwners.push({ ...submitted.actionOwners[0]! }); }
              await tools.submit_development_plan_part.execute("outline", submitted);
            }
            else {
              if (inputConflict) assert.equal(calls.filter(row => row.id === "outline").length, 2, "确定的输入冲突须在分派用例前交回规划者");
              if (interrupt && !interrupted && id === "cases_1") { interrupted = true; throw new Error("controlled planning interruption"); }
              const part = fixtureCases(id, payload);
              await checkCasePart?.(part, tools.submit_development_plan_part, id);
              if (inputConflict) for (const row of part.cases) if (row.acceptanceId === "acceptance_0") {
                row.input = '{"n":"bad"}'; row.assertions = [{ path: "/error", expectedJson: '"invalid_integer"' }];
              }
              await tools.submit_development_plan_part.execute("cases", part);
            }
          } else if (tools.submit_development_review_part) {
            const scope = payload.reviewScope as { kind: string; ids: string[] };
            if (scope.kind === "files") for (const path of scope.ids) await tools.read_code_file!.execute("read", { path });
            if (objection && scope.kind === "files") {
              const probe = async (actionId: string, input: unknown) => JSON.parse(toolText(await tools.probe_action!.execute("probe", { actionId, input })));
              assert.equal((await probe("undeclared", {})).reason, "undeclared_action");
              assert.equal((await probe("echo", { n: "界".repeat(5500) })).reason, "input_byte_limit");
              for (const n of [19, 20, 21]) {
                const observed = await probe("echo", { n });
                assert.equal(observed.formalAcceptance, false); assert.equal(observed.ok, true);
                assert.deepEqual(JSON.parse(observed.outputExcerpt), { n });
              }
              assert.equal((await probe("echo", { n: 22 })).reason, "probe_limit");
            }
            await tools.submit_development_review_part.execute("review", developmentReview(String(payload.subjectHash), objection ? {
              verdict: "revise", issues: [{ id: "style", kind: "code", blocking: true, description: "建议按评审个人偏好换一种代码写法",
                remedy: "改成另一套命名", taskIds: ["task_0"], files: ["main.mjs"] }] } : {}));
          } else if (tools.submit_development_work) {
            const task = payload.task as TaskProgress;
            await tools.write!.execute("write", { path: "main.mjs", content: inputConflict
              ? "export const actions={async echo(input){return Number.isInteger(input.n)?{n:input.n}:{error:'invalid_integer'};}};"
              : "export const actions={async echo(input){return {n:input.n};}};" });
            await tools.submit_development_work.execute("work", developmentWork(task));
          } else throw new Error("Unexpected unpartitioned model call");
          session.messages.push({ role: "assistant", stopReason: "stop", content: "controlled role; real controller validation and isolated execution" });
        } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); throw error; }
        finally { active--; }
      } };
    return session;
  };
  const options = { config: { llmConfigured: true }, cwd: root, dataDir: join(root, "data"), executor, sessionFactory: factory, getArchitecture: async () => architecture };
  const controllers = [new DevelopmentController(options)];
  t.after(async () => {
    for (const controller of controllers) { await controller.close(); await controller.store.ready; }
    const unseal = async (path: string) => { await chmod(path, 0o700); for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await unseal(join(path, entry.name)); };
    await unseal(root); await rm(root, { recursive: true, force: true });
  });
  return { controller: controllers[0]!, restart() { const controller = new DevelopmentController(options); controllers.push(controller); return controller; },
    architecture, outline, calls, failures, caseAllowances, useCurrentAdapter() { legacyEnabled = false; }, maxActive: () => maxActive };
}

test("按必需用例分配各组上限，总额紧张时先保留每组必需覆盖", () => {
  const capacities = (minimums: number[]) => planningCaseAllowances(minimums).map(group => group.capacity);
  assert.deepEqual(capacities([1, 2, 3, 4, 5, 6, 8, 12]), [3, 4, 6, 8, 10, 12, 12, 12]);
  const full = Array<number>(49).fill(4);
  assert.deepEqual(capacities([...full, 4]), [...full, 4]);
  assert.deepEqual(capacities([...full, 2]), [5, 5, ...full.slice(2), 2]);
  assert.throws(() => planningCaseAllowances([...full, 5]), /200/);
  const legacy = planningCaseAllowances([1], true)[0]!;
  assert.equal(legacy.capacity, 12);
  assert.equal(legacy.expandedBytes, Math.floor(16 * 1024 * 1024 * 12 / 200));
  assert.equal(legacy.materialBytes, Math.floor(8 * 1024 * 1024 * 12 / 200));
});

test("v3 只用首轮分配后的余额轮流补给混合组，不能挤占其他组或突破总额", () => {
  const allocate = (minimums: number[]) => planningCaseAllowances(minimums, false, [true, true]).map(group => group.capacity);
  assert.deepEqual(allocate([2, 3, 1, 4]), [6, 9, 3, 8]);
  const tight = [2, 3, ...Array<number>(16).fill(6)];
  assert.deepEqual(allocate(tight), planningCaseAllowances(tight).map(group => group.capacity));
  const scarce = allocate([2, 3, ...Array<number>(15).fill(6), 4]);
  assert.deepEqual(scarce, [5, 7, ...Array<number>(15).fill(12), 8]);
  assert.equal(scarce.reduce((sum, value) => sum + value), 200);
});

test("同任务正常动作与边界才扩容，跨任务、页面检查和激活组维持原上限，旧派单沿用旧额度", async t => {
  const f = await fixture(t, false, true); if (!f) return;
  const { architecture, outline } = f, rows = architecture.design.acceptance;
  rows[1]!.kind = "boundary";
  rows[4]!.kind = "missing_input"; rows[5]!.kind = "tool_failure";
  rows[8]!.verification!.adapterId = "page-resources";
  for (const row of rows.slice(9, 12)) row.kind = "boundary";
  const current = planningCaseDispatch(outline, { architecture });
  assert.equal(current.key, `planning_cases_v3_${current.outlineHash}`);
  assert.deepEqual(current.groups.map(group => group.capacity), [12, 8, 8, 3]);
  for (const [prefix, expected] of [["planning_cases_v2_", [8, 8, 8, 3]], ["planning_cases_", [12, 12, 12, 12]]] as const) {
    const key = prefix + current.outlineHash;
    const resumed = planningCaseDispatch(outline, { architecture, dispatchedWork: [key] });
    assert.equal(resumed.key, key);
    assert.deepEqual(resumed.groups.map(group => group.capacity), expected);
  }
});

async function expectCaseRejection(submit: Pick<NeumaTool, "execute">, part: ReturnType<typeof fixtureCases>, reason: string, path: string) {
  await assert.rejects(submit.execute(randomUUID(), part), (error: Error) => {
    assert.ok(error.message.includes(path) && error.message.includes(reason), `缺少 ${path} / ${reason}`);
    assert.ok(error.message.length < 240 && !error.message.includes("PRIVATE_SAMPLE"));
    return true;
  });
}

test("用例提交定位错误归属、动作漏测和无法封存的单例文件", async t => {
  const f = await fixture(t, false, false, false, false, undefined, false, async (part, submit, id) => {
    if (id !== "cases_0") return;
    const sample = part.cases[0]!;
    const withFirst = (row: DevelopmentCase) => ({ ...part, cases: [row, ...part.cases.slice(1)] });
    await expectCaseRejection(submit, withFirst({ ...sample, acceptanceId: "PRIVATE_SAMPLE" }), "group_case_assignment", "plan.cases[0].acceptanceId");
    await expectCaseRejection(submit, withFirst({ ...sample, kind: "input-rejection" }), "group_case_coverage", "caseAssignments.rows[0].actionIds[0]");
    const mocks = Array.from({ length: 40 }, () => ({ capability: "files.read", argsJson: '{"file":"notes.txt"}', resultJson: JSON.stringify("x".repeat(55_000)) }));
    await expectCaseRejection(submit, withFirst({ ...sample, mocks }), "group_material_limit", "plan.cases[0]");
  });
  if (!f) return;
  const result = await f.controller.run(f.architecture);
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.retryPolicy!.content.plan!.count, 3);
});

test("同一批已收组与新提交共享材料、夹具展开和文本工作量三项额度", async t => {
  // The first receipt uses 9 MB of text work and six expanded bytes (the integer 900000).
  let text: FixtureNode = { op: "text", value: "x".repeat(90), count: 10000 };
  for (let i = 0; i < 9; i++) text = { op: "concat", items: [text] };
  const measurement = { fixture: { op: "measure", kind: "utf8-bytes", value: text } } as const;
  const f = await fixture(t, false, false, false, false, undefined, false, async (part, submit, id) => {
    const first = { ...part.cases[0]!, input: '{"n":900000}', assertions: [{ path: "n", expectedJson: measurement }] };
    if (id === "cases_0") { part.cases[0] = first; return; }
    if (id !== "cases_1") return;
    await expectCaseRejection(submit, { ...part, cases: [first, ...part.cases.slice(1)] }, "group_fixture_limit", "caseAssignments.expandedBytes");

    // Four 1 MiB fixture values per case, four cases. This submission fits alone.
    const mib = 1024 * 1024;
    const file = "f".repeat(mib - 128 * 8191 - Buffer.byteLength('{"file":"","text":""}'));
    const read = { capability: "files.read", argsJson: JSON.stringify({ file }),
      resultJson: { fixture: { op: "object", fields: { file: { op: "value", value: file }, text: { op: "text", value: "x".repeat(128), count: 8191 } } } } } as const;
    const expanded = part.cases.map(row => ({ ...row, mocks: [read, read, read, read] }));
    await expectCaseRejection(submit, { ...part, cases: expanded }, "group_fixture_limit", "caseAssignments.expandedBytes");

    // Leave less than a single accepted case free in the 8 MiB pool. Each new file fits in 2 MiB.
    const raw = [...part.cases, { ...part.cases[0]!, id: "g1_extra" }].map(row => ({ ...row, mocks: Array.from({ length: 40 },
      () => ({ capability: "files.read", argsJson: '{"file":"notes.txt"}', resultJson: '""' })) }));
    const batch = { ...part, cases: raw };
    const perMock = Math.floor((8 * mib - Buffer.byteLength(JSON.stringify(batch))) / (raw.length * 40));
    for (const row of raw) for (const mock of row.mocks) mock.resultJson = JSON.stringify("x".repeat(perMock));
    assert.ok(Buffer.byteLength(JSON.stringify(batch)) <= 8 * mib);
    await expectCaseRejection(submit, batch, "group_material_limit", "caseAssignments.materialBytes");
  });
  if (!f) return;
  const result = await f.controller.run(f.architecture);
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.retryPolicy!.content.plan!.count, 3);
});

async function rejectedNativeFixture(t: test.TestContext, { part = "outline", invalidContent = false } = {}) {
  let f: Awaited<ReturnType<typeof fixture>>, serverError: unknown;
  const requests: FixtureChatRequest[] = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = fixtureChatRequest(Buffer.concat(chunks).toString("utf8")); requests.push(body);
      assert.ok(f); assert.ok(requests.length <= 4, "旧停点只运行首次错误和三次实际纠正");
      let args: unknown;
      if (part === "outline") {
        const outline = structuredClone(f.outline);
        if (invalidContent) outline.plan.tasks[0]!.requirementIds.shift();
        args = { ...outline, plan: JSON.stringify(outline.plan) + "}" };
      } else {
        const payload = body.messages.map(message => {
          const text = typeof message.content === "string" ? message.content : Array.isArray(message.content)
            ? message.content.filter(block => objectFields(block).type === "text").map(block => objectFields(block).text).join("\n") : "";
          try { return objectFields(JSON.parse(text)); } catch { return {}; }
        }).find(row => row.caseAssignments);
        assert.ok(payload);
        const cases = fixtureCases(part, payload);
        args = { ...cases, cases: JSON.stringify(cases.cases) + "]" };
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ id: "historical-input", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0,
        id: `call_${requests.length}`, type: "function", function: { name: "submit_development_plan_part", arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
    } catch (error) { serverError = error; response.writeHead(500); response.end(); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  f = await fixture(t, false, false, false, false, { url: `http://127.0.0.1:${listeningAddress(server).port}/v1/chat/completions`, part });
  if (!f) return;
  const stopped = await f.controller.run(f.architecture);
  assert.equal(serverError, undefined); assert.equal(stopped.diagnostic?.reason, "repeated_tool_error", stopped.summary);
  assert.equal(requests.length, 4);
  f.useCurrentAdapter();
  return { ...f, stopped, requests };
}

test("NEUMA 运行时接收省略或旧稿错填的固定运行字段，程序带入架构配置后完成分组研发", async t => {
  for (const mode of ["omitted", "legacy-values"]) await t.test(mode, async t => {
    let f: Awaited<ReturnType<typeof fixture>>, serverError: unknown, requests = 0;
    const server = createServer(async (request, response) => {
      try {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const body = fixtureChatRequest(Buffer.concat(chunks).toString("utf8")); requests++;
        assert.ok(f); assert.equal(requests, 1, "固定字段由程序填写，无需模型重交");
        const tool = body.tools!.find(row => row.function.name === "submit_development_plan_part")!.function;
        const schema = objectFields(objectFields(objectFields(tool).parameters).properties).plan;
        assert.deepEqual(objectFields(objectFields(objectFields(schema).properties).runtime).enum, ["node-action"]);
        assert.ok(!(objectFields(schema).required as string[]).includes("runtime"));
        const value = structuredClone(f.outline), plan = objectFields(value.plan), application = objectFields(plan.application);
        if (mode === "omitted") {
          delete plan.schemaVersion; delete plan.runtime; delete application.runtime; delete application.protocolVersion;
        } else {
          plan.schemaVersion = 3; plan.runtime = "managed-service"; application.runtime = "managed-service"; application.protocolVersion = 3;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`data: ${JSON.stringify({ id: "fixed-execution", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0,
          id: "outline_from_model", type: "function", function: { name: "submit_development_plan_part", arguments: JSON.stringify(value) } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
      } catch (error) { serverError = error; response.writeHead(500); response.end(); }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    f = await fixture(t, false, false, false, false, { url: `http://127.0.0.1:${listeningAddress(server).port}/v1/chat/completions`, part: "outline", current: true });
    if (!f) return;
    const result = await f.controller.run(f.architecture);
    assert.equal(serverError, undefined); assert.equal(result.status, "completed", result.summary);
    assert.equal(result.plan!.runtime, "node-action"); assert.equal(result.plan!.application!.protocolVersion, 2);
    assert.deepEqual(result.retryPolicy!.content, {}); assert.equal(requests, 1);
  });
});

test("NEUMA 运行时同轮交稿与问题报告保留草稿并按报告结束，不受工具顺序影响", async t => {
  for (const mode of ["plan-first", "blocker-first", "invalid-then-corrected", "invalid-exhausted", "plan-and-read"]) await t.test(mode, async t => {
    let f: Awaited<ReturnType<typeof fixture>>, serverError: unknown, requests = 0;
    const server = createServer(async (request, response) => {
      try {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const body = fixtureChatRequest(Buffer.concat(chunks).toString("utf8")); requests++;
        assert.ok(f); assert.ok(requests <= 4, "仅初次报错及三次实际纠正");
        const tool = body.tools!.find(row => row.function.name === "submit_development_blocker")!.function;
        const subjectHash = objectFields(objectFields(objectFields(objectFields(tool).parameters).properties).subjectHash).enum as string[];
        const invalid = mode === "invalid-exhausted" || mode === "invalid-then-corrected" && requests === 1;
        const blocker = { name: "submit_development_blocker", args: { subjectHash: subjectHash[0], summary: "当前验收方式需要上游核实",
          issues: [{ id: "boundary", kind: "architecture", description: "测试手段与验收责任尚未对齐", remedy: "保留义务并由上游核对实际触发方式",
            references: [{ source: "design", path: "/instructions", quote: invalid ? "不属于原文的引用" : f.architecture.design.instructions }] }] } };
        const plan = { name: "submit_development_plan_part", args: f.outline };
        const tools = mode === "plan-and-read" ? [plan, { name: "read_development_context", args: { section: "requirements" } }]
          : mode === "blocker-first" ? [blocker, plan] : [plan, blocker];
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`data: ${JSON.stringify({ id: "paired-result", choices: [{ index: 0, delta: { role: "assistant", tool_calls: tools.map((call, index) => ({
          index, id: `paired_${requests}_${index}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) },
        })) }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
      } catch (error) { serverError = error; response.writeHead(500); response.end(); }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    f = await fixture(t, false, false, false, false, { url: `http://127.0.0.1:${listeningAddress(server).port}/v1/chat/completions`, part: "outline" });
    if (!f) return;
    const result = await f.controller.run(f.architecture);
    if (serverError) throw serverError;
    const expectedRequests = mode === "invalid-exhausted" ? 4 : mode === "invalid-then-corrected" ? 2 : 1;
    assert.equal(requests, expectedRequests);
    assert.equal(result.status, mode === "plan-and-read" ? "completed" : mode === "invalid-exhausted" ? "failed" : "blocked", result.summary);
    const work = result.workDispatches!.planning_outline!, group = work.dispatch.groups[0]!;
    const reference = Object.values(result.sessions!).find(row => row.file === group.sessionFile)!;
    assert.equal(group.calls, expectedRequests); assert.equal(reference.turns, expectedRequests);
    const sessionDirectory = await f.controller.storage.directory(result.agentId, `development/sessions/${result.id}/${reference.bindingHash}`);
    const nativeEntries = (await readFile(join(sessionDirectory, reference.file!), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    if (mode !== "invalid-exhausted") assert.equal(nativeEntries.filter(row => row.type === "message" && row.message.role === "assistant" && row.message.stopReason === "error").length, 0,
      "有效交接应正常结束，不靠拦下一次请求制造失败回复收尾");
    if (mode !== "plan-and-read") {
      assert.equal(group.result, null); assert.equal(reference.pendingResult, undefined); assert.equal(result.plan, null);
      const draft = objectFields(objectFields(reference).planningDraftSubmission);
      assert.equal(draft.trust, "unvalidated"); assert.deepEqual(draft.value, f.outline);
      assert.deepEqual(result.retryPolicy!.content, {});
      assert.equal(result.diagnostic!.reason, mode === "invalid-exhausted" ? "repeated_tool_error" : "planning_blocked");
      if (mode === "invalid-exhausted") assert.equal(reference.formatRecovery!.episodes[0]!.corrections.length, 3);
      else {
        assert.equal(objectFields(result.feedback!.report).type, "planning-blocker");
        assert.equal(repairHash(await f.restart().run(f.architecture, { resume: true })), repairHash(result));
        assert.equal(requests, expectedRequests, "原报告已存，重启不能再次付费生成");
      }
    }
  });
});

test("复杂研发拆为骨架、独立用例组及完整覆盖的评审组，仍经过实际代码验收", async t => {
  const f = await fixture(t); if (!f) return;
  const result = await f.controller.run(f.architecture);
  assert.equal(result.status, "completed", JSON.stringify({ summary: result.summary, failures: f.failures }));
  assert.equal(result.plan!.cases.length, 12); assert.ok(result.reports.every(report => report.status === "passed"));
  assert.equal(f.calls.filter(call => call.id === "outline").length, 1);
  assert.equal(f.calls.filter(call => call.id.startsWith("cases_")).length, 3);
  assert.equal(f.maxActive(), 1);
  const planCases = f.calls.filter(call => call.mode === "plan" && call.scope?.kind === "cases").flatMap(call => call.scope!.ids);
  assert.deepEqual(planCases.sort(), result.plan!.cases.map(test => test.id).sort());
  assert.ok(f.calls.filter(call => call.scope?.kind === "cases").every(call => call.scope!.ids.length <= 6));
});

test("明确的业务输入样本被入口挡住时先退回规划，恢复保留已收用例与内容计数", async t => {
  const f = await fixture(t, true, false, false, false, undefined, true); if (!f) return;
  const rejected = await f.controller.run(f.architecture);
  assert.equal(rejected.retryPolicy!.content.plan!.count, 1, JSON.stringify(f.failures));
  assert.ok(rejected.submissionAttempts!.some(row => row.issues.some(issue => issue.reason === "planning_input_conflict")));
  assert.equal(f.calls.filter(row => row.id.startsWith("cases_")).length, 0);
  const stopped = await f.restart().run(f.architecture, { resume: true });
  assert.equal(f.calls.filter(row => row.id === "outline").length, 2, JSON.stringify(f.failures));
  assert.equal(stopped.retryPolicy!.content.plan!.count, 1);
  const accepted = Object.values(stopped.workDispatches!).flatMap(row => row.dispatch.groups).filter(row => row.result && row.issueIds.some(id => id.startsWith("cases_")));
  assert.ok(accepted.length);
  const result = await f.restart().run(f.architecture, { resume: true });
  assert.equal(result.status, "completed", JSON.stringify({ summary: result.summary, failures: f.failures }));
  assert.equal(result.retryPolicy!.content.plan!.count, 1);
  assert.equal(f.calls.filter(row => row.id === "outline").length, 2);
  for (const group of accepted) assert.ok(Object.values(result.workDispatches!).some(row => row.dispatch.groups.some(current =>
    current.sessionFile === group.sessionFile && repairHash(current.result) === repairHash(group.result) && current.calls === group.calls)));
  assert.equal(result.reports.at(-1)!.status, "passed");
  assert.ok(result.plan!.cases.some(row => row.input === '{"n":"bad"}' && row.kind === "action"));
  assert.equal(result.plan!.cases.find(row => row.acceptanceId === "acceptance_0")!.assertions[0]!.path, "error");
});

test("骨架修订允许同步说明及标题，仍阻止权限、验收分配和运行配置越界", async t => {
  const f = await fixture(t); if (!f) return;
  await f.controller.store.ready;
  const original = structuredClone(f.outline), revised = structuredClone(original);
  revised.plan.summary = "接口修订：原始输入由业务代码校验";
  revised.plan.application.actions[0]!.title = "整数检查与返回";
  revised.plan.application.actions[0]!.inputSchema.properties!.n = {};
  for (const task of revised.plan.tasks) { task.title += "（接口同步）"; task.description = "使用当前原始数据输入契约，业务含义和验收归属保持。"; }
  assert.deepEqual(validatePlanningOutline(revised, f.architecture, original), revised);
  assert.deepEqual(f.outline, original);
  const change = (mutate: (draft: typeof revised) => void) => {
    const draft = structuredClone(revised); mutate(draft);
    assert.throws(() => validatePlanningOutline(draft, f.architecture, original), /planning_scope_changed/);
  };
  change(draft => draft.plan.tasks[0]!.files.push("extra.mjs"));
  change(draft => { draft.plan.tasks[1]!.dependsOn = []; });
  change(draft => { draft.actionOwners[0]!.acceptanceId = "acceptance_1"; });
  change(draft => { draft.plan.application.stateVersion = 2; });
});

test("用例组的输入错误用冻结接口定位具体用例，不再误报整个应用配置", async t => {
  const f = await fixture(t); if (!f) return;
  f.outline.plan.application.actions[0]!.inputSchema.properties!.n = { type: "integer", minimum: 100 };
  const result = await f.controller.run(f.architecture);
  const failures = result.submissionAttempts!.filter(row => row.status === "rejected");
  assert.ok(failures.length);
  assert.ok(failures.every(row => row.issues.length && row.issues.every(issue =>
    /^plan\.cases\[\d+\]\.input$/.test(issue.path) && issue.reason === "action_input_invalid")), JSON.stringify(failures));
});

test("规划各组复审收到上轮阻断，只归并跨组同责任同路径的重复意见", async t => {
  const f = await fixture(t); if (!f) return;
  const original = f.controller.sessionFactory;
  const rounds = new Map<number, Set<string>>(), judged: number[] = [];
  f.controller.config.jevApiKey = "local-jev-fixture";
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { state } = JSON.parse(String(init.body));
    judged.push(state.reviewRound.round);
    return Response.json(developmentJevResponse(4, 0));
  });
  let patches = 0;
  f.controller.sessionFactory = async options => {
    const tools = fixtureTools(options.customTools);
    if (tools.submit_repair_patch) return {
      sessionFile: join(options.sessionStorage!.directory, randomUUID() + ".jsonl"), abort() {}, dispose() {},
      async prompt(message) {
        const { repairAssignment: assignment, preparedContext } = JSON.parse(message);
        assert.deepEqual(Object.keys(tools).sort(), ["read_repair_context", "submit_repair_patch"]);
        assert.match(options.systemPrompt!, /只修正计划基底/);
        assert.match(options.systemPrompt!, /action 适配器只能提交 action.*不能用 node-check.*关键业务数值/);
        assert.doesNotMatch(options.systemPrompt!, /代码修复的base|submit_development_|run_development_checks|save_plan_cases|用户给出网址时先读取网页/);
        assert.equal(preparedContext.executionConfig.runtime, "node-action");
        assert.equal(preparedContext.roleAccess.publicWeb, false);
        const paths = (assignment.allowedPaths as string[]).filter(path => path.startsWith("/tasks/"));
        await tools.submit_repair_patch!.execute("patch", { baseHash: assignment.baseHash, summary: "补齐本轮任务说明",
          issueIds: assignment.issues.map((row: { id: string }) => row.id),
          updates: paths.map(path => ({ path, value: "补齐整数动作的输入范围说明，第" + (++patches) + "次" })) });
      },
    };
    const session = await original(options), prompt = session.prompt.bind(session);
    session.prompt = async message => {
      const payload = JSON.parse(message);
      if (!tools.submit_development_review_part || payload.mode !== "plan") return prompt(message);
      const round = payload.reviewRound?.round ?? 1, kind = payload.reviewScope.kind;
      if (!rounds.has(round)) rounds.set(round, new Set());
      rounds.get(round)!.add(kind);
      if (round > 1) {
        assert.equal(payload.reviewRound.isReReview, true);
        assert.equal(payload.reviewRound.changedFiles, null);
        assert.deepEqual(payload.reviewRound.priorBlockingIssues.map((issue: { taskIds: string[] }) => issue.taskIds),
          round === 2 ? [["task_0"], ["task_1"]] : [["task_0"]]);
      }
      const issue = (index: number) => ({ ...developmentIssue("plan", payload.workAssignment.id + "_" + index),
        taskIds: ["task_" + index], candidatePaths: ["/tasks/" + index + "/description"] });
      const issues = round < 3 ? [issue(0)] : [];
      if (round === 1 && kind === "interfaces") issues.push(issue(1));
      await tools.submit_development_review_part.execute("review", developmentReview(payload.subjectHash,
        { verdict: issues.length ? "revise" : "pass", issues }));
    };
    return session;
  };
  const result = await f.controller.run(f.architecture);
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(result.planAttempts.map(row => row.review.issues.length), [2, 1, 0]);
  assert.deepEqual([...rounds.keys()], [1, 2, 3]);
  for (const scopes of rounds.values()) assert.deepEqual(scopes, new Set(["requirements", "cases", "interfaces"]));
  assert.equal(result.retryPolicy!.content.plan!.count, 2);
  assert.equal(patches, 3);
  assert.deepEqual(judged, [1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2]);
});

test("每组 JEV 只收到本组冻结探针，评分中断恢复同一材料且不重做已收评审", async t => {
  let unavailable = true, interruptProbeJudgment = true, returned = false, attempts = 0;
  const states: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const state = objectFields(JSON.parse(String(init.body)).state); states.push(state); attempts++;
    if (unavailable && attempts > 1 || interruptProbeJudgment && Array.isArray(state.reviewerProbes) && state.reviewerProbes.length)
      throw new TypeError("fetch failed");
    if (!returned && state.stage === "研发独立评审：task" && objectFields(state.scope).kind === "interfaces") {
      returned = true; return Response.json(developmentJevResponse(4, 0));
    }
    return Response.json(developmentJevResponse(1, 4));
  });
  const f = await fixture(t, false, false, true); if (!f) return;
  f.controller.config.jevApiKey = "local-jev-fixture";
  const stopped = await f.controller.run(f.architecture);
  assert.equal(stopped.status, "failed"); assert.equal(stopped.phase, "planning");
  const completed = Object.values(stopped.reviewJudgments!).find(row => row.effective)!;
  assert.ok(completed); const archived = structuredClone(completed), callsBefore = f.calls.length;
  const originalReports = structuredClone(stopped.workDispatches);
  unavailable = false;
  const interrupted = await f.restart().run(f.architecture, { resume: true });
  assert.equal(interrupted.diagnostic?.reason, "review_judgment_request");
  const probeState = states.at(-1)!, callsAtProbe = f.calls.length;
  const frozen = Object.values(interrupted.reviewProbes!)[0]!;
  assert.equal(frozen.groupId, probeState.groupId);
  assert.deepEqual(frozen.receipts.map(row => JSON.parse(row.outputExcerpt!)), [{ n: 19 }, { n: 20 }, { n: 21 }]);
  const probeJudgment = Object.values(interrupted.reviewJudgments!).find(row => row.original.subjectHash === frozen.subjectHash)!;
  assert.equal(probeJudgment.version, 10); assert.equal(probeJudgment.receipts.style!.stateHash, repairHash(probeState));
  const stateIndex = states.length;
  interruptProbeJudgment = false;
  const result = await f.restart().run(f.architecture, { resume: true });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(states[stateIndex], probeState);
  assert.deepEqual(result.reviewProbes![repairHash({ subjectHash: frozen.subjectHash, groupId: frozen.groupId, codeHash: frozen.codeHash })], frozen);
  const accepted = new Set(f.calls.slice(0, callsAtProbe).filter(row => row.mode === "task").map(row => row.subjectHash));
  assert.ok(!f.calls.slice(callsAtProbe).some(row => accepted.has(row.subjectHash)), "原评审及其探针没有重跑");
  assert.ok(states.every(state => (state.reviewerProbes as unknown[]).length === (objectFields(state.scope).kind === "files" ? 3 : 0)));
  assert.ok(result.reports.every(row => !row.results.some(item => item.caseId === "review_probe")));
  assert.ok(result.reports.every(row => row.status === "passed"));
  assert.equal(result.tasks[0]!.repairs, 1);
  const rereview = states.find(state => objectFields(state.reviewRound).isReReview)!;
  assert.deepEqual(objectFields(rereview.reviewRound).changedFiles, []);
  assert.equal((objectFields(rereview.reviewRound).priorBlockingIssues as unknown[]).length, 1);
  const groups = f.calls.filter(call => call.reviewRound);
  assert.deepEqual(new Set(groups.map(call => call.scope!.kind)), new Set(["requirements", "cases", "files", "interfaces"]));
  assert.ok(groups.every(call => call.mode === "task" && repairHash(call.reviewRound) === repairHash(rereview.reviewRound)));
  assert.deepEqual(Object.values(result.reviewJudgments!).find(row => row.bindingHash === completed.bindingHash), archived);
  for (const [key, checkpoint] of Object.entries(originalReports!)) assert.deepEqual(result.workDispatches![key], checkpoint);
  assert.equal(f.calls.slice(callsBefore).filter(call => call.mode === "plan" || call.id === "outline" || call.id.startsWith("cases_")).length, 0);
  const judged = Object.values(result.reviewJudgments!).filter(row => row.original.issues.length);
  assert.ok(judged.length > 4); assert.equal(judged.filter(row => row.effective!.verdict === "revise").length, 1);
  assert.deepEqual(new Set(states.map(state => objectFields(state.scope).kind)), new Set(["requirements", "cases", "files", "interfaces"]));
  assert.ok(judged.some(row => row.receipts.style!.attempts > 1), "连接重试累计保存，恢复不清零");
});

test("规划分组中断后重建控制器仅续跑未完成组，原调用与完成结果保留", async t => {
  const f = await fixture(t, true); if (!f) return;
  const stopped = await f.controller.run(f.architecture);
  assert.equal(stopped.status, "failed", stopped.summary);
  assert.ok(stopped.dispatchedWork!.some(key => key.startsWith("planning_cases_v3_")));
  const checkpoint = Object.values(stopped.workDispatches!).find(item => item.dispatch.groups.length === 3)!.dispatch;
  assert.equal(checkpoint.groups.filter(group => group.result).length, 2); assert.equal(checkpoint.calls, 3);
  const result = await f.restart().run(f.architecture, { resume: true });
  assert.equal(result.status, "completed", JSON.stringify({ summary: result.summary, failures: f.failures }));
  assert.equal(f.calls.filter(call => call.id === "outline").length, 1);
  assert.equal(f.calls.filter(call => call.id === "cases_0").length, 1);
  assert.equal(f.calls.filter(call => call.id === "cases_1").length, 2);
  assert.equal(f.calls.filter(call => call.id === "cases_2").length, 1);
  const resumed = Object.values(result.workDispatches!).find(item => item.dispatch.groups.length === 3)!.dispatch;
  assert.equal(resumed.calls, 4); assert.equal(resumed.callLimit, checkpoint.callLimit);
  assert.equal(result.budgets.corrections, stopped.budgets.corrections);
});

test("内容退回改变计数后仍沿原骨架会话恢复，历史退回和实际调用继续累计", async t => {
  const f = await fixture(t, false, false, false, true); if (!f) return;
  const stopped = await f.controller.run(f.architecture);
  assert.equal(stopped.status, "failed");
  assert.equal(stopped.retryPolicy!.content.plan!.count, 1);
  const previous = structuredClone(stopped.workDispatches!.planning_outline!);
  const originalSessions = structuredClone(stopped.sessions);
  const result = await f.restart().run(f.architecture, { resume: true });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(result.retryPolicy!.content, stopped.retryPolicy!.content);
  const current = result.workDispatches!.planning_outline!;
  assert.equal(current.bindingHash, previous.bindingHash);
  assert.equal(current.dispatch.groups[0]!.sessionFile, previous.dispatch.groups[0]!.sessionFile);
  assert.equal(current.dispatch.calls, previous.dispatch.calls + 1);
  for (const [key, session] of Object.entries(originalSessions!)) {
    assert.equal(result.sessions![key]!.file, session.file);
    assert.ok(result.sessions![key]!.turns >= session.turns);
  }
});

for (const key of ["legacy_binding", "planning_outline"]) test("旧分组从绑定原生开场核验历史计数，保留旧绑定；真实材料变化仍拒绝恢复 · " + key, async t => {
  const f = await fixture(t, false, false, false, true); if (!f) return;
  const record = await f.controller.run(f.architecture);
  assert.equal(record.retryPolicy!.content.plan!.count, 1);
  const controller = new AbortController(), ctx: DevelopmentContext = { controller, signal: controller.signal, record,
    onProgress() {}, handles: new Set(), writes: Promise.resolve(), done: Promise.resolve(), finish() {} };
  f.controller.active.set(record.agentId, ctx);
  t.after(() => { f.controller.active.delete(record.agentId); });
  const owner = "task:task_0", older = developmentIssue("code", "closed"), current = developmentIssue("code", "open");
  noteDevelopmentRejection(record, owner, { old: true }, developmentReview("legacy", { verdict: "revise", issues: [older, current] }));
  const binding = { architectureRef: record.architectureRef }, part: DevelopmentPart<unknown> = {
    id: "legacy_review", role: "reviewer", instruction: "固定历史评审", schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    payload: { design: { source: "approved" }, unresolvedIssues: [older, current].map(issue => ({ owner, ...issue })),
      remaining: { contentRejections: {} } }, validate: value => value,
  };
  const pageFields = (current: boolean) => ({ type: "object", properties: { plan: { properties: { application: { properties: {
    page: { anyOf: [{ type: "object", properties: current ? { browserChecks: BROWSER_CHECKS_SCHEMA,
      assistantCheck: ASSISTANT_CHECK_SCHEMA, requiredVisual: { type: "string" } } : historicalBrowserFields(true) }] },
  } } } } } });
  if (key === "planning_outline") part.schema = pageFields(false);
  const identity = { binding, assignments: [{ id: part.id, role: part.role, schema: part.schema, instruction: part.instruction,
    payload: part.payload, allowBlocker: false }], callLimit: 6 }, bindingHash = repairHash(identity), base = { parts: { [part.id]: null } };
  const issues = [{ id: part.id, owner: part.id, paths: [`/parts/${part.id}`], description: part.instruction, remedy: "只提交本组结果，其他分组由独立会话处理。" }];
  let nativeFile = "";
  await assert.rejects(runDevelopmentTaskSchedule({ checkpoint: createDevelopmentTaskCheckpoint(identity, base, issues), binding: identity, base,
    validateCandidate: value => value, save: async dispatch => {
      record.workDispatches![key] = { version: 1, bindingHash, dispatch };
      if (!record.dispatchedWork!.includes(key)) record.dispatchedWork!.push(key);
      await f.controller.save(ctx);
    }, run: async worker => {
      const sessionBinding = developmentSessionBinding(record, part.role, { work: key, bindingHash, partId: part.id, baseHash: worker.baseHash });
      const sessionKey = repairHash(sessionBinding), directory = await f.controller.storage.directory(record.agentId, `development/sessions/${record.id}/${sessionKey}`, { create: true });
      const cwd = await f.controller.workspace.workspacePath(record.agentId, record.id);
      const native = await openExecutionHistory({ cwd, storage: { directory, binding: sessionBinding } });
      native.appendMessage({ role: "user", content: JSON.stringify({ ...part.payload, workAssignment: { id: part.id } }), timestamp: 0 });
      native.appendMessage({ role: "assistant", api: "openai-completions", provider: "openai", model: "fixture", content: [{ type: "text", text: "合成历史开场" }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 1 });
      nativeFile = native.file!;
      record.sessions![sessionKey] = { bindingHash: sessionKey, role: part.role, file: basename(nativeFile), turns: 1 };
      await worker.onSession(basename(nativeFile)); await worker.onCall();
      throw new Error("controlled legacy interruption");
    } }), /controlled legacy interruption/);
  const legacy = structuredClone(record.workDispatches![key]!), before = await readFile(nativeFile), accounting = structuredClone(record.retryPolicy);
  part.payload.remaining = { contentRejections: { plan: 1 } };
  if (key === "planning_outline") part.schema = pageFields(true);
  part.payload.unresolvedIssues = [{ owner, ...current }];
  part.payload.reviewRound = { round: 2, isReReview: true, priorBlockingIssues: [current], changedFiles: [] };
  const reached = new Error("reached original role");
  t.mock.method(f.controller, "role", async (_ctx: DevelopmentContext, options: Parameters<DevelopmentController["role"]>[1]) => {
    assert.deepEqual(options.scope, { work: key, bindingHash, partId: part.id, baseHash: legacy.dispatch.baseHash });
    throw reached;
  });
  await assert.rejects(runDevelopmentParts(f.controller, ctx, key, binding, [part]), error => error === reached);
  assert.equal(record.workDispatches![key]!.version, 2);
  assert.equal(record.workDispatches![key]!.bindingHash, bindingHash);
  assert.deepEqual(record.workDispatches![key]!.dispatch, legacy.dispatch);
  assert.deepEqual(record.retryPolicy, accounting);
  assert.deepEqual(await readFile(nativeFile), before);
  await assert.rejects(runDevelopmentParts(f.controller, ctx, key, binding, [part]), error => error === reached);
  part.payload.design = { source: "changed" };
  await assert.rejects(runDevelopmentParts(f.controller, ctx, key, binding, [part]), /材料已变化/);
  record.workDispatches![key] = legacy;
  await assert.rejects(runDevelopmentParts(f.controller, ctx, key, binding, [part]), /材料已变化或原会话计量无法核验/);
  assert.deepEqual(await readFile(nativeFile), before);
});

test("小激活组可冻结 128 KiB 超限输入与大文件边界，研发通过后仍待真实启用验证", async t => {
  const f = await fixture(t, false, true, false, false, undefined, false, async part => {
    const sample = part.activationCases[0];
    if (!sample) return;
    const content: FixtureNode = { op: "concat", items: [{ op: "text", value: "x".repeat(100), count: 8000 }] };
    sample.mocks = [{ capability: "files.write",
      argsJson: { fixture: { op: "object", fields: { file: { op: "value", value: "boundary.txt" }, content } } },
      resultJson: { fixture: { op: "object", fields: { characters: { op: "measure", kind: "utf16-units", value: content } } } } }];
    part.activationCases.push({ ...sample, id: "g3_too_large", kind: "input-rejection", inputTarget: "task-envelope", mocks: [],
      input: { fixture: { op: "object", fields: { n: { op: "value", value: 99 }, note: { op: "text", value: "a".repeat(16), count: 8190 } } } },
      assertions: [{ path: "", expectedJson: '{"rejected":true,"reason":"input_contract_rejected"}' }] });
  });
  if (!f) return;
  f.outline.plan.application.actions[0]!.inputSchema.properties!.note = { type: "string" };
  const result = await f.controller.run(f.architecture);
  assert.equal(result.status, "completed", JSON.stringify({ summary: result.summary, failures: f.failures }));
  assert.deepEqual(f.caseAllowances.map(group => group.capacity), [8, 8, 8, 3]);
  for (const [field, limit] of [["expandedBytes", 16 * 1024 * 1024], ["materialBytes", 8 * 1024 * 1024]] as const) {
    const allocated = f.caseAllowances.reduce((sum, group) => sum + group[field], 0);
    assert.ok(allocated <= limit && limit - allocated < f.caseAllowances.length, "按实际总容量分配，只有整字节取整余数");
  }
  assert.ok(f.caseAllowances[3]!.expandedBytes < 3 * 800_000, "合成文件、合成回执原文和测量所需的 240 万字节超过小组份额");
  assert.equal(result.plan!.cases.length, 12); assert.equal(result.plan!.activationCases!.length, 2);
  const [rejection] = planningAdmissionFacts(result.plan!);
  assert.equal(rejection!.target, "task-envelope");
  assert.equal(rejection!.limit, 128 * 1024);
  assert.ok(rejection!.bytes > rejection!.limit && rejection!.rejected && !rejection!.actionExecuted);
  assert.equal(result.plan!.activationChecks![0]!.executionScope, "shared");
  assert.deepEqual(result.plan!.activationChecks![0]!.caseIds, result.plan!.activationCases!.map(row => row.id));
  const item = result.acceptanceLedger!.items.find(row => row.acceptanceId === "activation_check")!;
  assert.equal(item.status, "not_run"); assert.notEqual(result.delivery, "ready");
});

test("原生格式停点还原后仅继续未完成组，三次纠正和已收结果保留且不新增该组模型请求", async t => {
  const f = await rejectedNativeFixture(t, { part: "cases_1" }); if (!f) return;
  const original = Object.entries(f.stopped.workDispatches!).find(([, work]) => work.dispatch.groups.length === 3)!;
  const finished = original[1].dispatch.groups.filter(group => group.result);
  assert.equal(finished.length, 2);
  const locked = Object.entries(f.stopped.sessions!).find(([, session]) => session.formatRecovery?.episodes.some(row => row.corrections.length === 3))!;
  const before = structuredClone(locked[1]), history = join(await f.controller.storage.directory(f.architecture.agentId,
    `development/sessions/${f.stopped.id}/${locked[0]}`), before.file!), bytes = await readFile(history);
  const resumed = await f.restart().run(f.architecture, { resume: true });
  assert.equal(resumed.status, "completed", resumed.summary); assert.equal(f.requests.length, 4);
  assert.equal(f.calls.filter(row => row.id === "cases_1").length, 0);
  assert.deepEqual(await readFile(history), bytes);
  const work = resumed.workDispatches![original[0]]!;
  assert.equal(work.dispatch.calls, original[1].dispatch.calls);
  for (const old of finished) assert.deepEqual(work.dispatch.groups.find(group => group.id === old.id), old);
  assert.equal(work.version, 2); assert.ok(work.version === 2);
  assert.equal(work.submissionReplays!.length, 1);
  assert.deepEqual(work.submissionReplays![0]!.previousFormatRecovery, before.formatRecovery);
  const recovery = resumed.sessions![locked[0]]!.formatRecovery!;
  assert.deepEqual(recovery.episodes[0]!.corrections, before.formatRecovery!.episodes[0]!.corrections);
  assert.deepEqual(recovery.episodes[0]!.failures, before.formatRecovery!.episodes[0]!.failures);
  assert.ok(recovery.episodes[0]!.closed); assert.equal(resumed.sessions![locked[0]]!.turns, before.turns);
  assert.deepEqual(resumed.retryPolicy!.content, f.stopped.retryPolicy!.content);
});

test("格式还原不能放过缺失需求，原格式停点及次数保持且不发新请求", async t => {
  const f = await rejectedNativeFixture(t, { invalidContent: true }); if (!f) return;
  const original = structuredClone(f.stopped.workDispatches), sessions = structuredClone(f.stopped.sessions);
  const resumed = await f.restart().run(f.architecture, { resume: true });
  assert.equal(resumed.status, "failed"); assert.equal(resumed.diagnostic?.reason, "submission_replay_rejected");
  assert.match(resumed.summary, /requirement_0/);
  assert.deepEqual(resumed.workDispatches, original); assert.deepEqual(resumed.sessions, sessions);
  assert.deepEqual(resumed.retryPolicy!.content, f.stopped.retryPolicy!.content); assert.equal(f.requests.length, 4);
});

test("原生末次退回不对应时拒绝恢复，不回退采用较早的可还原稿", async t => {
  const f = await rejectedNativeFixture(t); if (!f) return;
  const [key, reference] = Object.entries(f.stopped.sessions!).find(([, row]) => row.formatRecovery?.episodes.some(episode => episode.corrections.length === 3))!;
  const file = join(await f.controller.storage.directory(f.architecture.agentId, `development/sessions/${f.stopped.id}/${key}`), reference.file!);
  const lines = (await readFile(file, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  const lastReply = lines.findLast(row => row.type === "message" && row.message.role === "toolResult");
  assert.ok(lastReply); lastReply.message.toolCallId = "different_submission";
  const changed = lines.map(line => JSON.stringify(line)).join("\n") + "\n";
  await writeFile(file, changed);
  const resumed = await f.restart().run(f.architecture, { resume: true });
  assert.equal(resumed.status, "failed"); assert.match(resumed.summary, /末次提交与退回凭据不匹配/);
  assert.deepEqual(resumed.workDispatches, f.stopped.workDispatches); assert.deepEqual(resumed.sessions, f.stopped.sessions);
  assert.equal(await readFile(file, "utf8"), changed); assert.equal(f.requests.length, 4);
});

test("格式恢复接受凭据落盘失败时不发布成功，重启仍从原停点核验", async t => {
  const f = await rejectedNativeFixture(t); if (!f) return;
  const controller = f.restart(), save = controller.store.save.bind(controller.store);
  let failed = false;
  t.mock.method(controller.store, "save", async (record: Parameters<typeof save>[0]) => {
    if (!failed && Object.values(objectFields(objectFields(record).workDispatches)).some(value => {
      const work = objectFields(value); return work.version === 2 && Array.isArray(work.submissionReplays) && work.submissionReplays.length > 0;
    })) {
      failed = true; throw new Error("controlled replay persistence failure");
    }
    return save(record);
  });
  const interrupted = await controller.run(f.architecture, { resume: true });
  assert.equal(interrupted.status, "failed"); assert.equal(interrupted.phase, "planning");
  assert.equal(interrupted.diagnostic?.reason, "execution_failed");
  assert.ok(failed);
  const persisted = await controller.store.get(f.architecture.agentId);
  assert.deepEqual(persisted!.workDispatches, f.stopped.workDispatches);
  assert.deepEqual(persisted!.sessions, f.stopped.sessions);
  const resumed = await f.restart().run(f.architecture, { resume: true });
  assert.equal(resumed.status, "completed", resumed.summary); assert.equal(f.requests.length, 4);
});

test("v3 动作自测异议经分组计划评审，中断后复用原裁决并保留两份封存材料", async t => {
  let caseId = "", decisions = 0, interrupted = false, reviewed = false;
  const f = await fixture(t, false, true, false, false, undefined, false, async part => {
    const target = part.cases.find(test => test.acceptanceId === "acceptance_0");
    if (target) { caseId = target.id; target.assertions[0]!.expectedJson = "999"; }
  });
  if (!f) return;
  const original = f.controller.sessionFactory;
  const factory: SessionFactory = async options => {
    const tools = fixtureTools(options.customTools), session = await original(options);
    const prompt = session.prompt.bind(session);
    session.prompt = async message => {
      const payload = objectFields(JSON.parse(message));
      if (tools.submit_case_arbitration) {
        decisions++;
        await tools.submit_case_arbitration.execute("decision", { kind: "case", reason: "确认需求是返回输入的整数 1。", guidance: "",
          updates: [{ path: "/assertions/0/expectedJson", value: "1" }] }); return;
      }
      if (tools.submit_development_work && !decisions) {
        const task = payload.task as TaskProgress;
        await tools.write!.execute("write", { path: "main.mjs", content: "export const actions={async echo(input){return {n:input.n};}};" });
        await tools.run_development_checks!.execute("test", {});
        await tools.submit_development_work.execute("work", developmentWork(task, { caseObjection: { caseId, reason: "回声动作输入 1，应返回 1。" } })); return;
      }
      if (tools.submit_development_review_part && payload.mode === "plan" && decisions) {
        const page = JSON.parse(toolText(await tools.read_development_context!.execute("evidence", { section: "caseRevision", limit: 10000 })));
        const revision = JSON.parse(page.text);
        if (revision.originalCase?.id === caseId) {
          if (!interrupted) { interrupted = true; throw new Error("模拟修订评审中断"); }
          assert.equal(revision.originalCase.assertions[0].expectedJson, "999");
          assert.deepEqual(revision.failure.mismatches, [{ path: "n", expected: 999, actual: 1 }]); reviewed = true;
        }
      }
      await prompt(message);
    };
    return session;
  };
  f.controller.sessionFactory = factory;
  const stopped = await f.controller.run(f.architecture);
  assert.equal(stopped.status, "failed", stopped.summary); assert.ok(interrupted);
  const frozen = stopped.planningArtifact!;
  assert.equal(stopped.caseArbitrations?.[0]?.outcome, undefined);
  const resumed = f.restart(); resumed.sessionFactory = factory;
  const result = await resumed.run(f.architecture, { resume: true });
  assert.equal(result.status, "completed", result.summary); assert.ok(reviewed); assert.equal(decisions, 1);
  assert.equal(result.caseArbitrations?.length, 1); assert.notEqual(frozen.hash, result.planningArtifact!.hash);
  assert.equal(result.caseArbitrations[0]!.previousArtifactHash, frozen.hash);
  assert.equal(result.caseArbitrations[0]!.approvedArtifactHash, result.planningArtifact!.hash);
  for (const [snapshot, expected] of [[frozen, "999"], [result.planningArtifact!, "1"]] as const) {
    const { plan } = await resumed.artifacts.validateSnapshot(snapshot, result.agentId);
    const assertions = plan.cases.find(row => row.id === caseId)?.assertions;
    assert.ok(Array.isArray(assertions)); assert.equal(objectFields(assertions[0]).expectedJson, expected);
  }
  assert.deepEqual(result.reports[0], stopped.reports[0]);
});

test("规划骨架在冻结前核对 page-resources 独立检查脚本与动作前置条件，防止用例组死锁", () => {
  const schema: ValueSchema = { type: "object", properties: {}, required: [], additionalProperties: false };
  const requirements = [
    { id: "task", text: "核心页面交互计算" },
    { id: "deliverable", text: "固定交互页面" },
    { id: "interaction", text: "浮窗助手辅助控制" },
  ];
  const architecture = {
    agentId: "agent_outline_page_check",
    version: 1,
    candidateHash: "a".repeat(64),
    requirements,
    draft: { interaction: { defaultEntry: "application", page: true, operations: [] } },
    design: {
      schemaVersion: 3,
      connections: [],
      execution: { language: "javascript", hosting: "builtin" },
      interaction: { defaultEntry: "application", page: true, operations: false, assistant: { enabled: true, purpose: "解释并切换画面" } },
      acceptance: [
        { id: "acc_engine", kind: "success", requirementIds: ["task"], input: "x", expected: "y",
          verification: { stage: "development", owner: "generated-code", adapterId: "page-resources" } },
        { id: "acc_ui", kind: "success", requirementIds: ["deliverable"], input: "x", expected: "y",
          verification: { stage: "development", owner: "generated-code", adapterId: "page-resources" } },
        { id: "acc_assist", kind: "success", requirementIds: ["interaction"], input: "x", expected: "y",
          verification: { stage: "development", owner: "generated-code", adapterId: "action" } },
      ],
    },
  } as unknown as PassedDevelopmentArchitecture;

  const baseOutline = {
    plan: {
      summary: "纯前端页面加浮窗控制动作",
      schemaVersion: 3,
      runtime: "node-action",
      entrypoint: "src/index.js",
      tasks: [
        { id: "task_engine", title: "引擎", description: "计算", requirementIds: ["task"], acceptanceIds: ["acc_engine"], dependsOn: [], files: ["page/engine.js"] },
        { id: "task_ui", title: "页面", description: "界面", requirementIds: ["deliverable"], acceptanceIds: ["acc_ui"], dependsOn: ["task_engine"], files: ["page/index.html", "page/app.js"] },
        { id: "task_bridge", title: "动作", description: "助手控制", requirementIds: ["interaction"], acceptanceIds: ["acc_assist"], dependsOn: ["task_ui"], files: ["src/index.js"] },
      ],
      application: {
        protocolVersion: 2,
        runtime: "node-action",
        entrypoint: "src/index.js",
        stateVersion: 1,
        evidenceIds: [],
        page: {
          entrypoint: "page/index.html",
          resources: [
            { path: "page/index.html", sha256: "" },
            { path: "page/engine.js", sha256: "" },
            { path: "page/app.js", sha256: "" },
          ],
          browserChecks: [{ kind: "click", selector: "#go" }, { kind: "assert-visible", selector: "#out" }],
          assistantCheck: { prompt: "切换主题", expectAction: "selectTopic", expectPageChecks: [{ kind: "assert-visible", selector: "#out" }] },
        },
        actions: [{ id: "selectTopic", title: "切换", connectionIds: [], inputSchema: schema, outputSchema: schema }],
      },
    },
    actionOwners: [{ actionId: "selectTopic", taskId: "task_bridge", acceptanceId: "acc_assist" }],
    activationScopes: [],
  };

  let caught: unknown;
  try { validatePlanningOutline(baseOutline, architecture); } catch (error) { caught = error; }
  assert.ok(caught, "缺少独立检查脚本的 page-resources 骨架必须被拒绝");
  const issues = submissionIssues(baseOutline, outlineSchema(PLAN_V3_SCHEMA), { root: "plan", error: caught, architecture });
  assert.deepEqual(issues.map(row => [row.path, row.reason]), [
    ["plan.tasks[0].files", "page_check_file_missing"],
    ["plan.tasks[1].files", "page_check_file_missing"],
  ]);
  assert.ok(issues.every(row => /page-resources/.test(row.remedy) && /\.mjs\/\.js/.test(row.remedy) && /node-check/.test(row.remedy)));

  const cjsOnly = structuredClone(baseOutline);
  cjsOnly.plan.tasks[0]!.files.push("checks/engine.cjs");
  cjsOnly.plan.tasks[1]!.files.push("checks/ui.mjs");
  assert.throws(() => validatePlanningOutline(cjsOnly, architecture), /page_check_file_missing/);

  const valid = structuredClone(baseOutline);
  valid.plan.tasks[0]!.files.push("checks/engine.mjs");
  valid.plan.tasks[1]!.files.push("checks/ui.js");
  assert.deepEqual(validatePlanningOutline(valid, architecture), valid);

  const emptyActions = structuredClone(valid);
  emptyActions.plan.application.actions = [];
  emptyActions.plan.application.page.assistantCheck = { prompt: "解释当前画面" } as typeof emptyActions.plan.application.page.assistantCheck;
  emptyActions.actionOwners = [];
  let actionErr: unknown;
  try { validatePlanningOutline(emptyActions, architecture); } catch (error) { actionErr = error; }
  assert.ok(actionErr, "分配了 action 验收但 actions 为空时必须在骨架阶段拒绝");
  const actionIssues = submissionIssues(emptyActions, outlineSchema(PLAN_V3_SCHEMA), { root: "plan", error: actionErr, architecture });
  assert.equal(actionIssues[0]!.path, "plan.application.actions");
  assert.equal(actionIssues[0]!.reason, "action_missing");

  const missingActionEntry = structuredClone(valid);
  missingActionEntry.plan.tasks[0]!.files.push("src/index.js");
  missingActionEntry.plan.tasks[2]!.files = ["src/bridge.js"];
  let entryErr: unknown;
  try { validatePlanningOutline(missingActionEntry, architecture); } catch (error) { entryErr = error; }
  assert.ok(entryErr, "后续任务承担 actionOwners 动作但未授权运行入口时必须在骨架阶段拒绝");
  const entryIssues = submissionIssues(missingActionEntry, outlineSchema(PLAN_V3_SCHEMA), { root: "plan", error: entryErr, architecture });
  assert.equal(entryIssues[0]!.path, "plan.tasks[2].files");
  assert.equal(entryIssues[0]!.reason, "action_entrypoint_unauthorized");
  assert.match(entryIssues[0]!.remedy, /selectTopic.*src\/index\.js/);
});
