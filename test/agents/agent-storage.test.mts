import { fixtureText } from "../helpers/m7-test-boundaries.mjs";
import type { FileHandle } from "node:fs/promises";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { chmod, link, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStorage } from "../../src/agents/agent-storage.mjs";
import { AgentLibrary } from "../../src/agents/agent-library.mjs";
import { DevelopmentStore } from "../../src/development/development-store.mjs";
import { DevelopmentWorkspace, inspectDevelopmentCode } from "../../src/development/development-workspace.mjs";
import { InputError } from "../../src/requirements/core.mjs";
import type { PathLike } from "fs";

async function fixture(t: test.TestContext) {
  const dataDir = await realpath(await mkdtemp(join(tmpdir(), "neuma-agent-storage-")));
  t.after(async () => {
    const writable = async (path: string) => {
      await chmod(path, 0o700);
      for (const item of await readdir(path, { withFileTypes: true }))
        if (item.isDirectory() && !item.isSymbolicLink()) await writable(join(path, item.name));
    };
    await writable(dataDir); await rm(dataDir, { recursive: true, force: true });
  });
  return dataDir;
}

const date = "2026-10-04T00:00:00.000Z";
const definition = (id = "alpha", overrides = {}) => ({ id, name: "助手", draft: { goal: { value: "旧需求", source: "user" } },
  instructions: "根据材料处理任务", revision: 1, fingerprint: "unchanged", memory: "记忆", createdAt: date, updatedAt: date, ...overrides });
const record = (id = "dev_alpha", overrides = {}) => ({ id, agentId: "alpha", status: "completed", revision: 1,
  createdAt: date, updatedAt: date, budget: { remaining: 3 }, ...overrides });

test("旧布局展示资料沿用现行Unicode字符边界，超限迁移仍保留原文件", async (t) => {
  const profile = { name: "𠮷".repeat(120), description: "𠮷".repeat(240), icon: "😀".repeat(16) };
  const dataDir = await fixture(t), source = join(dataDir, "agents.json");
  const raw = JSON.stringify({ version: 1, agents: [definition("alpha", { profile })] });
  await writeFile(source, raw);
  const storage = new AgentStorage({ dataDir }); await storage.ready;
  assert.deepEqual(objectFields((await storage.readJson("alpha", "definition.json"))!.agent!).profile, profile);
  assert.equal(await readFile(source, "utf8"), raw);
  for (const key of Object.keys(profile)) {
    const rejectedDir = await fixture(t), path = join(rejectedDir, "agents.json");
    const invalid = JSON.stringify({ version: 1, agents: [definition("alpha", { profile: { ...profile, [key]: objectFields(profile)[key] + "字" } })] });
    await writeFile(path, invalid);
    await assert.rejects(new AgentStorage({ dataDir: rejectedDir }).ready, InputError);
    assert.equal(await readFile(path, "utf8"), invalid);
    await assert.rejects(readFile(join(rejectedDir, "agents-layout.json")), { code: "ENOENT" });
  }
});

test("legacy definitions, architecture, code, snapshots and files migrate together without changing sources", async (t) => {
  const dataDir = await fixture(t), definitions = { version: 1, agents: [definition(), definition("beta")] };
  const raw = JSON.stringify(definitions);
  await writeFile(join(dataDir, "agents.json"), raw);
  await writeFile(join(dataDir, "architectures.json"), JSON.stringify({ version: 1, records: [
    { agentId: "alpha", name: "助手", draft: definitions.agents![0]!.draft, version: 1, status: "passed", createdAt: date },
  ] }));
  await mkdir(join(dataDir, "agent-workspaces/alpha"), { recursive: true });
  await writeFile(join(dataDir, "agent-workspaces/alpha/result.md"), "已生成产物");
  const source = join(dataDir, "development-snapshots/code");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "index.mjs"), "console.log(JSON.stringify({value:process.argv[2]}));\n");
  const code = await inspectDevelopmentCode(source), path = join(dataDir, "development-snapshots", code.hash);
  await rename(source, path); await chmod(join(path, "index.mjs"), 0o444); await chmod(path, 0o555);
  const snapshot = { path, hash: code.hash, files: code.files };
  await mkdir(join(dataDir, "development"));
  for (const id of ["alpha", "beta"]) {
    const run = record(`dev_${id}`, { agentId: id, snapshot, verifiedSnapshot: snapshot, package: { snapshot }, deliveries: [{ package: { snapshot } }] });
    await writeFile(join(dataDir, "development", run.id + ".json"), JSON.stringify(run));
    await mkdir(join(dataDir, "development-workspaces", run.id, "code"), { recursive: true });
    await writeFile(join(dataDir, "development-workspaces", run.id, "code", "index.mjs"), "working code");
  }
  const storage = new AgentStorage({ dataDir }), store = new DevelopmentStore({ dataDir });
  await Promise.all([storage.ready, store.ready]);
  assert.deepEqual(await storage.agentIds(), ["alpha", "beta"]);
  assert.deepEqual((await storage.readJson("alpha", "definition.json"))!.agent!, definitions.agents[0]);
  assert.equal(await readFile(join(dataDir, "agents.json"), "utf8"), raw);
  assert.equal(await readFile(join(await storage.directory("alpha", "workspace"), "result.md"), "utf8"), "已生成产物");
  const workspace = new DevelopmentWorkspace({ dataDir });
  const migrated = await store.getRun("dev_alpha");
  for (const value of [migrated!.snapshot!, migrated!.verifiedSnapshot!, objectFields(migrated!.package!).snapshot, objectFields(objectFields(objectFields(migrated!.deliveries!)[0]).package).snapshot]) {
    assert.equal(objectFields(value).agentId, "alpha");
    assert.equal(objectFields(value).path, join(dataDir, "agents/alpha/development/snapshots", code.hash));
    assert.equal((await workspace.validateSnapshot(value, "alpha")).hash, code.hash);
  }
  const other = await store.getRun("dev_beta");
  assert.notEqual(objectFields(other!.snapshot!).path, objectFields(migrated!.snapshot!).path);
  await assert.rejects(workspace.validateSnapshot(other!.snapshot!, "alpha"), InputError);
  const executed = await promisify(execFile)(process.execPath, [join(fixtureText(objectFields(migrated!.snapshot!).path), "index.mjs"), "迁移后的输入"]);
  assert.deepEqual(JSON.parse(String(executed.stdout)), { value: "迁移后的输入" });
  assert.equal(objectFields(migrated!.budget!).remaining, 3);
});

test("completed migration and partial publication retry preserve newer Agent data", async (t) => {
  const dataDir = await fixture(t);
  await writeFile(join(dataDir, "agents.json"), JSON.stringify({ version: 1, agents: [definition()] }));
  const first = new AgentStorage({ dataDir }); await first.ready;
  await first.writeJson("alpha", "definition.json", { version: 1, agent: definition("alpha", { memory: "新版记忆" }) });
  await rm(join(dataDir, "agents-layout.json"));
  const resumed = new AgentStorage({ dataDir }); await resumed.ready;
  assert.equal(objectFields((await resumed.readJson("alpha", "definition.json"))!.agent!).memory, "新版记忆");
  await resumed.removeFile("alpha", "definition.json");
  const restarted = new AgentStorage({ dataDir }); await restarted.ready;
  assert.equal(await restarted.readJson("alpha", "definition.json"), null);
});

test("migration preserves business JSON that resembles snapshot references", async (t) => {
  const dataDir = await fixture(t);
  const business = { path: "manifest.json", hash: "business-hash", files: ["a.txt"] };
  const run = record("dev_alpha", {
    reports: [{ status: "passed", results: [{ caseId: "manifest", status: "passed", actual: business, output: business }] }],
    feedback: { report: { results: [{ actual: business }] } },
    architecture: { draft: { goal: { value: "生成文件清单" }, example: business } },
  });
  await mkdir(join(dataDir, "development"));
  await writeFile(join(dataDir, "development", run.id + ".json"), JSON.stringify(run));
  const storage = new AgentStorage({ dataDir }); await storage.ready;
  assert.deepEqual(await storage.readJson("alpha", "development/records/dev_alpha.json"), run);
});

test("invalid legacy metadata fails before publication and can be corrected and retried", async (t) => {
  for (const invalid of [{ memory: 42 }, { profile: { name: "", description: "", icon: "" } },
    { draft: { goal: { value: "x" }, excess: "x".repeat(2 * 1024 * 1024) } }]) {
    const dataDir = await fixture(t), path = join(dataDir, "agents.json");
    await writeFile(path, JSON.stringify({ version: 1, agents: [definition("alpha", invalid)] }));
    await assert.rejects(new AgentStorage({ dataDir }).ready, InputError);
    await assert.rejects(readFile(join(dataDir, "agents-layout.json")), { code: "ENOENT" });
    await writeFile(path, JSON.stringify({ version: 1, agents: [definition()] }));
    const corrected = new AgentStorage({ dataDir }); await corrected.ready;
    assert.equal(objectFields((await corrected.readJson("alpha", "definition.json"))!.agent!).memory, "记忆");
  }
  for (const invalid of [{ status: "" }, { version: -1 }, { createdAt: 123 }]) {
    const dataDir = await fixture(t); await mkdir(join(dataDir, "development"));
    const path = join(dataDir, "development/dev_alpha.json");
    await writeFile(path, JSON.stringify(record("dev_alpha", invalid)));
    await assert.rejects(new AgentStorage({ dataDir }).ready, InputError);
    await assert.rejects(readFile(join(dataDir, "agents-layout.json")), { code: "ENOENT" });
  }
});

test("linked legacy files abort all publication and retain the sources", async (t) => {
  for (const kind of ["symbolic", "hard"]) {
    const dataDir = await fixture(t);
    await writeFile(join(dataDir, "agents.json"), JSON.stringify({ version: 1, agents: [definition(), definition("beta")] }));
    await mkdir(join(dataDir, "agent-workspaces/beta"), { recursive: true });
    const original = join(dataDir, "original.md"); await writeFile(original, "保留文件");
    const target = join(dataDir, "agent-workspaces/beta/linked.md");
    if (kind === "symbolic") await symlink(original, target); else await link(original, target);
    await assert.rejects(new AgentStorage({ dataDir }).ready, InputError);
    assert.deepEqual(await readdir(join(dataDir, "agents")), []);
    assert.equal(await readFile(original, "utf8"), "保留文件");
    assert.equal((await readdir(dataDir)).some((name) => name.startsWith(".agents-migration-")), false);
    await assert.rejects(readFile(join(dataDir, "agents-layout.json")), { code: "ENOENT" });
  }
});

test("Agent paths and metadata reject traversal, directory links and linked files", async (t) => {
  const dataDir = await fixture(t), storage = new AgentStorage({ dataDir }); await storage.ready;
  await storage.writeJson("alpha", "definition.json", { version: 1, agent: definition() });
  for (const id of ["../outside", ".", "", "beta/other"]) await assert.rejects(storage.directory(id), InputError);
  await assert.rejects(storage.writeJson("alpha", "../outside.json", {}), InputError);
  const outside = join(dataDir, "outside.json"); await writeFile(outside, "{}");
  const file = join(dataDir, "agents/alpha/linked.json");
  await link(outside, file);
  await assert.rejects(storage.readJson("alpha", "linked.json"), InputError);
  await assert.rejects(storage.writeJson("alpha", "linked.json", {}), InputError);
  await symlink(join(dataDir, "agents/alpha"), join(dataDir, "agents/beta"));
  await assert.rejects(storage.directory("beta"), InputError);
  await assert.rejects(storage.agentIds(), InputError);
});

test("原子替换已打开的 JSON 时重新读取最新文件，连续替换的重读严格有界", async (t) => {
  for (const replacements of [1, 2, 3]) {
    const dataDir = await fixture(t), storage = new AgentStorage({ dataDir }); await storage.ready;
    await storage.writeJson("alpha", "application/tasks.json", { version: 0 });
    const path = await storage.path("alpha", "application/tasks.json"), next: ((string))[] = [];
    for (let index = 0; index < replacements; index++) {
      const replacement = join(dataDir, `replacement-${index}.json`);
      await writeFile(replacement, JSON.stringify({ version: index + 1 })); next.push(replacement);
    }
    const probe = await open(path, "r"), prototype = Object.getPrototypeOf(probe), originalStat = prototype.stat;
    await probe.close();
    let inode = (await stat(path)).ino, swaps = 0;
    const wrapped = t.mock.method(prototype, "stat", async function (this: FileHandle, ...args: Parameters<FileHandle["stat"]>) {
      const info = await originalStat.apply(this, args);
      if (info.ino === inode && swaps < replacements) {
        await rename(next[swaps++]!, path); inode = (await stat(path)).ino;
        return originalStat.apply(this, args);
      }
      return info;
    });
    try {
      if (replacements < 3) assert.deepEqual(await storage.readJson("alpha", "application/tasks.json"), { version: replacements });
      else await assert.rejects(storage.readJson("alpha", "application/tasks.json"), /连续更新/);
      assert.equal(swaps, replacements);
    } finally { wrapped.mock.restore(); }
    assert.deepEqual(JSON.parse(String(await readFile(path, "utf8"))), { version: replacements });
  }
});

test("已打开文件被链接替换时仍拒绝，不把链接或超大新文件当正常并发更新", async (t) => {
  for (const kind of ["symbolic", "hard", "oversized"]) {
    const dataDir = await fixture(t), storage = new AgentStorage({ dataDir }); await storage.ready;
    await storage.writeJson("alpha", "application/tasks.json", { version: 0 });
    const path = await storage.path("alpha", "application/tasks.json"), original = join(dataDir, "original.json"), replacement = join(dataDir, "replacement.json");
    await writeFile(original, JSON.stringify({ content: "x".repeat(100) }));
    if (kind === "symbolic") await symlink(original, replacement);
    else if (kind === "hard") await link(original, replacement);
    else await writeFile(replacement, await readFile(original));
    const probe = await open(path, "r"), prototype = Object.getPrototypeOf(probe), originalStat = prototype.stat;
    const inode = (await probe.stat()).ino; await probe.close(); let swaps = 0;
    const wrapped = t.mock.method(prototype, "stat", async function (this: FileHandle, ...args: Parameters<FileHandle["stat"]>) {
      const info = await originalStat.apply(this, args);
      if (info.ino === inode && swaps++ === 0) { await rename(replacement, path); return originalStat.apply(this, args); }
      return info;
    });
    try {
      await assert.rejects(storage.readJson("alpha", "application/tasks.json", { maxBytes: 50 }), kind === "oversized" ? /超过大小限制/ : /不允许链接/);
    } finally { wrapped.mock.restore(); }
  }
});

test("路径检查撞上原子替换时只重读真实新文件，连续更新和不安全替换仍被拒绝", async (t) => {
  for (const kind of ["once", "twice", "continuous", "symbolic", "hard", "oversized"]) {
    const dataDir = await fixture(t), storage = new AgentStorage({ dataDir }); await storage.ready;
    await storage.writeJson("alpha", "application/tasks.json", { version: 0 });
    const path = await storage.path("alpha", "application/tasks.json"), next: ((string))[] = [];
    const replacements = kind === "continuous" ? 3 : kind === "twice" ? 2 : 1;
    const original = join(dataDir, "original.json"); await writeFile(original, JSON.stringify({ content: "x".repeat(100) }));
    for (let index = 0; index < replacements; index++) {
      const replacement = join(dataDir, `replacement-${index}.json`);
      if (kind === "symbolic") await symlink(original, replacement);
      else if (kind === "hard") await link(original, replacement);
      else await writeFile(replacement, JSON.stringify(kind === "oversized" ? { content: "x".repeat(100) } : { version: index + 1 }));
      next.push(replacement);
    }
    const originalLstat = fsPromises.lstat; let swaps = 0, replacementCheck = false;
    const wrapped = t.mock.method(fsPromises, "lstat", async (...args: Parameters<typeof originalLstat>) => {
      const info = await originalLstat(...args);
      if (args[0] !== path || swaps >= replacements) return info;
      if (replacementCheck) { replacementCheck = false; return info; }
      const handle = await open(path, "r");
      try {
        await rename(next[swaps++]!, path); replacementCheck = true;
        // APFS can complete a path stat against the inode unlinked by rename.
        const unlinked = await handle.stat(); assert.equal(unlinked.nlink, 0); return unlinked;
      } finally { await handle.close(); }
    });
    syncBuiltinESMExports();
    try {
      if (["once", "twice"].includes(kind))
        assert.deepEqual(await storage.readJson("alpha", "application/tasks.json", { maxBytes: 50 }), { version: replacements });
      else await assert.rejects(storage.readJson("alpha", "application/tasks.json", { maxBytes: 50 }),
        kind === "continuous" ? /连续更新/ : kind === "oversized" ? /超过大小限制/ : /不允许链接/);
      assert.equal(swaps, replacements);
    } finally { wrapped.mock.restore(); syncBuiltinESMExports(); }
  }
});

test("Windows Agent JSON 仅在短暂占用时重试原子替换，取消或目标变化时保留已有内容", async t => {
  const storage = new AgentStorage({ dataDir: await fixture(t) }), file = "application/tasks.json";
  const original = fsPromises.rename;
  for (const kind of ["transient", "persistent", "cancel", "newer", "pending", "other", "posix"]) {
    await storage.writeJson("alpha", file, { version: 1 });
    const platform = t.mock.property(process, "platform", kind === "posix" ? "darwin" : "win32");
    const controller = new AbortController(), sources = new Set<string>();
    const error = Object.assign(new Error(kind), { code: kind === "other" ? "ENOSPC" : "EPERM", syscall: "rename" });
    let attempts = 0;
    const wrapped = t.mock.method(fsPromises, "rename", async (...args: Parameters<typeof original>) => {
      sources.add(String(args[0]));
      if (++attempts > 1 && kind !== "persistent") return original(...args);
      if (kind === "cancel") controller.abort();
      if (kind === "newer" || kind === "pending") {
        const changed = String(args[kind === "pending" ? 0 : 1]);
        await writeFile(changed + ".other", JSON.stringify({ version: 3 }));
        await original(changed + ".other", changed);
      }
      throw error;
    });
    syncBuiltinESMExports();
    try {
      const write = storage.writeJson("alpha", file, { version: 2 }, { signal: controller.signal });
      if (kind === "transient") await write;
      else if (kind === "cancel") await assert.rejects(write, { name: "AbortError" });
      else await assert.rejects(write, e => e === error);
    } finally { wrapped.mock.restore(); syncBuiltinESMExports(); platform.mock.restore(); }
    if (kind === "persistent") assert.ok(attempts > 1 && attempts <= 8);
    else assert.equal(attempts, kind === "transient" ? 2 : 1);
    assert.equal(sources.size, 1);
    assert.deepEqual(await storage.readJson("alpha", file), { version: kind === "newer" ? 3 : kind === "transient" ? 2 : 1 });
    assert.deepEqual(await readdir(await storage.directory("alpha", "application")), ["tasks.json"]);
  }
});

if (process.platform === "win32") test("Windows Agent JSON 等待读取句柄释放后提交同一次进度", async t => {
  const storage = new AgentStorage({ dataDir: await fixture(t) }), file = "application/tasks.json";
  await storage.writeJson("alpha", file, { progress: 0 });
  const cwd = await storage.directory("alpha", "application");
  const held = promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    $file = [IO.File]::OpenRead((Resolve-Path -LiteralPath 'tasks.json').Path)
    try { [Console]::WriteLine('locked'); [void][Console]::ReadLine() }
    finally { $file.Dispose() }
  `], { cwd, timeout: 15_000, windowsHide: true });
  const original = fsPromises.rename;
  let locked = false;
  const wrapped = t.mock.method(fsPromises, "rename", async (...args: Parameters<typeof original>) => {
    try { await original(...args); }
    catch (error) {
      locked = true;
      held.child.stdin?.end("\n");
      await held;
      throw error;
    }
  });
  syncBuiltinESMExports();
  try {
    await Promise.race([once(held.child.stdout!, "data"), held.then(() => { throw new Error("读取锁提前释放"); })]);
    await storage.writeJson("alpha", file, { progress: 1 });
    assert.ok(locked);
    assert.deepEqual(await storage.readJson("alpha", file), { progress: 1 });
  } finally {
    wrapped.mock.restore(); syncBuiltinESMExports();
    held.child.stdin?.end();
    await held;
  }
});

test("conversation enumeration rejects non-files, linked records and unsafe names", async (t) => {
  const dataDir = await fixture(t), storage = new AgentStorage({ dataDir }); await storage.ready;
  assert.deepEqual(await storage.jsonFiles("alpha", "conversations/records"), []);
  await storage.writeJson("alpha", "conversations/records/chat-one.json", {});
  await assert.rejects(storage.readJson("alpha", "conversations/records/chat-one.json", { maxBytes: 1 }), /超过大小限制/);
  const root = await storage.directory("alpha", "conversations/records");
  await writeFile(join(root, ".pending-unfinished.json"), "{ partial");
  assert.deepEqual(await storage.jsonFiles("alpha", "conversations/records"), ["chat-one.json"]);
  await symlink(join(root, "chat-one.json"), join(root, "linked.json"));
  await assert.rejects(storage.jsonFiles("alpha", "conversations/records"), InputError);
  await rm(join(root, "linked.json"));
  await mkdir(join(root, "directory.json"));
  await assert.rejects(storage.jsonFiles("alpha", "conversations/records"), InputError);
  await rm(join(root, "directory.json"), { recursive: true });
  await writeFile(join(root, "unsafe name.json"), "{}");
  await assert.rejects(storage.jsonFiles("alpha", "conversations/records"), InputError);
});

test("deletion retains files and cannot be undone by legacy metadata on restart", async (t) => {
  const dataDir = await fixture(t);
  await writeFile(join(dataDir, "agents.json"), JSON.stringify({ version: 1, agents: [definition()] }));
  const storage = new AgentStorage({ dataDir }), library = new AgentLibrary({ dataDir, storage }); await storage.ready;
  const workspace = await storage.directory("alpha", "workspace", { create: true });
  await writeFile(join(workspace, "result.md"), "保留产物");
  await library.remove("alpha"); await storage.removeFile("alpha", "definition.json");
  const restored = new AgentLibrary({ dataDir });
  assert.deepEqual(await restored.list(), { requirements: [] });
  assert.deepEqual(await restored.saveRequirement("alpha", { ...definition(), importOnly: true }), { requirement: null, deleted: true });
  assert.equal(await readFile(join(workspace, "result.md"), "utf8"), "保留产物");
});
