import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { openExecutionHistory, readExecutionHistory } from "../../src/runtime/execution-history.mjs";

const usage = { input: 8000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 8200,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const model = { api: "openai-completions", provider: "neuma", model: "synthetic", usage };
const declaration = { name: "check", description: "核实材料", parameters: { type: "object" } };
const tool = { ...declaration, label: "核实", execute: async () => ({ content: [], details: {} }) };
const binding = { role: "developer", run: 1 };
const bindingHash = createHash("sha256").update(JSON.stringify(binding)).digest("hex");
const timestamp = "2025-12-01T01:02:03.000Z";

async function directory(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "neuma-history-v3-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("旧版 v3 只读保留失败证据，恢复仅重建当前分支的摘要、系统快照和更正内容", async t => {
  const cwd = await directory(t), storage = { directory: cwd, binding, file: "legacy.jsonl" };
  const file = join(cwd, storage.file);
  const systemMessage = { role: "system", content: "测试", toolsAdded: [declaration], timestamp: 1 };
  const rows = [
    { type: "session", id: "legacy", version: 3, cwd },
    { type: "custom", id: "b", parentId: null, customType: "neuma.session-binding.v1", data: { version: 1, bindingHash } },
    { type: "message", id: "old", parentId: "b", message: { role: "user", content: "已汇总" } },
    { type: "message", id: "other", parentId: "old", message: { role: "user", content: "无关分支" } },
    { type: "message", id: "input", parentId: "old", message: { role: "user", content: "保留" } },
    { type: "message", id: "failure", parentId: "input", message: { ...model, role: "assistant", content: [], stopReason: "error" } },
    { type: "context_edit", id: "hide", parentId: "failure", targetId: "failure", replacement: null },
    { type: "compaction", id: "c", parentId: "hide", systemMessage, firstKeptEntryId: "input", tokensBefore: 8000, summary: "旧摘要" },
    { type: "context_edit", id: "update", parentId: "c", targetId: "input", replacement: { content: "更正" } },
  ];
  const old = rows.map(row => JSON.stringify({ ...row, timestamp })).join("\n");
  await writeFile(file, old);
  const evidence = await readExecutionHistory({ cwd, storage });
  assert.deepEqual(evidence.entries.map(entry => entry.id), ["old", "input", "failure"]);
  assert.equal(evidence.entries[1]!.message.content, "保留");
  const history = await openExecutionHistory({ cwd, storage });
  assert.equal(history.sessionId, "legacy");
  assert.deepEqual(history.messages(), [systemMessage, { role: "compactionSummary", summary: "旧摘要", timestamp: Date.parse(timestamp), tokensBefore: 8000 }, { role: "user", content: "更正" }]);
  assert.equal(await readFile(file, "utf8"), old);
  const id = history.appendMessage({ role: "user", content: "继续" });
  assert.ok((await readFile(file, "utf8")).startsWith(old + "\n"));
  assert.equal((await readExecutionHistory({ cwd, storage })).leafId, id);
  await assert.rejects(readExecutionHistory({ cwd, storage, expectedSessionHash: evidence.sessionHash }), { reason: "session_changed" });
});

test("摘要分段失败不落半份，保留工具调用、签名与回执，续读不复用压缩前用量", async t => {
  const cwd = await directory(t), storage = { directory: cwd, binding };
  const history = await openExecutionHistory({ cwd, storage });
  history.setThinkingLevel("off"); history.setSystem("固定角色", [tool]);
  history.appendMessage({ role: "user", content: "第一轮" });
  history.appendMessage({ role: "assistant", ...model, stopReason: "stop", content: [
    { type: "thinking", thinking: "private-thought", thinkingSignature: "private-signature" }, { type: "text", text: "已核对" }] });
  history.appendMessage({ role: "user", content: "第二轮" });
  const call = history.appendMessage({ role: "assistant", ...model, stopReason: "toolUse", content: [
    { type: "toolCall", name: "check", id: "call", arguments: {}, thoughtSignature: "opaque-signature" }] });
  history.appendMessage({ role: "toolResult", toolCallId: "call", toolName: "check", isError: false, content: [{ type: "text", text: "长结果".repeat(80) }] });
  const settings = { contextWindow: 9000, reserveTokens: 1000 };
  assert.equal(history.shouldCompact(settings), true);
  const file = history.file!, before = await readFile(file), prompts: string[] = [];
  await assert.rejects(history.compact({ keepRecentTokens: 20, requestSummary: async text => {
    prompts.push(text);
    if (prompts.length === 2) throw new Error("本次未授权");
    return "首次";
  } }), /未授权/);
  assert.match(prompts[0]!, /第一轮/); assert.match(prompts[1]!, /第二轮/);
  assert.doesNotMatch(prompts.join(""), /private-|opaque-signature|长结果/);
  assert.deepEqual(await readFile(file), before);
  const result = await history.compact({ keepRecentTokens: 20, requestSummary: async text => text.includes("第一轮") ? "已核对" : "继续核实" });
  assert.equal(result!.firstKeptEntryId, call);
  const last = JSON.parse((await readFile(file, "utf8")).trimEnd().split("\n").at(-1)!);
  assert.equal(last.type, "compaction");
  assert.deepEqual(last.systemMessage.toolsAdded, [declaration]);
  assert.equal(last.summary, "已核对\n\n继续核实");
  const resumed = await openExecutionHistory({ cwd, storage: { ...storage, file: basename(file) } });
  assert.deepEqual(resumed.messages().map(message => message.role), ["system", "compactionSummary", "assistant", "toolResult"]);
  assert.match(JSON.stringify(resumed.messages()), /opaque-signature/);
  resumed.appendMessage({ role: "user", content: "继续" });
  assert.equal(resumed.shouldCompact(settings), false);
  assert.throws(() => history.appendMessage({ role: "user", content: "旧写入者" }), /已变化/);
});

test("恢复遇到半行或错绑时不修补原文件，不重建任务", async t => {
  const cwd = await directory(t), history = await openExecutionHistory({ cwd, storage: { directory: cwd, binding } });
  const file = history.file!, storage = { directory: cwd, binding, file: basename(file) };
  await assert.rejects(openExecutionHistory({ cwd, storage: { ...storage, binding: { ...binding, run: 2 } } }), /绑定不匹配/);
  await appendFile(file, '{"type":"message"');
  const before = await readFile(file);
  await assert.rejects(openExecutionHistory({ cwd, storage }), /无效/);
  await assert.rejects(readExecutionHistory({ cwd, storage }), { reason: "session_file_invalid" });
  assert.deepEqual(await readFile(file), before);
});

test("只读和恢复均拒绝可转换成字符串的数组角色，保留受损会话原文", async t => {
  const cwd = await directory(t), history = await openExecutionHistory({ cwd, storage: { directory: cwd, binding } });
  const file = history.file!, storage = { directory: cwd, binding, file: basename(file) };
  const bad = { type: "message", id: "bad-role", parentId: history.leafId, timestamp, message: { role: ["user"], content: "不能遗漏" } };
  await appendFile(file, JSON.stringify(bad) + "\n");
  const before = await readFile(file);
  await assert.rejects(readExecutionHistory({ cwd, storage }), { reason: "session_file_invalid" });
  await assert.rejects(openExecutionHistory({ cwd, storage }), /会话记录无效/);
  assert.deepEqual(await readFile(file), before);
});

test("压缩失败或没有可压缩内容时保留最后一次失败，成功后才隐藏并保留原始证据", async t => {
  const cwd = await directory(t), history = await openExecutionHistory({ cwd, storage: { directory: cwd, binding } });
  history.appendMessage({ role: "user", content: "第一轮" });
  const failure = { ...model, role: "assistant", stopReason: "error", errorMessage: "context overflow", content: [] };
  const first = history.appendMessage(failure);
  const options = { omitLastFailure: true, keepRecentTokens: 1 };
  assert.equal(await history.compact({ ...options, requestSummary: async () => assert.fail("没有可提取的旧轮次") }), undefined);
  assert.equal(history.leafId, first);
  history.hideMessage(first);
  history.appendMessage({ role: "user", content: "接着核对" });
  const last = history.appendMessage(failure), controller = new AbortController();
  await assert.rejects(history.compact({ ...options, signal: controller.signal, requestSummary: async () => {
    controller.abort(new Error("停止压缩")); return "不会写入";
  } }), /停止压缩/);
  assert.equal(history.leafId, last);
  assert.equal(history.messages().at(-1)!.stopReason, "error");
  await history.compact({ ...options, requestSummary: async () => "恢复完成" });
  const storage = { directory: cwd, binding, file: basename(history.file!) };
  const resumed = await openExecutionHistory({ cwd, storage });
  assert.deepEqual(resumed.messages().map(msg => msg.role), ["compactionSummary", "user"]);
  const { entries } = await readExecutionHistory({ cwd, storage });
  assert.deepEqual(entries.filter(row => row.message.stopReason === "error").map(row => row.id), [first, last]);
});

test("旧系统段和工具撤销后，下一次压缩仅保存当前提示与可用工具", async t => {
  const cwd = await directory(t), history = await openExecutionHistory({ cwd, storage: { directory: cwd, binding } });
  history.appendMessage({ role: "system", content: "", sections: { preamble: "过期角色", cwd: "旧目录" }, toolsAdded: [declaration] });
  history.appendMessage({ role: "user", content: "第一轮" });
  history.setSystem("当前角色", []);
  const afterUpdate = history.leafId;
  history.setSystem("当前角色", []);
  assert.equal(history.leafId, afterUpdate);
  history.appendMessage({ role: "user", content: "第二轮" });
  await history.compact({ keepRecentTokens: 1, requestSummary: async () => "摘要" });
  const last = JSON.parse((await readFile(history.file!, "utf8")).trimEnd().split("\n").at(-1)!);
  assert.deepEqual(last.systemMessage.sections, { preamble: "当前角色" });
  assert.deepEqual(last.systemMessage.toolsAdded, []);
  assert.doesNotMatch(JSON.stringify(history.messages()), /过期角色|旧目录|核实材料/);
});
