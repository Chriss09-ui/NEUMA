import type { GroupMessage, GroupPolicy } from "../../src/contracts/collaboration.mjs";
import type { SessionMessage } from "../../src/runtime/execution-port.mjs";
import { requestSize } from "../../src/runtime/work-round-memory.mjs";
import { collaborationMessage, selectGroupInput } from "../../src/collaboration/group-input.mjs";
import { DEFAULT_GROUP_BUDGET } from "../../src/collaboration/group-context-history.mjs";

const row = (seq: number, content: string, type = "agent"): GroupMessage => ({
  seq, id: "m" + seq, taskId: "previous", content, sender: { type, id: "sender-" + seq % 3 }, visibility: "public",
  recipientId: null, replyTo: null, status: "complete", createdAt: "2026-12-20T00:00:00.000Z" });

const read = (n: number): SessionMessage[] => [
  { role: "assistant", content: [{ type: "toolCall", id: "r" + n, name: "read_group_sources", arguments: {} }], stopReason: "toolUse" },
  { role: "toolResult", toolCallId: "r" + n, toolName: "read_group_sources", content: "已读取课程简报。".repeat(2750) }
];

// Same user constraints, independent source positions, and final question in every strategy.
async function compare(policy: GroupPolicy, scenario: "short" | "repeated" | "receipts" | "history", position: number) {
  const history = scenario === "receipts" ? Array.from({ length: 9 }, (_, n) => read(n)).flat() : [];
  const count = scenario === "history" || scenario === "repeated" ? 26 : 0;
  const messages = Array.from({ length: count }, (_, i) => row(i + 20, (scenario === "history" ? `观察 ${i}。` : "共同观察。")
    + "讨论时先把主要情况整理好。".repeat(560) + "记录结束。"));
  messages.splice(position, 0, row(12, "仅限授课，不得外发。", "user"), row(13, "I03 免打扰导致未及时查看。"));
  messages.push(row(80, "门槛暂定 5 个百分点，须经确认。"), row(81, "继续。", "user"));
  const payload = { goal: "讨论课程样本", memberId: "a", recentMessages: messages };
  const modes = new Map(), initial = collaborationMessage(payload, modes, policy === "legacy");
  const limit = DEFAULT_GROUP_BUDGET;
  let summaries = 0;
  const selected = await selectGroupInput({
    messages: [{ role: "user", content: initial }, ...history],
    budget: { window: 1050000, target: limit, input: limit, fixed: requestSize("平台指令", [], []), output: 128000 },
    signal: new AbortController().signal, overflow: false, estimate: rows => requestSize("平台指令", [], rows),
    summarize: async () => { summaries++; return ""; }
  }, { policy, payload, modes, initial, sessionId: "s", phase: "discussion", allowSummary: false,
    live: { groupId: "g", agentId: "a", taskId: "task", blocks: [], generation: 1 }, quotes: new Map(), attempted: new Set() });
  const result = JSON.stringify(selected.messages);
  return { scenario, position, policy, target: limit, before: selected.before, estimated: selected.estimated,
    level: selected.level, omitted: selected.omitted, summaries,
    prohibition: result.includes("不得外发"), minority: result.includes("I03"), unit: result.includes("5 个百分点") };
}

export async function pressureComparison() {
  const rows = [];
  for (const scenario of ["short", "repeated", "receipts", "history"] as const)
    for (const position of [0, 13, 26])
      for (const policy of ["legacy", "select", "auto"] as const)
        rows.push(await compare(policy, scenario, position));
  return rows;
}
