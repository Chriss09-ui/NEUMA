import type { DevelopmentApplication, DevelopmentCase } from "../src/contracts/development.mjs";
import type { IsolationSpawner } from "../src/runtime/process-port.mjs";
import { callFixture } from "./helpers/m7-test-boundaries.mjs";
import { objectFields } from "../src/runtime/type-boundary.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtemp, mkdir, open, writeFile, readFile, readdir, rm, realpath, symlink, link, lstat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DevelopmentExecutor } from "../src/development/development-executor.mjs";
import { recoverWindowsIsolation } from "../src/runtime/isolation-native.mjs";
import { inspectDevelopmentCode } from "../src/development/development-workspace.mjs";
import { MAX_RUNTIME_FILE_BYTES } from "../src/runtime/file-limits.mjs";
import { AgentStorage } from "../src/agents/agent-storage.mjs";
import { MaterialStore } from "../src/materials/material-store.mjs";

async function fixture(t: test.TestContext, source = "console.log(JSON.stringify({ok:true,values:[42]}));") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "neuma-executor-test-")));
  const codeDir = join(root, "code"); await mkdir(codeDir); await writeFile(join(codeDir, "main.mjs"), source);
  t.after(() => rm(root, { recursive: true, force: true }));
  const { hash, files, path } = await inspectDevelopmentCode(codeDir);
  return { root, codeDir, snapshot: { hash, files, path }, entrypoint: "main.mjs" };
}

async function requireIsolation(t: test.TestContext, executor: DevelopmentExecutor) {
  const trace = process.platform === "win32" && process.env.NEUMA_REQUIRE_ISOLATION === "1"
    ? t.mock.method(executor, "sandboxRun") : undefined;
  const probe = await executor.probe();
  trace?.mock.restore();
  if (probe.available) return true;
  // A later doctor probe may succeed. Keep only fixed, non-sensitive fields from this attempt.
  const result = await trace?.mock.calls.at(-1)?.result;
  if (result) {
    const marker = /^NEUMA_ISOLATION_FAIL line=\d{1,6} win32=\d{1,10}$/m.exec(result.stderr)?.[0];
    const reason = ["timeout", "cleanup_failed", "process_terminated", "isolation_setup_failed", "spawn_failed"].find(value => value === result.reason);
    t.diagnostic(JSON.stringify({ status: result.status, reason, exitCode: result.exitCode, marker }));
  }
  if (process.env.NEUMA_REQUIRE_ISOLATION === "1") assert.fail(probe.reason);
  t.skip(`当前宿主隔离不可用：${probe.reason}`);
  return false;
}

interface SandboxRun { stdout?: string; stderr?: string; hang?: boolean; spawnError?: boolean; exitCode?: number }
function fakeSandbox(runs: SandboxRun[] = []) {
  const calls: ({ "command": (unknown); "args": (readonly string[]); "options": (unknown); input?: string; })[] = [], killed: ({ "pid": (number); "signal": (NodeJS.Signals); })[] = [];
  let index = 0;
  const spawnImpl: IsolationSpawner = (command, args, options) => {
    calls.push({ command, args, options });
    const child = Object.assign(new EventEmitter(), { pid: 999000 + calls.length, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: () => {} });
    const call = calls.at(-1); call!.input = ""; child.stdin.on("data", (data: Buffer) => { call!.input += data.toString("utf8"); });
    const probe = args.at(-1)!.endsWith("probe.mjs");
    const result = probe ? { stdout: JSON.stringify({ readDenied: true, writeDenied: true, codeWriteDenied: true, hardlinkDenied: true,
      metadataDenied: true, symlinkReadDenied: true, scratchWorked: true, networkDenied: true, subprocessDenied: true }) } : runs[index++] ?? { stdout: '{"ok":true,"values":[42]}' };
    queueMicrotask(() => {
      if (result.hang) return;
      if (result.spawnError) { child.emit("error", new Error("secret transport detail")); return; }
      if (result.stdout) child.stdout.write(result.stdout);
      if (result.stderr) child.stderr.write(result.stderr);
      child.emit("exit", result.exitCode ?? 0, null); child.emit("close", result.exitCode ?? 0, null);
    });
    return child;
  };
  return { calls, killed, executor: new DevelopmentExecutor({ platform: "darwin", spawnImpl,
    killImpl: (pid, signal) => killed.push({ pid, signal }), timeoutMs: 30 }) };
}

async function pageCheckFixture(t: test.TestContext, source = 'console.log(JSON.stringify({ok:true}));') {
  const input = await fixture(t, "export const actions={};");
  await mkdir(join(input.codeDir, "checks"));
  await writeFile(join(input.codeDir, "index.html"), '<!doctype html><title>Page</title>');
  await writeFile(join(input.codeDir, "checks/page.mjs"), source);
  input.snapshot = await inspectDevelopmentCode(input.codeDir);
  const application: DevelopmentApplication & { page: NonNullable<DevelopmentApplication["page"]> } = { protocolVersion: 2, runtime: "node-action", entrypoint: input.entrypoint,
    page: { entrypoint: "index.html", resources: [{ path: "index.html", sha256: "" }] },
    actions: [], stateVersion: 1, evidenceIds: [] };
  const cases: DevelopmentCase[] = [{ id: "page", kind: "node-check", entrypoint: "checks/page.mjs",
    taskId: "page", acceptanceId: "resources", input: "", assertions: [{ path: "ok", expectedJson: "true" }] }];
  return { ...input, runtime: "node-action", application, cases };
}

test("page Node checks use a private snapshot entrypoint with no action channel or user workspace", async (t) => {
  const input = await pageCheckFixture(t), { executor, calls } = fakeSandbox([{ stdout: '{"ok":true}' }]);
  executor.runAction = () => assert.fail("检查不能作为业务动作执行");
  const report = await executor.verify(input);
  assert.equal(report.status, "passed", JSON.stringify(report)); assert.equal(report.evidenceMode, "node_checks");
  assert.equal(report.browserVerified, false); assert.equal(report.results![0]!.evidenceMode, "node_check");
  assert.equal(Object.hasOwn(report.results[0]!, "actionId"), false);
  assert.ok(calls.at(-1)!.args.at(-1)!.endsWith(join("checks", "page.mjs")));
  assert.notEqual(objectFields(calls.at(-1)!.options).cwd, input.codeDir);
  assert.match(calls.at(-1)!.args[1]!, /\(deny network\*\)/);
});

test("page Node check validation rejects public, missing and capability-bearing entries before execution", async (t) => {
  const input = await pageCheckFixture(t);
  for (const mutate of [
    (next: { cases: { entrypoint: unknown; }[]; entrypoint: unknown; }) => { next.cases[0]!.entrypoint = next.entrypoint; },
    (next: { cases: { entrypoint: string; }[]; }) => { next.cases![0]!.entrypoint = "checks/missing.mjs"; },
    (next: { cases: { entrypoint: string; }[]; }) => { next.cases![0]!.entrypoint = "../outside.mjs"; },
    (next: { cases: { actionId: string; }[]; }) => { next.cases![0]!.actionId = "fake"; },
    (next: { cases: { mocks: never[]; }[]; }) => { next.cases![0]!.mocks = []; },
    (next: { application: { page: { resources: { path: string; sha256: string; }[]; }; }; }) => { next.application.page.resources.push({ path: "checks/page.mjs", sha256: "" }); },
  ]) {
    const next = structuredClone(input); callFixture(mutate, undefined, [next]);
    const { executor, calls } = fakeSandbox();
    assert.equal((await executor.verify(next)).status, "error"); assert.equal(calls.length, 0);
  }
});

test("native page check reads real resources but cannot modify the snapshot or read private data", async (t) => {
  const executor = new DevelopmentExecutor(); if (!(await requireIsolation(t, executor))) return;
  const input = await pageCheckFixture(t, `import {readFile,writeFile} from 'node:fs/promises';
const page=new URL('../index.html',import.meta.url); const html=await readFile(page,'utf8');
let writeDenied=false,readDenied=false;
try{await writeFile(page,'changed')}catch{writeDenied=true}
try{await readFile(process.argv[2],'utf8')}catch{readDenied=true}
console.log(JSON.stringify({ok:html.includes('<title>Page</title>')&&writeDenied&&readDenied}));`);
  const privatePath = join(input.root, "private.txt"); await writeFile(privatePath, "private fixture");
  input.cases![0]!.input = privatePath;
  const report = await executor.verify(input);
  assert.equal(report.status, "passed", JSON.stringify(report)); assert.equal(report.browserVerified, false);
  assert.equal(await readFile(join(input.codeDir, "index.html"), "utf8"), '<!doctype html><title>Page</title>');
  input.cases![0]!.assertions[0]!.expectedJson = "false";
  assert.equal((await executor.verify(input)).status, "failed");
});

test("无隔离的平台明确不执行，不以 cwd 或普通进程代替沙箱", async (t) => {
  const input = await fixture(t);
  const executor = new DevelopmentExecutor({ platform: "linux", spawnImpl: () => assert.fail("不得启动非隔离进程") });
  assert.equal((await executor.probe()).available, false);
  assert.equal((await executor.run({ ...input, input: "hello" })).status, "not_run");
  const report = await callFixture(executor.verify, executor, [{ ...input, cases: [{ id: "t1", input: "", assertions: [{ path: "ok", expectedJson: "true" }] }] }]);
  assert.equal(report.status, "not_run"); assert.equal(report.results![0]!.status, "not_run");
});

test("每次执行使用系统沙箱、精简环境、代码只读与独立临时工作目录", async (t) => {
  const input = await fixture(t), { executor, calls } = fakeSandbox();
  const run = await executor.run({ ...input, input: "x" });
  assert.equal(run.status, "passed"); assert.deepEqual(run.output, { ok: true, values: [42] });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.command, "/usr/bin/sandbox-exec"); assert.equal(call.args[0], "-p");
    assert.match(call.args[1]!, /\(deny default\)/); assert.match(call.args[1]!, /\(deny network\*\)/);
    assert.equal(objectFields(call.options).detached, true);
    assert.deepEqual(Object.keys(objectFields(objectFields(call.options).env)).sort(), ["HOME", "LANG", "LC_ALL", "OPENSSL_CONF", "PATH", "TMPDIR"]);
    assert.equal(objectFields(objectFields(call.options).env).HOME, objectFields(call.options).cwd);
    assert.notEqual(objectFields(call.options).cwd, input.codeDir);
  }
  assert.equal(calls[1]!.input, "x");
  assert.ok(calls[1]!.args.at(-1)!.endsWith(join("code", "main.mjs")));
  assert.deepEqual(objectFields(calls[1]!.options).stdio, ["pipe", "pipe", "pipe"]);
});

test("真实值断言、数组路径和完整 JSON 比较决定验收，不只检查字段名", async (t) => {
  const input = await fixture(t), { executor } = fakeSandbox();
  const cases = [
    { id: "ok", taskId: "task-1", acceptanceId: "a1", input: "1", assertions: [{ path: "ok", expectedJson: "true" }, { path: "values.0", expectedJson: "42" }] },
    { id: "wrong", input: "2", assertions: [{ path: "ok", expectedJson: "false" }] },
    { id: "root", input: "3", assertions: [{ path: "", expectedJson: '{"ok":true,"values":[42]}' }] },
    { id: "inherited", input: "4", assertions: [{ path: "toString", expectedJson: "null" }] },
  ];
  const result = await callFixture(executor.verify, executor, [{ ...input, cases }]);
  assert.equal(result.codeHash, input.snapshot.hash); assert.equal(result.status, "failed");
  assert.deepEqual(result.results.map((item) => item.status), ["passed", "failed", "passed", "failed"]);
  assert.equal(result.results![0]!.taskId, "task-1");
  assert.deepEqual(result.results![1]!.actual, { ok: true, values: [42] });
});

test("负例只有匹配规定错误值才通过，崩溃、非法输出和超时不能通过", async (t) => {
  const input = await fixture(t);
  const { executor, killed } = fakeSandbox([{ stdout: '{"error":"missing_input"}' }, { exitCode: 1, stderr: "crash" },
    { stdout: 'log\n{"error":"missing_input"}' }, { hang: true }]);
  const cases = Array.from({ length: 4 }, (_, i) => ({ id: `negative-${i}`, input: "", assertions: [{ path: "error", expectedJson: '"missing_input"' }] }));
  const report = await callFixture(executor.verify, executor, [{ ...input, cases }]);
  assert.deepEqual(report.results.map((item) => item.status), ["passed", "failed", "failed", "error"]);
  assert.equal(report.results![3]!.reason, "timeout"); assert.equal(report.status, "error");
  assert.ok(killed.some(({ pid, signal }) => pid < 0 && signal === "SIGKILL"));
});

test("取消和输出溢出终止整个进程组且限制收集内容", async (t) => {
  const input = await fixture(t);
  const first = fakeSandbox([{ hang: true }]); await first.executor.probe();
  const controller = new AbortController();
  const running = first.executor.run({ ...input, input: "", signal: controller.signal });
  setTimeout(() => controller.abort(), 5);
  const cancelled = await running; assert.equal(cancelled.status, "error"); assert.equal(cancelled.reason, "cancelled");
  assert.ok(first.killed.some(({ pid }) => pid < 0));
  const second = fakeSandbox([{ stdout: "x".repeat(200000) }]);
  const overflow = await second.executor.run({ ...input, input: "" });
  assert.equal(overflow.reason, "output_limit"); assert.ok(Buffer.byteLength(overflow.stdout) <= 128 * 1024);
});

test("用例缺失、无断言、版本变化及危险入口不能伪造成功", async (t) => {
  const input = await fixture(t), { executor, calls } = fakeSandbox();
  assert.equal((await executor.verify({ ...input, cases: [] })).status, "not_run");
  assert.equal((await callFixture(executor.verify, executor, [{ ...input, cases: [{ id: "bad", input: "", assertions: [] }] }])).status, "error");
  await writeFile(join(input.codeDir, "main.mjs"), "changed");
  assert.equal((await callFixture(executor.verify, executor, [{ ...input, cases: [{ id: "t1", input: "", assertions: [{ path: "ok", expectedJson: "true" }] }] }])).status, "error");
  assert.equal(calls.length, 0);
  assert.equal((await executor.run({ ...input, entrypoint: "../main.mjs", input: "" })).status, "error");
  assert.equal((await executor.run({ ...input, input: "", workspaceDir: input.codeDir })).status, "error");
});

test("运行层指定工作目录只授予该目录，代码版本保持只读", async (t) => {
  const input = await fixture(t), { executor, calls } = fakeSandbox();
  const workspaceDir = join(input.root, "user-workspace"); await mkdir(workspaceDir);
  assert.equal((await executor.run({ ...input, input: "", workspaceDir })).status, "passed");
  assert.equal(objectFields(calls.at(-1)!.options).cwd, await realpath(workspaceDir));
  assert.match(calls.at(-1)!.args[1]!, /allow file-read\* file-write\* \(subpath/);
});

test("运行目录接受 20 MiB 文件与超过代码总量、数量限制的用户数据", async (t) => {
  const input = await fixture(t), { executor, calls } = fakeSandbox();
  const workspaceDir = join(input.root, "runtime-data"); await mkdir(workspaceDir);
  for (const name of ["first.csv", "second.csv"]) {
    const handle = await open(join(workspaceDir, name), "w", 0o400);
    try { await handle.truncate(MAX_RUNTIME_FILE_BYTES); } finally { await handle.close(); }
  }
  await Promise.all(Array.from({ length: 201 }, (_, index) => writeFile(join(workspaceDir, `data-${index}.txt`), "data")));
  const result = await executor.run({ ...input, input: "", workspaceDir, workspaceReadOnly: true });
  assert.equal(result.status, "passed"); assert.equal(calls.length, 2);
  await assert.rejects(inspectDevelopmentCode(workspaceDir), /2 MB|200 个文件/);
  const handle = await open(join(workspaceDir, "oversized.csv"), "w");
  try { await handle.truncate(MAX_RUNTIME_FILE_BYTES + 1); } finally { await handle.close(); }
  const rejected = await executor.run({ ...input, input: "", workspaceDir });
  assert.equal(rejected.status, "error"); assert.equal(rejected.reason, "workspace_file_too_large"); assert.equal(calls.length, 2);
});

test("真实隔离流程在合法 3 MiB 上传材料进入工作目录后仍可运行", async (t) => {
  const executor = new DevelopmentExecutor();
  if (!await requireIsolation(t, executor)) return;
  const input = await fixture(t), storage = new AgentStorage({ dataDir: join(input.root, "data") });
  const materials = new MaterialStore({ storage }); t.after(() => materials.close());
  const workspaceDir = await storage.directory("large-material", "workspace", { create: true });
  const attachment = (await materials.upload("large-material", { name: "data.csv", source: Buffer.alloc(3 * 1024 * 1024, 32) })).attachment;
  assert.equal(attachment.size, 3 * 1024 * 1024);
  const result = await executor.run({ ...input, input: "", workspaceDir, workspaceReadOnly: true });
  assert.equal(result.status, "passed", JSON.stringify(result)); assert.equal(objectFields(result.output).ok, true);
});

test("隔离探测启动失败时绝不退回普通 node，也不公开进程错误细节", async (t) => {
  const input = await fixture(t); let spawned = 0;
  const executor = new DevelopmentExecutor({ platform: "darwin", spawnImpl: (command) => { spawned++; assert.equal(command, "/usr/bin/sandbox-exec"); throw new Error("private secret"); } });
  const probe = await executor.probe(); assert.equal(probe.available, false); assert.doesNotMatch(probe.reason, /private secret/);
  assert.equal((await executor.run({ ...input, input: "" })).status, "not_run"); assert.equal(spawned, 2);
});

test("本机实际隔离探测：仅通过系统边界后执行生成代码", async (t) => {
  const executor = new DevelopmentExecutor();
  if (!await requireIsolation(t, executor)) return;
  const input = await fixture(t);
  const result = await callFixture(executor.verify, executor, [{ ...input, cases: [{ id: "real", input: "hello", assertions: [{ path: "values.0", expectedJson: "42" }] }] }]);
  assert.equal(result.status, "passed", JSON.stringify(result));
});

if (process.platform === "win32") test("Windows 隔离 Node 的启动配置由独立运行目录提供，工作目录和脚本都不能改写", async t => {
  const executor = new DevelopmentExecutor();
  if (!await requireIsolation(t, executor)) return;
  const input = await fixture(t, `
    import { closeSync, openSync, readFileSync } from "node:fs";
    import { dirname, isAbsolute } from "node:path";
    const config = process.env.OPENSSL_CONF;
    const managed = Boolean(config && isAbsolute(config) && dirname(config) === dirname(process.execPath)
      && dirname(config) !== process.cwd());
    let denied = false;
    if (managed) {
      try { closeSync(openSync(config, "a")); }
      catch (error) { denied = error.code === "EACCES" || error.code === "EPERM" ||
        (error.code === "ERR_ACCESS_DENIED" && error.permission === "FileSystemWrite"); }
    }
    console.log(JSON.stringify({ managed, denied, local: readFileSync("openssl.cnf", "utf8") === "fixture" }));
  `);
  const workspaceDir = join(input.root, "workspace"); await mkdir(workspaceDir);
  await writeFile(join(workspaceDir, "openssl.cnf"), "fixture");
  const run = await executor.run({ ...input, workspaceDir, input: "" });
  assert.equal(run.status, "passed");
  assert.deepEqual(run.output, { managed: true, denied: true, local: true });
});

if (process.platform === "win32") test("Windows 隔离回收能等待短暂的文件占用，脚本只执行一次且不遗留恢复记录", async t => {
  const input = await fixture(t, `
    import { appendFileSync, existsSync } from "node:fs";
    appendFileSync("started", "once");
    while (!existsSync("locked")) await new Promise(resolve => setTimeout(resolve, 20));
    console.log(JSON.stringify({ ok: true }));
  `);
  const workspaceDir = join(input.root, "work"), temporaryDir = join(input.root, "temp");
  await mkdir(workspaceDir); await mkdir(temporaryDir);
  const executor = new DevelopmentExecutor({ temporaryDir, timeoutMs: 15_000 });
  if (!await requireIsolation(t, executor)) return;
  assert.ok(executor.nativeHelperPath);
  // File.OpenRead shares reads only. Acquire after setup and hold across process exit.
  const locker = promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $started = Join-Path $PWD 'work/started'
    $locked = Join-Path $PWD 'work/locked'
    $code = (Resolve-Path -LiteralPath 'code/main.mjs').Path
    [Console]::WriteLine('ready')
    while (-not [IO.File]::Exists($started)) { [Threading.Thread]::Sleep(20) }
    $file = [IO.File]::OpenRead($code)
    try { [IO.File]::WriteAllText($locked, ''); [Threading.Thread]::Sleep(650) }
    finally { $file.Dispose() }
  `], { cwd: input.root, timeout: 30_000, windowsHide: true });
  try {
    // Keep PowerShell startup outside the isolated script's 15-second deadline.
    await Promise.race([once(locker.child.stdout!, "data"), locker.then(() => { throw new Error("持锁进程提前退出"); })]);
    const [held, run] = await Promise.allSettled([locker, executor.run({ ...input, workspaceDir, input: "" })]);
    if (run.status === "rejected") throw run.reason;
    if (held.status === "rejected") throw held.reason;
    assert.equal(run.value.status, "passed", run.value.stderr.match(/^NEUMA_ISOLATION_FAIL line=\d+ win32=\d+$/m)?.[0] ?? run.value.reason);
    assert.deepEqual(run.value.output, { ok: true });
    assert.equal(await readFile(join(workspaceDir, "started"), "utf8"), "once");
    assert.deepEqual(await readdir(temporaryDir), []);
  } finally {
    assert.ok(await recoverWindowsIsolation({ helperPath: executor.nativeHelperPath, temporaryDir }));
  }
});

test("真实隔离运行只写指定用户目录，超时与取消终止正在运行的 Node", async (t) => {
  const executor = new DevelopmentExecutor();
  if (!await requireIsolation(t, executor)) return;
  const input = await fixture(t, "import fs from 'node:fs'; fs.writeFileSync('result.json', JSON.stringify({input:process.argv[2]})); console.log(JSON.stringify({saved:true}));");
  const workspaceDir = join(input.root, "runtime"); await mkdir(workspaceDir);
  const run = await executor.run({ ...input, workspaceDir, input: "hello" });
  assert.equal(run.status, "passed", JSON.stringify(run));
  assert.deepEqual(JSON.parse(String(await readFile(join(workspaceDir, "result.json"), "utf8"))), { input: "hello" });
  await writeFile(join(input.codeDir, "main.mjs"), "setInterval(()=>{},1000);");
  executor.timeoutMs = 80;
  const timeout = await executor.run({ ...input, input: "" });
  assert.equal(timeout.status, "error"); assert.equal(timeout.reason, "timeout");
  executor.timeoutMs = 1000;
  const controller = new AbortController();
  const pending = executor.run({ ...input, input: "", signal: controller.signal });
  setTimeout(() => controller.abort(), 80);
  const cancelled = await pending;
  assert.equal(cancelled.status, "error"); assert.equal(cancelled.reason, "cancelled");
});

test("运行工作目录存在隐藏凭据、符号链接或硬链接时停止授权", async (t) => {
  const input = await fixture(t), { executor, calls } = fakeSandbox();
  const workspaceDir = join(input.root, "runtime"); await mkdir(workspaceDir);
  const outside = join(input.root, "outside.txt"); await writeFile(outside, "private");
  for (const prepare of [() => writeFile(join(workspaceDir, ".env"), "private"),
    () => process.platform === "win32" ? symlink(input.codeDir, join(workspaceDir, "visible"), "junction")
      : symlink(outside, join(workspaceDir, "visible.txt")), () => link(outside, join(workspaceDir, "visible.txt"))]) {
    await prepare();
    const result = await executor.run({ ...input, input: "", workspaceDir, workspaceReadOnly: true });
    assert.equal(result.status, "error"); assert.equal(result.reason, "workspace_contains_unsafe_files");
    await rm(workspaceDir, { recursive: true }); await mkdir(workspaceDir);
  }
  assert.equal(calls.length, 1, "只有固定边界探测，不能执行生成代码");
});

test("真实只读工作目录能读取用户材料，但只有独立 scratch 可以写入", async (t) => {
  const executor = new DevelopmentExecutor();
  if (!await requireIsolation(t, executor)) return;
  const source = `import fs from 'node:fs'; import path from 'node:path';
let denied=false;
try { fs.writeFileSync('forbidden.txt','bad'); } catch(e) {
  denied=['EPERM','EACCES'].includes(e.code) ||
    (process.platform==='win32' && e.code==='ERR_ACCESS_DENIED' && e.permission==='FileSystemWrite');
}
fs.writeFileSync(path.join(process.env.TMPDIR,'scratch.txt'),'ok');
console.log(JSON.stringify({content:fs.readFileSync('input.txt','utf8'),denied}));`;
  const input = await fixture(t, source), workspaceDir = join(input.root, "readonly"); await mkdir(workspaceDir);
  await writeFile(join(workspaceDir, "input.txt"), "user material");
  const result = await executor.run({ ...input, input: "", workspaceDir, workspaceReadOnly: true });
  assert.equal(result.status, "passed", JSON.stringify(result));
  assert.deepEqual(result.output, { content: "user material", denied: true });
  await assert.rejects(readFile(join(workspaceDir, "forbidden.txt")), { code: "ENOENT" });
});

test("真实持久状态验收按用例顺序共享新目录，不同验收重新从初始状态开始", async (t) => {
  const executor = new DevelopmentExecutor();
  if (!await requireIsolation(t, executor)) return;
  const source = "import fs from 'node:fs'; let count=0; try{count=JSON.parse(fs.readFileSync('counter.json','utf8')).count}catch(error){if(error.code!=='ENOENT')throw error} count++;fs.writeFileSync('counter.json',JSON.stringify({count}));console.log(JSON.stringify({count}));";
  const input = await fixture(t, source);
  const cases = [1, 2].map((value) => ({ id: `increment_${value}`, input: "increment", assertions: [{ path: "count", expectedJson: String(value) }] }));
  const realRun = executor.run.bind(executor), directories: ((string))[] = [];
  executor.run = async (options) => { if (options.workspaceDir) directories.push(options.workspaceDir); return realRun(options); };
  for (let attempt = 0; attempt < 2; attempt++) {
    const report = await callFixture(executor.verify, executor, [{ ...input, cases, stateful: true }]);
    assert.equal(report.status, "passed", JSON.stringify(report)); assert.equal(report.stateful, true);
    assert.deepEqual(report.results.map((item) => objectFields(item.actual).count), [1, 2]);
    assert.deepEqual(report.results.map((item) => item.caseId), ["increment_1", "increment_2"]);
  }
  assert.equal(directories[0], directories[1]); assert.equal(directories[2], directories[3]);
  assert.notEqual(directories[0], directories[2]);
  for (const directory of new Set(directories)) await assert.rejects(callFixture(lstat, undefined, [directory]), { code: "ENOENT" });
  const isolated = await callFixture(executor.verify, executor, [{ ...input, cases }]);
  assert.equal(isolated.status, "failed"); assert.deepEqual(isolated.results.map((item) => objectFields(item.actual).count), [1, 1]);
});
