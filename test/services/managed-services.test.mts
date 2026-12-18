import { once } from "node:events";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import type { CapabilityHandler } from "../../src/services/service-port.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ManagedServiceManager } from "../../src/services/managed-service-manager.mjs";
import { ServiceRuntimeStore } from "../../src/services/service-runtime.mjs";
import { validateServiceManifest } from "../../src/services/service-contract.mjs";
import { verifyManagedApplication } from "../../src/development/managed-verification.mjs";
import { inspectDevelopmentCode } from "../../src/development/development-workspace.mjs";

const object = { type: "object", properties: { value: { type: "integer" } }, required: ["value"], additionalProperties: false };
const manifest = (extra = {}) => ({ schemaVersion: 1, language: "javascript", host: "managed", entrypoint: "action.mjs", operations: [{ id: "add", inputSchema: object, outputSchema: object, connectionIds: ["store"] }], ...extra });
const supported = process.platform === "darwin" && process.arch === "arm64";
async function setup(t: test.TestContext, source: string|NodeJS.ArrayBufferView<ArrayBufferLike>|Iterable<string|NodeJS.ArrayBufferView<ArrayBufferLike>>|AsyncIterable<string|NodeJS.ArrayBufferView<ArrayBufferLike>>, options: { language?: string; manager?: ConstructorParameters<typeof ManagedServiceManager>[0] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "neuma-services-test-")), codeDir = join(directory, "source"); await mkdir(codeDir);
  await writeFile(join(codeDir, options.language === "python" ? "action.py" : "action.mjs"), source);
  const manager = new ManagedServiceManager({ rootDir: join(directory, "manager"), ...options.manager });
  t.after(async () => { await manager.close({ permanent: true }); await rm(directory, { recursive: true, force: true }); });
  return { directory, codeDir, manager };
}

test("managed manifest rejects mutable dependencies and unsafe execution paths", () => {
  assert.throws(() => validateServiceManifest(manifest({ entrypoint: "../action.mjs" })));
  assert.throws(() => validateServiceManifest(manifest({ dependencies: { packages: [{ name: "example", version: "1.0.0", url: "https://untrusted.example/file.tgz", sha256: "a".repeat(64), filename: "file.tgz" }] } })));
  assert.throws(() => validateServiceManifest(manifest({ host: "docker", docker: { baseImage: "node:latest" } })));
  assert.equal(validateServiceManifest(manifest()).resources.timeoutMs, 600000);
  assert.equal(validateServiceManifest(manifest()).resources.memoryMiB, 512);
});

test("managed runtime fails closed on unsupported systems", async (t) => {
  const { manager } = await setup(t, "", { manager: { platform: "linux", arch: "x64" } });
  assert.equal((await manager.probe()).available, false);
});

test("managed Node worker really runs twice, scopes globals, brokers capabilities, and verifies artifacts", { skip: !supported }, async (t) => {
  const { manager, codeDir } = await setup(t, `let calls=0;export async function run(request,ctx){calls++;const stored=await ctx.connection.call({connectionId:'store',operationId:'read',input:{}});return {value:request.input.value+calls+stored.value}}`);
  assert.equal((await manager.probe()).available, true);
  const id = { agentId: "agent-one", deliveryVersion: "version-one" };
  await manager.prepare({ ...id, manifest: manifest(), codeDir });
  let calls = 0;
  const capabilityHandler: CapabilityHandler = async (name, args, identity) => { assert.equal(name, "connection.call"); assert.equal(objectFields(args).connectionId, "store"); assert.equal(identity.agentId, id.agentId); calls++; return { value: 10 }; };
  assert.deepEqual((await manager.run({ ...id, actionId: "add", input: { value: 2 }, capabilityHandler })).output, { value: 13 });
  assert.deepEqual((await manager.run({ ...id, actionId: "add", input: { value: 2 }, capabilityHandler })).output, { value: 14 });
  assert.deepEqual((await manager.run({ ...id, scopeId: "group:other", actionId: "add", input: { value: 2 }, capabilityHandler })).output, { value: 13 });
  assert.equal(calls, 3);
  const record = await manager.getRecord(id);
  await chmod(join(record.codeDir, "action.mjs"), 0o600);
  await writeFile(join(record.codeDir, "action.mjs"), "export const changed=true");
  await assert.rejects(manager.run({ ...id, actionId: "add", input: { value: 1 } }), { reason: "service_delivery_changed" });
});

test("managed worker termination settles cancelled and timed-out calls and permits later restart", { skip: !supported }, async (t) => {
  const { manager, codeDir } = await setup(t, "export async function run(){await new Promise(resolve=>setTimeout(resolve,10000));return {value:1}}");
  const id = { agentId: "agent-one", deliveryVersion: "version-one" };
  await manager.prepare({ ...id, manifest: manifest({ resources: { timeoutMs: 100 } }), codeDir });
  const result = await manager.run({ ...id, actionId: "add", input: { value: 1 } }); assert.equal(result.reason, "service_timeout");
  const controller = new AbortController(); controller.abort();
  await assert.rejects(manager.run({ ...id, actionId: "add", input: { value: 1 }, signal: controller.signal }));
  await manager.close();
  assert.equal((await manager.probe()).available, true);
});

test("managed service validates input/output and refuses undeclared connection access", { skip: !supported }, async (t) => {
  const { manager, codeDir } = await setup(t, "export async function run(request,ctx){await ctx.connection.call({connectionId:'private',operationId:'read'});return {value:1}}");
  const id = { agentId: "agent-one", deliveryVersion: "version-one" };
  await manager.prepare({ ...id, manifest: manifest(), codeDir }); let invoked = false;
  await assert.rejects(manager.run({ ...id, actionId: "add", input: { value: "bad" } }));
  const result = await manager.run({ ...id, actionId: "add", input: { value: 1 }, capabilityHandler: async () => { invoked = true; } });
  assert.equal(result.status, "failed"); assert.equal(invoked, false);
});

test("service delivery version cannot be rebound to changed source and checksums are bound to verification", { skip: !supported }, async (t) => {
  const { manager, codeDir } = await setup(t, "export const actions={add:async input=>({value:input.value+1})}");
  const options = { agentId: "agent-one", deliveryVersion: "version-one", manifest: manifest(), codeDir };
  const report = await manager.verify({ ...options, cases: [{ id: "addition", actionId: "add", input: { value: 2 }, expected: { value: 3 } }] });
  assert.equal(report.status, "passed"); assert.match(report.sourceHash, /^[a-f0-9]{64}$/); assert.equal(report.connectionVerified, false);
  const delivery = await manager.getRecord(options);
  assert.match(String(objectFields(delivery).runtimeKey), /^[a-f0-9]{64}$/);
  await assert.rejects(manager.checkRecord(Object.assign({}, delivery, { runtimeKey:"0".repeat(64) })), { reason:"service_runtime_changed" });
  const legacy = structuredClone(delivery);
  delete objectFields(legacy).runtimeKey;
  assert.equal((await manager.checkRecord(legacy)).deliveryVersion, options.deliveryVersion);
  await rm(delivery.dependencies.path,{recursive:true});
  assert.deepEqual((await manager.getRecord(options)).dependencies,delivery.dependencies);
  await writeFile(join(codeDir, "action.mjs"), "export const actions={add:async input=>({value:0})}");
  await assert.rejects(manager.prepare(options), { reason: "service_delivery_version_conflict" });
});

test("prepared Python performs real isolated calls when the pinned runtime is provided", { skip: !supported || !process.env.NEUMA_TEST_SERVICE_PYTHON }, async (t) => {
  const runtimeStore = new ServiceRuntimeStore({ rootDir: process.env.NEUMA_TEST_SERVICE_PYTHON });
  const { manager, codeDir } = await setup(t, "count=0\ndef run(request,ctx):\n global count\n count+=1\n saved=ctx.connection.call({'connectionId':'store','operationId':'get','input':{}})\n return {'value':request['input']['value']+count+saved['value']}\n", { language: "python", manager: { runtimeStore } });
  assert.equal((await manager.probe({ language: "python" })).available, true);
  const id = { agentId: "python-agent", deliveryVersion: "python-one" };
  await manager.prepare({ ...id, manifest: manifest({ language: "python", entrypoint: "action.py" }), codeDir });
  const capabilityHandler = async () => ({ value: 10 });
  assert.deepEqual((await manager.run({ ...id, actionId: "add", input: { value: 2 }, capabilityHandler })).output, { value: 13 });
  assert.deepEqual((await manager.run({ ...id, actionId: "add", input: { value: 2 }, capabilityHandler })).output, { value: 14 });
});

test("managed memory and scratch supervision terminate real offending workers", { skip: !supported }, async (t) => {
  const { manager, codeDir } = await setup(t, "import fs from 'node:fs';let retained;export async function run(request){if(request.input.value===1)retained=Buffer.alloc(96*1024*1024,1);else fs.writeFileSync('large-file',Buffer.alloc(2*1024*1024,1));await new Promise(resolve=>setTimeout(resolve,5000));return {value:retained?.length??0}}");
  const identity = { agentId: "resource-agent", deliveryVersion: "resource-one" };
  await manager.prepare({ ...identity, codeDir, manifest: manifest({ resources: { memoryMiB: 64, scratchMiB: 1, timeoutMs: 10000 } }) });
  const memory = await manager.run({ ...identity, actionId: "add", input: { value: 1 } }); assert.equal(memory.reason, "service_memory_limit");
  const disk = await manager.run({ ...identity, scopeId: "disk", actionId: "add", input: { value: 2 } }); assert.equal(disk.reason, "service_disk_limit");
});

test("群任务结束释放进程，网关空闲回收，重启只恢复已启用服务及其日志", { skip: !supported }, async (t) => {
  const { manager, codeDir } = await setup(t, "let n=0; export function run(){console.log('managed call'); return {value:++n}}");
  const identity = { agentId: "active-agent", deliveryVersion: "one" };
  await manager.prepare({ ...identity, codeDir, manifest: manifest() }); await manager.activate(identity);
  const run = (scopeId: string) => manager.run({ ...identity, scopeId, actionId: "add", input: { value: 1 } });
  await run("private");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (let index = 0; index < 6; index++) {
    const group = `group:team:task${index}`, done = manager.holdScope(group);
    assert.deepEqual((await run(group)).output, { value: 1 });
    assert.deepEqual((await run(group)).output, { value: 2 });
    await done(true);
    assert.ok([...manager.workers.values()].every(worker => worker.identity.scopeId !== group));
    assert.deepEqual((await run(`gateway:grant:chat${index}`)).output, { value: 1 });
  }
  const gateways = [...manager.workers.values()].filter(worker => worker.identity.scopeId?.startsWith("gateway:"));
  assert.ok(gateways.length > 0 && gateways.length <= 4);
  t.mock.timers.tick(120_001);
  assert.ok(gateways.every(worker => worker.stopped));
  await Promise.all(gateways.map(worker => worker.closed));
  t.mock.timers.reset();
  assert.deepEqual(Object.values((await manager.catalog()).desired).map(worker => worker.scopeId), ["private"]);
  await manager.updateCatalog(catalog => {
    catalog.desired.oldGroup = { ...identity, scopeId: "group:team:finished" };
    catalog.desired.oldGateway = { ...identity, scopeId: "gateway:grant:old" };
  });
  await manager.close();
  assert.match((await manager.logs(identity)).text, /managed call/);
  const restored = await manager.restore(); assert.equal(restored.length, 1); assert.equal(restored[0]!.status, "ready");
  assert.deepEqual(Object.values((await manager.catalog()).desired).map(worker => worker.scopeId), ["private"]);
  await manager.stop(identity); assert.equal((await manager.restore()).length, 0);
});

test("群范围收尾会等正在执行和同范围排队的动作都取得结果", { skip: !supported }, async t => {
  const { manager, codeDir } = await setup(t, `let calls=0; export async function run(request,ctx){
    await ctx.connection.call({connectionId:"store",operationId:"read",input:{}});
    return {value:++calls};
  }`);
  const identity = { agentId: "member", deliveryVersion: "v1" };
  await manager.prepare({ ...identity, codeDir, manifest: manifest() });
  const scopeId = "group:team:concurrent", done = manager.holdScope(scopeId);
  let entered!: () => void, unblock!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { unblock = resolve; });
  const run = () => manager.run({ ...identity, scopeId, actionId: "add", input: { value: 0 },
    capabilityHandler: async () => { entered(); await wait; return null; } });
  const first = run();
  await started;
  const second = run();
  try { await done(true); assert.equal(manager.workers.size, 1); }
  finally { unblock(); }
  assert.deepEqual((await Promise.all([first, second])).map(result => result.output), [{ value: 1 }, { value: 2 }]);
  assert.equal(manager.workers.size, 0);
});

test("无状态验收结束后释放每个临时进程和日志，有状态验收在同一批次复用进程", { skip: !supported }, async t => {
  const { manager, codeDir } = await setup(t, "let n=0; export function run(){console.error('x'.repeat(65535)); return {value:++n}}");
  const action = { id: "add", title: "计数", inputSchema: object, outputSchema: object, connectionIds: [] };
  const application = { runtime: "managed-service", protocolVersion: 3, page: null, entrypoint: "action.mjs",
    stateVersion: 1, evidenceIds: [], actions: [action], service: manifest({ operations: [action] }) };
  const snapshot = await inspectDevelopmentCode(codeDir), scopes = [];
  let peak = 0;
  const run = manager.run.bind(manager);
  const runs = t.mock.method(manager, "run", async (request: Parameters<typeof run>[0]) => {
    const result = await run(request); peak = Math.max(peak, manager.workers.size); return result;
  });
  for (const stateful of [false, true]) {
    const cases = Array.from({ length: stateful ? 2 : 12 }, (_, index) => ({ id: `case${index}`, acceptanceId: "count",
      actionId: "add", input: '{"value":1}', mocks: [], assertions: [{ path: "value", expectedJson: String(stateful ? index + 1 : 1) }] }));
    const result = await verifyManagedApplication({ services: manager, agentId: "counter", snapshot, application, cases, stateful });
    assert.equal(result.status, "passed", JSON.stringify(result)); assert.equal(manager.workers.size, 0);
    scopes.push(...runs.mock.calls.map(call => call.arguments[0])); runs.mock.resetCalls();
  }
  assert.equal(peak, 1);
  for (const scope of scopes) assert.equal((await manager.logs(scope)).text, "");
});

test("service stop terminates every matching process even when catalog persistence fails", { skip: !supported }, async (t) => {
  const { manager, codeDir } = await setup(t, "export function run(request){return request.input}");
  const identity = { agentId: "stop-agent", deliveryVersion: "one" };
  await manager.prepare({ ...identity, codeDir, manifest: manifest() });
  const workers = [];
  for (const scopeId of ["verification:stop-one", "verification:stop-two"]) {
    assert.equal((await manager.run({ ...identity, scopeId, actionId: "add", input: { value: 1 }, persist: false })).status, "passed");
    workers.push(await manager.start({ ...identity, scopeId, persist: false }));
  }
  await chmod(manager.rootDir, 0o500);
  try {
    await assert.rejects(manager.stop({ agentId: identity.agentId }), { code: "EACCES" });
    for (const worker of workers) assert.throws(() => process.kill(worker.pid!, 0), { code: "ESRCH" });
  } finally {
    await chmod(manager.rootDir, 0o700);
    await manager.stop({ agentId: identity.agentId });
  }
});


test("Python worker 可加载使用延迟注解的 dataclass 并执行动作", async t => {
  const { spawnSync } = await import("node:child_process"), { fileURLToPath } = await import("node:url");
  const interpreter = process.platform === "win32" ? "python" : "python3";
  const directory = await mkdtemp(join(tmpdir(), "neuma-python-module-")); t.after(() => rm(directory, { recursive: true, force: true }));
  const entry = join(directory, "report.py");
  await writeFile(entry, `from __future__ import annotations
from dataclasses import dataclass
@dataclass
class Report:
    total: int
def run(request, ctx):
    return Report(request["input"]).total
`);
  const request = { type: "run", protocolVersion: 1, requestId: "report", actionId: "report", input: 12 };
  const result = spawnSync(interpreter, ["-I", "-S", "-B", fileURLToPath(new URL("../../src/services/python-service-worker.py", import.meta.url)), entry, ""],
    { input: JSON.stringify(request) + "\n", encoding: "utf8", timeout: 10_000 });
  if (result.error && "code" in result.error && result.error.code === "ENOENT") { t.skip("当前环境没有 Python 解释器"); return; }
  assert.equal(result.status, 0, result.stderr); assert.equal(JSON.parse(result.stdout.trim().split("\n")[1]!).value, 12);
});

test("Node service worker remains runnable as a standalone file", { timeout: 10000 }, async (t) => {
  const { copyFile } = await import("node:fs/promises");
  const { spawn } = await import("node:child_process");
  const { createInterface } = await import("node:readline");
  const directory = await mkdtemp(join(tmpdir(), "neuma-standalone-worker-"));
  const worker = join(directory, "worker.mjs"), action = join(directory, "action.mjs");
  await copyFile(new URL("../../src/services/node-service-worker.mjs", import.meta.url), worker);
  await writeFile(action, "export const actions={echo:async(input,ctx)=>({input,stored:await ctx.state.get({key:'fixture'})})};");
  const child = spawn(process.execPath, [worker, action], { cwd: directory, env: {}, stdio: ["pipe", "pipe", "pipe"] });
  const closed = once(child, "close"), lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = ""; child.stderr.setEncoding("utf8"); child.stderr.on("data", (value) => { stderr += value; });
  t.after(async () => { child.stdin.end(); await closed; await rm(directory, { recursive: true, force: true }); });
  const receive = async () => { const next = await lines.next(); assert.equal(next.done, false, stderr); return JSON.parse(next.value); };
  assert.deepEqual(await receive(), { type: "ready", protocolVersion: 1 });
  child.stdin.write(JSON.stringify({ type: "run", protocolVersion: 1, requestId: "standalone", actionId: "echo", input: { value: 7 } }) + "\n");
  const call = await receive();
  assert.equal(call.type, "call"); assert.equal(call.capability, "state.get"); assert.deepEqual(call.args, { key: "fixture" });
  child.stdin.write(JSON.stringify({ type: "reply", requestId: "standalone", id: call.id, ok: true, value: "fixture-value" }) + "\n");
  assert.deepEqual(await receive(), { type: "result", requestId: "standalone", ok: true, value: { input: { value: 7 }, stored: "fixture-value" } });
});


test("damaged service catalogs remain untouched and cannot select workers", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "neuma-damaged-service-catalog-"));
  const manager = new ManagedServiceManager({ rootDir: directory });
  t.after(async () => { await manager.close({ permanent: true }); await rm(directory, { recursive: true, force: true }); });
  const file = join(directory, "catalog.json");
  for (const invalid of [
    { schemaVersion: 1, deliveries: {}, active: {}, desired: [] },
    { schemaVersion: 1, deliveries: {}, active: { agent: { deliveryVersion: "one" } }, desired: {} },
    { schemaVersion: 1, deliveries: {}, active: {}, desired: { worker: { agentId: "agent", deliveryVersion: 2 } } },
    { schemaVersion: 1, deliveries: { broken: { agentId: "agent", deliveryVersion: "one" } }, active: {}, desired: {} },
  ]) {
    const bytes = JSON.stringify(invalid, null, 2); await writeFile(file, bytes);
    await assert.rejects(manager.catalog(), { reason: "invalid_service_record" });
    assert.equal(await readFile(file, "utf8"), bytes); assert.equal(manager.workers.size, 0);
  }
});
