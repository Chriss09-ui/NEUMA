import test from "node:test";
import assert from "node:assert/strict";
import { routingTool, routedMemberIds, groupDirective, dialogueRoute } from "../../src/collaboration/group-routing.mjs";

test("全员由平台展开，包括三人中的本人；其他成员排除上一轮整批公开发言者", () => {
  const participants = ["a", "b", "c"].map((id) => ({ id }));
  const history = [{ id: "earlier", sender: { type: "user" } }, { sender: { type: "agent", id: "c" } },
    { id: "previous", sender: { type: "user" } }, { sender: { type: "agent", id: "a" } },
    { sender: { type: "agent", id: "b" } }, { id: "source", sender: { type: "user" } },
    { sender: { type: "agent", id: "c" } }];
  assert.deepEqual(routedMemberIds({ mode: "all" }, participants, history, "source"), ["a", "b", "c"]);
  assert.deepEqual(routedMemberIds({ mode: "others" }, participants, history, "source"), ["c"]);
  assert.deepEqual(routedMemberIds({ mode: "named", memberIds: ["c"] }, participants, history, "source"), ["c"]);
  assert.throws(() => routedMemberIds({ mode: "named", memberIds: ["outside"] }, participants, history, "source"), /不存在或尚未就绪/);
  assert.deepEqual(routedMemberIds({ mode: "others" }, participants, [
    { id: "first", taskId: "first-task", sender: { type: "user" } },
    { id: "fast-followup", taskId: "second-task", sender: { type: "user" } },
    { taskId: "first-task", sender: { type: "agent", id: "a" } }
  ], "fast-followup"), ["b", "c"]);
});

test("中立路由工具只接受有效对象选择，取消不提交；全员不能由模型手填子集", async () => {
  let captured;
  const tool = routingTool((value) => { captured = value; });
  for (const value of [{ mode: "invented" }, { mode: "all", memberIds: ["a", "b"] }, { mode: "named" },
    { mode: "named", memberIds: ["../a"] }, { mode: "clarify", question: "" }, { mode: "default", question: "伪造问题" }]) {
    await assert.rejects(tool.execute("bad", value)); assert.equal(captured, undefined);
  }
  const controller = new AbortController(); controller.abort();
  await assert.rejects(tool.execute("cancelled", { mode: "all" }, controller.signal)); assert.equal(captured, undefined);
  assert.equal((await tool.execute("all", { mode: "all" })).terminate, true); assert.deepEqual(captured, { mode: "all" });
  await tool.execute("named", { mode: "named", memberIds: ["a", "a", "b"] });
  assert.deepEqual(captured, { mode: "named", memberIds: ["a", "b"] });
});

test("普通选答只选一位，限员只接受明确名单，意外字段不能改权限", async () => {
  const routes: unknown[] = [], tool = routingTool((route) => routes.push(route));
  for (const value of [{ mode: "answer" }, { mode: "answer", memberIds: ["a", "b"] }, { mode: "answer", memberIds: ["a"], exclusive: true },
    { mode: "default", exclusive: true }, { mode: "named", memberIds: ["b"], exclusive: "true" }, { mode: "all", allowBusinessTools: true }]) {
    await assert.rejects(tool.execute("bad", value));
  }
  for (const route of [{ mode: "answer", memberIds: ["b"] }, { mode: "followup" }, { mode: "named", memberIds: ["b"], exclusive: true }]) {
    await tool.execute("good", route); assert.deepEqual(routes.at(-1), route);
  }
  assert.equal(routes.length, 3);
});

test("讨论控制只认正文，明确全员优先，自动讨论不能私自扩充名单", async () => {
  for (const example of ["> 暂停讨论", "`先总结`", "[先讨论一下](https://example.test)", "把「你们讨论一下」换成口语", "不要讨论，直接处理"]) {
    const directive = groupDirective(example); assert.equal(directive.pause, false); assert.equal(directive.format, undefined);
  }
  assert.equal(groupDirective("大家各自独立评价").format, "independent");
  assert.equal(groupDirective("只聊包装，先听小财").format, "independent");
  const members = ["a", "b", "c", "d"].map((id) => ({ id, revision: 1 }));
  const selection = { mode: "panel", memberIds: ["a", "b"], format: "discussion" } as const;
  const tool = routingTool(() => {});
  for (const bad of [{ ...selection, memberIds: ["b"] }, { ...selection, memberIds: members.map((member) => member.id) },
    { mode: "default", format: "discussion" }, { mode: "panel", memberIds: ["a", "b"] }, { ...selection, format: "execute" }])
    await assert.rejects(tool.execute("invalid", bad));
  const route = dialogueRoute({ ...selection, memberIds: [...selection.memberIds] }, "全员一起讨论这个问题", members);
  assert.deepEqual(routedMemberIds(route, members, [], "source"), ["a", "b", "c", "d"]);
});
