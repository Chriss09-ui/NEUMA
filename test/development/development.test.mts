import { disclosureChecks, disclosurePage } from "../helpers/activation-browser.mjs";
import { callFixture } from "../helpers/m7-test-boundaries.mjs";
import { toolText } from "../helpers/m7-test-boundaries.mjs";
import type { ExecutionOptions, ExecutionSession, RegisteredTool, SessionMessage } from "../../src/runtime/execution-port.mjs";
import type { ToolResult } from "../../src/contracts/tools.mjs";
import type { DevelopmentExecutorPort } from "../../src/development/development.mjs";
import type { DevelopmentTask, DevelopmentArchitecture, DevelopmentReport, DevelopmentReview, DevelopmentWork } from "../../src/contracts/development.mjs";
import type { DevelopmentContextPayload } from "../../src/development/development-context.mjs";
import type { DevelopmentRunRecord, TaskProgress, DevelopmentFeedback, PassedDevelopmentArchitecture } from "../../src/development/development-controller-types.mjs";
import type { ExecutionOutcome, IsolationAvailability } from "../../src/development/development-executor.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import { fixtureDeferred, fixtureTools, type FixtureTool } from "../helpers/m7-test-boundaries.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judgeDevelopmentReview, readDevelopmentJudgment, type DevelopmentJudgmentCheckpoint } from "../../src/development/development-review-judgment.mjs";
import { selfTestSignature } from "../../src/development/development-self-test.mjs";
import { DevelopmentController, developmentSummary } from "../../src/development/development.mjs";
import { agentDevelopmentState } from "../../public/agent-runtime.js";
import { createAcceptanceLedger } from "../../src/verification/acceptance-contract.mjs";
import { readDevelopmentRunRecord } from "../../src/development/development-record.mjs";
import { DevelopmentStore } from "../../src/development/development-store.mjs";
import { validDesign, passingReview } from "../helpers/architecture.mjs";
import { designHash } from "../../src/architecture/architecture-contract.mjs";
import { developmentHandoffs } from "../../src/development/development-handoff.mjs";
import { DevelopmentWorkspace, developmentSnapshotHash } from "../../src/development/development-workspace.mjs";
import { DevelopmentExecutor } from "../../src/development/development-executor.mjs";
import { developmentReviewRound } from "../../src/development/development-review-round.mjs";
import { DEVELOPMENT_SCOPE_RULE, pageReviewGuide } from "../../src/development/development-prompts.mjs";
import { readDevelopmentPolicy, sealDevelopmentPolicy, noteDevelopmentRejection } from "../../src/development/development-policy.mjs";
import { hashValue } from "../../src/development/development-contract.mjs";
import { InputError, ProviderError } from "../../src/requirements/core.mjs";
import { createPlatformSnapshot, platformCapabilityCatalog } from "../../src/architecture/platform-contract.mjs";
import { HOSTED_PAGE_GUIDE, platformTaskBrief } from "../../src/runtime/platform-boundaries.mjs";
import { repairHash } from "../../src/runtime/repair-scheduler.mjs";
import { WebCapabilities } from "../../src/runtime/web-capabilities.mjs";
import { developmentArchitecture, developmentPlan, developmentReview, developmentIssue, developmentWork, developmentJevResponse } from "../helpers/development.mjs";
import type { DevelopmentPlan } from "../../src/contracts/development.mjs";
import type { PathLike } from "fs";

const submissionNames = { planner: "submit_development_plan", developer: "submit_development_work", reviewer: "submit_development_review" } as const;
const deferred = fixtureDeferred;

type FixtureRole = keyof typeof submissionNames;
interface ModelPayload extends Omit<DevelopmentContextPayload, "task" | "requirements" | "design" | "handoffs"> {
  task?: TaskProgress | null | undefined; requirements?: PassedDevelopmentArchitecture["requirements"] | undefined; design?: PassedDevelopmentArchitecture["design"] | undefined;
  subjectHash?: string; mode?: string; issues?: { review: DevelopmentReview; rejectedPlan: DevelopmentPlan }; feedback?: Omit<DevelopmentFeedback, "report"> & { report?: import("../../src/development/development-controller-types.mjs").DevelopmentEvidence }; remaining?: { corrections?: number; [key: string]: unknown };
  handoffs?: { taskId: string; codeHash?: string; continue?: boolean }[]; contextSections?: { section: string }[]; contextTruncated?: boolean;
}
interface ModelRecord { role: FixtureRole; options: ExecutionOptions; tools: Record<string, FixtureTool>; prompts: ModelPayload[];
  disposed: boolean; aborted: boolean; usagePercent: number; payload?: ModelPayload; lastSubmission?: ToolResult;
  stopReason?: string; errorMessage?: string; release?: () => void; autoCompactionEnabled?: boolean; session?: ModelSession }
interface ModelSession extends ExecutionSession { messages: SessionMessage[]; getContextUsage(): { percent: number } }
interface PromptContext { record: ModelRecord; session: ModelSession; payload: ModelPayload; submit(value: unknown): Promise<ToolResult>;
  respond(): Promise<ToolResult>; write(): Promise<void>; emit(event: { type: string; [key: string]: unknown }): void }
type PromptHandler = (context: PromptContext) => unknown | Promise<unknown>;
function modelFactory(records: ModelRecord[], onPrompt?: PromptHandler) {
  return async (options: ExecutionOptions) => {
    const tools = fixtureTools(options.customTools);
    const role = tools.submit_case_arbitration ? "planner" : (Object.keys(submissionNames) as FixtureRole[]).find((key) => tools[submissionNames[key]]);
    assert.ok(role, "模拟模型会话必须有当前职责的结构化提交工具");
    const record: ModelRecord = { role, options, tools, prompts: [], disposed: false, aborted: false, usagePercent: 10 };
    let listener: Parameters<NonNullable<ExecutionSession["subscribe"]>>[0] | null = null;
    const submit = async (value: unknown) => {
      if (tools.submit_case_arbitration) return tools.submit_case_arbitration.execute("fixture-arbitration", value);
      if (role === "planner" && objectFields(objectFields(tools[submissionNames[role]]!.parameters).properties).indexPath) {
        const { cases, ...index } = objectFields(value);
        await tools.write!.execute("fixture-cases", { path: "cases.json", content: JSON.stringify(cases) });
        await tools.write!.execute("fixture-index", { path: "index.json", content: JSON.stringify({ ...index, caseFiles: ["cases.json"] }) });
        value = { indexPath: "index.json" };
      }
      const result = await tools[submissionNames[role]]!.execute("fixture-submit", value);
      record.lastSubmission = result;
      return result;
    };
    const session: ModelSession = {
      messages: [] as SessionMessage[],
      subscribe(fn: Parameters<NonNullable<ExecutionSession["subscribe"]>>[0]) { listener = fn; return () => { listener = null; }; },
      async prompt(message: string) {
        const payload: ModelPayload = JSON.parse(String(message)); record.payload = payload; record.prompts.push(payload);
        session.messages.push({ role: "user", content: message });
        const write = async () => {
          for (const path of payload.task!.files) await (tools.write ?? tools.write_code_file)!.execute("fixture-write", {
            path, content: `// simulated model task ${payload.task!.id}, prompt ${record.prompts.length}\nconsole.log(JSON.stringify({ok:true}));\n`,
          });
        };
        const respond = async () => {
          if (role === "planner") return submit(developmentPlan({ requirements: payload.requirements!, design: payload.design! }));
          if (role === "reviewer") return submit(developmentReview(payload.subjectHash!));
          await write(); return submit(developmentWork(payload.task!));
        };
        if (onPrompt) await onPrompt({ record, session, payload, submit, respond, write, emit: (event) => listener && callFixture(listener, undefined, [event]) });
        else await respond();
        session.messages.push({ role: "assistant", stopReason: record.stopReason ?? "stop", ...(record.errorMessage === undefined ? {} : { errorMessage: record.errorMessage }),
          content: "模拟回复，完成状态由提交工具决定" });
        listener && callFixture(listener, undefined, [{ type: "turn_end" }]);
      },
      getContextUsage() { return { percent: record.usagePercent }; },
      setAutoCompactionEnabled(value: boolean) { record.autoCompactionEnabled = value; },
      async abort() { record.aborted = true; record.release?.(); },
      dispose() { record.disposed = true; },
    };
    record.session = session; records.push(record); return session;
  };
}

// This executor deliberately simulates results. These tests verify orchestration, not generated program behavior.
type VerifyInput = Parameters<NonNullable<DevelopmentExecutorPort["verify"]>>[0];
type VerifyReport = Awaited<ReturnType<NonNullable<DevelopmentExecutorPort["verify"]>>>;
interface ExecutorHooks { onVerify?: (options: VerifyInput, report: VerifyReport, number: number) => VerifyReport | Promise<VerifyReport>;
  onProbe?: (options: Parameters<DevelopmentExecutorPort["probe"]>[0]) => IsolationAvailability | Promise<IsolationAvailability>;
  onRun?: (options: Parameters<NonNullable<DevelopmentExecutorPort["run"]>>[0]) => ExecutionOutcome | Promise<ExecutionOutcome> }
function fakeExecutor({ onVerify, onProbe, onRun }: ExecutorHooks = {}) {
  const calls = { probe: [] as Parameters<DevelopmentExecutorPort["probe"]>[0][], verify: [] as VerifyInput[], run: [] as Parameters<NonNullable<DevelopmentExecutorPort["run"]>>[0][] };
  const executor = {
    calls,
    async probe(options: Parameters<DevelopmentExecutorPort["probe"]>[0]) {
      calls.probe.push(options);
      return onProbe ? onProbe(options) : { available: true, kind: "test-fake", reason: "仅用于控制器测试的模拟隔离执行器" };
    },
    async run(options: Parameters<NonNullable<DevelopmentExecutorPort["run"]>>[0]) {
      calls.run.push(options);
      return onRun ? onRun(options) : { status: "passed", exitCode: 0, stdout: '{"ok":true}', stderr: "", output: { ok: true } };
    },
    async verify(options: VerifyInput) {
      calls.verify.push(options);
      await readFile(join(options.snapshot.path, options.entrypoint), "utf8");
      const report: VerifyReport = { status: "passed", codeHash: options.snapshot.hash, summary: "模拟全部用例通过",
        results: options.cases.map((item) => ({ caseId: item.id, taskId: item.taskId, acceptanceId: item.acceptanceId,
          status: "passed", input: item.input, exitCode: 0, stdout: item.assertions[0]!.expectedJson, stderr: "",
          actual: JSON.parse(String(item.assertions[0]!.expectedJson)),
          expected: item.assertions.map(({ path, expectedJson }) => ({ path, value: JSON.parse(String(expectedJson)) })) })) };
      return onVerify ? onVerify(options, report, calls.verify.length) : report;
    },
  };
  return executor;
}

interface FixtureOptions extends ExecutorHooks { onPrompt?: PromptHandler; architecture?: PassedDevelopmentArchitecture;
 executor?: ReturnType<typeof fakeExecutor>; getArchitecture?: (id: string) => Promise<unknown>; web?: import("../../src/runtime/web-capabilities.mjs").WebCapabilityPort;
 limits?: ConstructorParameters<typeof DevelopmentController>[0]["limits"] }
async function fixture(t: test.TestContext, options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "neuma-development-controller-"));
  const dataDir = join(root, "data"), sessions: ModelRecord[] = [], controllers: DevelopmentController[] = [];
  const architecture: PassedDevelopmentArchitecture = options.architecture ?? developmentArchitecture();
  const executor = options.executor ?? fakeExecutor(options);
  const workspace = new DevelopmentWorkspace({ dataDir });
  const config = { config: { llmConfigured: true }, cwd: root, dataDir, workspace, executor,
    sessionFactory: modelFactory(sessions, options.onPrompt), getArchitecture: options.getArchitecture ?? (async () => architecture),
    ...(options.web ? { web: options.web } : {}),
    ...(options.limits ? { limits: options.limits } : {}) };
  const controller = new DevelopmentController(config); controllers.push(controller);
  t.after(async () => {
    await Promise.all(controllers.map((item) => item.close()));
    const unseal = async (path: string) => {
      await chmod(path, 0o700);
      for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await unseal(join(path, entry.name));
    };
    await unseal(root); await rm(root, { recursive: true, force: true });
  });
  return { root, dataDir, sessions, architecture, controller, workspace, executor, config, controllers };
}

test("一次检查点写盘故障会保存失败终态并释放研发任务", async t => {
  const { controller, architecture, sessions } = await fixture(t);
  t.mock.method(controller.store, "save").mock.mockImplementationOnce(async () => { throw new Error("临时磁盘故障"); });
  const result = await controller.run(architecture);
  assert.equal(result.status, "failed"); assert.equal(result.diagnostic?.reason, "execution_failed");
  assert.equal((await controller.store.getRun(result.id))?.status, "failed");
  assert.equal(controller.active.has(architecture.agentId), false); assert.equal(sessions.length, 0);
});

const failReport = (report: VerifyReport, marker = "raw-failure") => ({ ...report, status: "failed", summary: "模拟业务断言不匹配",
  results: report.results.map((item, index) => index ? item : { ...item, status: "failed", actual: { error: marker },
    stdout: JSON.stringify({ error: marker }), stderr: `${marker}-stderr`, reason: "assertion_mismatch" }) });

for (const repairNode of ["plan", "task", "integration"] as const) test(`${repairNode}的十条反馈分组进入独立子会话，合并成果后完整复评`, async t => {
  let rejected = false, rechecked = false;
  const f = await fixture(t, { onPrompt: async ({ record, payload, submit, respond }) => {
    const target = record.role === "reviewer" && payload.mode === repairNode && (repairNode !== "task" || payload.task?.id === "core");
    if (target && !rejected) {
      rejected = true;
      const issues = Array.from({ length: 10 }, (_, index) => {
        const task = repairNode === "task" || index < 5 ? "core" : "guard";
        return { ...developmentIssue(repairNode === "plan" ? "plan" : "code", `issue_${index}`),
          description: `补齐独立场景 ${index}`, remedy: `保留修复标记 FIX_${index};`, taskIds: [task],
          files: [task === "core" ? "main.mjs" : "guard.mjs"],
          ...(repairNode === "plan" ? { candidatePaths: [`/tasks/${task === "core" ? 0 : 1}/description`] } : {}) };
      });
      return submit(developmentReview(payload.subjectHash!, { verdict: "revise", issues }));
    }
    if (target && rejected) rechecked = true;
    await respond();
  } });
  const originalFactory = f.controller.sessionFactory, assignments: { count: number; binding: unknown }[] = [];
  f.controller.sessionFactory = async options => {
    const tools = fixtureTools(options.customTools);
    if (!tools.submit_repair_patch) return originalFactory(options);
    assert.ok(options.systemPrompt!.includes(DEVELOPMENT_SCOPE_RULE));
    return { sessionFile: join(options.sessionStorage!.directory, `child-${assignments.length}-${Math.random().toString(16).slice(2)}.jsonl`),
      async prompt(text) {
        const input = JSON.parse(text), assignment = input.repairAssignment;
        assert.equal(input.preparedContext.unresolvedIssues.length, 10, "子组保留全部未解决问题，仍只修改本组授权范围");
        if (repairNode === "plan") {
          assert.equal(input.preparedContext.taskProgress, undefined);
          assert.equal(input.preparedContext.executionConfig.runtime, "node-json");
          assert.match(options.systemPrompt!, /process\.argv\[2\].*stdout/);
          assert.doesNotMatch(options.systemPrompt!, /action 适配器只能提交 action|export const actions/);
          assert.ok(assignment.allowedPaths.includes("/cases/-"));
          assert.equal(input.materialReady, true, "数组末尾没有旧值需要补读");
        } else {
          const progress = input.preparedContext.taskProgress;
          assert.equal(progress.baseHash, assignment.baseHash);
          assert.deepEqual(progress.tasks.map((row: { taskId: string }) => row.taskId),
            input.preparedContext.task.tasks.map((row: { id: string }) => row.id));
          assert.equal(progress.tasks.length, 1);
          assert.equal(progress.tasks[0].codeHash === null, progress.changedSinceSnapshot);
        }
        assignments.push({ count: assignment.issues.length, binding: options.sessionStorage!.binding });
        const page = JSON.parse(toolText(await tools.read_repair_context!.execute("read", { section: "base", limit: 24000 })));
        assert.equal(page.nextOffset, null); const base = JSON.parse(page.text);
        const marker = assignment.issues.map((issue: { remedy: string }) => issue.remedy).join(" ");
        const updates = assignment.allowedPaths.filter((path: string) => !path.endsWith("/-")).map((path: string) => {
          const keys = path.slice(1).split("/").map(key => key.replaceAll("~1", "/").replaceAll("~0", "~"));
          const value = keys.reduce((value: Record<string, unknown>, key: string) => value[key] as Record<string, unknown>, base);
          return { path, value: String(value) + "\n// " + marker };
        });
        await tools.submit_repair_patch!.execute("submit", { baseHash: assignment.baseHash, issueIds: assignment.issues.map((issue: { id: string }) => issue.id), summary: "逐项补充本组场景，等待独立复评", updates });
      }, abort() {}, dispose() {} };
  };
  const result = await f.controller.run(f.architecture);
  assert.equal(result.status, "completed", result.summary);
  assert.ok(rechecked); assert.ok(assignments.length >= 4); assert.ok(assignments.every(group => group.count <= 3));
  assert.equal(new Set(assignments.map(group => JSON.stringify(group.binding))).size, assignments.length);
  const text = repairNode === "plan" ? JSON.stringify(result.plan)
    : (await Promise.all(result.snapshot!.files.map(file => readFile(join(result.snapshot!.path, file.path), "utf8")))).join("\n");
  for (let index = 0; index < 10; index++) assert.ok(text.includes(`FIX_${index};`), `问题${index}的修改必须保留`);
  assert.equal(result.budgets.corrections, 5, "一个修复批次扣一次纠错额度，子组不重复扣减");
});

function bindPlatform<A extends PassedDevelopmentArchitecture>(architecture: A, snapshot: ReturnType<typeof createPlatformSnapshot>) {
  const platformHash = hashValue(snapshot);
  return Object.assign(architecture, { platformSnapshot: structuredClone(snapshot), platformContractVersion: snapshot.version,
    platformHash, reviewContext: { candidateHash: architecture.candidateHash, platformHash } });
}

test("二百个用例同时失败按原责任与诊断合组，进入修复并完整复评", async t => {
  const f = await fixture(t, {
    onVerify: (_options, report, number) => number === 1 ? { ...report, status: "failed", results: report.results.map(row => ({ ...row, status: "failed", reason: "assertion_mismatch: result" })) } : report,
    onPrompt: async ({ record, payload, submit, respond }) => {
      if (record.role === "planner") {
        const plan = developmentPlan({ requirements: payload.requirements!, design: payload.design! });
        plan.tasks = [{ ...plan.tasks[0]!, files: ["main.mjs", "guard.mjs"], acceptanceIds: payload.design!.acceptance.map(row => row.id) }];
        plan.cases = Array.from({ length: 200 }, (_, index) => ({ ...plan.cases[index % plan.cases.length]!, id: `case_${index}`, taskId: "core" }));
        return submit(plan);
      }
      if (record.role === "reviewer" && objectFields(payload.report).status === "failed") return submit(developmentReview(payload.subjectHash!, {
        verdict: "revise", issues: [{ ...developmentIssue(), taskIds: ["core"], files: ["main.mjs"] }] }));
      return respond();
    },
  });
  const original = f.controller.sessionFactory; let children = 0;
  f.controller.sessionFactory = async options => {
    const tools = fixtureTools(options.customTools);
    if (!tools.submit_repair_patch) return original(options);
    return { sessionFile: join(options.sessionStorage!.directory, "case-repair.jsonl"), async prompt(text) {
      children++;
      const assignment = JSON.parse(text).repairAssignment;
      await tools.submit_repair_patch!.execute("repair", { baseHash: assignment.baseHash,
        issueIds: assignment.issues.map((row: { id: string }) => row.id), summary: "按全部失败证据修复同一责任文件，等待完整回归",
        updates: [{ path: "/files/main.mjs", value: "console.log(JSON.stringify({ok:true}));\n// repaired" }] });
    }, abort() {}, dispose() {} };
  };
  const result = await f.controller.run(f.architecture);
  assert.equal(result.status, "completed", result.summary); assert.equal(result.plan!.cases.length, 200);
  assert.equal(children, 1); assert.equal(result.budgets.corrections, 5);
  const batch = Object.values(result.repairBatches!)[0]!;
  assert.equal(batch.checkpoint.version, 4); assert.equal(batch.checkpoint.issues.length, 2); assert.equal(batch.checkpoint.callLimit, null);
  assert.equal(result.reports[0]!.results.length, 200);
  assert.equal(result.reports.at(-1)!.results.filter(row => row.status === "passed").length, 200);
});

async function contextField<K extends keyof ModelPayload & string>(record: ModelRecord, payload: ModelPayload, section: K): Promise<ModelPayload[K]> {
  if (Object.hasOwn(payload, section)) return payload[section];
  assert.ok(payload.contextSections!.some((item) => item.section === section), `压缩输入必须保留 ${section} 的读取入口`);
  let offset = 0, text = "";
  do {
    const page = JSON.parse(String(toolText((await record.tools.read_development_context!.execute("platform-context", { section, offset, limit: 8000 })))));
    text += page.text; offset = page.nextOffset;
  } while (offset !== null);
  return JSON.parse(String(text));
}

test("纯页面研发保留私有 Node 检查与空动作清单，按现有评审和快照打包", async (t) => {
  const architecture = developmentArchitecture();
  Object.assign(architecture.design, { schemaVersion: 2, profile: "light", connections: [],
    interaction: { defaultEntry: "application", page: true, operations: false, inputs: "本地参数", results: "页面图形",
      persistentData: "无", assistant: { enabled: true, purpose: "解释已展示的结果" } } });
  architecture.contractVersion = 2; architecture.candidateHash = hashValue(architecture.design);
  architecture.review.candidateHash = architecture.candidateHash;
  bindPlatform(architecture, createPlatformSnapshot());
  const files = { "actions.mjs": "export const actions={};", "ui/index.html": disclosurePage + '<script>window.neuma.assistant.setContext({viewId:"tool",title:"Tool",summary:"查看处理结果"})</script>',
    "checks/page.mjs": "import {readFile} from 'node:fs/promises';console.log(JSON.stringify({ok:(await readFile(new URL('../ui/index.html',import.meta.url),'utf8')).includes('<title>Tool</title>')}));" };
  const { controller, executor, sessions } = await fixture(t, { architecture,
    onVerify: async (options, report) => ({ ...report, browserVerified: false, evidenceMode: "node_checks" }),
    onPrompt: async ({ record, payload, submit, respond }) => {
      if (record.role === "planner") {
        const base = developmentPlan(architecture);
        return submit({ ...base, schemaVersion: 2, runtime: "node-action", entrypoint: "actions.mjs",
          tasks: base.tasks.map((task) => ({ ...task, files: Object.keys(files) })),
          cases: base.cases.map((item) => ({ ...item, kind: "node-check", entrypoint: "checks/page.mjs",
            assertions: [{ path: "ok", expectedJson: "true" }] })),
          application: { protocolVersion: 2, runtime: "node-action", entrypoint: "actions.mjs",
            page: { entrypoint: "ui/index.html", browserChecks: disclosureChecks(), assistantCheck: { prompt: "当前展示了什么结果？" }, resources: [{ path: "ui/index.html", sha256: "" }] },
            actions: [], stateVersion: 1, evidenceIds: [] } });
      }
      if (record.role === "developer") {
        for (const [path, content] of Object.entries(files)) await record.tools.write!.execute("page-write", { path, content });
        return submit(developmentWork(payload.task!));
      }
      await respond();
    } });
  const result = await controller.run(architecture);
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(new Set(sessions.map(session => session.role)), new Set(["planner", "developer", "reviewer"]));
  for (const session of sessions) assert.equal(session.options.systemPrompt?.split(HOSTED_PAGE_GUIDE).length, 2, session.role);
  const submitted = result.package!.application!.page!.browserChecks;
  for (const worker of sessions.filter(session => session.role === "developer")) {
    assert.match(worker.options.systemPrompt!, /SVGElement\.hidden/);
    assert.ok(worker.prompts.some(prompt => JSON.stringify(objectFields(prompt).pageAcceptance) === JSON.stringify({ browserChecks: submitted, assistantCheck: { prompt: "当前展示了什么结果？" } })));
  }
  assert.ok(sessions.some(s => s.role === "reviewer" && s.options.systemPrompt?.includes("边缘按钮")));
  assert.ok(sessions.some(s => s.role === "reviewer" && s.options.systemPrompt?.includes("browserVerified=false")));
  assert.deepEqual(result.package!.application!.actions, []);
  assert.deepEqual(result.package!.application!.page!.resources.map((item) => item.path), ["ui/index.html"]);
  assert.ok(result.package!.snapshot.files.some((item) => item.path === "checks/page.mjs"));
  assert.ok(result.package!.application!.page!.resources.every((item) => /^[a-f0-9]{64}$/.test(item.sha256)));
  assert.ok(executor.calls.verify.every((call) => call.cases.every((item) => item.kind === "node-check" && !item.actionId)));
  assert.equal(result.reports!.at(-1)!.browserVerified, false);
  assert.ok(result.package!.application!.evidenceIds.includes(result.reports!.at(-1)!.id));
});

test("研发规划、开发与独立评审接收同一冻结平台事实，评审仍不能联网", async (t) => {
  const snapshot = createPlatformSnapshot(), architecture = bindPlatform(developmentArchitecture(), snapshot), calls: { input: unknown; options: import("../../src/runtime/web-capabilities.mjs").WebRunOptions | undefined }[] = [];
  const { controller, sessions } = await fixture(t, { architecture,
    web: { async fetch(input, options) { calls.push({ input, options }); return { status: "ok", results: [{ url: objectFields(input).url, content: "模拟技术资料" }] }; } },
    onPrompt: async ({ record, payload, respond }) => {
      assert.deepEqual(await contextField(record, payload, "platformSnapshot"), snapshot);
      assert.equal(await contextField(record, payload, "platformContractVersion"), snapshot.version);
      assert.equal(await contextField(record, payload, "platformHash"), architecture.platformHash);
      assert.deepEqual(await contextField(record, payload, "capabilities"), platformCapabilityCatalog(snapshot));
      const guide = String(await contextField(record, payload, "platformGuide"));
      assert.ok(guide.includes(platformTaskBrief(snapshot, undefined, { hostedPage: false })));
      assert.doesNotMatch(guide, /request_requirements|新候选提交|window\.neuma/);
      assert.equal(record.options.systemPrompt!.includes("用户给出网址时先读取网页"), record.role !== "reviewer");
      const access = objectFields(await contextField(record, payload, "roleAccess"));
      assert.equal(access.projectNetwork, true);
      assert.equal(access.publicWeb, record.role !== "reviewer");
      if (record.role === "reviewer") {
        assert.doesNotMatch(record.options.systemPrompt!, /本轮允许公开网页检索/);
        assert.equal(record.tools.web_fetch, undefined); assert.equal(record.tools.web_search, undefined);
      } else {
        for (const name of ["web_search", "web_fetch"])
          assert.equal(record.options.customTools!.filter((tool) => tool.name === name).length, 1);
        const result = JSON.parse(String(toolText((await record.tools.web_fetch!.execute("technical-read", { url: "https://example.com/spec" })))));
        assert.equal(result.status, "ok");
      }
      await respond();
    } });
  const result = await controller.run(architecture);
  assert.equal(result.status, "completed");
  assert.deepEqual([...new Set(sessions.map((item) => item.role))].sort(), ["developer", "planner", "reviewer"]);
  assert.equal(calls.length, 3); assert.ok(calls.every((call) => call.options!.allowNetwork === true));
  assert.deepEqual(result.architecture.platformSnapshot, snapshot);
  assert.equal(result.architecture.platformHash, architecture.platformHash);
});

test("所有研发角色和分页上下文保留版本绑定的完整待验证义务，不将后移事项当作验收通过", async (t) => {
  const snapshot = createPlatformSnapshot(), architecture = bindPlatform(developmentArchitecture(), snapshot);
  const issues = Array.from({ length: 10 }, (_, index) => ({ id: `pending_${index}`, requirementId: `verification_${index}`,
    requirementIds: ["task"], owner: "system", stage: ["development", "activation", "runtime"][index % 3], blocking: false,
    question: `核对第 ${index} 项实际交付能力`, impact: "待实际验证，不能以模拟结果代替。".repeat(150),
    checks: ["platform.deliveryRoutes.managedService"],
    stageDecision: { reason: "当前只核实平台存在受控交付通道，实际功能仍须在指定阶段验证", assessmentId: "pre_frozen" },
    verification: [{ id: `pending_${index}`, status: "verified", message: "仅核实平台通道", evidence: [
      { source: "platform", reference: "platform.deliveryRoutes.managedService", detail: "已提供受控运行通道，不证明本智能体已交付" },
    ] }],
  }));
  const deferred = { assessmentId: "pre_frozen", requirementHash: "d".repeat(64), platformHash: architecture.platformHash,
    hash: hashValue(issues), issues };
  Object.assign(architecture, { deferredVerifications: deferred });
  const roles = new Set();
  const { controller } = await fixture(t, { architecture, onPrompt: async ({ record, payload, respond }) => {
    roles.add(record.role);
    assert.equal(payload.contextTruncated, true, "长待验收记录必须使用分页入口，不能挤占完整上下文预算");
    assert.ok(payload.contextSections!.some((section) => section.section === "deferredVerifications"));
    assert.deepEqual(await contextField(record, payload, "deferredVerifications"), deferred);
    assert.match(record.options.systemPrompt!, /不能当作已验证证据/);
    assert.match(record.options.systemPrompt!, /未知硬件、缺少平台通道或第三方契约不能靠后移阶段放行/);
    if (record.role === "planner") {
      payload.requirements = await contextField(record, payload, "requirements");
      Reflect.deleteProperty(payload, "design"); payload.design = await contextField(record, payload, "design");
    }
    if (record.role === "developer") { Reflect.deleteProperty(payload, "task"); payload.task = await contextField(record, payload, "task"); }
    await respond();
  } });
  const result = await controller.run(architecture);
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual([...roles].sort(), ["developer", "planner", "reviewer"]);
  assert.deepEqual(result.architecture.deferredVerifications, deferred);
});

test("研发不接受与已评估摘要不一致的平台事实，启动模型前阻止篡改快照", async (t) => {
  const architecture = bindPlatform(developmentArchitecture(), createPlatformSnapshot());
  architecture.platformSnapshot.network.allowNetwork = false;
  const { controller, sessions } = await fixture(t, { architecture });
  const result = await controller.run(architecture);
  assert.equal(result.status, "failed"); assert.equal(result.delivery, "blocked");
  assert.match(result.summary, /平台事实契约无效/); assert.equal(sessions.length, 0);
});

test("批准后的交互选择冲突或契约漂移在首个研发会话前拦截", async t => {
  const original = developmentArchitecture();
  const design = validDesign(original.requirements, { schemaVersion: 2, connections: [], profile: "custom",
    interaction: { defaultEntry: "conversation", page: false, operations: true, inputs: "输入", results: "结果", persistentData: "无" } });
  const candidateHash = designHash(design);
  const source = developmentArchitecture({ design, candidateHash, contractVersion: 2, review: passingReview(candidateHash) });
  for (const change of ["page", "runtime", "missing"]) {
    const architecture = bindPlatform(structuredClone(source), createPlatformSnapshot());
    if (change === "runtime") Object.assign(architecture, { runtimeCapabilities: { hash: "a".repeat(64), version: 1 } });
    else Object.assign(architecture.draft, { interaction: { ...design.interaction, operations: ["操作"], page: true } });
    if (change === "missing") {
      Reflect.deleteProperty(architecture.design, "interaction");
      architecture.candidateHash = designHash(architecture.design);
      architecture.review.candidateHash = architecture.candidateHash;
      architecture.reviewContext.candidateHash = architecture.candidateHash;
    }
    const f = await fixture(t, { architecture });
    const result = await f.controller.run(architecture);
    assert.equal(result.delivery, "blocked");
    assert.match(result.summary, /交付选择|运行能力契约/);
    assert.equal(f.sessions.length, 0);
    assert.equal(f.executor.calls.probe.length, 0);
  }
});

test("同版候选在派单后收紧需求权限时，工具执行前复核来源且不消耗内容退回", async t => {
  const architecture = bindPlatform(developmentArchitecture(), createPlatformSnapshot());
  const current = structuredClone(architecture);
  let calls = 0, denied = false;
  const f = await fixture(t, { architecture, getArchitecture: async () => current,
    web: { async fetch() { calls++; throw new Error("不应联网"); } },
    onPrompt: async ({ record, respond }) => {
      current.requirements.push({ id: "offline", text: "禁止联网" });
      await assert.rejects(record.tools.web_fetch!.execute("changed", { url: "https://example.com/spec" }), /联网政策/);
      denied = true;
      await respond();
    } });
  const result = await f.controller.run(architecture);
  assert.equal(denied, true);
  assert.equal(calls, 0);
  assert.equal(result.delivery, "blocked");
  assert.equal(result.package, null);
  assert.equal(Object.values(result.retryPolicy!.content).reduce((n, row) => n + row.count, 0), 0);
});

test("研发联网必须同时满足冻结平台许可和本轮需求，拒绝前不调用网络底座", async (t) => {
  for (const policy of ["snapshot", "requirements"]) await t.test(policy, async (child) => {
    const snapshot = createPlatformSnapshot({ allowNetwork: policy !== "snapshot" });
    const architecture = bindPlatform(developmentArchitecture(), snapshot);
    if (policy === "requirements") architecture.requirements.push({ id: "offline", text: "禁止联网", ...{ source: "user" } });
    let calls = 0;
    const refusedRequest = async () => { calls++; throw new Error("不允许发出网络请求"); };
    const { controller, sessions } = await fixture(child, { architecture,
      web: new WebCapabilities({ lookup: refusedRequest, requestPublic: refusedRequest, fetchImpl: refusedRequest }),
      onPrompt: async ({ record, payload, respond }) => {
        assert.deepEqual(await contextField(record, payload, "platformSnapshot"), snapshot);
        const access = objectFields(await contextField(record, payload, "roleAccess"));
        assert.equal(access.projectNetwork, false);
        assert.equal(access.publicWeb, false);
        assert.doesNotMatch(String(await contextField(record, payload, "platformGuide")), /本轮允许公开网页检索/);
        if (record.role !== "reviewer") {
          assert.ok(record.tools.web_fetch, "宿主在工具入口执行授权判断");
          await assert.rejects(record.tools.web_fetch.execute("offline-read", { url: "https://example.com/spec" }), /不联网/);
        } else assert.equal(record.tools.web_fetch, undefined);
        await respond();
      } });
    const result = await controller.run(architecture);
    assert.equal(result.status, "completed", result.summary);
    assert.equal(calls, 0); assert.ok(sessions.some((item) => item.role === "developer"));
    for (const { options, role } of sessions) {
      assert.doesNotMatch(options.systemPrompt!, /用户给出网址时先读取网页|本轮允许公开网页检索/);
      assert.match(options.systemPrompt!, /禁止网页检索和外部业务请求/);
      if (role !== "reviewer") for (const tool of options.customTools!.filter(item => item.name.startsWith("web_")))
        assert.match(tool.description, /本轮禁止/);
    }
  });
});

test("解析、统计与展示沿真实入口交接，丢掉零值须由统计任务修复后重验", async t => {
  const native = new DevelopmentExecutor(), availability = await native.probe();
  if (!availability.available) { t.skip(availability.reason); return; }
  const rows = [
    { id: "parse", text: "解析逗号分隔的数值，空白为 null，保留 0", expected: { rows: [0, null, 2] } },
    { id: "avg", text: "只跳过空值，计算所有数值的平均数", expected: { mean: 1 } },
    { id: "display", text: "将平均数格式化为文本", expected: { shown: "1" } },
  ];
  const requirements = rows.map(({ id, text }) => ({ id, text })), input = JSON.stringify({ csv: "0,,2" });
  const design = validDesign(requirements, { schemaVersion: 2, profile: "custom", connections: [],
    interaction: { defaultEntry: "conversation", page: false, operations: true, inputs: "原始文本", results: "平均数", persistentData: "不保存" },
    acceptance: rows.map(({ id, expected }) => ({ id, kind: "success" as const, requirementIds: [id], input, expected: JSON.stringify(expected) })) });
  const candidateHash = designHash(design);
  const architecture = developmentArchitecture({ requirements, design, candidateHash, contractVersion: 2, review: passingReview(candidateHash) });
  const plan: DevelopmentPlan = { schemaVersion: 2, runtime: "node-action", entrypoint: "main.mjs", summary: "顺序交付解析、平均数和展示",
    tasks: rows.map(({ id, text }, i) => ({ id, title: text, description: text, requirementIds: [id], acceptanceIds: [id],
      files: ["main.mjs", id + ".mjs"], dependsOn: i ? [rows[i - 1]!.id] : [] })),
    application: { protocolVersion: 2, runtime: "node-action", entrypoint: "main.mjs", page: null, stateVersion: 1, evidenceIds: [],
      actions: rows.map(({ id, text, expected }) => ({ id, title: text, connectionIds: [],
        inputSchema: { type: "object", properties: { csv: { type: "string" } }, required: ["csv"], additionalProperties: false },
        outputSchema: { type: "object", properties: { [Object.keys(expected)[0]!]: {} }, required: Object.keys(expected), additionalProperties: false } })) },
    cases: rows.map(({ id, expected }) => ({ id: "case_" + id, kind: "action", taskId: id, actionId: id, acceptanceId: id, input, mocks: [],
      assertions: [{ path: "", expectedJson: JSON.stringify(expected) }] })) };
  let attempts = 0;
  const historyReports: string[][] = [];
  const f = await fixture(t, { architecture, onProbe: options => native.probe(options), onVerify: options => native.verify(options),
    onPrompt: async ({ record, payload, submit, respond }) => {
      if (record.role === "planner") return submit(plan);
      if (record.role === "reviewer") return respond();
      const task = payload.task!, id = task.id;
      if (id === "avg") {
        const page = JSON.parse(toolText(await record.tools.read_development_history!.execute("reports", { requests: [{ section: "reports", limit: 10000 }] }))).results[0];
        const reports = JSON.parse(page.text) as { id: string }[];
        historyReports.push(reports.map(row => row.id));
      }
      const source = id === "parse"
        ? 'export function parse({csv}) { return {rows:csv.split(",").map(v=>v.trim()===""?null:Number(v))}; }'
        : id === "avg"
          ? `import {parse} from "./parse.mjs"; export function avg(input) { const v=parse(input).rows.filter(${++attempts === 1 ? "Boolean" : "n=>n!==null"}); return {mean:v.reduce((a,b)=>a+b,0)/v.length}; }`
          : 'import {avg} from "./avg.mjs"; export function display(input) { return {shown:String(avg(input).mean)}; }';
      const ids = rows.slice(0, 1 + rows.findIndex(row => row.id === id)).map(row => row.id);
      await record.tools.write!.execute("module", { path: id + ".mjs", content: source });
      await record.tools.write!.execute("entry", { path: "main.mjs", content:
        ids.map(name => `import {${name}} from "./${name}.mjs";`).join("\n") + `\nexport const actions={${ids.join(",")}};` });
      return submit(developmentWork(task, { summary: id + ".mjs " + task.description }));
    } });
  const result = await f.controller.run(architecture);
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(result.reports.map(r => [r.taskId, r.status, r.results.length]), [
    ["parse", "passed", 1], ["avg", "failed", 2], ["avg", "passed", 2], ["display", "passed", 3], [null, "passed", 3],
  ]);
  assert.deepEqual(result.reports[1]!.results[1]!.actual, { mean: 2 });
  assert.deepEqual(result.reports.at(-1)!.results.map(r => r.actual), rows.map(row => row.expected));
  const [, avg, display] = f.sessions.filter(s => s.role === "developer");
  assert.equal(avg!.prompts.length, 2);
  assert.deepEqual(historyReports, [[result.reports[0]!.id], [result.reports[0]!.id, result.reports[1]!.id]]);
  assert.equal(objectFields(avg!.prompts[0]!.handoffs![0]).authorNeedsReview, false);
  const changed = objectFields(avg!.prompts[1]!.handoffs![0]);
  assert.deepEqual(changed.changedSinceHandoff, ["main.mjs"]);
  assert.equal(changed.authorNeedsReview, true);
  assert.equal(objectFields(changed.verification).matchesCurrentFiles, false);
  assert.deepEqual(display!.payload!.handoffs!.map(h => h.taskId), ["avg"]);
  const proof = objectFields(objectFields(display!.payload!.handoffs![0]).verification);
  assert.equal(proof.reportId, result.reports[2]!.id);
  assert.equal(proof.matchesCurrentFiles, true);
});

test("已批准计划中的上游用例变化会重验直接和间接依赖，保留无关任务进度及原计数", async t => {
  const { controller, architecture } = await fixture(t), record = await controller.run(architecture);
  assert.equal(record.status, "completed");
  const old = record.plan!, guard = old.tasks[1]!;
  old.tasks.push({ ...guard, id: "display", dependsOn: ["guard"], files: ["display.mjs"] },
    { ...guard, id: "independent", dependsOn: [], files: ["independent.mjs"] });
  for (const task of old.tasks.slice(2))
    record.tasks.push({ ...task, taskHash: hashValue(task), attempts: 2, turns: 4, repairs: 1, status: "verified", nextAction: "done" });
  record.planHash = hashValue(old);
  const plan = structuredClone(old), before = record.tasks.map(task => [task.attempts, task.repairs, task.turns]);
  plan.cases[0]!.input += " 0,,2";
  await callFixture(controller.acceptPlan, controller, [{ record }, plan, hashValue(plan)]);
  assert.deepEqual(record.tasks.map(task => task.status), ["pending", "pending", "pending", "verified"]);
  assert.ok(record.tasks.slice(0, 3).every(task => task.nextAction === "verify" && !task.verifiedCodeHash));
  assert.deepEqual(record.tasks.map(task => [task.attempts, task.repairs, task.turns]), before);
  assert.equal(record.reports.length, 3);
});

test("两个任务使用独立会话，交接保留结果，评审均为全新只读会话", async (t) => {
  const { controller, sessions, architecture, executor, dataDir } = await fixture(t);
  const result = await controller.run(architecture);
  const dataRoot = await realpath(dataDir);
  assert.equal(result.status, "completed"); assert.equal(result.delivery, "needs_development");
  assert.deepEqual(sessions.map((item) => item.role), ["planner", "reviewer", "developer", "reviewer", "developer", "reviewer", "reviewer"]);
  assert.ok(sessions.every((item) => item.options.maxOutputTokens === { planner: 8192, developer: 16384, reviewer: 4096 }[item.role]));
  assert.ok(sessions.every((item) => item.options.reasoningMode === (item.role === "reviewer" ? "off" : "auto")));
  assert.ok(sessions.every((item) => item.lastSubmission?.terminate === true && item.autoCompactionEnabled === false));
  assert.ok(sessions.every((session) => session.options.dataDir === join(dataRoot, "agents", architecture.agentId)));
  assert.ok(sessions.every((session) => session.options.cwd === join(dataRoot, "agents", architecture.agentId, "development", "workspaces", result.id, "code")));
  assert.equal(result.package!.snapshot.agentId, architecture.agentId);
  assert.equal(result.package!.snapshot.path, join(dataRoot, "agents", architecture.agentId, "development", "snapshots", result.package!.codeHash));
  assert.equal(JSON.parse(String(await readFile(join(dataDir, "agents", architecture.agentId, "development", "records", `${result.id}.json`), "utf8"))).id, result.id);
  const developers = sessions.filter((item) => item.role === "developer"), reviews = sessions.filter((item) => item.role === "reviewer");
  assert.notEqual(developers[0]!.session, developers[1]!.session);
  assert.equal(developers[0]!.prompts.length, 1); assert.equal(developers[1]!.prompts.length, 1);
  assert.equal(developers[0]!.payload!.task!.id, "core"); assert.equal(developers[1]!.payload!.task!.id, "guard");
  assert.equal(developers[1]!.payload!.handoffs![0]!.taskId, "core");
  assert.equal(developers[1]!.payload!.handoffs![0]!.codeHash, result.handoffs![0]!.codeHash);
  const upstream = objectFields(developers[1]!.payload!.handoffs![0]);
  assert.equal(objectFields(upstream.verification).reportId, result.reports![0]!.id);
  assert.equal(objectFields(upstream.verification).codeHash, result.tasks[0]!.verifiedCodeHash);
  assert.equal(upstream.fileStatus, "unchanged");
  const current = result.verifiedSnapshot!, task = result.tasks[1]!;
  const project = (files = current.files) => developmentHandoffs(result, task, { files, hash: developmentSnapshotHash(files) })[0]!;
  const other = project(current.files.map(file => file.path === "guard.mjs" ? { ...file, hash: "c".repeat(64) } : file));
  assert.equal(objectFields(other).fileStatus, "unchanged");
  assert.equal(objectFields(objectFields(other).verification).matchesCurrentFiles, true);
  const patch = project(current.files.map(file => file.path === "main.mjs" ? { ...file, hash: "d".repeat(64) } : file));
  assert.equal(objectFields(patch).authorNeedsReview, true);
  assert.equal(objectFields(objectFields(patch).verification).matchesCurrentFiles, false);
  const checkpoint = structuredClone(result);
  Object.assign(checkpoint.handoffs[0]!, { continue: true, codeHash: "e".repeat(64) });
  checkpoint.tasks[0]!.status = "pending";
  const partial = objectFields(developmentHandoffs(checkpoint, task, current)[0]);
  assert.equal(partial.verification, null);
  assert.equal(partial.fileStatus, "unknown");
  assert.equal(partial.authorNeedsReview, true);
  assert.equal(developers[1]!.session!.messages.filter((item) => item.role === "user").length, 1);
  assert.equal(new Set(reviews.map((item) => item.session)).size, reviews.length);
  assert.ok(reviews.every((item) => !item.tools.write_code_file && !item.tools.run_development_checks));
  assert.ok(!sessions[0]!.tools.write_code_file, "规划会话只读");
  assert.ok(sessions.every((item) => item.disposed));
  assert.deepEqual(executor.calls.verify.map((item) => item.cases.length), [2, 4, 4], "任务验收包含前面任务的回归测试，最后整体验收");
  assert.equal(result.package!.codeHash, result.reports!.at(-1)!.codeHash);
  assert.equal(result.package!.planHash, hashValue(result.plan));
  assert.equal(result.package!.verificationId, result.reports!.at(-1)!.id);
  assert.deepEqual(result.tasks.map((item) => item.status), ["verified", "verified"]);
});

test("思考模型研发各角色实际使用模型最高输出额度，原思考模式和计数规则继续适用", async (t) => {
  const { controller, architecture, sessions } = await fixture(t);
  controller.config = { llmConfigured: true, chatUrl: "https://api.xiaomimimo.com/v1/chat/completions",
    model: "mimo-v2.6-pro", apiKey: "fixture-only" };
  assert.equal((await controller.run(architecture)).status, "completed");
  assert.deepEqual(new Set(sessions.map((item) => item.role)), new Set(["planner", "developer", "reviewer"]));
  for (const item of sessions) {
    assert.equal(item.options.maxOutputTokens, 131072);
    assert.equal(item.options.reasoningMode, item.role === "reviewer" ? "off" : "auto");
  }
});

test("独立研发评审请求关闭可选思考后，长度不足仍不能接受阶段结果", async (t) => {
  const { controller, architecture, sessions, executor } = await fixture(t, { onPrompt: async ({ record, respond }) => {
    if (record.role === "reviewer") { record.stopReason = "length"; return; }
    await respond();
  } });
  const result = await controller.run(architecture);
  assert.equal(result.status, "failed"); assert.equal(result.diagnostic!.reason, "repeated_tool_error");
  assert.equal(result.diagnostic!.role, "reviewer"); assert.equal(result.plan, null); assert.equal(result.package, null);
  assert.deepEqual(sessions.map((item) => item.options.reasoningMode), ["auto", "off"] as const);
  assert.equal(sessions[1]!.options.maxOutputTokens, 4096); assert.equal(sessions[1]!.prompts.length, 4);
  assert.equal(executor.calls.verify.length, 0);
});

test("研发分别保存重试耗尽、截断和重连成功后响应流中断的原因", async (t) => {
  for (const [outcome, reason] of [["retry", "api_unavailable"], ["truncated", "repeated_tool_error"], ["stream", "api_stream_interrupted"]])
    await t.test(outcome, async (child) => {
      const { controller, architecture } = await fixture(child, { onPrompt: async ({ record, emit }) => {
        assert.equal(record.role, "planner");
        if (outcome === "stream") {
          emit({ type: "auto_retry_start", attempt: 1, errorMessage: "ECONNRESET" });
          emit({ type: "auto_retry_end", success: true });
          throw new Error("Stream ended without finish_reason private-key-fixture");
        }
        if (outcome === "truncated") { record.stopReason = "length"; return; }
        emit({ type: "auto_retry_start", attempt: 5, errorMessage: "503 Service unavailable private-key-fixture" });
        emit({ type: "auto_retry_end", success: false, finalError: "503 Service unavailable private-key-fixture" });
      } });
      const result = await controller.run(architecture);
      assert.equal(result.status, "failed");
      assert.equal(result.diagnostic!.reason, reason);
      assert.equal(result.diagnostic!.role, "planner");
      assert.equal(result.diagnostic!.phase, "planning");
      assert.doesNotMatch(result.summary, /检查连接/);
      assert.doesNotMatch(JSON.stringify(result), /private-key-fixture/);
      assert.deepEqual((await controller.get(architecture.agentId))!.diagnostic!, result.diagnostic);
    });
});

test("研发重连期间发生取凭据超时，读回本次传输统计和实际重试数", async (t) => {
  const transport = { phase: "auth", idleTimeoutMs: 24_000, elapsedMs: 24_015,
    firstResponseMs: null, lastDataMs: null, chunkCount: 0, receivedBytes: 0 };
  const { controller, architecture, config, controllers } = await fixture(t, { onPrompt: ({ emit }) => {
    emit({ type: "auto_retry_start", attempt: 1, errorMessage: "ECONNRESET" });
    throw new ProviderError("upstream-fixture", { stage: "llm", reason: "api_idle_timeout", ...transport, raw: "upstream-fixture" });
  } });
  await controller.run(architecture);
  const restored = new DevelopmentController(config); controllers.push(restored);
  const saved = await restored.get(architecture.agentId);
  assert.equal(saved?.status, "failed");
  assert.deepEqual(saved.diagnostic, { stage: "model", phase: "planning", role: "planner",
    reason: "api_idle_timeout", retries: 1, modelTransport: transport });
  assert.match(saved.summary!, /等待 Google Cloud 本机凭据超时/);
  assert.doesNotMatch(JSON.stringify(saved), /upstream-fixture/);
});

test("旧研发模型失败记录缺少传输统计时原样读回，损坏的新字段会被拒绝", async (t) => {
  const { controller, architecture, config, controllers } = await fixture(t, {
    onPrompt: () => { throw new Error("ECONNRESET"); },
  });
  const run = await controller.run(architecture);
  const diagnostic = { stage: "model", phase: "planning", role: "planner", reason: "api_connection", retries: 0 };
  const legacy = await controller.store.save({ ...run, diagnostic });
  const restored = new DevelopmentController(config); controllers.push(restored);
  assert.deepEqual((await restored.get(architecture.agentId))?.diagnostic, diagnostic);
  assert.deepEqual(await restored.store.getRun(run.id), legacy);
  assert.throws(() => readDevelopmentRunRecord({ ...legacy, diagnostic: { ...diagnostic, modelTransport: { elapsedMs: -1 } } }), InputError);
});

test("规划、开发与评审均记录执行前拒绝，且不保存旧版工具回执中的原始参数", async (t) => {
  for (const role of ["planner", "developer", "reviewer"]) await t.test(role, async (child) => {
    const { controller, architecture } = await fixture(child, { onPrompt: async ({ record, emit, respond }) => {
      if (record.role === role) {
        const toolName = submissionNames[role];
        emit({ type: "tool_execution_start", toolName, toolCallId: "sdk-rejected", args: { summary: "PRIVATE_ARGUMENT_VALUE" } });
        emit({ type: "tool_execution_end", toolName, toolCallId: "sdk-rejected", isError: true,
          result: { content: [{ type: "text", text: 'Validation failed\nReceived arguments: PRIVATE_ARGUMENT_VALUE' }] } });
      }
      await respond();
    } });
    const result = await controller.run(architecture);
    assert.equal(result.status, "completed", result.summary);
    assert.ok(result.submissionCounts![role]!.rejected > 0);
    assert.ok(result.submissionCounts![role]!.accepted > 0);
    assert.ok(result.submissionAttempts!.some((item) => item.role === role && item.stage === "sdk"));
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ARGUMENT_VALUE|Received arguments/);
    const stored = readDevelopmentRunRecord(await controller.store.getRun(result.id));
    assert.deepEqual(stored!.submissionCounts!, result.submissionCounts);
    assert.doesNotMatch(JSON.stringify(stored), /PRIVATE_ARGUMENT_VALUE|Received arguments/);
  });
});

test("同一任务失败修复保留开发会话，原始测试证据完整进入修复输入", async (t) => {
  const { controller, sessions, architecture } = await fixture(t, {
    onVerify: (_options, report, number) => number === 1 ? failReport(report, "unique-actual-output") : report,
    onPrompt: async ({ record, respond, payload }) => {
      if (record.role === "reviewer" && payload.mode === "task") {
        const developer = sessions.findLast((item) => item.role === "developer" && item.payload!.task!.id === payload.task!.id);
        assert.equal(developer!.disposed!, false, "验收期间保留当前开发会话");
        await assert.rejects(developer!.tools!.write_code_file!.execute("late-write", { path: "main.mjs", content: "late" }), /当前阶段/);
      }
      await respond();
    },
  });
  const result = await controller.run(architecture);
  assert.equal(result.status, "completed");
  const developers = sessions.filter((item) => item.role === "developer");
  assert.equal(developers.length, 2); assert.equal(developers[0]!.prompts.length, 2);
  assert.deepEqual(developers[0]!.prompts[1]!.feedback!.report, result.reports[0]);
  assert.equal(developers[0]!.prompts[1]!.feedback!.report!.results[0]!.stderr, "unique-actual-output-stderr");
  assert.deepEqual(developers[0]!.prompts[1]!.feedback!.report!.results[0]!.actual, { error: "unique-actual-output" });
  assert.equal(result.reviews![1]!.verdict, "pass", "模拟评审误判通过也不能覆盖真实测试失败");
  assert.equal(result.tasks![0]!.repairs, 1); assert.equal(result.tasks![0]!.attempts, 2);
  assert.equal(result.budgets.corrections, 5);
});

test("整体验收失败创建新修复任务与新会话，携带完整失败证据再做整体验收", async (t) => {
  const { controller, sessions, architecture, executor } = await fixture(t, {
    onVerify: (_options, report, number) => number === 3 ? failReport(report, "integration-regression") : report,
  });
  const result = await controller.run(architecture);
  assert.equal(result.status, "completed");
  const developers = sessions.filter((item) => item.role === "developer");
  assert.equal(developers.length, 3); assert.equal(new Set(developers.map((item) => item.session)).size, 3);
  assert.equal(developers[2]!.payload!.task!.integration, true);
  assert.deepEqual(developers[2]!.payload!.feedback!.report, result.reports[2]);
  assert.equal(developers[2]!.payload!.feedback!.report!.mode, "integration");
  const integration = sessions.filter(row => row.role === "reviewer" && (row.payload?.mode === "integration" || row.payload?.task?.integration));
  assert.deepEqual(integration.map(row => objectFields(row.payload?.reviewRound).round), [undefined, 2, 3]);
  assert.deepEqual(objectFields(integration[2]!.payload!.reviewRound).changedFiles, []);
  assert.equal(result.tasks.length, 3); assert.ok(result.tasks.every((item) => item.status === "verified"));
  assert.equal(result.budgets.integrationRepairs, 1); assert.equal(result.budgets.corrections, 5);
  assert.equal(executor.calls.verify.length, 5); assert.equal(result.reports!.at(-1)!.mode, "integration");
});

test("交付启动失败把原始证据交给新修复会话，扣一次预算并重新完整验收", async (t) => {
  const { controller, sessions, architecture, executor } = await fixture(t);
  const activations: DevelopmentRunRecord[] = [];
  const smoke = { status: "failed", summary: "模拟交付入口输出不符合协议", results: [{
    caseId: "runtime_start", input: "实际启动输入", status: "failed", exitCode: 1,
    stdout: "unique-smoke-stdout", stderr: "unique-smoke-stderr", reason: "stdout_must_be_one_json_value",
    actual: { output: "wrong" }, expected: { output: "structured-json" },
  }] };
  const result = await controller.run(architecture, { activate: async (record) => {
    activations.push(record);
    if (activations.length === 1) return { delivery: "blocked", summary: "需要修复启动问题", repair: smoke };
    return { delivery: "ready", summary: "模拟运行检查通过", runtimeCheck: { status: "passed", codeHash: record.package!.codeHash } };
  } });
  assert.equal(result.status, "completed"); assert.equal(result.delivery, "ready"); assert.equal(activations.length, 2);
  const developers = sessions.filter((item) => item.role === "developer");
  assert.equal(developers.length, 3); assert.equal(new Set(developers.map((item) => item.session)).size, 3);
  const repair = developers[2]!.payload;
  assert.equal(repair!.task!.integration, true); assert.equal(repair!.feedback!.report!.mode, "runtime");
  assert.deepEqual(repair!.feedback!.report!.results, smoke.results);
  assert.equal(repair!.feedback!.report!.codeHash, activations[0]!.package!.codeHash);
  assert.equal(objectFields(repair!.remaining!.contentRejections).integration, 1); assert.equal(repair!.remaining!.modelRequests, "usage-only");
  assert.equal(result.budgets.corrections, 5); assert.equal(result.budgets.integrationRepairs, 1);
  assert.equal(result.reports.filter((report) => report.mode === "runtime").length, 1);
  assert.equal(executor.calls.verify.length, 5);
  assert.deepEqual(executor.calls.verify.slice(-2).map((call) => call.cases.map((item) => item.id)),
    [result.plan!.cases.map((item) => item.id), result.plan!.cases.map((item) => item.id)]);
  assert.equal(result.reports!.at(-1)!.mode, "integration"); assert.equal(result.reports!.at(-1)!.status, "passed");
  assert.equal(result.package!.verificationId, result.reports!.at(-1)!.id);
  assert.notEqual(activations[0]!.package!.codeHash, result.package!.codeHash);
  assert.equal(objectFields(result.runtimeCheck).codeHash, result.package!.codeHash);
});

test("阶段性保存继续原会话并保留当前任务和累计回合，不提前验收", async (t) => {
  let continued = false;
  const { controller, sessions, architecture, executor } = await fixture(t, {
    onPrompt: async ({ record, payload, submit, write, respond }) => {
      if (record.role === "developer" && !continued) {
        continued = true; await write();
        return submit(developmentWork(payload.task!, { continue: true, nextAction: "继续完成当前任务的输入检查" }));
      }
      await respond();
    },
  });
  const result = await controller.run(architecture);
  assert.equal(result.status, "completed");
  const developers = sessions.filter((item) => item.role === "developer");
  assert.equal(developers.length, 2);
  assert.equal(developers[0]!.prompts[0]!.task!.id, developers[0]!.prompts[1]!.task!.id);
  assert.equal(developers[0]!.prompts.length, 2);
  assert.equal(developers[0]!.prompts[1]!.handoffs![0]!.continue, true);
  assert.equal(developers[0]!.prompts[1]!.task!.turns, 1, "输入显示提交本轮之前的累计次数，实际调用在请求前记账");
  assert.equal(result.tasks![0]!.turns, 2); assert.equal(result.budgets.corrections, 6);
  assert.equal(executor.calls.verify.length, 3);
});

test("上下文接近上限时仍使用原会话，失败证据和预算保持连续", async (t) => {
  const { controller, sessions, architecture } = await fixture(t, {
    onVerify: (_options, report, number) => number === 1 ? failReport(report, "context-repair") : report,
    onPrompt: async ({ record, respond }) => {
      if (record.role === "developer") record.usagePercent = 70;
      await respond();
    },
  });
  const result = await controller.run(architecture);
  assert.equal(result.status, "completed");
  const developers = sessions.filter((item) => item.role === "developer");
  assert.equal(developers.length, 2); assert.equal(developers[0]!.prompts.length, 2);
  assert.equal(developers[0]!.payload!.task!.id, "core");
  assert.equal(developers[0]!.payload!.task!.turns, 1); assert.equal(objectFields(developers[0]!.payload!.remaining!.contentRejections)["task:core"], 1);
  assert.deepEqual(developers[0]!.payload!.feedback!.report, result.reports[0]);
  assert.equal(developers[0]!.disposed, true);
});

test("开发请求超过旧回合上限仍在原任务继续，实际请求累计保留", async (t) => {
  const { controller, architecture, sessions, executor } = await fixture(t, {
    limits: { developerTurns: 2 },
    onPrompt: async ({ record, payload, submit, respond, write }) => {
      if (record.role !== "developer") return respond();
      await write(); return submit(developmentWork(payload.task!, { continue: record.prompts.length < 3, nextAction: "继续同一任务" }));
    },
  });
  const result = await controller.run(architecture);
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.tasks![0]!.turns, 3); assert.ok(result.package); assert.equal(executor.calls.verify.length, 3);
  assert.equal(sessions.filter((item) => item.role === "developer").flatMap((item) => item.prompts).length, 6);
});

test("一次会话内部的多个模型回合只记用量，合法提交仍继续真实验收", async (t) => {
  const { controller, architecture, sessions, executor } = await fixture(t, {
    limits: { developerTurns: 2 },
    onPrompt: async ({ record, respond, emit }) => {
      await respond();
      if (record.role === "developer") for (let index = 0; index < 3; index++) emit({ type: "turn_end" });
    },
  });
  const result = await controller.run(architecture);
  assert.equal(result.status, "completed", result.summary); assert.ok(result.package); assert.equal(executor.calls.verify.length, 3);
  assert.ok(result.tasks![0]!.turns > 2); assert.equal(sessions.find!((item) => item.role === "developer")!.aborted, false);
});

test("取消中迟到提交和文件写入被拒绝，状态不会变成完成", { timeout: 10_000 }, async (t) => {
  const entered = deferred(), release = deferred(); let rejected = 0;
  const { controller, sessions, architecture } = await fixture(t, {
    onPrompt: async ({ record, payload, submit, respond }) => {
      if (record.role !== "developer") return respond();
      record.release = release.resolve; entered.resolve!(); await release.promise;
      await assert.rejects(submit(developmentWork(payload.task!)), { name: "AbortError" }); rejected++;
      await assert.rejects(record.tools.write_code_file!.execute("late", { path: "main.mjs", content: "late" }), { name: "AbortError" }); rejected++;
    },
  });
  const pending = controller.run(architecture); await entered.promise;
  assert.equal(controller.has(architecture.agentId), true);
  const cancellation = controller.cancel(architecture.agentId);
  const [result, cancelled] = await Promise.all([pending, cancellation]);
  assert.equal(rejected, 2); assert.equal(result.status, "cancelled"); assert.equal(result.delivery, "blocked");
  assert.equal(result.package, null); assert.equal(cancelled.cancelled, true);
  assert.equal((await controller.store.get(architecture.agentId))!.status!, "cancelled");
  assert.equal(controller.has(architecture.agentId), false); assert.ok(sessions.every((item) => item.disposed));
});

test("最终完成记录写入过程中取消，迟到的完成写入不能覆盖取消", { timeout: 10_000 }, async (t) => {
  const entered = deferred(), release = deferred();
  const { controller, architecture } = await fixture(t);
  const save = controller.store.save.bind(controller.store);
  Reflect.set(controller.store, "save", async (record: unknown, options: Parameters<typeof save>[1]) => {
    if (objectFields(record).status === "completed") { entered.resolve!(); await release.promise; }
    return save(record, options);
  });
  const pending = controller.run(architecture); await entered.promise;
  const cancelled = controller.cancel(architecture.agentId); release.resolve!();
  const [result, cancellation] = await Promise.all([pending, cancelled]);
  assert.equal(result.status, "cancelled"); assert.equal(result.delivery, "blocked");
  assert.equal(cancellation.development!.status, "cancelled");
  assert.equal((await controller.store.get(architecture.agentId))!.status!, "cancelled");
});

test("任务修复扣预算与修复调度必须在同一个持久检查点完成", async (t) => {
  const { controller, architecture } = await fixture(t, { onVerify: (_options, report, number) => number === 1 ? failReport(report) : report });
  const checkpoints: DevelopmentRunRecord[] = [], save = controller.store.save.bind(controller.store);
  Reflect.set(controller.store, "save", async (record: unknown, options: Parameters<typeof save>[1]) => {
    const saved = await save(record, options); checkpoints.push(readDevelopmentRunRecord(saved)); return saved;
  });
  const result = await controller.run(architecture);
  assert.equal(result.status, "completed");
  const debited = checkpoints.find((record) => record.tasks[0]?.repairs === 1);
  assert.ok(debited);
  assert.equal(debited.tasks[0]!.nextAction, "implement", "预算已扣时必须已经记录修复，重启不能再次验收并重复扣款");
  assert.equal(debited.tasks[0]!.attempts, 2);
  assert.equal(debited.budgets.corrections, 5);
});

test("整体验收修复扣预算与创建修复任务必须在同一个持久检查点完成", async (t) => {
  const { controller, architecture } = await fixture(t, { onVerify: (_options, report, number) => number === 3 ? failReport(report) : report });
  const checkpoints: DevelopmentRunRecord[] = [], save = controller.store.save.bind(controller.store);
  Reflect.set(controller.store, "save", async (record: unknown, options: Parameters<typeof save>[1]) => {
    const saved = await save(record, options); checkpoints.push(readDevelopmentRunRecord(saved)); return saved;
  });
  const result = await controller.run(architecture);
  assert.equal(result.status, "completed");
  const debited = checkpoints.find((record) => record.budgets.integrationRepairs === 1);
  assert.ok(debited!.tasks!.some((task) => task.integration && task.status === "pending"), "重启时必须能找到已经扣费的修复任务");
  assert.equal(debited!.budgets!.corrections, 5);
});

test("重启恢复已经扣减的修复预算和任务回合，不重做规划或复用旧会话", async (t) => {
  const { controller, sessions, architecture, config, dataDir, controllers } = await fixture(t, {
    onVerify: (_options, report, number) => number === 1 ? failReport(report) : report,
    onPrompt: async ({ record, respond }) => {
      if (record.role === "developer" && record.prompts.length === 2) {
        record.stopReason = "error"; record.errorMessage = "固定模拟进程在修复回合中断"; return;
      }
      await respond();
    },
  });
  const stopped = await controller.run(architecture);
  assert.equal(stopped.status, "failed"); assert.equal(stopped.budgets.corrections, 5);
  assert.equal(stopped.tasks![0]!.repairs, 1); assert.equal(stopped.tasks![0]!.turns, 2);
  // Simulate process loss from the last published retry checkpoint.
  await controller.store.save({ ...stopped, status: "running" });
  const store = new DevelopmentStore({ dataDir }); await store.ready;
  assert.equal((await store.get(architecture.agentId))!.status!, "interrupted");
  const resumedSessions: ModelRecord[] = [];
  const restarted = new DevelopmentController({ ...config, store, executor: fakeExecutor(), sessionFactory: modelFactory(resumedSessions) });
  controllers.push(restarted);
  const result = await restarted.run(architecture, { resume: true });
  assert.equal(result.status, "completed"); assert.equal(result.id, stopped.id);
  assert.equal(result.budgets.corrections, 5); assert.equal(result.tasks![0]!.repairs, 1); assert.equal(result.tasks![0]!.turns, 3);
  assert.equal(resumedSessions.some((item) => item.role === "planner"), false);
  assert.equal(resumedSessions[0]!.role, "developer"); assert.equal(objectFields(resumedSessions[0]!.payload!.remaining!.contentRejections)["task:core"], 1);
  assert.equal(resumedSessions[0]!.payload!.task!.id, "core");
  assert.notEqual(resumedSessions[0]!.session, sessions.find!((item) => item.role === "developer")!.session);
});

test("中断后实际文件变化只重验所属任务、依赖它的任务和整体，保留旧证据与计数", async t => {
  for (const path of ["main.mjs", "guard.mjs"]) {
    const { controller, architecture, sessions, executor } = await fixture(t);
    const completed = await controller.run(architecture);
    assert.equal(completed.status, "completed", completed.summary);
    const stored = readDevelopmentRunRecord(await controller.store.getRun(completed.id))!;
    Object.assign(stored, { status: "interrupted", phase: "implementing", delivery: "blocked", package: null });
    await controller.store.save(stored);
    const file = join(await controller.workspace.workspacePath(stored.agentId, stored.id), path);
    await writeFile(file, await readFile(file, "utf8") + "\n// 修改了已验收文件\n");
    const before = sessions.length, checks = executor.calls.verify.length;
    const result = await controller.run(architecture, { resume: true });
    assert.equal(result.status, "completed", result.summary);
    const expected = path === "main.mjs" ? ["core", "guard", "integration"] : ["guard", "integration"];
    assert.deepEqual(result.reports.slice(stored.reports.length).map(item => item.taskId ?? item.mode), expected);
    assert.equal(executor.calls.verify.length - checks, expected.length);
    assert.deepEqual(result.reports.slice(0, stored.reports.length), stored.reports);
    assert.deepEqual(result.budgets, stored.budgets);
    assert.deepEqual(result.tasks.map(task => task.attempts), stored.tasks.map(task => task.attempts));
    assert.ok(sessions.slice(before).every(item => item.role === "reviewer"));
    assert.notEqual(result.package!.codeHash, completed.package!.codeHash);
    assert.equal(result.package!.codeHash, result.reports.at(-1)!.codeHash);
  }
});

test("旧版本留下的无代码矛盾计划在中断恢复时受阻，不能跳过计划校验后激活", async (t) => {
  const { controller, architecture, sessions, executor } = await fixture(t);
  const completed = await controller.run(architecture);
  assert.equal(completed.status, "completed");
  Object.assign(architecture.design, { schemaVersion: 3, execution: { language: "none", hosting: "builtin", reason: "现有工具足够" } });
  architecture.contractVersion = 3; architecture.candidateHash = hashValue(architecture.design);
  architecture.review!.candidateHash = architecture.candidateHash;
  const stored = readDevelopmentRunRecord(await controller.store.getRun(completed.id));
  Object.assign(stored, { status: "interrupted", phase: "packaging", delivery: "blocked", architecture: structuredClone(architecture),
    architectureRef: { version: architecture.version, candidateHash: architecture.candidateHash }, package: null });
  Object.assign(stored!.plan!, { schemaVersion: 3, runtime: "node-action" });
  const schema: import("../../src/contracts/application.mjs").ValueSchema = { type: "object", properties: {}, required: [], additionalProperties: false };
  stored!.plan!.application = { protocolVersion: 2, runtime: "node-action", entrypoint: stored!.plan!.entrypoint, page: null,
    actions: [{ id: "legacy_action", title: "旧操作", inputSchema: schema, outputSchema: schema, connectionIds: [] }], stateVersion: 1, evidenceIds: [] };
  for (const item of stored!.plan!.cases) Object.assign(item, { actionId: "legacy_action", input: "{}", mocks: [] });
  stored!.planHash! = hashValue(stored!.plan!);
  await controller.store.save(stored);
  const budgets = structuredClone(stored!.budgets!), sessionCount = sessions.length, probes = executor.calls.probe.length,
    checks = executor.calls.verify.length; let activations = 0;
  const result = await controller.run(architecture, { resume: true, activate: async () => {
    activations++; return { delivery: "ready", summary: "不应发生的激活" };
  } });
  assert.equal(result.status, "blocked"); assert.equal(result.delivery, "blocked");
  assert.equal(result.diagnostic!.reason, "development_not_required");
  assert.equal(activations, 0); assert.equal(sessions.length, sessionCount);
  assert.equal(executor.calls.probe.length, probes); assert.equal(executor.calls.verify.length, checks);
  assert.deepEqual(result.budgets, budgets); assert.deepEqual(result.plan, stored!.plan!);
  assert.equal(await readFile(join(result.snapshot!.path, stored!.plan!.entrypoint), "utf8"),
    await readFile(join(completed.snapshot!.path, completed.plan!.entrypoint), "utf8"));
});

test("恢复时重新检查已有计划的入口，不能用旧检查点绕过当前契约", async (t) => {
  const { controller, architecture, sessions, executor } = await fixture(t);
  const completed = await controller.run(architecture), stored = readDevelopmentRunRecord(await controller.store.getRun(completed.id));
  Object.assign(stored, { status: "interrupted", delivery: "blocked", package: null });
  stored!.plan!.entrypoint = "undeclared.mjs"; stored!.planHash! = hashValue(stored!.plan!);
  await controller.store.save(stored);
  const sessionCount = sessions.length, probes = executor.calls.probe.length; let activations = 0;
  const result = await controller.run(architecture, { resume: true, activate: async () => { activations++; return { delivery: "ready" }; } });
  assert.equal(result.status, "failed"); assert.equal(result.diagnostic!.reason, "invalid_result");
  assert.match(result.summary, /运行入口必须匹配/);
  assert.equal(sessions.length, sessionCount); assert.equal(executor.calls.probe.length, probes); assert.equal(activations, 0);
  assert.equal(result.plan!.entrypoint, "undeclared.mjs", "保留原检查点供核实，不静默改写旧计划");
});

test("缺少已验证隔离环境时阻塞且不调用任何模型", async (t) => {
  const { controller, sessions, architecture } = await fixture(t, { onProbe: () => ({ available: false, kind: "test-fake", reason: "模拟隔离环境不可用" }) });
  const result = await controller.run(architecture);
  assert.equal(result.status, "blocked"); assert.equal(result.delivery, "blocked"); assert.equal(result.package, null);
  assert.match(result.summary, /待准备环境：本机隔离运行检查未通过/); assert.equal(sessions.length, 0);
  assert.equal(result.diagnostic!.stage, "environment"); assert.equal(result.diagnostic!.reason, "模拟隔离环境不可用");
  assert.deepEqual(result.budgets, { corrections: 6, planRevisions: 1, integrationRepairs: 2 });
});

test("普通模型回复不能代替规划、开发或评审的结构化提交", async (t) => {
  for (const omittedRole of ["planner", "developer", "reviewer"]) {
    const { controller, architecture } = await fixture(t, { onPrompt: async ({ record, respond }) => {
      if (record.role !== omittedRole) await respond();
    } });
    const result = await controller.run(architecture);
    assert.equal(result.status, "failed", omittedRole); assert.equal(result.diagnostic!.reason, "repeated_tool_error");
    assert.equal(result.package, null); assert.equal(result.delivery, "blocked");
  }
});

test("上游架构变化阻塞旧研发，不能交付旧版本", async (t) => {
  let current = developmentArchitecture();
  const { controller, architecture } = await fixture(t, { getArchitecture: async () => current,
    onVerify: (_options, report) => { current = { ...current, version: 2 }; return report; } });
  const result = await controller.run(architecture);
  assert.equal(result.status, "blocked"); assert.match(result.summary, /架构版本/); assert.equal(result.delivery, "blocked");
  assert.equal(result.package, null);
});

test("运行激活期间架构改变也不能把旧研发结果标为可运行", async (t) => {
  let current = developmentArchitecture();
  const { controller, architecture } = await fixture(t, { getArchitecture: async () => current });
  const result = await controller.run(architecture, { activate: async () => {
    current = { ...current, version: 2 };
    return { delivery: "ready", summary: "模拟运行检查通过" };
  } });
  assert.equal(result.status, "blocked"); assert.equal(result.delivery, "blocked"); assert.match(result.summary, /架构版本/);
});

test("计划评审修订把拒绝版本和具体意见交回同一规划会话", async (t) => {
  let planReviews = 0;
  const { controller, architecture, sessions } = await fixture(t, {
    onPrompt: async ({ record, payload, submit, respond }) => {
      if (record.role === "reviewer" && payload.mode === "plan" && ++planReviews === 1) {
        return submit(developmentReview(payload.subjectHash!, { verdict: "revise", summary: "补充缺失的范围说明", issues: [developmentIssue("plan", "plan_scope")] }));
      }
      if (record.role === "planner" && record.prompts.length === 2) {
        const plan = developmentPlan({ requirements: payload.requirements!, design: payload.design! });
        plan.tasks![1]!.description += "，明确拒绝未授权发送";
        return submit(plan);
      }
      await respond();
    },
  });
  const result = await controller.run(architecture);
  assert.equal(result.status, "completed");
  const planners = sessions.filter((item) => item.role === "planner");
  assert.equal(planners.length, 1); assert.equal(planners[0]!.prompts.length, 2);
  assert.equal(planners[0]!.prompts[1]!.issues!.review.issues[0]!.id, "plan_scope");
  const reviews = sessions.filter(session => session.role === "reviewer" && session.payload?.mode === "plan");
  assert.equal(reviews[0]!.payload!.reviewRound, undefined);
  assert.deepEqual(reviews[1]!.payload!.reviewRound, { round: 2, isReReview: true, changedFiles: null,
    priorBlockingIssues: [{ id: "plan_scope", kind: "plan", taskIds: [], files: [], description: developmentIssue().description, remedy: developmentIssue().remedy }] });
  assert.deepEqual(planners[0]!.prompts[1]!.issues!.rejectedPlan, result.planAttempts![0]!.plan);
  assert.equal(result.budgets.planRevisions, 0); assert.equal(result.budgets.corrections, 5);
  assert.notEqual(result.planAttempts![0]!.planHash, result.planAttempts![1]!.planHash);
});

test("开发退回规划五次时原子保留最新反馈与未解决问题，恢复不重复评审或扣数", async (t) => {
  let rejections = 0, plans = 0;
  const { controller, architecture, sessions, executor } = await fixture(t, {
    onPrompt: async ({ record, payload, submit, respond }) => {
      if (record.role === "planner") {
        const plan = developmentPlan({ requirements: payload.requirements!, design: payload.design! });
        plan.tasks[0]!.description += `，补齐当前第${++plans}版规划范围`;
        return submit(plan);
      }
      if (record.role === "reviewer" && payload.mode === "task") return submit(developmentReview(payload.subjectHash!, {
        verdict: "revise", issues: [developmentIssue("plan", `missing_${++rejections}`)] }));
      return respond();
    },
  });
  const stopped = await controller.run(architecture);
  assert.equal(stopped.diagnostic!.reason, "content_rejection_limit");
  assert.equal(stopped.diagnostic!.owner, "plan"); assert.equal(stopped.needsReplan, true);
  assert.equal(stopped.feedback!.review!.issues[0]!.id, "missing_5");
  assert.deepEqual(stopped.feedback!.rejectedPlan, stopped.plan);
  assert.equal(stopped.retryPolicy!.content.plan!.count, 5);
  assert.deepEqual(stopped.retryPolicy!.unresolved.plan!.map(issue => issue.id), ["missing_5"],
    "前四项已分别通过规划复评关闭，第五项必须留待修复");
  const calls = sessions.reduce((sum, session) => sum + session.prompts.length, 0), probes = executor.calls.probe.length;
  const resumed = await controller.run(architecture, { resume: true });
  assert.equal(resumed.diagnostic!.reason, "content_rejection_limit");
  assert.deepEqual(resumed.retryPolicy, stopped.retryPolicy); assert.deepEqual(resumed.feedback, stopped.feedback);
  assert.equal(sessions.reduce((sum, session) => sum + session.prompts.length, 0), calls);
  assert.equal(executor.calls.probe.length, probes); assert.equal(rejections, 5);
});

test("同一责任的复审只交接上轮阻断，旧合并清单只读恢复且保留全部退回凭据", async t => {
  let reviews = 0;
  const rounds: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    rounds.push(JSON.parse(String(init.body)).state.reviewRound); return Response.json(developmentJevResponse(4, 0));
  });
  const f = await fixture(t, { onPrompt: async ({ record, payload, submit, respond }) => {
    if (record.role === "developer" && reviews === 2) throw new Error("停在下一次修改前以核对持久状态");
    if (record.role !== "reviewer" || payload.mode !== "task") {
      assert.equal(payload.reviewRound, undefined); return respond();
    }
    const issue = { ...developmentIssue("code", ++reviews === 1 ? "old" : "current"), taskIds: ["core"], files: ["main.mjs"] };
    if (reviews === 1) assert.equal(payload.reviewRound, undefined);
    else assert.deepEqual(payload.reviewRound, { round: 2, isReReview: true, changedFiles: ["main.mjs"], priorBlockingIssues: [
      { id: "old", kind: "code", taskIds: ["core"], files: ["main.mjs"], description: issue.description, remedy: issue.remedy }] });
    return submit(developmentReview(payload.subjectHash!, { verdict: "revise", issues: [issue] }));
  } });
  f.controller.config.jevApiKey = "fixture-only";
  const stopped = await f.controller.run(f.architecture), owner = "task:core";
  assert.equal(objectFields(rounds[0]).isReReview, false);
  assert.deepEqual(rounds[1], f.sessions.filter(session => session.role === "reviewer").at(-1)!.payload!.reviewRound);
  assert.equal(reviews, 2); assert.equal(stopped.status, "failed");
  const rows = stopped.reviews.filter(row => row.mode === "task"), policy = stopped.retryPolicy!;
  assert.deepEqual(rows.map(row => row.issues[0]!.id), ["old", "current"]);
  assert.deepEqual(policy.unresolved[owner], rows[1]!.issues);
  assert.equal(policy.content[owner]!.count, 2); assert.equal(new Set(policy.content[owner]!.receipts).size, 2);
  const priorReceipts = [...policy.content[owner]!.receipts];
  // Recreate the pre-upgrade wire shape, including a valid seal over the accumulated list.
  for (const row of rows) delete row.owner;
  policy.unresolved[owner] = rows.flatMap(row => row.issues); sealDevelopmentPolicy(policy);
  const historical = structuredClone(stopped);
  assert.deepEqual(readDevelopmentPolicy(policy), historical.retryPolicy);
  const live = callFixture(f.controller.base, f.controller, [{ record: readDevelopmentRunRecord(stopped) }]);
  assert.deepEqual(live.unresolvedIssues.map(row => row.id), ["current"]);
  assert.deepEqual(stopped, historical);

  const workspace = await f.workspace.workspacePath(stopped.agentId, stopped.id);
  await rm(join(workspace, "main.mjs"));
  for (const file of ["z.mjs", "a.mjs"]) await writeFile(join(workspace, file), "export {}");
  const snapshot = await f.workspace.snapshot(stopped.agentId, stopped.id);
  assert.deepEqual(developmentReviewRound(stopped, owner, snapshot).changedFiles, ["a.mjs", "main.mjs", "z.mjs"]);
  assert.equal(developmentReviewRound(stopped, "task:guard", snapshot).round, 1);
  assert.equal(developmentReviewRound(stopped, owner).changedFiles, null);
  const current = rows[1]!.issues[0]!;
  const receipt = { owner, formal: 3 };
  for (let i = 0; i < 2; i++) noteDevelopmentRejection(stopped, owner, receipt, { ...rows[1]!, issues: [current, current] });
  assert.deepEqual(policy.unresolved[owner], [current]);
  assert.deepEqual(policy.content[owner]!.receipts, [...priorReceipts, hashValue(receipt)]);
  noteDevelopmentRejection(stopped, owner, { formal: 4 });
  assert.deepEqual(policy.unresolved[owner], [current]); assert.equal(policy.content[owner]!.count, 4);
  assert.deepEqual(stopped.reviews, historical.reviews);
});

test("单组文本探针按 UTF-8 限量，冻结代码只读，隔离失败没有替代执行", async t => {
  const native = new DevelopmentExecutor(), unavailable = new DevelopmentExecutor({ platform: "aix" });
  const availability = await native.probe();
  if (!availability.available) { t.skip(availability.reason); return; }
  let executions = 0;
  const f = await fixture(t, { onPrompt: async ({ record, payload, submit, respond }) => {
    if (record.role === "developer" && payload.task?.id === "core") {
      await record.tools.write_code_file!.execute("source", { path: "main.mjs", content:
        'import fs from "node:fs"; let writable=true; try{fs.writeFileSync(new URL("mutated.mjs",import.meta.url),"x")}catch{writable=false} console.log(JSON.stringify({writable,input:process.argv[2]}))' });
      return submit(developmentWork(payload.task));
    }
    if (record.role !== "reviewer" || payload.mode === "plan") assert.equal(record.tools.probe_action, undefined);
    if (record.role === "reviewer" && payload.mode === "task" && payload.task?.id === "core") {
      const probe = async (input: string) => JSON.parse(toolText(await record.tools.probe_action!.execute("test", { input })));
      const limitInput = "😀".repeat(4096);
      assert.equal((await probe(limitInput + "!")).reason, "input_byte_limit");
      const large = await probe(limitInput);
      assert.equal(large.inputBytes, 16384); assert.equal(large.ok, true); assert.equal(large.formalAcceptance, false);
      assert.ok(large.outputBytes > 16384 && Buffer.byteLength(large.outputExcerpt) <= 4096);
      assert.ok(!large.outputExcerpt.includes("�")); assert.match(large.outputExcerpt, /"writable":false/);
      assert.deepEqual(await probe(limitInput), large);
      const denied = await probe("unavailable"); assert.equal(denied.status, "not_run"); assert.equal(denied.outputExcerpt, null);
      for (const input of ["one", "two", "three", "four"]) assert.deepEqual(JSON.parse((await probe(input)).outputExcerpt), { writable: false, input });
      assert.equal((await probe("seventh")).reason, "probe_limit");
    }
    return respond();
  } });
  f.controller.executor = { ...f.executor, verify: async options => {
    if (!options.reviewProbe) return f.executor.verify(options);
    executions++;
    assert.deepEqual(options.cases[0]!.mocks, []); assert.equal(options.stateful, false); assert.equal(options.validateResources, false);
    return (options.cases[0]!.input === "unavailable" ? unavailable : native).verify(options);
  } };
  const result = await f.controller.run(f.architecture);
  assert.equal(result.status, "completed", result.summary); assert.equal(executions, 6);
  assert.ok(!result.package!.snapshot.files.some(file => file.path === "mutated.mjs"));
  assert.ok(result.reports.every(report => !report.results.some(row => row.caseId === "review_probe")));
  const list = Object.values(result.reviewProbes!)[0]!;
  assert.equal(list.receipts.length, 6); assert.equal(list.codeHash, result.handoffs[0]!.codeHash);
  list.receipts[0]!.outputExcerpt = "different";
  assert.throws(() => readDevelopmentRunRecord(result), /探针回执/);
});

test("探针执行通过仍可返回业务降级，原始状态仅供展示，重复读取不增回执", async t => {
  const outputs = [{ status: "fallback" }, { mode: "partial" }, { outcome: "待复核" },
    { status: "fallback", detail: "长".repeat(2000) }, { status: "ready", mode: "preview" }, { message: "fallback" }];
  let calls = 0;
  const f = await fixture(t, { onPrompt: async ({ record, payload, respond }) => {
    if (record.role === "reviewer" && payload.mode === "task" && payload.task?.id === "core") {
      const probe = async (input: string) => JSON.parse(toolText(await record.tools.probe_action!.execute("test", { input })));
      for (const [index, output] of outputs.entries()) {
        const input = String(index), observed = await probe(input);
        assert.equal(observed.status, "passed"); assert.equal(observed.ok, true); assert.equal(observed.formalAcceptance, false);
        assert.match(observed.statusMeaning, /passed.*仅表示执行与契约检查通过.*无业务断言/);
        const [field, value] = Object.entries(output)[0]!;
        assert.deepEqual(observed.businessStatus, index < 3 ? { field, value } : null);
        if (index === 0) assert.deepEqual(JSON.parse(observed.outputExcerpt), { status: "fallback" });
        assert.deepEqual(await probe(input), observed);
      }
    }
    return respond();
  } });
  const verify = f.controller.verifyExecution.bind(f.controller);
  t.mock.method(f.controller, "verifyExecution", async (ctx: Parameters<typeof verify>[0], options: VerifyInput) => {
    if (!options.reviewProbe) return verify(ctx, options);
    const sample = options.cases[0]!;
    assert.deepEqual(sample.assertions, []); calls++;
    return { status: "passed", codeHash: options.snapshot.hash, results: [{ caseId: sample.id, status: "passed", actual: outputs[Number(sample.input)] }] };
  });
  const result = await f.controller.run(f.architecture);
  assert.equal(result.status, "completed", result.summary); assert.equal(calls, outputs.length);
  const saved = Object.values(readDevelopmentRunRecord(result).reviewProbes!)[0]!;
  assert.equal(saved.receipts.length, outputs.length);
  assert.ok(saved.receipts.every(row => !("businessStatus" in row) && !("statusMeaning" in row)));
});

test("探针占额后中断，恢复同一输入只返回未知结果，额度和冻结报告不重跑", async t => {
  const observations: string[] = [];
  const options: FixtureOptions = { onPrompt: async ({ record, payload, respond }) => {
    if (record.role === "reviewer" && payload.mode === "task" && payload.task?.id === "core") {
      const reply = await record.tools.probe_action!.execute("probe", { input: "interrupted" });
      observations.push(JSON.parse(toolText(reply)).reason);
    }
    return respond();
  } };
  const f = await fixture(t, options);
  const verify = f.controller.verifyExecution.bind(f.controller);
  t.mock.method(f.controller, "verifyExecution", async (ctx: Parameters<typeof verify>[0], options: VerifyInput) => {
    if (!options.reviewProbe) return verify(ctx, options);
    ctx.controller.abort(); throw new Error("fixture interruption after reservation");
  });
  const stopped = await f.controller.run(f.architecture), report = stopped.reports[0]!;
  assert.equal(stopped.status, "cancelled");
  const missing = structuredClone(stopped); delete missing.reviewProbes;
  assert.throws(() => readDevelopmentRunRecord(missing), /探针回执缺失/);
  const restarted = new DevelopmentController(f.config); f.controllers.push(restarted);
  const result = await restarted.run(f.architecture, { resume: true });
  assert.equal(result.status, "completed", result.summary); assert.deepEqual(observations, ["probe_interrupted"]);
  assert.deepEqual(result.reviewProbes, stopped.reviewProbes);
  assert.equal(result.reports.filter(row => row.id === report.id).length, 1);
  assert.ok(f.executor.calls.verify.every(row => !row.reviewProbe));
});

test("测试证据绑定错误代码版本直接失败，不能进入评审或打包", async (t) => {
  const { controller, architecture, sessions } = await fixture(t, { onVerify: (_options, report) => ({ ...report, codeHash: "0".repeat(64) }) });
  const result = await controller.run(architecture);
  assert.equal(result.status, "failed"); assert.match(result.summary, /代码版本不一致/); assert.equal(result.package, null);
  assert.equal(sessions.filter((item) => item.role === "reviewer").length, 1, "只发生计划评审");
});

test("测试未执行或执行异常不能被模型评审放行", async (t) => {
  for (const status of ["not_run", "error"]) {
    const { controller, architecture, sessions } = await fixture(t, { onVerify: (_options, report) => ({ ...report, status, summary: `模拟 ${status}` }) });
    const result = await controller.run(architecture);
    assert.equal(result.status, "blocked"); assert.equal(result.package, null);
    assert.equal(result.reports![0]!.status, status);
    assert.equal(sessions.filter((item) => item.role === "reviewer").length, 1);
  }
});

test("内容累计五次退回后停止，格式与请求不混计，恢复不重新领取次数", async (t) => {
  const { controller, architecture, sessions } = await fixture(t, { limits: { corrections: 1 }, onVerify: (_options, report) => failReport(report) });
  const result = await controller.run(architecture);
  assert.equal(result.status, "failed"); assert.equal(result.diagnostic!.reason, "content_rejection_limit"); assert.equal(result.package, null);
  assert.equal(result.retryPolicy!.content["task:core"]!.count, 5); assert.equal(result.tasks![0]!.repairs, 4);
  assert.equal(result.reports.length, 5); assert.ok(result.reports.every((report) => report.status === "failed"));
  assert.equal(sessions.filter((item) => item.role === "developer").length, 1);
  assert.equal(sessions.find!((item) => item.role === "developer")!.prompts.length, 5);
  const resumed = await controller.run(architecture, { resume: true });
  assert.equal(resumed.status, "failed"); assert.deepEqual(resumed.retryPolicy, result.retryPolicy);
  assert.equal(resumed.tasks![0]!.repairs, 4); assert.equal(resumed.tasks[0]!.turns, 5);
});

test("只有已经绑定独立评审的 workflow/custom 架构可以进入研发", async (t) => {
  const { controller, architecture, sessions } = await fixture(t);
  for (const invalid of [
    { ...architecture, status: "needs_changes" },
    { ...architecture, candidateHash: "0".repeat(64) },
    { ...architecture, contractVersion: 999 },
    { ...architecture, review: { ...architecture.review!, verdict: "revise" } },
    { ...architecture, issues: [developmentIssue("architecture")] },
  ]) await assert.rejects(callFixture(controller.run, controller, [invalid]), InputError);
  assert.equal(sessions.length, 0); assert.equal(await controller.get(architecture.agentId), null);
});

test("恢复边界保留真实研发记录原值，并拒绝损坏的交付清单和验收绑定", async (t) => {
  const { controller, architecture } = await fixture(t);
  const record = await controller.run(architecture);
  assert.equal(record.status, "completed");
  const original = structuredClone(record);
  assert.equal(readDevelopmentRunRecord(record), record);
  assert.deepEqual(record, original);

  const damagedPackage = structuredClone(record);
  Reflect.set(damagedPackage.package!, "application", {});
  assert.throws(() => readDevelopmentRunRecord(damagedPackage), InputError);
  assert.deepEqual(record, original);

  const damagedLedger = structuredClone(record);
  damagedLedger.acceptanceLedger = createAcceptanceLedger({ architecture, plan: record.plan!, codeHash: record.package!.codeHash });
  assert.ok(damagedLedger.acceptanceLedger.items.length);
  assert.equal(readDevelopmentRunRecord(damagedLedger), damagedLedger);
  Reflect.set(damagedLedger.acceptanceLedger!.items[0]!, "evidence", { kind: "independent-review", bindingHash: 42 });
  assert.throws(() => readDevelopmentRunRecord(damagedLedger), /研发检查点字段校验未通过/);

  const damagedReport = { ...structuredClone(record), feedback: { report: { status: "passed", results: [] } } };
  assert.throws(() => readDevelopmentRunRecord(damagedReport), /研发检查点字段校验未通过/);
  assert.deepEqual(await controller.store.getRun(record.id), original);
});

test("研发单组JEV逐条保留必要修改、撤销过严意见，低置信度不增加暂停出口", async t => {
  let rejected = false;
  const states: Record<string, unknown>[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)), state = objectFields(body.state); states.push(state);
    const id = objectFields(state.objection).id;
    const response = developmentJevResponse(id === "style" ? 1 : 3, id === "style" ? 4 : 1);
    if (id === "refuted") response.answers.basis = { type: "choice", choice: "contradicted", probabilities: { supported: 0, contradicted: 1, unproven: 0 } };
    return Response.json(response);
  });
  const f = await fixture(t, { onPrompt: async ({ record, payload, submit, respond }) => {
    if (record.role === "reviewer" && payload.mode === "plan" && !rejected) {
      rejected = true;
      return submit(developmentReview(payload.subjectHash!, { verdict: "revise", issues: ["necessary", "style", "refuted"].map(id => ({
        ...developmentIssue("plan", id), taskIds: ["core"], candidatePaths: ["/summary"] })) }));
    }
    return respond();
  } });
  f.controller.config.jevApiKey = "local-jev-fixture";
  const result = await f.controller.run(f.architecture);
  assert.equal(result.status, "completed", result.summary); assert.equal(result.planAttempts.length, 2);
  assert.equal(result.retryPolicy!.content.plan!.count, 1); assert.equal(states.length, 3);
  const judgment = Object.values(result.reviewJudgments!).find(row => row.original.issues.length === 3)!;
  assert.deepEqual(judgment.effective!.issues.map(row => [row.id, row.blocking]), [["necessary", true], ["style", false], ["refuted", false]]);
  assert.equal(judgment.receipts.refuted!.assessment!.necessity, 0);
  assert.ok(judgment.original.issues.every(row => row.blocking)); assert.equal(judgment.receipts.necessary!.assessment!.route, "revise");
  assert.equal(judgment.receipts.style!.assessment!.route, "pass");
});

test("JEV撤销评语也不能覆盖真实失败报告，必须按原用例修复并重新验收", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json(developmentJevResponse(0, 4)));
  const f = await fixture(t, {
    onVerify: (_options, report, number) => number === 1 ? failReport(report) : report,
    onPrompt: async ({ record, payload, submit, respond }) => {
      if (record.role === "reviewer" && payload.mode === "task" && objectFields(payload.report).status === "failed")
        return submit(developmentReview(payload.subjectHash!, { verdict: "revise", issues: [developmentIssue()] }));
      return respond();
    },
  });
  f.controller.config.jevApiKey = "local-jev-fixture";
  const result = await f.controller.run(f.architecture);
  assert.equal(result.status, "completed", result.summary); assert.equal(result.reports[0]!.status, "failed");
  assert.equal(result.tasks[0]!.repairs, 1); assert.equal(result.retryPolicy!.content["task:core"]!.count, 1);
  assert.ok(Object.values(result.reviewJudgments!).some(row => row.original.verdict === "revise" && row.effective!.verdict === "pass"));
  assert.equal(result.reports.at(-1)!.status, "passed");
});

test("JEV过严分恰为50时通过，原blocked结论不能残留为程序暂停", async t => {
  let requests = 0, rejected = false;
  t.mock.method(globalThis, "fetch", async () => { requests++; return Response.json(developmentJevResponse(3, 2)); });
  const f = await fixture(t, { onPrompt: async ({ record, payload, submit, respond }) => {
    if (record.role === "reviewer" && payload.mode === "plan" && !rejected) {
      rejected = true;
      return submit(developmentReview(payload.subjectHash!, { verdict: "blocked", issues: [developmentIssue("plan")] }));
    }
    return respond();
  } });
  f.controller.config.jevApiKey = "local-jev-fixture";
  const result = await f.controller.run(f.architecture);
  assert.equal(result.status, "completed", result.summary); assert.equal(requests, 1);
  assert.deepEqual(result.retryPolicy!.content, {}); assert.equal(result.planAttempts.length, 1);
  const judgment = Object.values(result.reviewJudgments!).find(row => row.original.verdict === "blocked")!;
  assert.equal(judgment.receipts.missing_behavior!.assessment!.strictness, 50); assert.equal(judgment.effective!.verdict, "pass");
});

test("评审误把未来任务未写的文件当缺陷时，JEV得到真实缺失事实并可直接放行", async t => {
  let observed = false;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const state = JSON.parse(String(init.body)).state;
    assert.equal(state.currentTaskId, "core");
    assert.ok(state.code.some((file: { path: string; exists: boolean }) => file.path === "guard.mjs" && file.exists === false));
    observed = true; return Response.json(developmentJevResponse(0, 4));
  });
  const f = await fixture(t, { onPrompt: async ({ record, payload, submit, respond }) => {
    if (record.role === "reviewer" && payload.mode === "task" && payload.task?.id === "core")
      return submit(developmentReview(payload.subjectHash!, { verdict: "revise", issues: [{ ...developmentIssue(),
        taskIds: ["guard"], files: ["guard.mjs"], description: "后续guard任务的文件还没有写好" }] }));
    return respond();
  } });
  f.controller.config.jevApiKey = "local-jev-fixture";
  const result = await f.controller.run(f.architecture);
  assert.equal(result.status, "completed", result.summary); assert.ok(observed); assert.deepEqual(result.retryPolicy!.content, {});
});

test("大型研发架构只投递本条的任务、用例、实测与相关代码，大文件保留被指出的中段", async t => {
  const f = await fixture(t), { architecture } = f;
  const plan = developmentPlan(architecture), planHash = hashValue(plan);
  architecture.design.decisions[0]!.reason = "无关的大型架构决策".repeat(8000);
  architecture.runtimeCapabilities = { unrelated: "无关的平台全文".repeat(4000) };
  architecture.requirements.push({ id: "R_archive", text: "无关的归档需求" });
  const agentId = architecture.agentId, root = await f.workspace.create(agentId, "jev-large");
  const filler = "// independent generated line\n".repeat(950);
  await writeFile(join(root, "guard.mjs"), filler + "const guardBoundary = 7;\n" + filler);
  await writeFile(join(root, "other.mjs"), "无关代码哨兵");
  const snapshot = await f.workspace.snapshot(agentId, "jev-large");
  const record = { id: "jev-large", agentId, architecture, architectureRef: { version: architecture.version, candidateHash: architecture.candidateHash }, tasks: [] };
  const ctx = { record, signal: new AbortController().signal };
  const controller = { config: { jevApiKey: "fixture-only" }, guard() {}, async save() {}, workspace: f.workspace };
  const issue = { ...developmentIssue(), taskIds: ["guard"], files: ["guard.mjs"], description: "case_boundary 的 guardBoundary 判断错误" };
  const review = developmentReview(planHash, { verdict: "revise", issues: [issue] });
  const report = { id: "exec", status: "failed", codeHash: snapshot.hash, results: [
    { caseId: "case_boundary", status: "failed", reason: "实际边界不符" }, { caseId: "case_valid", status: "passed", reason: "无关的报告结果" }] };
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { state } = JSON.parse(String(init.body)), json = JSON.stringify(state);
    requests++; t.diagnostic(`合成研发争议 state = ${Buffer.byteLength(json)} UTF-8 字节`);
    assert.ok(Buffer.byteLength(json) <= 22 * 1024);
    assert.match(json, /实际边界不符/); assert.doesNotMatch(json, /无关的|无关代码哨兵/);
    assert.deepEqual(state.report.results.map((row: { caseId: string }) => row.caseId), ["case_boundary"]);
    assert.deepEqual(state.code.map((row: { path: string }) => row.path), ["guard.mjs"]);
    assert.equal(state.code[0].excerpted, true); assert.equal(state.code[0].size, Buffer.byteLength(filler) * 2 + Buffer.byteLength("const guardBoundary = 7;\n"));
    assert.ok(state.code[0].excerpts.some((part: { content: string }) => part.content.includes("const guardBoundary = 7;")));
    const paths = state.materials.filter((row: { source: string }) => row.source === "plan").map((row: { path: string }) => row.path);
    assert.ok(paths.includes("/tasks/1") && paths.includes("/cases/2"));
    assert.ok(!paths.includes("/tasks/0") && !paths.includes("/cases/0"));
    return Response.json(developmentJevResponse(3, 1));
  });
  const effective = await callFixture(judgeDevelopmentReview, undefined, [controller, ctx, "file-group", "task", review,
    { plan, planHash, report }, snapshot, { kind: "files", ids: ["guard.mjs", "other.mjs"] }]);
  assert.equal(effective.verdict, "revise"); assert.equal(requests, 1);
});

test("v10 区分普通输入的能力缺失、额外要求和同入口同输入已被实测反证的意见", async t => {
  const f = await fixture(t), architecture = f.architecture, agentId = architecture.agentId;
  architecture.requirements[0]!.text = "支持单条和批量录入，返回所有已录入的记录。";
  const plan = developmentPlan(architecture), planHash = hashValue(plan);
  const root = await f.workspace.create(agentId, "coverage");
  await writeFile(join(root, "main.mjs"), 'const rows=JSON.parse(process.argv[2]); console.log(JSON.stringify(rows.length>1 ? {status:"fallback"} : {rows}));');
  const snapshot = await f.workspace.snapshot(agentId, "coverage");
  const issues = [
    ["batch", "批量录入多条有效记录一律降级，未返回记录。"],
    ["extra", "要求支持未约定的嵌套批次。"],
    ["single", "同一录入入口输入单条记录 A 也没有返回该记录。"],
  ].map(([id, description]) => ({ ...developmentIssue("code", id), description: description!, taskIds: ["core"], files: ["main.mjs"] }));
  const original = developmentReview(planHash, { verdict: "revise", issues });
  const input = '["A"]', output = '{"rows":["A"]}', groupId = "single";
  const binding = { subjectHash: original.subjectHash, groupId, codeHash: snapshot.hash };
  const probes = { version: 1, ...binding, receipts: [{ actionId: null, inputHash: hashValue(input), inputBytes: Buffer.byteLength(input),
    inputExcerpt: input, status: "passed", reason: "", outputBytes: Buffer.byteLength(output), outputExcerpt: output }] };
  const record = { id: "coverage", agentId, architecture, architectureRef: { version: 1, candidateHash: architecture.candidateHash }, tasks: [],
    reviewProbes: { [hashValue(binding)]: { ...probes, hash: hashValue(probes) } }, reviewJudgments: {} as Record<string, DevelopmentJudgmentCheckpoint> };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { state, questions } = JSON.parse(String(init.body));
    assert.equal(state.reviewerProbes[0].outputExcerpt, output); assert.equal(state.pageReview, undefined);
    assert.match(questions.necessity.instructions, /实测或完整代码路径.*常规有效输入.*拒绝、降级.*承诺入口.*3–4档.*冻结样例通过不能反证不同输入/);
    assert.match(questions.strictness.instructions, /合理边界.*约定降级.*至少50.*能力缺失.*不适用/);
    assert.match(questions.basis.instructions, /仅同一输入、同一入口、同一业务主张.*实际结果反证.*contradicted/);
    const id = state.objection.id, response = developmentJevResponse(id === "batch" ? 3 : 4, id === "extra" ? 2 : 1);
    if (id === "single") response.answers.basis = { type: "choice", choice: "contradicted", probabilities: { supported: 0, contradicted: 1, unproven: 0 } };
    if (id === "batch") response.answers.basis = { type: "choice", choice: "supported", probabilities: { supported: 1, contradicted: 0, unproven: 0 } };
    return Response.json(response);
  });
  f.controller.config.jevApiKey = "fixture-only";
  const controller = { config: f.controller.config, guard() {}, async save() {}, workspace: f.workspace };
  const run = () => callFixture(judgeDevelopmentReview, undefined, [controller, { record, signal: new AbortController().signal }, groupId, "task",
    original, { plan, planHash, task: plan.tasks[0] }, snapshot]);
  const result = await run(), saved = Object.values(record.reviewJudgments)[0]!;
  assert.equal(saved.version, 10); assert.equal(result.verdict, "revise");
  assert.deepEqual(result.issues.map(issue => issue.blocking), [true, false, false]);
  assert.equal(saved.receipts.batch!.assessment!.necessity, 75); assert.equal(saved.receipts.extra!.assessment!.strictness, 50);
  assert.equal(saved.receipts.single!.assessment!.necessity, 0);
  assert.deepEqual(await run(), result); assert.equal(fetch.mock.callCount(), 3);
});

test("历史 v6、v7、v8 未完成规划评分按原题和材料恢复，完成后不重新评分", async t => {
  // Captured from the respective controllers before the planning round was forwarded.
  const frozen = [
    [6, "46e36529473f6ddc5da9001babfc3428f72ac918bf93a48ab40fb17dd1c972c1", "f00520b8b10186129139a32d7d1a6e7c41830a8beee820d3fc13ff9afd4d17eb"],
    [7, "8bd798521e4d3f4cc78c5a51e93c548a87c6c6defbb97a08633895f88b80b00b", "a15bee1cbf8e0b902fa45e441e6f3931fe6951b6e36314bbccba6d8bcd86c7c3"],
    [8, "28ca5042d013fb23ec7dcac567cc0db750f74a0a3477af5beb517068fb6f6e94", "a15bee1cbf8e0b902fa45e441e6f3931fe6951b6e36314bbccba6d8bcd86c7c3"],
  ] as const;
  let activeVersion: number;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { state, questions } = JSON.parse(String(init.body));
    assert.equal(state.reviewRound, null);
    assert.equal(hashValue(questions), activeVersion === 8 ? "da98b4242dabbca7ae37249b3bf417502c31821b88934ecf1efc8975fe41bebe" : "c8ea5f99250211ed48b41a49120d334a8c7c0980c19a0ea43d8b823a2724be8f");
    assert.equal(state.pageReview, state.pageAcceptance ? pageReviewGuide("plan") : undefined);
    return Response.json(developmentJevResponse(3, 1));
  });
  for (const [version, bindingHash, stateHash] of frozen) {
    activeVersion = version;
    const architecture = developmentArchitecture(), plan = developmentPlan(architecture);
    if (version >= 7) plan.application = { protocolVersion: 2, runtime: "node-action", entrypoint: plan.entrypoint, stateVersion: 1, evidenceIds: [], actions: [],
      page: { entrypoint: "index.html", resources: [], browserChecks: [{ kind: "assert-visible", selector: "#result" }], assistantCheck: { prompt: "当前结果是什么？" } } };
    const planHash = hashValue(plan), original = developmentReview(planHash, { verdict: "revise", issues: [developmentIssue("plan")] });
    const key = hashValue({ subjectHash: original.subjectHash, original });
    const body = { version, bindingHash, original, effective: null, receipts: {
      missing_behavior: { stateHash, attempts: 1, formatFailures: 0, responses: [], assessment: null } } };
    const reviewJudgments: Record<string, DevelopmentJudgmentCheckpoint> = { [key]: { ...body, hash: hashValue(body) } };
    const record = { id: "jev-frozen", architecture, architectureRef: { version: architecture.version, candidateHash: architecture.candidateHash }, tasks: [], reviewJudgments };
    const run = () => callFixture(judgeDevelopmentReview, undefined, [{ config: { jevApiKey: "fixture-only" }, guard() {}, async save() {} },
      { record, signal: new AbortController().signal }, "single", "plan", original, { plan, planHash }, undefined, undefined,
      { round: 2, isReReview: true, changedFiles: null, priorBlockingIssues: [developmentIssue("plan")] }]);
    const result = await run(), saved = reviewJudgments[key]!;
    assert.equal(saved.version, version); assert.equal(saved.bindingHash, bindingHash); assert.equal(saved.previousPolicy, undefined);
    assert.equal(saved.receipts.missing_behavior!.attempts, 2); assert.equal(saved.receipts.missing_behavior!.stateHash, stateHash);
    assert.deepEqual(await run(), result); assert.deepEqual(reviewJudgments[key], saved);
  }
  assert.equal(fetch.mock.callCount(), frozen.length);
});

test("研发 v6 校验 v1/v2/v3/v4/v5 原材料与整条升级链，沿用已结算评分和未结算用量", async t => {
  const architecture = developmentArchitecture(), plan = developmentPlan(architecture), planHash = hashValue(plan);
  const architectureRef = { version: architecture.version, candidateHash: architecture.candidateHash };
  // Controller output frozen at 2993499 includes native v3 receipts and both v1/v2 → v3 upgrade paths.
  const samples: DevelopmentJudgmentCheckpoint[] = [];
  for (const file of ["development-jev-migration.json", "development-jev-v3.json", "development-jev-v4.json", "development-jev-v5.json"])
    samples.push(...JSON.parse(await readFile(new URL("../fixtures/" + file, import.meta.url), "utf8")));
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return Response.json(developmentJevResponse(3, 1)); });
  for (const sample of samples) {
    const key = hashValue({ subjectHash: sample.original.subjectHash, original: sample.original });
    const record = { id: "jev-history", architecture, architectureRef, phase: "planning", tasks: [], reviewJudgments: { [key]: structuredClone(sample) } };
    const controller = { config: { jevApiKey: "fixture-only" }, guard() {}, async save() {} };
    const run = () => callFixture(judgeDevelopmentReview, undefined, [controller, { record, signal: new AbortController().signal },
      "single", "plan", sample.original, { plan, planHash }]);
    const before = calls;
    await run(); const checkpoint = record.reviewJudgments[key]!;
    if (sample.effective) { assert.deepEqual(checkpoint, sample); assert.equal(calls, before); continue; }
    assert.equal(checkpoint.version, 6); assert.deepEqual(checkpoint.previousPolicy, sample);
    assert.deepEqual(checkpoint.receipts.first, sample.receipts.first);
    assert.equal(checkpoint.receipts.second!.attempts, sample.receipts.second!.attempts + 1);
    assert.equal(checkpoint.receipts.second!.formatFailures, 1);
    assert.deepEqual(checkpoint.receipts.second!.responses.slice(0, -1), sample.receipts.second!.responses);
    assert.notEqual(checkpoint.receipts.second!.stateHash, sample.receipts.second!.stateHash);
    await run(); assert.equal(calls, before + 1);
    const damaged = structuredClone(checkpoint);
    damaged.receipts.second!.formatFailures = 0;
    const { hash: _hash, ...body } = damaged; damaged.hash = hashValue(body);
    assert.throws(() => readDevelopmentJudgment(damaged), /旧评分、用量或响应/);
    if (sample.version === 3) {
      const invalidParent = { ...checkpoint, version: 3 as const };
      const { hash, ...body } = invalidParent; invalidParent.hash = hashValue(body);
      assert.throws(() => readDevelopmentJudgment(invalidParent), /策略升级来源无效/);
    }
    if (sample.previousPolicy) {
      const corrupt = structuredClone(checkpoint), parent = corrupt.previousPolicy!, root = parent.previousPolicy!;
      root.bindingHash = "0".repeat(64);
      for (const entry of [root, parent, corrupt]) {
        const { hash, ...body } = entry; entry.hash = hashValue(body);
      }
      record.reviewJudgments[key] = corrupt;
      await assert.rejects(run(), /与当前计划、代码或报告不一致/);
      assert.equal(calls, before + 1);
    }
    record.reviewJudgments[key] = structuredClone(sample);
    record.architecture = structuredClone(architecture);
    const reboundDesign: PassedDevelopmentArchitecture["design"] = record.architecture.design;
    reboundDesign.profile = "custom";
    await assert.rejects(run(), /材料版本不一致/);
    assert.deepEqual(record.reviewJudgments[key], sample); assert.equal(calls, before + 1);
  }
});

test("研发 JEV 的 HTTP 错误摘要进入结算诊断，保留原评分次数", async t => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++; return Response.json({ error_type: "max_tokens_exceeded" }, { status: 400 });
  });
  const f = await fixture(t, { onPrompt: async ({ record, payload, submit, respond }) => {
    if (record.role === "reviewer") return submit(developmentReview(payload.subjectHash!, { verdict: "revise", issues: [developmentIssue("plan")] }));
    return respond();
  } });
  f.controller.config.jevApiKey = "local-jev-fixture";
  const stopped = await f.controller.run(f.architecture);
  assert.equal(stopped.status, "failed"); assert.equal(stopped.diagnostic!.reason, "review_judgment_request");
  assert.equal(stopped.diagnostic!.httpStatus, 400); assert.equal(stopped.diagnostic!.providerReason, "max_tokens_exceeded");
  assert.equal(stopped.diagnostic!.issueId, "missing_behavior"); assert.match(stopped.summary, /max_tokens_exceeded/);
  assert.equal(stopped.diagnostic!.longContextRetry, undefined); assert.equal(calls, 1);
  const receipt = Object.values(stopped.reviewJudgments!)[0]!.receipts.missing_behavior!;
  assert.equal(receipt.attempts, 1); assert.equal(receipt.formatFailures, 0);
  assert.equal(receipt.longContextRetry, undefined);
});

test("研发 JEV 非 HTTP 故障按意见保留诊断与累计回执，取消单独结算", async t => {
  const transport = { phase: "body", idleTimeoutMs: 45_000, elapsedMs: 45_012,
    firstResponseMs: 12, lastDataMs: null, chunkCount: 0, receivedBytes: 0 };
  const cancellation = new AbortController();
  let outcome: "idle" | "refused" | "cancel" = "idle", sends = 0;
  t.mock.method(globalThis, "fetch", async () => {
    sends++;
    if (outcome === "idle") throw Object.assign(new Error("fixture detail"), {
      name: "TimeoutError", reason: "idle_timeout", code: "NEUMA_MODEL_IDLE_TIMEOUT", diagnostic: { ...transport, extra: "fixture detail" } });
    if (outcome === "refused") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    cancellation.abort();
    return new Promise<Response>(() => {});
  });
  const f = await fixture(t, { onPrompt: async ({ record, payload, submit, respond }) => {
    if (record.role === "reviewer") return submit(developmentReview(payload.subjectHash!, { verdict: "revise", issues: [developmentIssue("plan")] }));
    return respond();
  } });
  f.controller.config.jevApiKey = "fixture-only";
  const idle = await f.controller.run(f.architecture);
  const issue = { stage: "development", phase: "planning", role: "jev", reason: "review_judgment_request",
    groupId: "single", issueId: "missing_behavior" };
  assert.equal(idle.status, "failed");
  assert.deepEqual(idle.diagnostic, { ...issue, providerReason: "idle_timeout", attempts: 3,
    code: "NEUMA_MODEL_IDLE_TIMEOUT", modelTransport: transport });
  assert.deepEqual((await f.controller.get(f.architecture.agentId))?.diagnostic, idle.diagnostic);
  const legacy = { ...idle, diagnostic: { stage: "development", phase: idle.phase, reason: "execution_failed" } };
  const before = structuredClone(legacy);
  const historical = developmentSummary(readDevelopmentRunRecord(legacy));
  const requirement = { id: f.architecture.agentId, name: f.architecture.name, draft: f.architecture.draft };
  assert.equal(callFixture(agentDevelopmentState, undefined, [requirement, { architecture: f.architecture, development: historical }]).canResume, true);
  assert.deepEqual(legacy, before);
  outcome = "refused";
  const resume = () => f.controller.run(f.architecture, { resume: true, signal: cancellation.signal });
  const refused = await resume();
  assert.deepEqual(refused.diagnostic, { ...issue, providerReason: "connection_failed", attempts: 4, code: "ECONNREFUSED" });
  f.controller.config.jevApiKey = "";
  const unconfigured = await resume();
  assert.deepEqual(unconfigured.diagnostic, { ...issue, providerReason: "not_configured", attempts: 4 });
  assert.deepEqual(unconfigured.reviewJudgments, refused.reviewJudgments);
  f.controller.config.jevApiKey = "fixture-only";
  outcome = "cancel";
  const cancelled = await resume();
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.diagnostic?.reason, "cancelled");
  assert.equal(sends, 5);
  for (const [record, attempts] of [[idle, 3], [refused, 4], [cancelled, 5]] as const) {
    const judgment = Object.values(record.reviewJudgments!)[0]!, receipt = judgment.receipts.missing_behavior!;
    assert.equal(judgment.original.verdict, "revise");
    assert.equal(judgment.effective, null);
    assert.equal(receipt.attempts, attempts);
    assert.equal(receipt.formatFailures, 0);
    assert.deepEqual(receipt.responses, []);
    assert.deepEqual(record.retryPolicy!.content, {});
  }
});

test("JEV连续三次格式错误独立停止，恢复不清空评分计数或占用内容退回", async t => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => ++requests === 1 ? new Response("{") : Response.json({ answers: {} }));
  const f = await fixture(t, { onPrompt: async ({ record, payload, submit, respond }) => {
    if (record.role === "reviewer") return submit(developmentReview(payload.subjectHash!, { verdict: "revise", issues: [developmentIssue("plan")] }));
    return respond();
  } });
  f.controller.config.jevApiKey = "local-jev-fixture";
  const stopped = await f.controller.run(f.architecture);
  assert.equal(stopped.status, "failed"); assert.equal(stopped.diagnostic!.reason, "review_judgment_format"); assert.equal(requests, 3);
  assert.deepEqual(stopped.retryPolicy!.content, {});
  const receipt = Object.values(stopped.reviewJudgments!)[0]!.receipts.missing_behavior!;
  assert.equal(receipt.attempts, 3); assert.equal(receipt.formatFailures, 3); assert.equal(receipt.responses.length, 3);
  const before = f.sessions.length, resumed = await f.controller.run(f.architecture, { resume: true });
  assert.equal(resumed.diagnostic!.reason, "review_judgment_format"); assert.equal(requests, 3);
  assert.deepEqual(resumed.reviewJudgments, stopped.reviewJudgments); assert.deepEqual(resumed.retryPolicy, stopped.retryPolicy);
  assert.ok(f.sessions.slice(before).every(session => session.prompts.length === 0), "复用待消费原报告，不再调用评审模型");
});

test("架构位置报告经过研发创建、读取及重启仍兼容，旧摘录保留，坏字段仍拒绝", async t => {
  const architecture = developmentArchitecture();
  const issue = { id: "style_note", blocking: false, checkId: "interfaces", kind: "design", description: "可选建议", remedy: "按需改进",
    candidatePaths: ["/components"], references: [{ source: "candidate", path: "/components" }] };
  Object.assign(architecture.review, { issues: [issue], acceptanceScopeChecks: [{ acceptanceId: architecture.design.acceptance[0]!.id,
    adapterId: "action", scope: "generated-action-execution", sufficient: true, reason: "架构只交业务验证方向", adapterRulePath: "/adapters/action" }] });
  const f = await fixture(t, { architecture });
  const result = await f.controller.run(architecture);
  assert.equal(result.status, "completed", result.summary);
  const restored = new DevelopmentStore({ dataDir: f.dataDir }); await restored.ready;
  const record = readDevelopmentRunRecord(await restored.getRun(result.id));
  assert.deepEqual(record.architecture.review, architecture.review);
  const firstRef = (value: DevelopmentRunRecord) => objectFields((objectFields((objectFields(value.architecture.review).issues as unknown[])[0]).references as unknown[])[0]);
  const old = structuredClone(record); Reflect.set(firstRef(old), "quote", "原组件描述");
  assert.doesNotThrow(() => readDevelopmentRunRecord(old));
  const broken = structuredClone(record); Reflect.set(firstRef(broken), "path", 42);
  assert.throws(() => readDevelopmentRunRecord(broken), /architecture\/review/);
});

test("评审结果已保存但任务尚未消费时中断，恢复复用原评审和执行证据", async t => {
  const f = await fixture(t);
  const save = f.controller.save.bind(f.controller); let interrupted = false;
  f.controller.save = async ctx => {
    await save(ctx);
    if (!interrupted && ctx.record.pendingReview?.mode === "task" && ctx.record.reviews.at(-1)?.subjectHash === ctx.record.pendingReview.subjectHash) {
      interrupted = true; throw new Error("controlled crash after durable review, before task consumption");
    }
  };
  const stopped = await f.controller.run(f.architecture);
  assert.equal(stopped.status, "failed"); assert.equal(stopped.pendingReview!.mode, "task");
  const subject = stopped.pendingReview!.subjectHash, report = stopped.reports[0]!;
  const resumed = await f.controller.run(f.architecture, { resume: true });
  assert.equal(resumed.status, "completed", resumed.summary); assert.equal(resumed.pendingReview, null);
  assert.equal(f.sessions.filter(session => session.payload?.subjectHash === subject).length, 1);
  assert.equal(f.executor.calls.verify.filter(call => call.snapshot.hash === report.codeHash
    && call.cases.length === report.results.length).length, 1);
  assert.deepEqual(resumed.retryPolicy!.content, {});
});

test("失败签名保留业务差异，忽略断言顺序、计时与无关输出", () => {
  const expected = [{ path: "boundary", value: { bytes: 16385 } }, { path: "error", value: "oversize" }];
  const first = { caseId: "size", status: "failed", reason: "assertion_mismatch: boundary, error", expected,
    actual: { error: null, boundary: { bytes: 16413, timestamp: 10 } } };
  const second = { ...first, reason: "assertion_mismatch", expected: [...expected].reverse(),
    actual: { boundary: { timestamp: 50, bytes: 16413 }, error: null, randomId: "abc" } };
  assert.equal(selfTestSignature(first), selfTestSignature(second));
  for (const changed of [{ ...second, actual: { boundary: second.actual.boundary } },
    { ...second, actual: { ...second.actual, boundary: { bytes: 16414 } } }, { ...second, caseId: "other" },
    { ...second, reason: "timeout" }]) assert.notEqual(selfTestSignature(changed), selfTestSignature(first));
});

const codeDecision = { kind: "code", reason: "冻结用例依据需求要求返回实测长度。", guidance: "请把返回值改为补齐后的 UTF-8 字节数。", updates: [] };
const boundary = developmentPlan().cases[0]!;
const rawBytes = 16384, measuredBytes = rawBytes + Buffer.byteLength(',"selection":null,"values":{}');
const expectedBoundary = (bytes: number) => ({ bytes, published: false });
const caseDecision = { kind: "case", reason: "完整信封补入两个默认字段增加 29 字节，仍必须拒绝超限快照。", guidance: "",
  updates: [{ path: "/assertions/0/expectedJson", value: JSON.stringify(expectedBoundary(measuredBytes)) }] };

function boundaryPlan() {
  const plan = developmentPlan();
  plan.cases[0]!.assertions = [{ path: "boundary", expectedJson: JSON.stringify(expectedBoundary(rawBytes + 1)) }];
  return plan;
}
function failBoundary(report: VerifyReport, bytes: number, time: number) {
  return { ...report, status: "failed", results: report.results.map(row => row.caseId === boundary.id
    ? { ...row, status: "failed", reason: "assertion_mismatch: boundary", actual: { boundary: expectedBoundary(bytes), unrelatedDigest: time,
      timestamp: new Date(time).toISOString() }, stderr: `t=${time}` } : row) };
}

for (const fixed of [true, false]) test(`自测连续失败转交规划，代码指引后${fixed ? "修复并完成独立验收" : "同签名复现即真实失败"}`, async t => {
  let checks = 0, arbitrations = 0, guidanceDelivered = false;
  const f = await fixture(t, {
    onVerify(_options, report) {
      checks++;
      // A different actual value and a passing run both break the streak. Timestamp, logs and unasserted output vary every time.
      if (checks === 4 || fixed && guidanceDelivered) return report;
      return failBoundary(report, checks <= 2 ? measuredBytes - 2 : measuredBytes, checks);
    },
    onPrompt: async ({ record, payload, write, respond, submit }) => {
      if (record.tools.submit_case_arbitration) {
        arbitrations++;
        assert.equal(checks, 7); assert.equal(objectFields(payload.caseRevision).consecutive, 3);
        return submit(codeDecision);
      }
      if (record.role === "planner") return submit(boundaryPlan());
      if (record.role !== "developer" || payload.task?.id !== "core") return respond();
      await write();
      if (payload.caseGuidance) {
        assert.equal(objectFields(payload.caseGuidance).guidance, codeDecision.guidance);
        guidanceDelivered = true;
        return submit(developmentWork(payload.task, { continue: false }));
      }
      const check = record.tools.run_development_checks!;
      await check.execute("test", {});
      if (checks === 7) {
        await assert.rejects(check.execute("extra", {}));
        await assert.rejects(submit(developmentWork(payload.task, { continue: true })));
        return;
      }
      return submit(developmentWork(payload.task, { continue: true }));
    },
  });
  const result = await f.controller.run(f.architecture);
  assert.equal(arbitrations, 1); assert.equal(guidanceDelivered, true);
  assert.equal(result.status, fixed ? "completed" : "failed", result.summary);
  const reports = result.reports.filter(row => row.mode === "self_test");
  assert.equal(reports.length, 8); assert.ok(new Set(reports.slice(4, 7).map(row => row.codeHash)).size > 1);
  if (!fixed) {
    assert.equal(result.diagnostic?.reason, "self_test_guidance_failed");
    assert.equal(result.tasks.find(row => row.id === "core")?.status, "failed");
    assert.equal(developmentSummary(result)?.continuation?.mode, "blocked");
    const again = await f.controller.run(f.architecture, { resume: true });
    assert.equal(again.diagnostic?.reason, result.diagnostic?.reason);
    assert.equal(again.reports.length, result.reports.length); assert.equal(arbitrations, 1);
  }
});

test("研发异议只交失败证据，规划局部修订经独立评审后重验已验证责任任务", async t => {
  let failRegression = false, reviewed = false, verifiedCore = 0;
  const original = boundaryPlan();
  let promptFailure: unknown;
  const f = await fixture(t, {
    onVerify(options, report) {
      if (options.cases.every(row => row.taskId === "core")) verifiedCore++;
      if (failRegression && options.cases[0]!.assertions[0]!.expectedJson === original.cases[0]!.assertions[0]!.expectedJson)
        return failBoundary(report, measuredBytes, 0);
      return report;
    },
    onPrompt: async ({ record, payload, write, respond, submit }) => {
      try {
        if (record.tools.submit_case_arbitration) {
          assert.equal(objectFields(payload.caseRevision).objection, "原断言漏算默认字段");
          assert.ok(record.tools.read_code_file); assert.equal(record.tools.write_code_file, undefined);
          await assert.rejects(submit({ ...caseDecision, updates: [{ path: "/tasks/0/files", value: [] }] }), /授权/u);
          return submit(caseDecision);
        }
        if (record.role === "planner") return submit(original);
        if (record.role === "reviewer" && payload.mode === "plan" && payload.caseRevision) {
          assert.deepEqual(objectFields(payload.caseRevision).originalCase, original.cases[0]);
          assert.equal(objectFields(payload.caseRevision).rationale, caseDecision.reason); reviewed = true;
        }
        if (record.role === "developer" && payload.task?.id === "guard" && !failRegression) {
          failRegression = true; await write();
          await record.tools.run_development_checks!.execute("check", {});
          const work = developmentWork(payload.task, { continue: true, caseObjection: { caseId: boundary.id, reason: "原断言漏算默认字段" } });
          await assert.rejects(submit({ ...work, cases: [] }), /additionalProperties/u);
          await assert.rejects(submit({ ...work, caseObjection: { caseId: "other", reason: "无对应失败" } }), /实际失败/u);
          return submit(work);
        }
        return respond();
      } catch (error) { promptFailure = error; throw error; }
    },
  });
  const result = await f.controller.run(f.architecture);
  if (promptFailure) throw promptFailure;
  assert.equal(result.status, "completed", result.summary); assert.ok(reviewed); assert.equal(verifiedCore, 2);
  assert.equal(result.caseArbitrations?.length, 1); assert.equal(result.caseArbitrations[0]!.outcome, "revised");
  const corrected = structuredClone(original);
  corrected.cases[0]!.assertions[0]!.expectedJson = JSON.stringify(expectedBoundary(measuredBytes));
  assert.deepEqual(result.plan, corrected);
  assert.deepEqual(result.planAttempts.map(row => row.planHash), [hashValue(original), hashValue(corrected)]);
  assert.equal(readDevelopmentRunRecord(result).planHash, hashValue(corrected));
});

test("独立评审打回降低标准的订正，任务仲裁额度跨重启保留", async t => {
  let count = 0;
  const f = await fixture(t, { onVerify: (_options, report) => failBoundary(report, measuredBytes, 0),
    onPrompt: async ({ record, payload, write, respond, submit }) => {
      if (record.tools.submit_case_arbitration) {
        if (count++) assert.ok(payload.feedback);
        return submit({ ...caseDecision, updates: [{ path: "/assertions/0/expectedJson", value: '{"published":true}' }] });
      }
      if (record.role === "planner") return submit(boundaryPlan());
      if (record.role === "reviewer" && payload.caseRevision) return submit(developmentReview(payload.subjectHash!, { verdict: "revise",
        issues: [developmentIssue("plan", "must_reject_oversize")], summary: "超限必须拒绝，候选降低了验收标准。" }));
      if (record.role === "developer") {
        await write(); await record.tools.run_development_checks!.execute("check", {});
        return submit(developmentWork(payload.task!, { caseObjection: { caseId: boundary.id, reason: "请核对原预期" } }));
      }
      return respond();
    } });
  const first = await f.controller.run(f.architecture);
  assert.equal(first.diagnostic?.reason, "self_test_arbitration_limit", first.summary);
  assert.equal(count, 2); assert.equal(first.planHash, hashValue(boundaryPlan()));
  assert.deepEqual(first.caseArbitrations?.map(row => row.outcome), ["rejected", "rejected"]);
  const prompts = f.sessions.filter(session => session.tools.submit_case_arbitration).map(session => session.options.systemPrompt!);
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) assert.doesNotMatch(prompt, /planningBlockerContract|submit_development_blocker|planningFiles|actionOwners/);
  assert.match(prompts[0]!, /kind=code/);
  assert.doesNotMatch(prompts[1]!, /代码错时提交 kind=code/);
  assert.match(prompts[1]!, /只.*kind=case/);
  const again = await new DevelopmentController(f.config).run(f.architecture, { resume: true });
  assert.equal(again.diagnostic?.reason, first.diagnostic?.reason); assert.equal(count, 2);
  assert.deepEqual(again.planAttempts, first.planAttempts);
});

test("旧研发记录已在规划五退处停止，按无任务编号的自测历史先仲裁，保留原额度与哈希", async t => {
  let paused = false, arbitrations = 0;
  const f = await fixture(t, { onVerify(options, report) {
    return paused && options.cases[0]!.assertions[0]!.expectedJson === boundaryPlan().cases[0]!.assertions[0]!.expectedJson
      ? failBoundary(report, measuredBytes, 0) : report;
  }, onPrompt: async ({ record, payload, submit, respond, write }) => {
    if (record.tools.submit_case_arbitration) {
      arbitrations++; assert.equal(objectFields(payload.caseRevision).consecutive, 21);
      return submit(caseDecision);
    }
    if (record.role === "planner") return submit(boundaryPlan());
    if (record.role === "developer" && payload.task?.id === "guard" && !paused) {
      paused = true; await write(); await record.tools.run_development_checks!.execute("check", {});
      throw new Error("模拟旧控制器中断");
    }
    return respond();
  } });
  const old = await f.controller.run(f.architecture);
  assert.equal(old.status, "failed"); const sample = old.reports.pop()!;
  assert.equal(sample.mode, "self_test"); delete sample.taskId;
  for (let n = 0; n < 21; n++) old.reports.push({ ...sample, id: `old-self-test-${n}` });
  old.phase = "planning"; old.needsReplan = true;
  for (let n = 0; n < 5; n++) noteDevelopmentRejection(old, "plan", { oldRejection: n });
  old.diagnostic = { stage: "development", phase: "planning", reason: "content_rejection_limit", owner: "plan", attempts: 5 };
  await f.controller.store.save(old);
  assert.notEqual(developmentSummary(old)?.continuation?.mode, "blocked", "制作面板可从原记录继续仲裁");
  const resumed = await new DevelopmentController(f.config).run(f.architecture, { resume: true });
  assert.equal(resumed.status, "completed", resumed.summary); assert.equal(arbitrations, 1);
  assert.equal(resumed.id, old.id); assert.deepEqual(resumed.retryPolicy!.content.plan, old.retryPolicy!.content.plan);
  assert.deepEqual(resumed.reports.slice(0, old.reports.length), old.reports);
  assert.deepEqual(resumed.planAttempts[0], old.planAttempts[0]);
  assert.deepEqual(resumed.handoffs.slice(0, old.handoffs.length), old.handoffs);
});

for (const change of ["需求禁网", "范围未证", "历史范围原判未证"] as const) test(`模型回复期间批准依据被收紧（${change}），不再写代码、执行自测或持久化阶段提交`, async t => {
  const architecture = bindPlatform({ ...developmentArchitecture(), requirementFidelity: { verdict: "preserved" } }, createPlatformSnapshot());
  const current = structuredClone(architecture), outcomes: string[] = [];
  const reason = change === "需求禁网" ? /联网政策/ : /范围复核/;
  const f = await fixture(t, { architecture, getArchitecture: async () => current,
    onPrompt: async ({ record, payload, write, submit, respond }) => {
      if (record.role !== "developer" || outcomes.length) return respond();
      await write();
      if (change === "需求禁网") current.requirements.push({ id: "offline", text: "禁止联网" });
      else if (change === "范围未证") current.requirementFidelity.verdict = "unproven";
      else {
        const legacy = { version: 1, original: { verdict: "unproven" }, effective: current.requirementFidelity,
          bindingHash: "a".repeat(64), receipts: [] };
        Object.assign(current, { fidelityJudgmentCheckpoint: { ...legacy, hash: repairHash(legacy) } });
      }
      const actions = [
        () => record.tools.write_code_file!.execute("stale", { path: "main.mjs", content: "// stale" }),
        () => record.tools.run_development_checks!.execute("test", {}),
        () => submit(developmentWork(payload.task!)),
      ];
      for (const act of actions) {
        try { await act(); outcomes.push("accepted"); }
        catch (error) { outcomes.push(error instanceof InputError && reason.test(error.message) ? "denied" : "unexpected"); }
      }
    } });
  const result = await f.controller.run(architecture);
  assert.deepEqual(outcomes, ["denied", "denied", "denied"]);
  assert.equal(result.delivery, "blocked");
  assert.equal(f.executor.calls.verify.length, 0);
  assert.equal(result.handoffs.length, 0);
  assert.equal(Object.values(result.sessions!).some(session => session.pendingResult), false);
  assert.deepEqual(result.retryPolicy!.content, {});
  const file = join(await f.controller.workspace.workspacePath(result.agentId, result.id), "main.mjs");
  assert.match(await readFile(file, "utf8"), /simulated model task core/);
});

test("整体验收已通过但激活阶段因环境阻断时，恢复直接复核并重跑激活，不倒退重审或带入运行态环境死循环", async t => {
  const { developmentReviewRound } = await import("../../src/development/development-review-round.mjs");
  let activateCalls = 0, reviewerCalls = 0, runtimeReviewed = false;
  const f = await fixture(t, {
    onPrompt: async ({ record, payload, respond, submit }) => {
      if (record.role === "reviewer") {
        reviewerCalls++;
        if (payload.mode === "integration" && objectFields(payload.report).mode === "runtime") {
          runtimeReviewed = true;
          const firstTask = (objectFields(payload.plan).tasks as { id: string }[])[0]!;
          return submit(developmentReview(payload.subjectHash!, {
            verdict: "revise",
            summary: "宿主验证环境异常，需恢复后重跑激活检查。",
            issues: [{
              id: "runtime_env_block",
              kind: "environment",
              blocking: true,
              taskIds: [firstTask.id],
              files: [],
              description: "运行态验收报告中宿主浮窗展示异常，非代码缺陷。",
              remedy: "恢复宿主浮窗后重新执行 runtime 验收。",
            }],
          }));
        }
      }
      return respond();
    },
  });
  const first = await f.controller.run(f.architecture, {
    activate: async () => {
      activateCalls++;
      return {
        delivery: "blocked",
        reason: "activation_browser_failed",
        summary: "宿主浮窗验收失败",
        repair: { status: "failed", summary: "浮窗展示异常", results: [{ caseId: "host_browser", status: "failed", reason: "浮窗异常" }] },
      };
    },
  });
  assert.equal(first.status, "blocked");
  assert.equal(first.phase, "packaging");
  assert.equal(runtimeReviewed, true);
  assert.equal(activateCalls, 1);

  // Even when code changes later, a runtime environment block must NOT be injected into verifying's integration reviewRound
  const nextRound = developmentReviewRound(first, "integration", first.verifiedSnapshot!);
  assert.deepEqual(nextRound.priorBlockingIssues, [], "激活运行态的环境阻断不应跨阶段注入开发整体验收轮次");

  const reviewersBeforeResume = reviewerCalls;
  const verifyBeforeResume = f.executor.calls.verify.length;
  const resumed = await f.controller.run(f.architecture, {
    resume: true,
    activate: async () => {
      activateCalls++;
      return { delivery: "ready", summary: "激活验收已通过" };
    },
  });
  assert.equal(resumed.status, "completed", resumed.summary);
  assert.equal(resumed.delivery, "ready");
  assert.equal(activateCalls, 2);
  assert.equal(reviewerCalls, reviewersBeforeResume, "同快照已通过整体验收时恢复不应重跑整体评审");
  assert.equal(f.executor.calls.verify.length, verifyBeforeResume, "同快照已通过整体验收时恢复不应重跑整体验证");
});

test("助手验收提问订正从原批次恢复，独立复评后带着原动作和断言再验收", async t => {
  const architecture = developmentArchitecture();
  Object.assign(architecture.design, { schemaVersion: 2, profile: "light", connections: [],
    interaction: { defaultEntry: "application", page: true, operations: false, inputs: "查询条件", results: "页面汇总",
      persistentData: "工作记录", assistant: { enabled: true, purpose: "查询最新汇总" } } });
  architecture.contractVersion = 2;
  architecture.candidateHash = hashValue(architecture.design);
  architecture.review.candidateHash = architecture.candidateHash;
  bindPlatform(architecture, createPlatformSnapshot());
  const base = developmentPlan(architecture);
  const assistantCheck = { prompt: "解释当前页面", expectAction: "getOverview",
    expectPageChecks: [{ kind: "assert-text" as const, selector: "#result", value: "最新汇总" }] };
  const schema = { type: "object" as const, properties: {}, required: [], additionalProperties: false as const };
  const plan: DevelopmentPlan = { ...base, schemaVersion: 2, runtime: "node-action",
    tasks: base.tasks.map((task, index) => index === 0 ? { ...task, files: [...task.files, "ui/index.html"] } : task),
    cases: base.cases.map(item => ({ ...item, kind: "action", actionId: "getOverview", input: "{}", mocks: [] })),
    application: { protocolVersion: 2, runtime: "node-action", entrypoint: base.entrypoint, stateVersion: 1, evidenceIds: [],
      actions: [{ id: "getOverview", title: "查询最新汇总", inputSchema: schema, outputSchema: schema, connectionIds: [] }],
      page: { entrypoint: "ui/index.html", resources: [{ path: "ui/index.html", sha256: "" }],
        browserChecks: disclosureChecks(), assistantCheck } } };
  const path = "/application/page/assistantCheck/prompt", prompt = "请查询最新的汇总，并说明统计结果。";
  const interrupt = new AbortController();
  let arbitration = 0, independentReview = 0, activations = 0, integrationRepair = false;
  const f = await fixture(t, { architecture,
    onPrompt: async ({ record, payload, respond, submit }) => {
      if (record.tools.submit_case_arbitration) {
        arbitration++;
        const decision = { kind: "case", reason: "问句需要表达查询意图", guidance: "" };
        await assert.rejects(submit({ ...decision, updates: [{ path: path.replace("prompt", "expectAction"), value: "bypass" }] }), /只允许订正/);
        return submit({ ...decision, updates: [{ path, value: prompt }] });
      }
      if (record.role === "planner") return submit(plan);
      if (record.role === "reviewer" && objectFields(payload.report).mode === "runtime")
        return submit(developmentReview(payload.subjectHash!, { verdict: "revise",
          issues: [{ ...developmentIssue("plan"), candidatePaths: [path] }, developmentIssue("code", "same_evidence")] }));
      if (record.role === "reviewer" && payload.caseRevision) {
        independentReview++;
        assert.deepEqual(objectFields(payload.caseRevision).originalTurn, assistantCheck);
      }
      if (record.role === "developer" && payload.task?.integration) integrationRepair = true;
      return respond();
    } });
  const activate = async (current: DevelopmentRunRecord) => {
    activations++;
    if (activations === 1) return { delivery: "blocked", reason: "activation_browser_failed", repair: { status: "failed",
      results: [{ caseId: "host_browser", status: "failed", step: "助手动作", actionId: "getOverview", evidenceId: "browser_first" }] } };
    assert.equal(independentReview, 1);
    assert.deepEqual(current.package!.application!.page!.assistantCheck, { ...assistantCheck, prompt });
    return { delivery: "ready", summary: "重新验收通过" };
  };
  const stopped = await f.controller.run(architecture, { activate, signal: interrupt.signal, onProgress(event) {
    if (event.label === "正在订正上线验收的助手提问…") interrupt.abort();
  } });
  assert.equal(stopped.status, "cancelled", stopped.summary);
  assert.equal(stopped.deliveries[0]?.status, "defective");
  assert.deepEqual(stopped.retryPolicy!.content, {});
  assert.equal(arbitration, 0);
  for (let index = 0; index < 5; index++) noteDevelopmentRejection(stopped, "plan", { historical: index });
  await f.controller.store.save(stopped);
  const resumed = await f.controller.run(architecture, { resume: true, activate });
  assert.equal(resumed.status, "completed", resumed.summary);
  assert.equal(resumed.id, stopped.id);
  assert.equal(resumed.verifiedSnapshot?.hash, stopped.verifiedSnapshot?.hash);
  assert.equal(arbitration, 1);
  assert.equal(integrationRepair, false);
  assert.deepEqual(resumed.retryPolicy!.content.plan, stopped.retryPolicy!.content.plan);
  assert.equal(resumed.retryPolicy!.content.integration, undefined);
  assert.equal(resumed.assistantCheckRevisions?.at(-1)?.outcome, "revised");
});
