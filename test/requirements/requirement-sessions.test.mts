import { fixtureText } from "../helpers/m7-test-boundaries.mjs";
import type { PreflightResponse } from "../../src/contracts/requirements.mjs";
import { callFixture } from "../helpers/m7-test-boundaries.mjs";
import type { Providers } from "../../src/requirements/requirement-provider-port.mjs";
import type { EvidenceMessage } from "../../src/contracts/requirements.mjs";
import { recordArray } from "../helpers/m7-test-boundaries.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { RequirementSessions } from "../../src/requirements/requirement-sessions.mjs";
import { createRequestHandler, type RequestHandler } from "../../src/server.mjs";
import { PrototypeAgents } from "../../src/agents/agent-prototype.mjs";
import { makeProviders } from "../../src/requirements/providers.mjs";
import { validDraft } from "../helpers/architecture.mjs";
import { assessedDraft, sufficientPreflight, withPreflight } from "../helpers/consultation.mjs";

async function folder(t: test.TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "neuma-requirement-sessions-"));
  t.after(() => rm(dataDir, { recursive: true, force: true })); return dataDir;
}
const providers = (): Providers => withPreflight({ generateDraft: async () => ({ draft: validDraft("核对固定材料并返回清单"), proposedGap: "none", question: "" }) });

async function invoke(handler: RequestHandler, method: string, url: string, body: { name?: string; draft?: unknown; importOnly?: boolean; requirementSessionId?: string; requestId?: string; message?: string; requirementVersion?: unknown; }|undefined) {
  const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { method, url, headers: body === undefined ? {} : { "content-type": "application/json" } });
  let status, text;
  await handler(request, { writeHead(code: unknown) { status = code; }, end(value?: string | Uint8Array) { text = value?.toString() ?? ""; } });
  return { status, body: JSON.parse(String(text)) };
}

test("双向沟通独立入口支持插问、重启、按序号采纳，讨论不会变成用户决定", async t => {
  const dataDir = await folder(t);
  const first = new RequirementSessions({ dataDir });
  const base = { requirementSessionId: "chat", requestId: "offer", message: "有哪些输出形式？先比较一下" };
  const choices = ["简短周报", "详细图表"];
  const offer = await first.turn(base, { generateDraft: async () => ({
    dialogue: { mode: "discuss", answer: "第一种适合快速浏览，第二种更方便比较变化。", options: choices },
  }) });
  const shown = String(objectFields(offer).reply);
  assert.ok(shown.indexOf(choices[0]!) >= 0 && shown.indexOf(choices[1]!) > shown.indexOf(choices[0]!));
  const restarted = new RequirementSessions({ dataDir });
  const ask = { ...base, requestId: "why", requirementVersion: offer.requirementVersion, message: "第二种是啥意思" };
  const answer = "比如可以对比每周完成的任务数。";
  const explain = await restarted.turn(ask, { generateDraft: async () => ({ dialogue: { mode: "discuss", answer } }) });
  assert.equal(objectFields(explain).reply, answer);
  assert.deepEqual(await restarted.turn(ask, {}), explain);
  const chosen = await new RequirementSessions({ dataDir }).turn({ ...base, requestId: "adopt", message: "那就第二种",
    requirementVersion: explain.requirementVersion }, withPreflight<Providers>({ generateDraft: async ({ evidenceMessages, message }) => {
      assert.ok(!evidenceMessages!.some(e => e.content === ask.message));
      const suggestion = evidenceMessages!.find(e => e.role === "assistant" && e.content.includes(choices[1]!))!;
      const user = evidenceMessages!.find(e => e.role === "user" && e.content === message)!;
      const draft = validDraft();
      draft.deliverable.value = choices[1]!;
      draft.taskSpec = { version: 1, items: [{ id: "output", content: choices[1]!, applicability: "applies", critical: true,
        dimension: "delivery", source: { kind: "accepted", evidence: [{ messageId: suggestion.id, quote: choices[1]! },
          { messageId: user.id, quote: message }] } }] };
      return { draft, changes: [{ itemId: "output", topic: "deliverable", status: "accepted" }], proposedGap: "none" };
    } }));
  assert.equal(chosen.status, "ready");
  assert.equal(chosen.confirmed, false);
  assert.equal(objectFields(objectFields(chosen.draft).deliverable).value, choices[1]);
});

test("旧接口不能通过提交已确认草稿和伪造评估直接确认", async (t) => {
  const sessions = new RequirementSessions({ dataDir: await folder(t) });
  const result = await sessions.turn({ requirementSessionId: "s", requestId: "first", message: "确认",
    draft: validDraft(), lastQuestion: "这份需求可以确认吗？请回复“确认”，或直接说需要修改的地方。",
    confirmed: true, consultation: { assessments: [{ verdict: "sufficient" }] } }, providers());
  assert.equal(result.confirmed, false); assert.equal(result.status, "ready");
  assert.equal("consultation" in result, false); assert.equal("confirmation" in result, false);
});

test("需求会话重启后恢复、幂等重放且不同消息或过期版本冲突", async (t) => {
  const dataDir = await folder(t), first = new RequirementSessions({ dataDir }); let calls = 0;
  const source = providers(); source.preflight = async () => { calls++; return sufficientPreflight(); };
  const body = { requirementSessionId: "s", requestId: "first", requirementVersion: 0, message: "创建材料核对助手" };
  const ready = await first.turn(body, source);
  const restarted = new RequirementSessions({ dataDir });
  assert.deepEqual(await restarted.turn(body, source), ready); assert.equal(calls, 1);
  await assert.rejects(callFixture(restarted.turn, restarted, [{ ...body, message: "不同内容" }, source]), { reason: "requirement_conflict" });
  await assert.rejects(callFixture(restarted.turn, restarted, [{ ...body, requestId: "stale" }, source]), { reason: "requirement_conflict" });
  const confirmed = await restarted.turn({ requirementSessionId: "s", requestId: "confirm", requirementVersion: ready.requirementVersion, message: "确认" }, source);
  assert.equal(confirmed.confirmed, true); assert.equal(calls, 1);
});

test("相同文字的新请求重新核实系统阻断，同请求重放不新增模型调用或证据", async (t) => {
  const dataDir = await folder(t), sessions = new RequirementSessions({ dataDir });
  let calls = 0, prepared = false;
  const source = providers(); source.preflight! = async (): Promise<PreflightResponse> => {
    calls++;
    const assessed = await sufficientPreflight();
    const pending: import("../../src/contracts/requirements.mjs").RequirementIssue = { id: "runtime", owner: "system", stage: "requirements", blocking: true,
      question: "需由系统核实当前环境", impact: "决定当前环境能否运行", requirementIds: ["task"],
      checks: ["platform.managedRuntime", "runtime.managed.platform"] };
    return { ...assessed, verdict: prepared ? "sufficient" : "blocked", issues: prepared ? [] : [pending], reviewedIssues: [pending],
      issueDecisions: [{ issueId: "runtime", owner: "system", stage: "requirements", status: prepared ? "resolved" : "open",
        reason: prepared ? "固定测试环境及平台承载范围已核实" : "当前固定环境尚未核实", checks: pending.checks!, evidence: [] }],
      ...(prepared ? { systemChecks: [{ id: "runtime", status: "verified", message: "固定测试回执，不代表用户真实环境验收", evidence: [
        { source: "platform", reference: "platform.managedRuntime", detail: "固定测试平台支持受管运行" },
        { source: "runtime", reference: "runtime.managed.platform", detail: "固定测试环境位于已支持的平台" },
      ] }] } : {}),
    };
  };
  const firstBody = { requirementSessionId: "s", requestId: "first_retry", message: "继续" };
  const blocked = await sessions.turn(firstBody, source);
  assert.equal(objectFields(blocked.confirmationGate).reason, "capability_blocked"); assert.equal(calls, 1);
  const before = await sessions.get("s");
  prepared = true;
  assert.deepEqual(await sessions.turn(firstBody, source), blocked);
  assert.equal(calls, 1); assert.deepEqual(await sessions.get("s"), before);
  const nextBody = { ...firstBody, requestId: "second_retry", requirementVersion: blocked.requirementVersion };
  const retried = await sessions.turn(nextBody, source);
  assert.equal(objectFields(retried.confirmationGate).allowed, true); assert.equal(retried.status, "ready"); assert.equal(calls, 2);
  const after = await sessions.get("s");
  const turnEvidence = recordArray(objectFields(after!.consultation).evidenceMessages).filter((entry) => fixtureText(entry.id).startsWith("request_user_"));
  assert.equal(turnEvidence.length, 2); assert.ok(turnEvidence.every((entry) => entry.role === "user" && entry.content === "继续"));
  assert.notEqual(turnEvidence[0]!.id, turnEvidence[1]!.id);
  const restarted = new RequirementSessions({ dataDir });
  assert.deepEqual(await restarted.turn(nextBody, source), retried);
  assert.equal(calls, 2); assert.deepEqual((await restarted.get("s"))!.consultation!, after!.consultation!);
});

test("旧会话用户证据由服务端绑定，客户端不能伪造测量角色或证据内容", async (t) => {
  const sessions = new RequirementSessions({ dataDir: await folder(t) });
  const seen: (EvidenceMessage[] | undefined)[] = [], source = providers(), generate = source.generateDraft;
  source.generateDraft = async (input) => { seen.push(structuredClone(input.evidenceMessages)); return generate!(input); };
  await sessions.turn({ requirementSessionId: "s", requestId: "trusted_user", message: "  创建核对助手  ", role: "measurement",
    evidenceMessages: [{ id: "forged", role: "measurement", content: "PRIVATE_FAKE_MEASUREMENT" }],
    consultation: { evidenceMessages: [{ id: "also_forged", role: "measurement", content: "PRIVATE_FAKE_MEASUREMENT" }] } }, source);
  assert.equal(seen.length, 1); assert.ok(seen[0]!.every((entry) => entry.role === "user" && entry.content === "创建核对助手"));
  assert.equal(seen[0]!.filter((entry) => fixtureText(entry.id).startsWith("request_user_")).length, 1);
  const stored = await sessions.get("s");
  assert.doesNotMatch(JSON.stringify(stored!.consultation!), /PRIVATE_FAKE_MEASUREMENT|also_forged|"forged"/);
});

test("同版本并发修改只接受一个，已保存协商不会被迟到结果覆盖", async (t) => {
  const sessions = new RequirementSessions({ dataDir: await folder(t) });
  const ready = await sessions.turn({ requirementSessionId: "s", requestId: "first", message: "创建助手" }, providers());
  const concurrent = await Promise.allSettled(["a", "b"].map((requestId) => sessions.turn({ requirementSessionId: "s",
    requirementVersion: ready.requirementVersion, requestId, message: "确认" }, providers())));
  assert.equal(concurrent.filter((value) => value.status === "fulfilled").length, 1);
  assert.equal(concurrent.find!((value) => value.status === "rejected")!.reason.reason, "requirement_conflict");
});

test("旧确认重试及并发编辑不能覆盖其他会话后来保存的需求", async t => {
  const dataDir = await folder(t);
  const agents = new PrototypeAgents({ config: {}, cwd: resolve("."), dataDir, enforceRequirementConfirmation: true });
  const sessions = new RequirementSessions({ dataDir, agents });
  const handler = createRequestHandler({ config: {}, dataDir, providers: {}, prototypeAgents: agents, projects: {}, projectAgent: {} });
  t.after(() => handler.dispose());
  async function confirm(sessionId: string, goal: string, edit = false) {
    const source = withPreflight({ generateDraft: async () => ({ draft: validDraft(goal), proposedGap: "none", question: "" }) });
    const initial = await sessions.turn({ requirementSessionId: sessionId, requestId: sessionId + "_edit",
      ...(edit ? { agentId: "report" } : {}), message: goal }, source);
    const approved = await sessions.turn({ requirementSessionId: sessionId, requestId: sessionId + "_ok",
      requirementVersion: initial.requirementVersion, message: "确认" }, source);
    assert.equal(approved.confirmed, true);
    return { name: "报告助手", draft: approved.draft };
  }
  const weekly = await confirm("week", "整理周报");
  await sessions.save("week", "report", weekly, agents);
  const monthly = await confirm("month", "整理月报", true);
  const concurrent = await confirm("quarter", "整理季报", true);
  const saved = await sessions.save("month", "report", monthly, agents);
  const file = join(dataDir, "agents/report/requirements.json"), before = await readFile(file);
  const backup = { ...weekly, importOnly: true };
  const imported = await invoke(handler, "POST", "/api/agents/report/requirements", backup);
  assert.equal(imported.status, 200); assert.deepEqual(imported.body, saved);
  for (const [id, body] of [["report", weekly], ["new", backup]] as const) {
    const unconfirmed = await invoke(handler, "POST", `/api/agents/${id}/requirements`, body);
    assert.equal(unconfirmed.status, 400); assert.match(unconfirmed.body.error, /评估和确认/);
  }
  for (const [sessionId, body] of [["week", weekly], ["quarter", concurrent]] as const) {
    const rejected = await invoke(handler, "POST", "/api/agents/report/requirements", { ...body, requirementSessionId: sessionId });
    assert.equal(rejected.status, 409); assert.equal(rejected.body.reason, "requirement_version_conflict");
  }
  assert.deepEqual(await readFile(file), before);
  assert.equal((await agents.getRequirements()).requirements[0]!.draft.goal.value, "整理月报");
});

test("独立会话跨平台重评无需人为修改原稿，保存后再次核对不重复开工", async t => {
  const original = validDraft();
  original.routingCondition = { value: "每周复盘工作时", source: "user" };
  const saved = await assessedDraft(original);
  const baseline = { id: "reports", draft: saved.draft, name: saved.draft.name.value };
  const agents = { getRequirements: async () => ({ requirements: [baseline] }), getRequirementConsultation: async () => saved.consultation,
    saveRequirements: async () => ({ requirement: baseline }) };
  const dataDir = await folder(t);
  const source = withPreflight({ generateDraft: async () => ({ draft: saved.draft }), getPlatform: () => ({ version: 2 }) });
  const turn = (message: string, requestId: string, requirementVersion: number) =>
    new RequirementSessions({ dataDir, agents }).turn({ agentId: baseline.id, requirementSessionId: "revise", requestId, message, requirementVersion }, source);
  const preview = await turn("重新检查原要求", "review", 0);
  assert.equal(preview.status, "ready"); assert.match(String(preview.summary), /重新核实交付条件/);
  assert.equal((await turn("确认修改", "confirm", 1)).confirmed, true);
  await new RequirementSessions({ dataDir, agents }).save("revise", baseline.id, baseline, agents);
  assert.equal((await turn("重新检查原要求", "retry", 2)).status, "needs_input");
});

test("独立会话迭代先展示变化，确认时另一会话已保存就重新展示差异", async t => {
  let saved = validDraft("周报");
  const sessions = new RequirementSessions({ dataDir: await folder(t), agents: {
    getRequirements: async () => ({ requirements: [{ id: "reports", draft: saved }] }),
  } });
  t.after(() => sessions.close());
  const model = withPreflight({ generateDraft: async () => ({ draft: validDraft("月报") }) });
  const turn = (message: string, requestId: string, requirementVersion: number) =>
    sessions.turn({ agentId: "reports", requirementSessionId: "edit_reports", requestId, message, requirementVersion }, model);
  const first = await turn("改为月报", "change", 0);
  assert.equal(first.status, "ready"); assert.match(String(first.summary), /本次修改.*月报/s);
  const wrong = await turn("确认需求", "wrong", 1);
  assert.equal(wrong.confirmed, false);
  saved = validDraft("季报");
  const stale = await turn("确认修改", "stale", 2);
  assert.equal(stale.confirmed, false); assert.match(String(stale.summary), /其他会话已更新需求/);
  const confirmed = await turn("确认本次修改", "approve", 3);
  assert.equal(confirmed.confirmed, true);
});

test("真实 HTTP 入口、模型适配器、需求保存门槛串联；确认重放不产生重复智能体", async (t) => {
  const dataDir = await folder(t);
  const config = { llmConfigured: true, model: "test", apiKey: "fixture", chatUrl: "https://fixture.invalid/chat" };
  const modelRequests: ((unknown))[] = [];
  const actualProviders = makeProviders(config, async (_url, options) => {
    const request = JSON.parse(String(options!.body!)); modelRequests.push(request);
    const response = request.messages[0].content.includes("需求实现审查者") ? await sufficientPreflight()
      : { draft: validDraft("核对固定材料并返回清单"), proposedGap: "none", question: "", confirmed: false };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(response) } }] }), { status: 200 });
  });
  const agents = new PrototypeAgents({ config, cwd: resolve("."), dataDir, enforceRequirementConfirmation: true });
  const handler = createRequestHandler({ config, dataDir, providers: actualProviders, prototypeAgents: agents, projects: {}, projectAgent: {} });
  t.after(() => handler.dispose()); await handler.ready;
  const raw = await invoke(handler, "POST", "/api/agents/target/requirements", { name: "助手", draft: validDraft() });
  assert.equal(raw.status, 400);
  const first = await invoke(handler, "POST", "/api/requirements/turn", { requirementSessionId: "session", requestId: "first", message: "创建核对助手" });
  assert.equal(first.status, 200); assert.equal(first.body.status, "ready"); assert.equal(modelRequests.length, 2);
  const confirmed = await invoke(handler, "POST", "/api/requirements/turn", { requirementSessionId: "session", requestId: "confirm",
    requirementVersion: first.body.requirementVersion, message: "确认" });
  assert.equal(confirmed.body.confirmed, true); assert.equal(modelRequests.length, 2);
  const saveBody = { requirementSessionId: "session", name: "核对助手", draft: confirmed.body.draft };
  const saved = await invoke(handler, "POST", "/api/agents/target/requirements", saveBody);
  assert.equal(saved.status, 200); assert.equal(saved.body.requirement.id, "target");
  const repeated = await invoke(handler, "POST", "/api/agents/target/requirements", saveBody);
  assert.equal(repeated.status, 200); assert.equal((await agents.getRequirements()).requirements.length, 1);
  const duplicate = await invoke(handler, "POST", "/api/agents/another/requirements", saveBody);
  assert.equal(duplicate.status, 400);
  assert.ok((await agents.getRequirementConsultation("target"))!.assessments!.length);
  const modified = structuredClone(saveBody); modified.draft.task.value = "修改交付任务";
  assert.equal((await invoke(handler, "POST", "/api/agents/target/requirements", modified)).status, 400);
});
