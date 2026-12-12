import type { DevelopmentCase, TestMock } from "../../src/contracts/development.mjs";
import { recordArray } from "../helpers/m7-test-boundaries.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedServiceManager } from "../../src/services/managed-service-manager.mjs";
import { inspectDevelopmentCode } from "../../src/development/development-workspace.mjs";
import { verifyManagedApplication } from "../../src/development/managed-verification.mjs";
import { hashValue } from "../../src/development/development-contract.mjs";

const supported = process.platform === "darwin" && process.arch === "arm64";
const integer = { type: "integer" }, text = { type: "string" }, integers = { type: "array", items: integer };
const object = (properties: { values?: { type: string; items: { type: string; }; }; title?: { type: string; }; }) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "neuma-managed-workflow-")), codeDir = join(root, "code"); await mkdir(codeDir);
  await writeFile(join(codeDir, "actions.mjs"), `export const actions={read:async(input,ctx)=>{const result=await ctx.connection.call({connectionId:'store',operationId:'read',input:{value:input}});return result.value},finish:async input=>input}`);
  const services = new ManagedServiceManager({ rootDir: join(root, "services") });
  t.after(async () => { await services.close({ permanent: true }); await rm(root, { recursive: true, force: true }); });
  const entry = { id: "whole", title: "批次报告", inputSchema: object({ values: integers }), outputSchema: object({ values: integers, title: text }), connectionIds: ["store"] };
  const operations = [entry, { id: "read", inputSchema: integer, outputSchema: integer, visibility: "internal", connectionIds: ["store"] }, { id: "finish", inputSchema: entry.outputSchema, outputSchema: entry.outputSchema, visibility: "internal", connectionIds: [] }];
  const workflow = { schemaVersion: 1, entryActionId: "whole", steps: [
    { id: "batch", actionId: "read", dependsOn: [], idempotent: true, input: { $item: true }, batch: { inputPath: "values", maxItems: 10 } },
    { id: "report", actionId: "finish", dependsOn: ["batch"], idempotent: true, input: { values: { $step: "batch" }, title: { $response: true } }, waitForInput: { prompt: "报告标题", inputSchema: text } }
  ], outputs: ["report"] };
  const application = { protocolVersion: 3, runtime: "managed-service", entrypoint: "actions.mjs", page: null, actions: [entry], stateVersion: 1, evidenceIds: [], service: { schemaVersion: 1, language: "javascript", host: "managed", entrypoint: "actions.mjs", operations, workflow } };
  const snapshot = await inspectDevelopmentCode(codeDir);
  const item: DevelopmentCase & { mocks: TestMock[] } = { id: "batch_report", taskId: "task", acceptanceId: "acceptance", kind: "action", actionId: "whole", input: JSON.stringify({ values: [2, 3] }),
    mocks: [2, 3].map((value) => ({ capability: "connection.call", argsJson: JSON.stringify({ connectionId: "store", operationId: "read", input: { value } }), resultJson: JSON.stringify({ value: value * 2 }) })),
    workflowInputs: [{ stepId: "report", inputJson: JSON.stringify("已确认的标题") }], assertions: [{ path: "", expectedJson: JSON.stringify({ values: [4, 6], title: "已确认的标题" }) }] };
  return { services, agentId: "workflow-agent", application, snapshot, item };
}

test("受管页面检查无输出时保留失败原因，整份验收报告仍可封存", async t => {
  const setup = await fixture(t);
  await writeFile(join(setup.snapshot.path, "check.mjs"), "throw Error()");
  await writeFile(join(setup.snapshot.path, "index.html"), "<main>报告</main>");
  const snapshot = await inspectDevelopmentCode(setup.snapshot.path);
  const application = { ...setup.application, page: { entrypoint: "index.html", resources: [{ path: "index.html", sha256: "" }] } };
  const report = await verifyManagedApplication({ ...setup, application, snapshot,
    executor: { async run() { return { status: "failed", reason: "process_failed", exitCode: 1, stdout: "", stderr: "" }; } },
    cases: [{ id: "page", taskId: "ui", acceptanceId: "resources", kind: "node-check", entrypoint: "check.mjs",
      input: "", assertions: [{ path: "valid", expectedJson: "true" }] }] });
  assert.equal(report.status, "failed");
  assert.equal(report.results[0]?.reason, "process_failed");
  assert.equal(report.servicePrepared, false);
  assert.equal(hashValue(report), hashValue(JSON.parse(JSON.stringify(report))));
});

test("managed verification executes internal batch steps and explicit user replies through actual workers", { skip: !supported }, async (t) => {
  const setup = await fixture(t), report = await verifyManagedApplication({ ...setup, cases: [setup.item] });
  assert.equal(report.status, "passed", JSON.stringify(report)); assert.equal(recordArray(report.results[0]!.mockCalls).length, 2);
  assert.deepEqual(objectFields(report.results[0]!.workflow).completedSteps, ["batch", "report"]);
  assert.equal(objectFields(report.results[0]!.workflow).batchItems, 3); assert.equal(report.connectionVerified, false); assert.equal(setup.services.workers.size, 0);
});
test("受管只读探针复用本地验证工件，缺少缓存即停止，空断言不能进入正式验收", { skip: !supported }, async t => {
  const setup = await fixture(t);
  const action = { ...setup.application.actions[0]!, id: "finish", inputSchema: setup.application.actions[0]!.outputSchema, connectionIds: [] };
  const { workflow: _workflow, ...service } = setup.application.service;
  const application = { ...setup.application, actions: [action], service: { ...service, operations: [action] } };
  const input = { values: [3], title: "本次临时输入" };
  const sample: DevelopmentCase = { id: "review_probe", acceptanceId: "review_probe", input: JSON.stringify(input), actionId: "finish", mocks: [], assertions: [] };
  const options = { ...setup, application, cases: [sample], validateResources: false, stateful: false };
  const prepare = t.mock.method(setup.services, "prepare");
  const cold = await verifyManagedApplication({ ...options, reviewProbe: true });
  assert.equal(cold.status, "not_run"); assert.equal(prepare.mock.callCount(), 0);
  assert.equal((await verifyManagedApplication(options)).status, "error");
  const warm = await verifyManagedApplication({ ...options, cases: [{ ...sample, assertions: [{ path: "", expectedJson: JSON.stringify(input) }] }] });
  assert.equal(warm.status, "passed", warm.summary);
  const preparations = prepare.mock.callCount(), catalog = t.mock.method(setup.services, "updateCatalog");
  const measured = await verifyManagedApplication({ ...options, reviewProbe: true });
  assert.equal(measured.status, "passed"); assert.deepEqual(measured.results[0]!.actual, input);
  assert.equal(prepare.mock.callCount(), preparations); assert.equal(catalog.mock.callCount(), 0);
  assert.equal(setup.services.workers.size, 0);
});

test("workflow verification never invents user approval or ignores unused capability fixtures", { skip: !supported }, async (t) => {
  const setup = await fixture(t);
  const missing = await verifyManagedApplication({ ...setup, cases: [{ ...setup.item, workflowInputs: [] }] });
  assert.equal(missing.status, "failed"); assert.equal(missing.results[0]!.reason, "workflow_input_fixture_missing");
  const extra = await verifyManagedApplication({ ...setup, cases: [{ ...setup.item, mocks: [...setup.item.mocks, setup.item.mocks[0]!] }] });
  assert.equal(extra.status, "failed"); assert.equal(extra.results[0]!.reason, "unused_capability_mocks");
  const duplicate = await verifyManagedApplication({ ...setup, cases: [{ ...setup.item, workflowInputs: [...setup.item.workflowInputs!, ...setup.item.workflowInputs!] }] });
  assert.equal(duplicate.status, "error");
});

test("workflow verification drains every service scope and removes temporary checkpoints after one stop fails", { skip: !supported }, async (t) => {
  const setup = await fixture(t), scopes = new Set<string>(), stopped: string[] = [];
  const run = setup.services.run.bind(setup.services), stop = setup.services.stop.bind(setup.services);
  const failure = new Error("synthetic first scope cleanup failure");
  let workflowDirectory: string | undefined;
  t.after(async () => { if (workflowDirectory) await rm(workflowDirectory, { recursive: true, force: true }); });
  setup.services.run = async (request) => {
    assert.equal(typeof request.scopeId, "string"); scopes.add(request.scopeId!);
    if (!workflowDirectory) {
      const workflowId = objectFields(request).workflowId;
      assert.equal(typeof workflowId, "string");
      for (const entry of await readdir(tmpdir())) {
        if (!entry.startsWith("neuma-workflow-verification-")) continue;
        const candidate = join(tmpdir(), entry);
        try { await stat(join(candidate, String(workflowId), "record.json")); workflowDirectory = candidate; break; }
        catch (error) { if (objectFields(error).code !== "ENOENT") throw error; }
      }
      assert.ok(workflowDirectory, "运行时须存在本轮真实流程检查点");
    }
    return run(request);
  };
  setup.services.stop = async (identity) => {
    const first = stopped.length === 0;
    assert.equal(typeof identity.scopeId, "string"); stopped.push(identity.scopeId!);
    await stop(identity);
    if (first) throw failure;
  };
  await assert.rejects(verifyManagedApplication({ ...setup, cases: [setup.item, { ...setup.item, id: "second_report" }] }), (error) => error === failure);
  assert.equal(scopes.size, 2);
  assert.deepEqual(new Set(stopped), scopes, "首个停止错误不能跳过其他独立作用域");
  assert.equal(setup.services.workers.size, 0);
  assert.ok(workflowDirectory);
  await assert.rejects(stat(workflowDirectory), { code: "ENOENT" });
});
