import { objectFields } from "../../src/runtime/type-boundary.mjs";
import { fixtureTools, fixtureText } from "../helpers/m7-test-boundaries.mjs";
import type { RegisteredTool } from "../../src/runtime/execution-port.mjs";
import { toolText } from "../helpers/m7-test-boundaries.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevelopmentFileTools, restrictedNativeFileTools } from "../../src/development/development-file-tools.mjs";
import { DevelopmentWorkspace, inspectDevelopmentCode } from "../../src/development/development-workspace.mjs";

const call = (tools: RegisteredTool[], name: string, args: { path: string; content?: string; edits?: { oldText: string; newText: string; }[]; offset?: number; limit?: number; }, signal?: AbortSignal) => fixtureTools(tools)[name]!.execute("test", args, signal);
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "neuma-native-file-tools-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const workspace = new DevelopmentWorkspace({ dataDir: join(root, "data") });
  return { root, workspace, code: await workspace.create("agent_one", "run_one") };
}

test("多处编辑复用宿主授权和原子写入，保留精确分页", async (t) => {
  const { workspace, code } = await fixture(t);
  const tools = await createDevelopmentFileTools(workspace, "agent_one", "run_one", { allowedFiles: ["main.mjs"] });
  assert.deepEqual(tools.map((tool) => tool.name), ["read", "write", "edit", "list_code_files", "read_code_file"]);
  const content = "export const a = 1;\r\nexport const b = 2;\r\n";
  const written = await call(tools, "write", { path: "main.mjs", content });
  assert.equal(JSON.stringify(written).includes(code), false);
  const edited = await call(tools, "edit", { path: "main.mjs", edits: [
    { oldText: "a = 1", newText: "a = 3" }, { oldText: "b = 2", newText: "b = 4" },
  ] });
  assert.match(fixtureText(objectFields(edited.details).patch), /a = 3/);
  assert.equal(JSON.stringify(edited).includes(code), false);
  assert.equal(await readFile(join(code, "main.mjs"), "utf8"), content.replace("a = 1", "a = 3").replace("b = 2", "b = 4"));
  await assert.rejects(call(tools, "write", { path: "other.mjs", content: "bad" }), /授权/);
  await assert.rejects(call(tools, "write", { path: "../index.json", content: "bad" }), /路径/);
  await assert.rejects(call(tools, "read", { path: join(code, "main.mjs") }), /路径/);
  const large = "x".repeat(120000);
  await call(tools, "write", { path: "main.mjs", content: large });
  const fallback = JSON.parse(String(toolText((await call(tools, "read_code_file", { path: "main.mjs", offset: 95000, limit: 25000 })))));
  assert.equal(fallback.content, large.slice(95000)); assert.equal(fallback.nextOffset, null);
  assert.deepEqual((await createDevelopmentFileTools(workspace, "agent_one", "run_one", { readOnly: true })).map((tool) => tool.name),
    ["read", "list_code_files", "read_code_file"]);
});

test("按行读取同时遵守行数和 UTF-8 字节上限，超长首行只能改用宿主分页", async t => {
  const { workspace } = await fixture(t);
  const path = "main.mjs", tools = await createDevelopmentFileTools(workspace, "agent_one", "run_one", { allowedFiles: [path] });
  const large = "字".repeat(18000);
  await call(tools, "write", { path, content: "a\n".repeat(2000) + "last\n" + large });
  const first = await call(tools, "read", { path });
  assert.match(toolText(first), /offset=2001/);
  assert.equal(objectFields(objectFields(first.details).truncation).truncatedBy, "lines");
  const second = await call(tools, "read", { path, offset: 2001 });
  assert.match(toolText(second), /^last\n\n.*offset=2002/);
  assert.equal(objectFields(objectFields(second.details).truncation).outputBytes, 4);
  assert.match(toolText(await call(tools, "read", { path, offset: 2000, limit: 1 })), /^a\n\n.*offset=2001/);
  const oversized = await call(tools, "read", { path, offset: 2002 });
  assert.equal(objectFields(objectFields(oversized.details).truncation).firstLineExceedsLimit, true);
  assert.match(toolText(oversized), /read_code_file/);
  assert.doesNotMatch(toolText(oversized), /bash|字/);
  await assert.rejects(call(tools, "read", { path, offset: 2003 }), /Offset/);
});

test("编辑按原文定位，保留换行及未改行，不会部分提交无效批次", async t => {
  const { workspace, code } = await fixture(t);
  const path = "main.mjs", tools = await createDevelopmentFileTools(workspace, "agent_one", "run_one", { allowedFiles: [path] });
  const original = "“保留”  \r\n“替换”  \r\nconst repeated = 'repeated';\r\n";
  await call(tools, "write", { path, content: original });
  const edit = (oldText: string, newText: string) => ({ oldText, newText });
  for (const edits of [
    [edit("保留", "新增"), edit("新增", "失败")], [edit("repeated", "")],
    [edit("const", ""), edit("const repeated", "")], [edit("", "插入")], [edit("const", "const")],
  ]) {
    await assert.rejects(call(tools, "edit", { path, edits }));
    assert.equal(await readFile(join(code, path), "utf8"), original);
  }
  const receipt = await call(tools, "edit", { path, edits: [edit('"替换"', "一\n二")] });
  assert.equal(objectFields(receipt.details).firstChangedLine, 2);
  assert.match(fixtureText(objectFields(receipt.details).diff), /\+2 一\n\+3 二/);
  assert.equal(await readFile(join(code, path), "utf8"), original.replace("“替换”  ", "一\r\n二"));
});

test("宿主提供原始字节时编辑保留 BOM，读完后收到取消不得写入", async () => {
  const controller = new AbortController(), path = "index.json";
  let content = '\uFEFF{"key":"before"}\r\n', cancel = false;
  const tools = await restrictedNativeFileTools({ root: tmpdir(), signal: controller.signal,
    readFile: async () => { if (cancel) controller.abort(); return Buffer.from(content); },
    writeFile: async (_path, text) => { content = text; } });
  await call(tools, "edit", { path, edits: [{ oldText: "before", newText: "after" }] });
  assert.equal(content, '\uFEFF{"key":"after"}\r\n');
  cancel = true;
  await assert.rejects(call(tools, "edit", { path, edits: [{ oldText: "after", newText: "cancelled" }] }), { name: "AbortError" });
  assert.equal(content, '\uFEFF{"key":"after"}\r\n');
});

test("宿主路径转回清单的相对路径后，子目录文件仍按授权范围读写", async t => {
  const { workspace, code } = await fixture(t);
  const path = "ui/index.html";
  const tools = await createDevelopmentFileTools(workspace, "agent_one", "run_one", { allowedFiles: [path] });
  await call(tools, "write", { path, content: "<p>one</p>" });
  await call(tools, "edit", { path, edits: [{ oldText: "one", newText: "two" }] });
  assert.match(String(toolText(await call(tools, "read", { path }))), /<p>two<\/p>/);
  assert.deepEqual((await inspectDevelopmentCode(code)).files.map(file => file.path), [path]);
  await assert.rejects(call(tools, "write", { path: "ui/other.html", content: "bad" }), /授权/);
  await assert.rejects(call(tools, "write", { path: "ui/../other.html", content: "bad" }), /路径/);
});

test("原生工具拒绝链接和取消，失败不会留下半写文件", async (t) => {
  const { root, workspace, code } = await fixture(t);
  const outside = join(root, "outside.mjs"); await writeFile(outside, "outside");
  const tools = await createDevelopmentFileTools(workspace, "agent_one", "run_one", { allowedFiles: ["main.mjs", "linked.mjs"] });
  await (process.platform === "win32" ? link : symlink)(outside, join(code, "linked.mjs"));
  await assert.rejects(call(tools, "write", { path: "linked.mjs", content: "bad" }), /链接/);
  await assert.rejects(call(tools, "read", { path: "linked.mjs" }), /链接/);
  assert.equal(await readFile(outside, "utf8"), "outside");
  await rm(join(code, "linked.mjs"));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(call(tools, "write", { path: "main.mjs", content: "bad" }, controller.signal), { name: "AbortError" });
  assert.equal((await inspectDevelopmentCode(code)).files.length, 0);
});
