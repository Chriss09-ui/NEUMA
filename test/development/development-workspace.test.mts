import { toolText } from "../helpers/m7-test-boundaries.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fsPromises, { mkdtemp, rm, chmod, readdir, writeFile, readFile, mkdir, symlink, link, stat, realpath } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { DevelopmentWorkspace, DEVELOPMENT_LIMITS, inspectDevelopmentCode } from "../../src/development/development-workspace.mjs";
import type { PathLike } from "fs";
import type { NeumaTool } from "../../src/runtime/execution-port.mjs";

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "neuma-workspace-test-"));
  t.after(async () => {
    const unseal = async (path: string) => {
      await chmod(path, 0o700);
      for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await unseal(join(path, entry.name));
    };
    await unseal(root); await rm(root, { recursive: true, force: true });
  });
  return { root, workspace: new DevelopmentWorkspace({ dataDir: join(root, "data") }) };
}
const tool = (tools: NeumaTool[], name: string) => { const found = tools.find((item) => item.name === name); assert.ok(found); return found; };
const call = async (tools: NeumaTool[], name: string, args = {}, signal?: AbortSignal) => JSON.parse(String(toolText((await tool(tools, name).execute("test", args, signal)))));

test("研发文件工具只写任务精确授权文件，读取与元数据分离", async (t) => {
  const { workspace, root } = await fixture(t);
  const path = await workspace.create("agent_one", "run-1");
  await writeFile(join(root, "data", "development-records.json"), "private record");
  const tools = await workspace.tools("agent_one", "run-1", { allowedFiles: ["src/main.mjs"] });
  assert.deepEqual(tools.map((item) => item.name), ["list_code_files", "read_code_file", "write_code_file"]);
  await call(tools, "write_code_file", { path: "src/main.mjs", content: "export const result = 42;" });
  assert.equal(await readFile(join(path, "src/main.mjs"), "utf8"), "export const result = 42;");
  assert.deepEqual((await call(tools, "list_code_files")).files.map((file: { path: unknown; }) => file.path), ["src/main.mjs"]);
  assert.equal((await call(tools, "read_code_file", { path: "src/main.mjs", offset: 13, limit: 6 })).content, "result");
  await assert.rejects(call(tools, "write_code_file", { path: "src/other.mjs", content: "bad" }), /授权/);
  assert.equal((await workspace.tools("agent_one", "run-1", { readOnly: true })).some((item) => item.name === "write_code_file"), false);
  await assert.rejects(call(await workspace.tools("agent_one", "run-1"), "write_code_file", { path: "main.mjs", content: "bad" }), /授权/);
});

test("分组代码合并拒绝外部冲突，部分写入中断后可沿同一基底继续", async t => {
  const { workspace } = await fixture(t), tools = await workspace.tools("agent_one", "run-1", { allowedFiles: ["a.mjs", "b.mjs"] });
  await call(tools, "write_code_file", { path: "a.mjs", content: "old-a" });
  await call(tools, "write_code_file", { path: "b.mjs", content: "old-b" });
  const base = await workspace.snapshot("agent_one", "run-1");
  await call(tools, "write_code_file", { path: "a.mjs", content: "external-change" });
  await assert.rejects(workspace.applyRepair("agent_one", "run-1", base, { "a.mjs": "new-a", "b.mjs": "new-b" }, ["a.mjs", "b.mjs"]), /冲突/);
  assert.equal((await call(tools, "read_code_file", { path: "b.mjs" })).content, "old-b");
  await call(tools, "write_code_file", { path: "a.mjs", content: "new-a" });
  const result = await workspace.applyRepair("agent_one", "run-1", base, { "a.mjs": "new-a", "b.mjs": "new-b" }, ["a.mjs", "b.mjs"]);
  assert.notEqual(result.hash, base.hash);
  assert.equal((await call(tools, "read_code_file", { path: "a.mjs" })).content, "new-a");
  assert.equal((await call(tools, "read_code_file", { path: "b.mjs" })).content, "new-b");
});

test("有效最终树接近总量上限时先缩小文件，避免中途扩容造成永久重放失败", async t => {
  const { workspace } = await fixture(t), unit = 1024 * 1024;
  const files = Object.fromEntries([1, 2, 2, 2, 2, 1].map((size, index) => [`file${index}.mjs`, "x".repeat(size * unit)]));
  const tools = await workspace.tools("agent_one", "capacity", { allowedFiles: Object.keys(files) });
  for (const [path, content] of Object.entries(files)) await call(tools, "write_code_file", { path, content });
  const before = await workspace.snapshot("agent_one", "capacity");
  const candidate = { ...files, "file0.mjs": "y".repeat(2 * unit), "file1.mjs": "z".repeat(unit) };
  const after = await workspace.applyRepair("agent_one", "capacity", before, candidate, ["file0.mjs", "file1.mjs"]);
  assert.equal(after.files.reduce((sum, file) => sum + file.size, 0), DEVELOPMENT_LIMITS.totalBytes);
  assert.equal(await readFile(join(after.path, "file0.mjs"), "utf8"), candidate["file0.mjs"]);
  assert.equal(await readFile(join(after.path, "file1.mjs"), "utf8"), candidate["file1.mjs"]);
  assert.equal(await readFile(join(before.path, "file0.mjs"), "utf8"), files["file0.mjs"]);
});

test("路径穿越、隐藏凭据、元数据、符号链接及硬链接均拒绝", async (t) => {
  const { workspace, root } = await fixture(t);
  const code = await workspace.create("agent_one", "safe");
  for (const path of ["../other.mjs", "/tmp/main.mjs", "src/../main.mjs", "src\\main.mjs", ".env", "src/.env.local", "metadata/state.json", "secret.pem", "credentials.json", "auth.json", "token.json"])
    await assert.rejects(workspace.tools("agent_one", "safe", { allowedFiles: [path] }), /路径/);
  for (const id of ["../other", "/tmp/other", "", "a/b"]) await assert.rejects(workspace.create("agent_one", id));
  const outside = join(root, "outside.txt"); await writeFile(outside, "not code");
  const tools = await workspace.tools("agent_one", "safe", { allowedFiles: ["linked.txt", "nested/x.mjs"] });
  await symlink(outside, join(code, "linked.txt"));
  await assert.rejects(call(tools, "read_code_file", { path: "linked.txt" }), /链接/);
  await assert.rejects(call(tools, "write_code_file", { path: "linked.txt", content: "bad" }), /链接/);
  await rm(join(code, "linked.txt"));
  await symlink(root, join(code, "nested"));
  await assert.rejects(call(tools, "read_code_file", { path: "nested/outside.txt" }), /链接/);
  await rm(join(code, "nested"));
  await link(outside, join(code, "linked.txt"));
  await assert.rejects(call(tools, "read_code_file", { path: "linked.txt" }), /链接/);
  assert.equal(await readFile(outside, "utf8"), "not code");
});

test("Mac 快照改名时只有临时根目录可写，发布后根目录也只读", { skip: process.platform !== "darwin" }, async t => {
  const { workspace } = await fixture(t);
  const tools = await workspace.tools("agent_one", "snapshot", { allowedFiles: ["src/main.mjs"] });
  await call(tools, "write_code_file", { path: "src/main.mjs", content: "version one" });
  const rename = fsPromises.rename;
  let checked = false;
  const wrapped = t.mock.method(fsPromises, "rename", async (from: PathLike, to: PathLike) => {
    if (typeof from === "string" && basename(from).startsWith("pending-")) {
      assert.equal((await stat(from)).mode & 0o777, 0o700);
      assert.equal((await stat(join(from, "src"))).mode & 0o222, 0);
      assert.equal((await stat(join(from, "src/main.mjs"))).mode & 0o222, 0);
      checked = true;
    }
    await rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    const snapshot = await workspace.snapshot("agent_one", "snapshot");
    assert.ok(checked);
    assert.equal((await stat(snapshot.path)).mode & 0o222, 0);
    assert.deepEqual(await readdir(dirname(snapshot.path)), [snapshot.hash]);
  } finally { wrapped.mock.restore(); syncBuiltinESMExports(); }
});

test("Mac 只读封存失败时撤回新快照，已有快照仍可用", { skip: process.platform !== "darwin" }, async t => {
  const { workspace } = await fixture(t);
  const tools = await workspace.tools("agent_one", "snapshot", { allowedFiles: ["a.mjs"] });
  await call(tools, "write_code_file", { path: "a.mjs", content: "old" });
  const previous = await workspace.snapshot("agent_one", "snapshot");
  await call(tools, "write_code_file", { path: "a.mjs", content: "new" });
  const open = fsPromises.open, failure = new Error("封存失败");
  const wrapped = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (typeof args[0] === "string" && basename(args[0]).startsWith("pending-"))
      t.mock.method(handle, "chmod", async () => { throw failure; });
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(workspace.snapshot("agent_one", "snapshot"), error => error === failure);
  } finally { wrapped.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(await readdir(dirname(previous.path)), [previous.hash]);
  assert.equal((await stat(previous.path)).mode & 0o222, 0);
  await workspace.validateSnapshot(previous);
  assert.notEqual((await workspace.snapshot("agent_one", "snapshot")).hash, previous.hash);
});

test("Mac 中断后只对内容仍匹配的快照补做只读封存", { skip: process.platform !== "darwin" }, async t => {
  const { workspace } = await fixture(t);
  const snapshot = await workspace.snapshot("agent_one", "snapshot");
  await chmod(snapshot.path, 0o700);
  assert.deepEqual(await workspace.snapshot("agent_one", "snapshot"), snapshot);
  assert.equal((await stat(snapshot.path)).mode & 0o222, 0);
  await chmod(snapshot.path, 0o700);
  await writeFile(join(snapshot.path, "unexpected.txt"), "unexpected");
  await assert.rejects(workspace.snapshot("agent_one", "snapshot"), /校验失败/);
  assert.equal((await stat(snapshot.path)).mode & 0o777, 0o700);
});

test("快照绑定实际内容、去重且工作区后续写入不修改旧快照", async (t) => {
  const { workspace } = await fixture(t);
  const tools = await workspace.tools("agent_one", "snapshot", { allowedFiles: ["src/main.mjs"] });
  await call(tools, "write_code_file", { path: "src/main.mjs", content: "version one" });
  const first = await workspace.snapshot("agent_one", "snapshot"), duplicate = await workspace.snapshot("agent_one", "snapshot");
  assert.deepEqual(first, duplicate);
  assert.equal(first.hash.length, 64); assert.equal(first.files![0]!.size, 11);
  assert.equal((await stat(join(first.path, "src/main.mjs"))).mode & 0o222, 0);
  const readOnly = await workspace.snapshotTools(first);
  assert.equal(readOnly.some((item) => item.name === "write_code_file"), false);
  await call(tools, "write_code_file", { path: "src/main.mjs", content: "version two" });
  assert.equal((await call(readOnly, "read_code_file", { path: "src/main.mjs" })).content, "version one");
  assert.notEqual((await workspace.snapshot("agent_one", "snapshot")).hash, first.hash);
  await chmod(join(first.path, "src/main.mjs"), 0o600); await writeFile(join(first.path, "src/main.mjs"), "tampered");
  await assert.rejects(call(readOnly, "list_code_files"), /改变/);
  await assert.rejects(workspace.snapshotTools({ ...first, path: first.path + "/../other" }), /不属于/);
});

test("相同研发批次和代码摘要分别归属各 Agent，评审不能跨目录读取", async (t) => {
  const { workspace, root } = await fixture(t);
  const firstTools = await workspace.tools("agent_one", "shared-run", { allowedFiles: ["main.mjs"] });
  const secondTools = await workspace.tools("agent_two", "shared-run", { allowedFiles: ["main.mjs"] });
  await call(firstTools, "write_code_file", { path: "main.mjs", content: "same source" });
  await call(secondTools, "write_code_file", { path: "main.mjs", content: "same source" });
  const first = await workspace.snapshot("agent_one", "shared-run");
  const second = await workspace.snapshot("agent_two", "shared-run");
  const dataRoot = await realpath(join(root, "data"));
  assert.equal(await workspace.create("agent_one", "shared-run"), join(dataRoot, "agents", "agent_one", "development", "workspaces", "shared-run", "code"));
  assert.equal(first.path, join(dataRoot, "agents", "agent_one", "development", "snapshots", first.hash));
  assert.equal(first.hash, second.hash); assert.notEqual(first.path, second.path);
  assert.equal((await stat(join(first.path, "main.mjs"))).nlink, 1);
  await assert.rejects(workspace.validateSnapshot(first, "agent_two"), /当前 Agent/);
  await assert.rejects(workspace.snapshotTools({ ...first, agentId: "agent_two" }, "agent_two"), /不属于/);
  await assert.rejects(workspace.create("../agent", "valid-run"));
  await assert.rejects(workspace.tools("agent_one", "../run"));
});

test("取消主会话或 运行时工具调用后均不能写文件", async (t) => {
  const { workspace } = await fixture(t);
  const controller = new AbortController(), toolController = new AbortController();
  const tools = await workspace.tools("agent_one", "cancel", { allowedFiles: ["main.mjs"], signal: controller.signal });
  toolController.abort();
  await assert.rejects(call(tools, "write_code_file", { path: "main.mjs", content: "bad" }, toolController.signal), { name: "AbortError" });
  controller.abort();
  await assert.rejects(call(tools, "write_code_file", { path: "main.mjs", content: "bad" }), { name: "AbortError" });
  assert.deepEqual((await inspectDevelopmentCode(await workspace.create("agent_one", "cancel"))).files, []);
});

test("文件与总量限制按字节计数，并发写入仍串行核实预算", async (t) => {
  const { workspace } = await fixture(t);
  const paths = Array.from({ length: 6 }, (_, index) => `f${index}.txt`);
  const tools = await workspace.tools("agent_one", "limits", { allowedFiles: paths });
  await assert.rejects(call(tools, "write_code_file", { path: paths[0], content: "中".repeat(DEVELOPMENT_LIMITS.fileBytes / 2) }), /2 MB/);
  const results = await Promise.allSettled(paths.map((path) => call(tools, "write_code_file", { path, content: "x".repeat(DEVELOPMENT_LIMITS.fileBytes) })));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 5);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  assert.equal((await call(tools, "list_code_files")).files.length, 5);
});

test("文件数量上限与非法已有文件同样受检查", async (t) => {
  const { workspace } = await fixture(t);
  const code = await workspace.create("agent_one", "count");
  await Promise.all(Array.from({ length: 200 }, (_, index) => writeFile(join(code, `${index}.mjs`), "")));
  const tools = await workspace.tools("agent_one", "count", { allowedFiles: ["new.mjs", "0.mjs"] });
  await assert.rejects(call(tools, "write_code_file", { path: "new.mjs", content: "x" }), /200/);
  await call(tools, "write_code_file", { path: "0.mjs", content: "existing" });
  await mkdir(join(code, "metadata"));
  await assert.rejects(workspace.snapshot("agent_one", "count"), /路径/);
});
