import { fixtureText } from "../helpers/m7-test-boundaries.mjs";
import { callFixture } from "../helpers/m7-test-boundaries.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { CHANGE_CONFIRMATION_QUESTION, CONFIRMATION_QUESTION, InputError } from "../../src/requirements/core.mjs";
import { advanceRequirement, prepareRequirement, rememberRequirement, requirementContext } from "../../src/main/main-requirements.mjs";
import { validDraft } from "../helpers/architecture.mjs";
import { assessedDraft, sufficientPreflight } from "../helpers/consultation.mjs";
import { substantiveRequirementHash } from "../../src/requirements/task-spec.mjs";
import { architectureConfirmedContext } from "../../src/architecture/architecture-input-context.mjs";
import type { Consultation, RequirementHandoff } from "../../src/contracts/requirements.mjs";

const providers = { preflight: sufficientPreflight, generateDraft: async (_input?: unknown) => ({ draft: validDraft("核对用户提供的会议记录"), proposedGap: "none", question: "" }) };
const existing = await assessedDraft(validDraft("已有任务"));
const agents = { getRequirements: async () => ({ requirements: [{ id: "existing", name: "已有助手", draft: existing.draft }] }),
  getRequirementConsultation: async () => existing.consultation,
  saveRequirements: async (id: string, input: unknown) => ({ requirement: { id, ...objectFields(input), name: fixtureText(objectFields(input).name), draft: objectFields(input).draft, updatedAt: "2026-10-11T00:00:00Z" } }) };

test("双向沟通可只解释、讨论和比较，原稿和确认凭据不变，不能擅自制作", async () => {
  const base = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "demo", mode: "new" }, agents);
  const ready = await advanceRequirement(base, "整理会议记录", providers, { agents });
  const answer = "这里的清单会逐项列出待办人和截止时间。";
  const reply = await advanceRequirement(ready.requirement, "清单是什么意思？先别定", {
    generateDraft: async () => ({ dialogue: { mode: "discuss", answer }, draft: validDraft("替我发送"), confirmed: true }),
    preflight: async () => assert.fail("讨论不应重跑预评估"),
  }, { agents });
  assert.equal(reply.reply, answer);
  assert.equal(reply.action, undefined);
  assert.deepEqual(reply.requirement.draft, ready.requirement.draft);
  assert.deepEqual(reply.requirement.consultation, ready.requirement.consultation);
  assert.equal(reply.requirement.status, "ready");
  const unsure = await advanceRequirement(reply.requirement, "确认？", {}, { agents });
  assert.equal(unsure.action, undefined);
  assert.match(unsure.reply, /还没有开始制作/);
  assert.deepEqual(unsure.requirement.consultation, ready.requirement.consultation);
  const confirmed = await advanceRequirement(unsure.requirement, "确认", {}, { agents });
  assert.equal(confirmed.action?.type, "build_agent");
});

test("双向沟通从旧草稿插问时修正面板和会话摘要，保留原任务与待定问题", async () => {
  const base = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "legacy", mode: "new" }, agents);
  const task = "把口述公式画成图";
  base.summary = "具体任务待明确";
  base.draft.task = { value: base.summary, source: "inferred" };
  base.draft.taskSpec = { version: 1, items: [{ id: "plot", dimension: "processing", content: task,
    applicability: "applies", critical: true, source: { kind: "user", evidence: [{ messageId: "spoken", quote: task }] } }] };
  base.consultation!.evidenceMessages = [{ id: "spoken", role: "user", content: task }];
  base.question = base.lastQuestion = "想看静态图还是交互图？";
  const reply = await advanceRequirement(base, "交互是啥意思", {
    generateDraft: async () => ({ dialogue: { mode: "discuss", answer: "比如你拖动一个点，就能看到切线跟着转动。" } }),
  });
  assert.equal(objectFields(reply.context.displayFields).task, task);
  assert.ok(reply.requirement.summary.includes(task));
  assert.equal(reply.context.summary, reply.requirement.summary);
  assert.equal(reply.requirement.lastQuestion, base.lastQuestion);
  assert.deepEqual(reply.requirement.draft, base.draft);
});

test("双向沟通解释可以独立保留，依据不成立的修改不能留下或触发预评估", async () => {
  const base = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "bad_change", mode: "new" }, agents);
  const answer = "拖动切点时，切线的角度会随着位置改变。";
  const reply = await advanceRequirement(base, "拖动是什么意思？我只要静态图", {
    generateDraft: async () => ({ dialogue: { mode: "update", answer },
      draft: { ...validDraft("自动播放"), taskSpec: { version: 1, items: [{ id: "play", dimension: "delivery",
        content: "自动播放", applicability: "applies", critical: true,
        source: { kind: "user", evidence: [{ messageId: "absent", quote: "自动播放" }] } }] } } }),
    preflight: async () => assert.fail("无依据的变更不能评估"),
  }, { agents });
  assert.ok(reply.reply.startsWith(answer));
  assert.match(reply.reply, /未生效/);
  assert.deepEqual(reply.requirement.draft, base.draft);
  assert.deepEqual(reply.requirement.consultation, base.consultation);
  assert.equal(reply.action, undefined);
});

test("双向沟通在迭代时先回答再采纳明确限制，用户要求暂停时不抢先评估", async () => {
  const base = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "edit", agentId: "existing", mode: "edit" }, agents);
  const answer = "粘贴正文就能读到内容，不需要上传。", message = "为什么要上传？只允许粘贴，先别继续";
  const mixed = await advanceRequirement(base, message, {
    generateDraft: async ({previousDraft}) => ({ draft: { ...previousDraft, inputSource: { value: "只允许粘贴", source: "user" } },
      dialogue: { mode: "pause", answer }, answeredPoint: "source", proposedGap: "none" }),
    preflight: async () => assert.fail("暂停时不跑预评估"),
  }, { agents });
  assert.ok(mixed.reply.startsWith(answer));
  assert.match(mixed.reply, /只允许粘贴/);
  assert.equal(mixed.requirement.draft.inputSource.value, "只允许粘贴");
  assert.equal(mixed.requirement.status, "needs_input");
  assert.equal(mixed.requirement.confirmationQuestion, null);
  assert.equal(mixed.action, undefined);
});

test("草稿身份按对话和幂等请求生成，明确新建不会覆盖先前 Agent", async () => {
  const input = { record: {}, conversationId: "one", mutationId: "activation", mode: "new" };
  const one = await prepareRequirement(input, agents), same = await prepareRequirement(input, agents);
  const other = await prepareRequirement({ ...input, conversationId: "two" }, agents);
  assert.equal(one.agentId, same.agentId); assert.notEqual(one.agentId, other.agentId);
  const record = {}; rememberRequirement(record, one);
  const later = await prepareRequirement({ ...input, record, mutationId: "second" }, agents); rememberRequirement(record, later);
  assert.notEqual(one.agentId, later.agentId); assert.equal(objectFields(objectFields(record).requirements).length, 2);
  assert.equal(objectFields(objectFields(record).requirement).agentId, later.agentId);
});

test("原需求确认规则保持，未确认不保存，明确确认保存同一身份和实际需求对象", async () => {
  let saved = 0, generated = 0;
  const customAgents = { ...agents, async saveRequirements(id: string, input: unknown) { saved++; return agents.saveRequirements(id, input); } };
  const draft = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "new", mode: "new" }, customAgents);
  const drafted = await advanceRequirement(draft, "创建一个会议助手", { preflight: sufficientPreflight, generateDraft: async (input) => { generated++; return providers.generateDraft(input); } }, { agents: customAgents });
  assert.equal(drafted.requirement.status, "ready"); assert.equal(drafted.requirement.lastQuestion, CONFIRMATION_QUESTION);
  assert.equal(saved, 0); assert.ok(drafted.reply.endsWith(CONFIRMATION_QUESTION));
  const confirmed = await advanceRequirement(drafted.requirement, "确认需求", { generateDraft: async () => { throw new Error("明确确认不应请求模型"); } }, { agents: customAgents });
  assert.equal(confirmed.requirement.agentId, draft.agentId); assert.equal(confirmed.requirement.status, "needs_build");
  assert.equal(confirmed.context!.savedRequirement!.id, draft.agentId); assert.equal(confirmed.action!.requirement.id, draft.agentId);
  assert.equal(confirmed.source!.type, "agent_created"); assert.equal(saved, 1); assert.equal(generated, 1);
  assert.doesNotMatch(confirmed.reply, /确认需求并开始制作吗|Agent 要解决的问题/);
  assert.equal(draft.confirmed, false); assert.equal(drafted.requirement.confirmed, false);
});

test("迭代复用保存的 Agent 身份，没有改动时不再次提交制作", async () => {
  const loaded = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "edit", agentId: "existing", mode: "edit" }, agents);
  assert.equal(loaded.agentId, "existing"); assert.equal(loaded.mode, "edit"); assert.equal(loaded.draft.goal.value, "已有任务");
  const unchanged = await advanceRequirement(loaded, "确认", providers, { agents });
  assert.equal(unchanged.action, undefined); assert.equal(unchanged.requirement.confirmed, false);
  assert.equal(unchanged.context.confirmationQuestion, null);
  const edit = await advanceRequirement(loaded, "改成核对用户提供的会议记录", providers, { agents });
  assert.equal(edit.requirement.lastQuestion, CHANGE_CONFIRMATION_QUESTION);
  const confirmed = await advanceRequirement(edit.requirement, "确认", providers, { agents });
  assert.equal(confirmed.source!.type, "agent_updated"); const record = {}; rememberRequirement(record, confirmed.requirement);
  const reopened = await prepareRequirement({ record, conversationId: "one", mutationId: "edit_again", agentId: "existing", mode: "edit" }, agents);
  assert.equal(reopened.agentId, "existing"); assert.equal(reopened.confirmed, false); assert.equal(reopened.lastQuestion, null);
  assert.equal(requirementContext!(reopened)!.needsBuild, false); assert.equal(objectFields(objectFields(record).requirement).confirmed, true);
});

test("正文未变时，新的平台评估先展示再确认，等价评估不重复制作", async () => {
  const loaded = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "edit", agentId: "existing", mode: "edit" }, agents);
  let calls = 0;
  const updated = { getPlatform: () => ({ version: 2 }), preflight: async () => { calls++; return sufficientPreflight(); },
    generateDraft: async () => assert.fail("不应让模型重新整理已有草稿") };
  const preview = await advanceRequirement(loaded, "确认", updated, { agents });
  assert.equal(preview.action, undefined);
  assert.equal(preview.requirement.lastQuestion, CHANGE_CONFIRMATION_QUESTION);
  assert.match(preview.reply, /重新核实交付条件/);
  const confirmed = await advanceRequirement(preview.requirement, "确认修改", updated, { agents });
  assert.equal(confirmed.action?.agentId, "existing");
  assert.equal(calls, 1);
  const same = structuredClone(loaded);
  same.consultation!.assessments[0]!.id = "same_conditions_new_request";
  assert.deepEqual(requirementContext(same)!.changes, []);
  assert.equal((await advanceRequirement(same, "确认", providers, { agents })).action, undefined);
});

test("返需只补充逐字依据时仍能确认并将新决定交给架构，重新打开不重复提交", async () => {
  const answer = "逐项完整覆盖全部输入，不允许抽样";
  const question = "交付结果需要逐项完整覆盖，还是允许抽样？";
  const handoff: RequirementHandoff = { id: "coverage", requirementHash: substantiveRequirementHash(existing.draft), architectureVersion: 2,
    issues: [{ id: "choice", owner: "user", blocking: true, question, impact: "影响输出覆盖范围", requirementIds: ["task"] }] };
  let persisted: Consultation | undefined;
  const api = { ...agents, getRequirementHandoff: async () => handoff,
    async saveRequirements(id: string, input: unknown, options?: { consultation?: unknown }) {
      persisted = options?.consultation as Consultation;
      return agents.saveRequirements(id, input);
    } };
  const loaded = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "edit", agentId: "existing", mode: "edit" }, api);
  const preview = await advanceRequirement(loaded, answer, {
    generateDraft: async () => ({ draft: structuredClone(existing.draft), proposedGap: "none" }),
    preflight: async () => ({ ...await sufficientPreflight(), issueDecisions: [{ issueId: "choice", status: "resolved",
      reason: "用户已明确覆盖标准", evidence: [{ messageId: "answer", quote: answer }] }] }),
  }, { agents: api, evidenceMessages: [{ id: "answer", role: "user", content: answer }] });
  assert.equal(preview.action, undefined);
  assert.equal(preview.requirement.lastQuestion, CHANGE_CONFIRMATION_QUESTION);
  assert.ok(preview.reply.includes(question)); assert.ok(preview.reply.includes(answer));
  const approved = await advanceRequirement(preview.requirement, "确认", providers, { agents: api });
  assert.equal(approved.action?.agentId, "existing");
  const context = await architectureConfirmedContext(approved.requirement.draft, persisted, {});
  assert.deepEqual(context?.resolvedChoices.map(choice => choice.id), ["choice"]);
  const reopened = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "reopen", agentId: "existing", mode: "edit" },
    { ...agents, getRequirementConsultation: async () => persisted ?? null });
  assert.equal((await advanceRequirement(reopened, "确认", providers, { agents: api })).action, undefined);
});

test("显式迭代已确认草稿读取另一会话保存的新需求，确认不会回写旧版本", async () => {
  const original = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "edit", agentId: "existing", mode: "edit" }, agents);
  const proposal = await advanceRequirement(original, "改成核对用户提供的会议记录", providers, { agents });
  const confirmed = await advanceRequirement(proposal.requirement, "确认修改", providers, { agents });
  const record = {}; rememberRequirement(record, confirmed.requirement); const before = structuredClone(record);
  const updated = await assessedDraft(validDraft("另一会话已确认的新任务"));
  const latest = { id: "existing", name: "新的助手需求", draft: updated.draft };
  let reads = 0, saved;
  const currentAgents = { async getRequirements() { reads++; return { requirements: [latest] }; },
    getRequirementConsultation: async () => updated.consultation,
    async saveRequirements(id: string, input: unknown) { saved = { id, ...objectFields(structuredClone(input)), name: fixtureText(objectFields(input).name), draft: objectFields(input).draft }; return { requirement: saved }; } };
  const edited = await prepareRequirement({ record, conversationId: "one", mutationId: "edit_again", agentId: "existing", mode: "edit" }, currentAgents);
  assert.equal(reads, 1); assert.equal(edited.agentId, "existing"); assert.deepEqual(edited.draft, latest.draft);
  assert.deepEqual(edited.savedRequirement, latest); assert.equal(edited.confirmed, false); assert.equal(edited.status, "ready");
  assert.equal(edited.version, confirmed.requirement.version + 1); assert.equal(edited.createdAt, confirmed.requirement.createdAt);
  const noChange = await advanceRequirement(edited, "确认修改", { generateDraft: async () => assert.fail("确认不请求需求重写模型") }, { agents: currentAgents });
  assert.equal(noChange.action, undefined); assert.equal(saved, undefined); assert.deepEqual(record, before);
});

test("重新打开有完整业务轮廓但缺预评估的旧稿时，先评估再展示确认", async () => {
  const legacy = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "legacy", agentId: "existing", mode: "edit" },
    { ...agents, getRequirementConsultation: async () => null });
  assert.equal(legacy.status, "needs_input"); assert.equal(legacy.confirmationQuestion, null);
  await assert.rejects(advanceRequirement(legacy, "确认需求", providers, { agents }), { reason: "requirement_not_ready" });
  const reviewed = await advanceRequirement(legacy, "需要按新的目标整理", providers, { agents });
  assert.equal(reviewed.requirement.status, "ready"); assert.equal(reviewed.requirement.confirmed, false);
});

test("显式迭代保留当前会话未确认的修改，不用已保存版本覆盖工作草稿", async () => {
  const local = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "edit", agentId: "existing", mode: "edit" }, agents);
  local.draft = validDraft("尚未确认的本地修改"); const record = {}; rememberRequirement(record, local);
  const before = structuredClone(record);
  const edited = await prepareRequirement({ record, conversationId: "one", mutationId: "resume_edit", agentId: "existing", mode: "edit" }, {
    getRequirements: async () => assert.fail("未确认的本地草稿不应重新加载已保存需求"),
  });
  assert.deepEqual(edited.draft, local.draft); assert.equal(edited.agentId, local.agentId);
  assert.equal(edited.version, local.version); assert.equal(edited.confirmed, false); assert.deepEqual(record, before);
});

test("正式迭代只确认相对已保存版本的增删改，确认后仍完整交付同一助手", async () => {
  const base = validDraft("这个旧目标已经确认");
  base.constraints = [{ text: "保留原文证据", source: "user" }, { text: "分两栏", source: "user" }];
  const saved = { id: "existing", name: base.name.value, draft: base };
  const api = { ...agents, getRequirements: async () => ({ requirements: [saved] }) };
  const edit = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "open", agentId: saved.id, mode: "edit" }, api);
  const changed = structuredClone(base);
  changed.deliverable.value += "，附上行动清单";
  changed.constraints.pop(); changed.constraints.push({ text: "保留负责人", source: "user" });
  const result = await advanceRequirement(edit, "附上行动清单，保留负责人，取消分栏", {
    preflight: sufficientPreflight, generateDraft: async () => ({ draft: changed, proposedGap: "none", question: "" }),
  }, { agents: api });
  assert.deepEqual(result.context.changes, ["补充输出：附上行动清单", "新增工作约束：保留负责人", "移除工作约束：分两栏"]);
  assert.doesNotMatch(result.reply, /这个旧目标|保留原文证据|核心使用场景|确认需求并开始制作吗/);
  assert.ok(result.reply.endsWith(CHANGE_CONFIRMATION_QUESTION));
  assert.equal(result.action, undefined);
  const wrong = await advanceRequirement(result.requirement, "确认需求", {
    generateDraft: async () => assert.fail("新建确认词不能确认迭代，也不重写需求"),
  }, { agents: api });
  assert.equal(wrong.action, undefined); assert.equal(wrong.requirement.confirmed, false);
  assert.ok(wrong.reply.endsWith(CHANGE_CONFIRMATION_QUESTION));
  const approved = await advanceRequirement(wrong.requirement, "确认修改", {
    generateDraft: async () => assert.fail("确认当前差异不重写需求"),
  }, { agents: api });
  assert.equal(approved.action?.agentId, "existing"); assert.equal(approved.requirement.draft.goal.value, base.goal.value);
  assert.deepEqual(approved.requirement.draft.constraints, changed.constraints);
});

test("另一会话在确认前保存了需求，会先展示最新差异，再接受确认", async () => {
  const base = validDraft("整理会议"), newer = structuredClone(base);
  newer.constraints.push({ text: "保留发言人", source: "user" });
  const api = { ...agents, getRequirements: async () => ({ requirements: [{ id: "existing", name: base.name.value, draft: base }] }) };
  const opened = await prepareRequirement({ record: {}, conversationId: "chat", mutationId: "open", agentId: "existing", mode: "edit" }, api);
  const candidate = structuredClone(base); candidate.deliverable.value += "，附术语表";
  const proposal = await advanceRequirement(opened, "附术语表", { ...providers, generateDraft: async () => ({ draft: candidate, proposedGap: "none", question: "" }) }, { agents: api });
  const latest = { id: "existing", name: newer.name.value, draft: newer };
  const conflict = await advanceRequirement(proposal.requirement, "确认修改", providers, { agents: { getRequirements: async () => ({ requirements: [latest] }),
    saveRequirements: async (_id, _input, options) => {
      assert.deepEqual(options?.expectedDraft, base); throw Object.assign(new InputError("其他窗口更新了需求"), { reason: "requirement_version_conflict" });
    } } });
  assert.equal(conflict.action, undefined); assert.equal(conflict.requirement.confirmed, false);
  assert.match(conflict.reply, /移除工作约束：保留发言人/); assert.match(conflict.reply, /补充输出：附术语表/);
  const approved = await advanceRequirement(conflict.requirement, "确认修改", providers, { agents: { ...api,
    saveRequirements: async (id, input, options) => { assert.deepEqual(options?.expectedDraft, newer); return agents.saveRequirements(id, input); } } });
  assert.equal(approved.action?.agentId, latest.id);
});

test("取消、模型错误和无效输入不改变旧草稿，不保存 Agent", async () => {
  const draft = await prepareRequirement({ record: {}, conversationId: "one", mutationId: "new", mode: "new" }, agents), snapshot = structuredClone(draft);
  const controller = new AbortController(); let saved = 0;
  const noSave = { ...agents, async saveRequirements() { saved++; throw new Error("不可保存"); } };
  await assert.rejects(callFixture(advanceRequirement, undefined, [draft, "创建助手", { generateDraft: async () => { controller.abort(); return providers.generateDraft(); } }, { agents: noSave, signal: controller.signal }]), { name: "AbortError" });
  await assert.rejects(callFixture(advanceRequirement, undefined, [draft, "创建助手", { generateDraft: async () => { throw new Error("模型故障"); } }, { agents: noSave }]), /模型故障/);
  await assert.rejects(callFixture(advanceRequirement, undefined, [draft, "过".repeat(12001), providers, { agents: noSave }]), InputError);
  assert.deepEqual(draft, snapshot); assert.equal(saved, 0);
});
