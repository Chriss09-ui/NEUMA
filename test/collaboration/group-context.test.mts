import test from "node:test";
import { pressureComparison } from "../helpers/group-context-scenarios.mjs";
import assert from "node:assert/strict";
import type { GroupMessage } from "../../src/contracts/collaboration.mjs";
import type { SessionMessage } from "../../src/runtime/execution-port.mjs";
import type { TurnContext } from "../../src/collaboration/group-context.mjs";
import { requestSize } from "../../src/runtime/work-round-memory.mjs";
import { collaborationMessage, pressure, selectGroupInput, turnInput } from "../../src/collaboration/group-input.mjs";
import { extractQuote, messageRef, toolBlocks } from "../../src/collaboration/group-context-history.mjs";
import { uncoveredRanges } from "../../src/collaboration/group-ranges.mjs";

const row = (seq: number, content: string, type = "agent"): GroupMessage => ({
  seq, content, id: "m" + seq, sender: { type, id: seq % 2 ? "a" : "b" }, taskId: "then", recipientId: null,
  replyTo: null, visibility: "public", status: "complete", createdAt: "2026-12-20T00:00:00Z"
});
type Scope = Parameters<typeof selectGroupInput>[1];
function scope(payload: TurnContext): Scope {
  return { payload, policy: "auto", initial: collaborationMessage(payload, new Map(), false), sessionId: "one",
    phase: "work", live: { groupId: "g", taskId: "now", agentId: "a", generation: 1, blocks: [] },
    attempted: new Set(), quotes: new Map(), modes: new Map(), allowSummary: true };
}
function input(group: Scope, limit: number, history: SessionMessage[] = []): Parameters<typeof selectGroupInput>[0] {
  return { messages: [{ role: "system", content: "" }, { role: "user", content: [{ type: "text", text: "平台范围\n" + group.initial }] }, ...history],
    signal: new AbortController().signal, overflow: false, budget: { input: limit, target: limit, fixed: 200, window: limit + 2048, output: 1024 },
    estimate: rows => requestSize("平台", [], rows), summarize: async () => { throw new Error("不应额外请求摘要"); } };
}
function toolRows(...ids: string[]): SessionMessage[] {
  return [{ role: "assistant", stopReason: "toolUse", content: ids.map(id => ({ type: "toolCall", name: "read_source", id, arguments: {} })) },
    ...ids.map(id => ({ role: "toolResult", toolCallId: id, toolName: "read_source", content: id + "原件".repeat(800) }))];
}

test("离线对照：同题三种策略与三个插入位置，短问答不增加请求，受压时先去重再移出回执", async () => {
  const rows = await pressureComparison();
  assert.equal(rows.length, 36);
  for (const item of rows.filter(r => r.policy === "auto")) {
    const comparison = rows.find(r => r.scenario === item.scenario && r.position === item.position && r.policy === "select")!;
    assert.ok(item.prohibition && item.minority && item.unit);
    assert.equal(item.summaries, 0); assert.equal(item.before, comparison.estimated);
    assert.ok(item.estimated <= item.target);
    if (item.scenario === "short") assert.equal(item.estimated, comparison.estimated);
    else assert.ok(item.estimated < comparison.estimated, item.scenario);
    if (item.scenario === "receipts") assert.equal(item.omitted, 2);
    if (item.scenario === "history" || item.scenario === "receipts") assert.ok(item.estimated > 160000 && item.estimated < 192000);
  }
});

test("群工作自动整理四级临界值前后逐个检查，保护项超限时停止", async () => {
  for (const [i, k] of [153600, 192000, 217600, 243200].entries()) {
    assert.deepEqual([-1, 0, 1].map(offset => pressure(k + offset, 256000)), [i, i + 1, i + 1]);
  }
  const group = scope({ recentMessages: [row(1, "长".repeat(10000), "user"), row(2, "继续", "user")] });
  await assert.rejects(selectGroupInput(input(group, 4000), group), /必要信息.*可用/);
  const selected = await selectGroupInput(input(group, 256000), group);
  assert.equal(selected.level, 0); assert.equal(selected.estimated, selected.before);
});

test("群协作消息 128000 边界和超长原件按预算投影，系统消息与图片位置不变", async () => {
  const padding = 128000 - collaborationMessage({ goal: "" }, new Map(), false).length;
  const goal = "题".repeat(padding - 4) + "不得外发";
  assert.equal(scope({ goal }).initial.length, 128000);
  const group = scope({ goal: goal + "。" });
  assert.ok(group.initial.length < 2000);
  const candidate = input(group, 256000);
  const head = candidate.messages[1]!;
  assert.ok(Array.isArray(head.content));
  const part = { type: "image" as const, mimeType: "image/png", data: "fixture" };
  head.content.push(part);
  const { messages, estimated } = await selectGroupInput(candidate, group);
  assert.equal(messages[0], candidate.messages[0]); assert.equal(estimated, candidate.estimate(messages));
  assert.match(JSON.stringify(messages[1]), /不得外发。/);
  assert.deepEqual(Array.isArray(messages[1]!.content) && messages[1]!.content[1], part);
});

test("头中尾禁令、唯一反例和精确单位在五次交接后仍有来源，同一依据只留一次原文", async () => {
  for (const position of [0, 5, 10]) {
    const rows = Array.from({ length: 10 }, (_, i) => row(i + 1, "I04 原始依据。"+ "重复".repeat(100)));
    rows.splice(position, 0, row(12, "仅批准试点，不得外发。", "user"));
    rows.splice(3, 0, row(13, "铺垫。".repeat(250) + "唯一反例 I03，门槛是 5 个百分点，不能写成 5%。" + "附言。".repeat(300)));
    rows.push(row(14, "继续", "user"), row(15, "还有其他依据吗", "user"));
    for (let i = 0; i < 5; i++) {
      const current = turnInput({ recentMessages: rows, memberId: "worker-" + i }, new Map(), 4);
      assert.equal(current.recentMessages.find(m => m.seq === 12)?.content, "仅批准试点，不得外发。");
      const counter = current.recentMessages.find(m => m.id === "m13")!;
      assert.equal(counter.sender.id, "a"); assert.match(counter.content, /I03，门槛是 5 个百分点，不能写成 5%/);
      assert.equal(current.recentMessages.filter(m => m.content.includes("I04")).length, 1);
    }
  }
  const long = "甲".repeat(500) + "禁止对外报价 5.75 万元" + "乙".repeat(500);
  assert.equal(extractQuote(long), long);
});

test("仅压 B 和 D，单独恢复 B，保留 A/C/E 与其他成员原文，过期版本不生效", async () => {
  const rows = [row(1, "A 用户限制", "user"), row(2, "B 调研。" + "过程。".repeat(500) + "结果。"),
    row(3, "C 当前稿。" + "正文".repeat(900)), row(4, "D 旧结果。" + "旧文。".repeat(500) + "结论。"), row(5, "E 待确认", "user")];
  const group = scope({ recentMessages: rows });
  for (const r of [rows[1]!, rows[3]!]) group.modes.set(r.id, { ...messageRef(r), mode: "compact" });
  const compact = turnInput(group.payload, group.modes).recentMessages;
  assert.deepEqual(compact.map(m => m.id), rows.map(m => m.id));
  assert.deepEqual(compact.map((m, i) => m.content === rows[i]!.content), [true, false, true, false, true]);
  assert.deepEqual(turnInput(group.payload, new Map()).recentMessages, rows);
  const before = await selectGroupInput(input(group, 256000), group);
  group.modes.get("m2")!.mode = "restored";
  const after = await selectGroupInput(input(group, 256000), group);
  assert.ok(after.estimated > before.estimated);
  const restored = turnInput(group.payload, group.modes).recentMessages;
  assert.deepEqual(restored[1], rows[1]); assert.deepEqual(restored[3], compact[3]);
  group.modes.get("m4")!.version = "obsolete";
  assert.deepEqual(turnInput(group.payload, group.modes).recentMessages, rows);
});

test("待答接话不因较早、重复或旧的压缩选择丢掉问题，答完才可整理", () => {
  const text = "待核实。" + "背景。".repeat(180) + "请核对出厂价还是到岸价？" + "附注。".repeat(100);
  const pending = { ...row(2, text), kind: "reply", replyRequestStatus: "queued" };
  const payload = { recentMessages: [row(1, text), pending, row(3, "下一条"), row(4, "继续", "user")] };
  const modes = new Map([[pending.id, { ...messageRef(pending), mode: "compact" as const }]]);
  for (const status of ["queued", "running"]) {
    pending.replyRequestStatus = status;
    assert.deepEqual(turnInput(payload, new Map(), 3).recentMessages[1], pending);
    assert.deepEqual(turnInput(payload, modes).recentMessages[1], pending);
  }
  pending.replyRequestStatus = "completed";
  assert.notEqual(turnInput(payload, modes).recentMessages[1]!.content, text);
});

test("待答接话关联到同组其他子任务，整合人也保留工作问题的原文", () => {
  const question = { ...row(1, "报价。" + "参考。".repeat(200) + "是含税价吗？" + "说明。".repeat(100)),
    kind: "coordination", visibility: "internal" };
  const child = { id: "t1", title: "报价", description: "核实", required: true, status: "waiting", assigneeId: "a", artifactIds: [],
    dependsOn: [], result: "", pendingQuestions: [question.id], createdAt: question.createdAt, updatedAt: question.createdAt };
  const payload = { kind: "integration", tasks: [child], recentMessages: [question, row(2, "其他回复"), row(3, "继续", "user")] };
  assert.deepEqual(turnInput(payload, new Map(), 3).recentMessages[0], question);
  child.pendingQuestions = [];
  assert.notEqual(turnInput(payload, new Map(), 3).recentMessages[0]!.content, question.content);
});

test("回执按同一工具轮成组移出和恢复，未返回、失败、图片和最新结果都不能拆", async () => {
  const history = [...toolRows("B", "C"), ...toolRows("D")], group = scope({ goal: "核对" });
  const candidate = input(group, 64000, history);
  const before = structuredClone(candidate.messages);
  const [past, last] = toolBlocks(history, "one", "work", new Map());
  assert.equal(past!.rows.length, 3); assert.ok(last!.item.protected);
  assert.equal(past!.item.protected, undefined);
  group.modes.set(past!.item.id, { ...past!.item, mode: "compact" });
  const selected = await selectGroupInput(candidate, group);
  assert.equal(selected.omitted, 1);
  assert.deepEqual(selected.messages.slice(2), history.slice(-2));
  assert.match(JSON.stringify(selected.messages[1]), /receipt:one:0/);
  assert.doesNotMatch(JSON.stringify(selected.messages), /B原件/);
  assert.deepEqual(candidate.messages, before);
  group.canReadReceipts = false;
  const inaccessible = await selectGroupInput(input(group, 256000, history), group);
  assert.equal(inaccessible.omitted, 0);
  group.canReadReceipts = true;
  group.modes.get(past!.item.id)!.mode = "restored";
  assert.deepEqual((await selectGroupInput(candidate, group)).messages, before);
  for (const issue of ["incomplete", "failed", "image"]) {
    const partial = toolRows("x", "y");
    if (issue === "incomplete") partial.pop();
    if (issue === "failed") partial[1]!.isError = true;
    if (issue === "image") partial[1]!.content = [{ type: "image", mimeType: "image/png", data: "fixture" }];
    assert.ok(toolBlocks([...partial, ...toolRows("z")], "one", "work", new Map())[0]!.item.protected);
  }
});

test("模型只能挑原句，错误索引与伪造数字不能进入上下文，重试同版本无二次摘要", async () => {
  for (const answer of ['{"keep":[1]}', '{"keep":[999]}', '{"keep":["批准 500 万"]}', "无效"] ) {
    const group = scope({ recentMessages: [row(1, "开头".repeat(180) + "。重点。反例 I03 不得外发。" + "尾声".repeat(180) + "。"),
      row(2, "当前请求", "user"), row(3, "最新问题", "user")] });
    let attempts = 0;
    const candidate = input(group, 10000);
    candidate.estimate = rows => JSON.stringify(rows).includes("开头") ? 9100 : 6200;
    candidate.summarize = async () => { attempts++; return answer; };
    for (let n = 0; n < 3; n++) {
      const selected = await selectGroupInput(candidate, group);
      const body = JSON.stringify(selected.messages);
      assert.match(body, /反例 I03 不得外发/); assert.doesNotMatch(body, /500 万/);
      if (answer === '{"keep":[1]}') { assert.match(body, /重点/); assert.doesNotMatch(body, /开头/); }
      else assert.match(body, /开头/);
    }
    assert.equal(attempts, 1);
    group.policy = "extract"; group.attempted.clear();
    await selectGroupInput(candidate, group); assert.equal(attempts, 1);
  }
});

test("同一候选原文的三种策略按名义预算对照，第四级可降载，普通短问答无额外模型调用", async () => {
  const long = "过程材料。".repeat(3300) + "I03 仅限试点。";
  const group = scope({ recentMessages: [row(1, "不得外发。", "user"), row(2, long), row(3, long),
    row(4, "I04 必须保留。"), row(5, "继续", "user")] });
  const candidate = input(group, 44000, [...toolRows("early"), ...toolRows("latest")]);
  group.policy = "select";
  const manual = await selectGroupInput(candidate, group);
  assert.equal(manual.level, 0); assert.equal(manual.omitted, 0);
  group.policy = "auto";
  const compact = await selectGroupInput(candidate, group);
  assert.ok(compact.estimated < manual.estimated);
  assert.match(JSON.stringify(compact.messages), /不得外发/);
  assert.match(JSON.stringify(compact.messages), /I03 仅限试点/);
  assert.equal(compact.level, 1);
  group.policy = "legacy";
  const legacy = await selectGroupInput(candidate, group);
  assert.equal(legacy.level, 0); assert.equal(legacy.omitted, 0);
  group.policy = "auto";
  const short = scope({ goal: "能否提一个建议？" });
  const answer = await selectGroupInput(input(short, 256000), short);
  assert.equal(answer.estimated, answer.before);
  const original = group.payload.recentMessages![1]!;
  group.modes.set(original.id, { ...messageRef(original), mode: "locked" });
  await assert.rejects(selectGroupInput(input(group, 8000), group), /必要信息/);
});

test("跨页补读后缩短首段仍保留用户点名的中间条目和原始坐标，避免拆开代理对", async () => {
  const start = "开始" + "甲".repeat(317) + "📚" + "前".repeat(3600) + "\n";
  const evidence = "I03 上课打开免打扰，散课才看到。";
  const text = start + evidence + "\n" + "乙".repeat(4800) + "最后";
  const payload = { goal: "根据 I03 和 I04 比较时机", materialExcerpts: [{ id: "doc", version: "v", text,
    nextOffset: text.length, truncated: true, ranges: [{ start: 0, end: text.length }] }] };
  const original = { id: "doc", version: "v", name: "访谈", start: start.length, end: start.length + evidence.length, text: evidence, warnings: [] };
  const reduced = turnInput(payload, new Map(), 2, new Map(), [original]);
  const excerpt = reduced.materialExcerpts![0]!;
  assert.ok(excerpt.text!.includes(evidence));
  assert.equal(excerpt.text!.isWellFormed(), true);
  assert.equal(excerpt.nextOffset, 319);
  assert.ok(excerpt.ranges?.some(range => range.start <= start.length && range.end >= start.length + evidence.length));
  assert.equal(reduced.pinnedMaterials, undefined);
  assert.equal(JSON.stringify(reduced).split(evidence).length, 2);
  assert.equal(payload.materialExcerpts[0]!.text, text);
  assert.doesNotMatch(turnInput({ ...payload, goal: "只读其他材料" }, new Map(), 2).materialExcerpts![0]!.text!, /免打扰/);
});

test("同版本附件重叠范围仅补缺口，长附件高压力仍保留锁定的原文和坐标", async () => {
  const source = { id: "doc", name: "表格", version: "v1", warnings: [] };
  const pin = (start: number, text: string) => ({ ...source, start, end: start + text.length, text });
  const slices = uncoveredRanges([pin(1, "bcde"), pin(3, "defgh"), pin(4, "efghi")], [{ ...source, ranges: [{ start: 2, end: 5 }] }]);
  assert.equal(slices.map(row => row.text).join(""), "bfghi");
  const group = scope({ goal: "保留原件", materialExcerpts: [{ ...source, text: "甲".repeat(8000) + "表头：千元" + "乙".repeat(8000), ranges: [{ start: 0, end: 16005 }] }] });
  group.pinned = [pin(8000, "表头：千元")];
  const result = await selectGroupInput(input(group, 4200), group);
  assert.ok(result.level >= 2); assert.equal(result.coverage.some(r => r.start === 8000 && r.end === 8005), true);
  assert.equal(JSON.stringify(result.messages).match(/表头：千元/g)?.length, 1);
});
