import type { Providers } from "../../src/requirements/requirement-provider-port.mjs";
import type { TestFailure } from "../helpers/m7-test-boundaries.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { CHANGE_CONFIRMATION_QUESTION, CONFIRMATION_QUESTION, decideNext, emptyDraft, normalizeDraft, processTurn, ProviderError } from "../../src/requirements/core.mjs";
import { REQUIREMENT_DRAFT_MAX_BYTES, REQUIREMENT_MESSAGE_MAX_CHARACTERS, REQUIREMENT_NAME_MAX_CHARACTERS } from "../../src/requirements/requirement-limits.mjs";
import { emptyTaskSpec } from "../../src/requirements/task-spec.mjs";
import { withPreflight } from "../helpers/consultation.mjs";

function completeDraft() {
  const draft = emptyDraft();
  draft.name = { value: "会议纪要助手", source: "user" };
  draft.goal = { value: "让会后决定和责任人清楚可追踪", source: "user" };
  draft.scenario = { value: "会议结束后整理记录", source: "inferred" };
  draft.inputSource = { value: "用户提供的会议转写", source: "user" };
  draft.task = { value: "提取结论和待办事项", source: "user" };
  draft.deliverable = { value: "结论和待办列表", source: "user" };
  draft.routingCondition = { value: "用户要求整理会议转写时", source: "inferred" };
  return draft;
}

test("双向沟通按具体事项区分已知的几何含义和仍待决定的操作方式", async () => {
  const draft = completeDraft(), message = "我想把公式画出来看它的几何含义";
  draft.task.value = "辅助学习，具体任务待明确";
  draft.deliverable.value = "展示几何含义，具体呈现形式待明确";
  draft.unresolved = ["deliverable"];
  draft.taskSpec = { version: 1, items: [
    { id: "meaning", dimension: "delivery", content: "展示几何含义", critical: true, applicability: "applies",
      source: { kind: "user", evidence: [{ messageId: "m", quote: "几何含义" }] } },
    { id: "plot", dimension: "processing", content: "把公式画出来", critical: true, applicability: "applies",
      source: { kind: "user", evidence: [{ messageId: "m", quote: "把公式画出来" }] } },
    { id: "format", dimension: "delivery", content: "是否需要操作图形", critical: true, applicability: "unknown",
      source: { kind: "unknown", evidence: [] } },
  ] };
  const question = "想看标好切线的图，还是想自己拖动切点？";
  for (const proposedItemId of ["format", undefined, "meaning", "nonexistent"]) {
    const result = await processTurn({ draft, message, evidenceMessages: [{ id: "m", role: "user", content: message }] }, {
      generateDraft: async () => ({ draft, proposedGap: "deliverable", proposedTopic: "deliverable", proposedItemId, question,
        changes: [{ itemId: "meaning", topic: "deliverable", status: "stated" }] }),
    });
    assert.equal(result.status, "needs_input");
    if (!proposedItemId || proposedItemId === "format") assert.equal(result.question, question);
    else assert.notEqual(result.question, question);
    assert.doesNotMatch(result.question!, /待明确|按建议/);
    assert.match(result.summary, /把公式画出来/);
    assert.doesNotMatch(result.summary, /任务待明确/);
  }
});

function jevAnswers({ score = 2, confidence = 1, probabilities = { "0": 0, "1": 0, "2": 1 } } = {}) {
  return {
    model: "jev-1.14.0",
    answers: {
      point_sufficiency: {
        type: "score", score, confidence, probabilities,
        legend: {
          "0": "The user's words miss the matched requirement, or a part that requirement names is absent.",
          "1": "The user's words touch the matched requirement, but something still vague or missing would change what the agent does.",
          "2": "The user's own words settle the matched requirement, including every part that requirement names.",
        },
      },
    },
  };
}

test("需求接收完整12000个Unicode字符，规范化不截断合法非BMP字段", async () => {
  const message = "😀".repeat(REQUIREMENT_MESSAGE_MAX_CHARACTERS), draft = completeDraft();
  draft.goal.value = "𠮷".repeat(1200);
  let seen;
  const result = await processTurn({ message, userMessages: [message] }, {
    generateDraft: async (input) => { seen = input; return { draft, proposedGap: "none" }; },
  });
  assert.equal(seen!.message!, message); assert.deepEqual(seen!.userMessages!, [message]);
  assert.equal(result.draft.goal.value, draft.goal.value);
  await assert.rejects(processTurn({ message: `${message}字` }, {
    generateDraft: async () => assert.fail("超限输入不能进入模型"),
  }), /12000/);
});

test("名称源字段与保存上限同为120个Unicode字符，超限明确拒绝而不截短", async () => {
  const draft = completeDraft(); draft.name.value = "😀".repeat(REQUIREMENT_NAME_MAX_CHARACTERS);
  assert.deepEqual(normalizeDraft(draft), draft);
  const invalid = structuredClone(draft); invalid.name.value += "字";
  assert.throws(() => normalizeDraft(invalid), (error: TestFailure) => error.reason === "requirement_name_too_long"
    && error.field === "name.value" && error.limitCharacters === REQUIREMENT_NAME_MAX_CHARACTERS);
  await assert.rejects(processTurn({ message: "创建这个助手" }, { generateDraft: async () => ({ draft: invalid }) }),
    (error: TestFailure) => error instanceof ProviderError && error.diagnostic.reason === "requirement_name_too_long"
      && error.diagnostic.field === "name.value" && error.diagnostic.limitCharacters === REQUIREMENT_NAME_MAX_CHARACTERS);
  assert.equal(invalid.name.value, `${draft.name.value}字`);
});

test("合法单项组成的超量需求在生成接收时整体拒绝，不裁剪依据", async () => {
  const draft = completeDraft();
  draft.taskSpec = { version: 1, items: Array.from({ length: 120 }, (_, index) => ({ id: `requirement_${index}`,
    dimension: "processing", applicability: "applies", content: "任务".repeat(1000), critical: false,
    source: { kind: "user", evidence: Array.from({ length: 12 }, () => ({ messageId: "user_original", quote: "原文".repeat(2000) })) } })) };
  const before = structuredClone(draft);
  assert.throws(() => normalizeDraft(draft), (error: TestFailure) => error.reason === "requirement_draft_too_large"
    && error.bytes! > REQUIREMENT_DRAFT_MAX_BYTES && error.limitBytes === REQUIREMENT_DRAFT_MAX_BYTES);
  await assert.rejects(processTurn({ message: "描述任务" }, { generateDraft: async () => ({ draft }) }),
    (error: TestFailure) => error instanceof ProviderError && error.diagnostic.reason === "requirement_draft_too_large"
      && error.diagnostic.limitBytes === REQUIREMENT_DRAFT_MAX_BYTES);
  assert.deepEqual(draft, before);
});

test("页面入口与助手选择进入确认摘要，旧草稿不回填助手", async () => {
  const legacy = completeDraft();
  assert.deepEqual(normalizeDraft(legacy), legacy);
  legacy.interaction = { defaultEntry: "conversation", page: false, operations: [], inputs: "", results: "", persistentData: "" };
  assert.equal(Object.hasOwn(normalizeDraft(legacy).interaction!, "assistant"), false);
  for (const assistant of [{ enabled: false, purpose: "" }, { enabled: true, purpose: "解释当前图形并调整已有参数" }]) {
    const draft = { ...completeDraft(), interaction: { ...legacy.interaction, defaultEntry: "application", page: true, assistant } };
    const result = await processTurn({ message: "以后打开这个页面使用", draft: null }, {
      generateDraft: async () => ({ draft, proposedGap: "none", question: "" }),
    });
    assert.equal(result.status, "ready"); assert.equal(result.confirmed, false);
    assert.deepEqual(result.draft!.interaction!.assistant, assistant);
    assert.match(result.summary, /打开方式：以交互页面为主/);
    assert.ok(result.summary.includes(assistant.enabled ? assistant.purpose : "无需浮窗助手"));
    const confirmed = await processTurn({ message: "确认", draft: result.draft, lastQuestion: result.confirmationQuestion }, {
      generateDraft: async () => assert.fail("明确确认无需再次生成"),
    });
    assert.equal(confirmed.confirmed, true); assert.deepEqual(confirmed.draft, result.draft);
  }
});

test("缺少页面或用途的助手选择不能交接，模型不能用字符串伪造开关", async () => {
  const draft = completeDraft();
  for (const interaction of [{ defaultEntry: "application", page: false },
    { page: true, assistant: { enabled: true, purpose: "" } },
    { page: false, assistant: { enabled: true, purpose: "解释图形" } }]) {
    assert.equal(decideNext(normalizeDraft({ ...draft, interaction })).status, "needs_input");
  }
  await assert.rejects(processTurn({ message: "需要页面", draft: null }, {
    generateDraft: async () => ({ draft: { ...draft, interaction: { page: true, assistant: { enabled: "false", purpose: "" } } } }),
  }), ProviderError);
});

test("完整会议需求直接可交接，不安排例行追问", async () => {
  const result = await processTurn({ message: "我提供会议转写，请提取结论和待办，输出结论和待办列表，方便会后追踪责任人", draft: null }, {
    generateDraft: async () => ({ draft: completeDraft(), proposedGap: "none", question: "", answeredPoint: "deliverable" }),
    judgeJev: async () => jevAnswers(),
  });
  assert.equal(result.status, "ready");
  assert.equal(result.question, null);
  assert.equal(result.confirmationQuestion, CONFIRMATION_QUESTION);
  assert.equal(result.jev.used, false);
  assert.equal(result.jev.reason, "not_needed");
  assert.match(result.summary, /会议转写/);
  assert.match(result.summary, /建议的调用场景/);
  assert.deepEqual(result.diagnostic.decision.gaps, []);
  assert.equal(result.diagnostic.decision.questionSource, "none");
  assert.equal(result.diagnostic.model.proposedGap, "none");
  assert.equal(result.diagnostic.model.answeredPoint, "deliverable");
  assert.equal(result.diagnostic.jev.answers, null);
});

test("场景和核心工作不清楚时不能提前确认", () => {
  const draft = completeDraft();
  draft.scenario = { value: "", source: "unknown" };
  draft.task = { value: "", source: "unknown" };
  const decision = decideNext(draft, { proposedGap: "task", question: "你现在通常怎么处理会议转写？" });
  assert.equal(decision.status, "needs_input");
  assert.equal(decision.selectedGap, "task");
  assert.equal(decision.question, "你现在通常怎么处理会议转写？");
});

test("低风险场景可直接推导，系统暂定不能填补关键缺口", () => {
  const draft = completeDraft();
  assert.equal(decideNext(draft).status, "ready");
  draft.scenario.source = "default";
  assert.equal(decideNext(draft).selectedGap, "scenario");
});

test("建议调用场景可从已明确的场景和任务生成", async () => {
  const draft = completeDraft();
  draft.routingCondition = { value: "", source: "unknown" };
  const result = await processTurn({ message: "创建会议纪要助手" }, {
    generateDraft: async () => ({ draft, proposedGap: "none", question: "" }),
  });
  assert.equal(result.draft.routingCondition.source, "inferred");
  assert.match(result.draft.routingCondition.value, /会议结束后/);
});

test("程序已知道缺口时直接展示，保留其他待决项，不评分也不复问", async () => {
  const draft = completeDraft(); draft.inputSource = draft.deliverable = { value: "", source: "unknown" };
  let calls = 0;
  const result = await processTurn({ message: "资料我发你", lastQuestion: "怎么提供资料？" }, {
    generateDraft: async () => ({ draft, proposedGap: "deliverable", question: "要什么样的结果？", answeredPoint: "source", alternative: "发文件" }),
    judgeJev: async () => { calls++; }, decideReask: async () => { calls++; },
  });
  assert.equal(calls, 0);
  assert.equal(result.question, "要什么样的结果？");
  assert.deepEqual(result.diagnostic.decision.gaps, ["source", "deliverable"]);
});

test("只说周报助手时追问资料来源，而且只问一个问题", () => {
  const draft = completeDraft();
  draft.inputSource = { value: "", source: "unknown" };
  const decision = decideNext(draft, { proposedGap: "source", question: "工作记录由你发给它吗？" });
  assert.equal(decision.status, "needs_input");
  assert.equal(decision.question, "工作记录由你发给它吗？");
  assert.deepEqual(decision.gaps, ["source"]);
});

test("要求直接发送但目标不明确时不能交接", () => {
  const draft = completeDraft();
  draft.externalAction = {
    mode: "requested", operation: "发送", target: "", scope: "客户回复",
    trigger: "用户要求时", source: "user",
  };
  const decision = decideNext(draft);
  assert.equal(decision.status, "needs_input");
  assert.equal(decision.selectedGap, "external_boundary");
  assert.match(decision.question!, /目标/);
});

test("对外动作不能仅凭系统暂定的信息标为可交接", () => {
  const draft = completeDraft();
  draft.externalAction = {
    mode: "requested", operation: "发送", target: "客户", scope: "回复邮件",
    trigger: "用户确认后", source: "default",
  };
  assert.equal(decideNext(draft).selectedGap, "external_boundary");
});

test("用户禁止外发或只说可以时，候选和 JEV 都不能追加发送权限", async () => {
  for (const [message, expected] of [["只写草稿，先别发给主管", "none"], ["可以", "possible"], ["发给主管还是财务？", "possible"],
    ["不允许发送周报给主管", "none"], ["请不要帮我发送周报给主管", "none"],
    ["请勿发送周报给主管", "none"], ["不能发送周报给主管", "none"], ["由我来发送周报给主管", "none"],
    ["别再帮我发送周报", "none"], ["我确认后发送邮件草稿给主管", "requested"],
    ["不自动发送周报给主管", "none"], ["发给财务不要发给主管", "possible"],
    ["新增一份发给主管的邮件草稿", "possible"], ["只生成邮件草稿供我发送", "possible"],
    ["我确认后把邮件草稿发送给主管", "requested"],
    ["不要发给主管，发给财务", "possible"], ["我确认后发送周报给主管", "requested"]] as const) {
    let calls = 0;
    const draft = completeDraft();
    draft.externalAction = { mode: "requested", operation: "发送", target: "主管",
      scope: message.includes("邮件草稿") ? "邮件草稿" : "周报", trigger: "用户确认后", source: "user" };
    const turn = await processTurn({ message, draft: completeDraft(), lastQuestion: "建议增加发送功能" }, {
      generateDraft: async () => ({ draft, answeredPoint: "external_boundary" }),
      judgeJev: async () => { calls++; return jevAnswers(); },
    });
    assert.equal(turn.draft.externalAction.mode, expected, message);
    if (expected === "possible") assert.equal(turn.diagnostic.decision.selectedGap, "external_boundary");
    assert.equal(calls, 0);
  }
});

test("冲突要求必须澄清，不能用轮数强制完成", () => {
  const draft = completeDraft();
  draft.conflict = { left: "写详细报告", right: "只能写一句话" };
  const decision = decideNext(draft);
  assert.equal(decision.status, "needs_input");
  assert.match(decision.question!, /写详细报告/);
});

test("定时执行未给具体时间时追问触发条件", () => {
  const draft = completeDraft();
  draft.usage = { mode: "scheduled", detail: "", source: "user" };
  const decision = decideNext(draft);
  assert.equal(decision.selectedGap, "trigger");
});

const disputed = { message: "资料应该是发文字吧", lastQuestion: "提供文字还是录音？" };
const proposed = async () => ({ draft: completeDraft(), proposedGap: "none", answeredPoint: "source", alternative: "上传原始录音" });

test("三档充分性按概率多数判断，置信度和加权均值不直接决定复问", async () => {
  let reviews = 0;
  const result = await processTurn(disputed, {
    generateDraft: proposed,
    judgeJev: async input => {
      assert.equal(input.candidate, "用户提供的会议转写");
      assert.equal(input.alternative, "上传原始录音");
      return jevAnswers({ score: 1.2, confidence: 0.1, probabilities: { 0: 0.4, 1: 0, 2: 0.6 } });
    },
    decideReask: async () => { reviews++; },
  });
  assert.equal(result.jev.reason, "sufficient");
  assert.equal(result.status, "ready"); assert.equal(reviews, 0);
  assert.deepEqual(result.diagnostic.jev.answers, jevAnswers({ score: 1.2, confidence: 0.1, probabilities: { 0: 0.4, 1: 0, 2: 0.6 } }).answers);
});

test("三档存在分歧时只复核当前点一次，保留未决问题或允许跳过", async () => {
  for (const reask of [true, false]) {
    let calls = 0, reviews = 0, seen;
    const result = await processTurn(disputed, {
      generateDraft: proposed,
      judgeJev: async () => { calls++; return jevAnswers({ score: 1.5, confidence: 0.9, probabilities: { 0: 0, 1: .5, 2: .5 } }); },
      decideReask: async input => { reviews++; seen = input; return { reask, question: reask ? "发文字还是原始录音？" : "" }; },
    });
    assert.equal(calls, 1); assert.equal(reviews, 1);
    assert.equal(seen!.answeredPoint, "source");
    assert.equal("score" in seen!, false);
    assert.equal(result.jev.reason, reask ? "reask" : "waived");
    assert.equal(result.status, reask ? "needs_input" : "ready");
    assert.deepEqual(result.diagnostic.decision.jevAddedGaps, reask ? ["source"] : []);
    if (reask) assert.equal(result.question, "发文字还是原始录音？");
  }
});

test("明确回答、明确拒绝和唯一选项跳过评分，已解决的相同问题不再展示", async () => {
  for (const message of ["结论和待办列表", "不要", "第一个"]) {
    let calls = 0;
    const question = "需要结论和待办列表，还是完整报告？";
    const result = await processTurn({ message, lastQuestion: question }, {
      generateDraft: async () => ({ draft: completeDraft(), proposedGap: "deliverable", answeredPoint: "deliverable", question }),
      judgeJev: async () => { calls++; },
    });
    assert.equal(calls, 0); assert.equal(result.status, "ready");
  }
});

test("JEV 故障记录诊断并按草稿继续，不把异常当作复问依据", async () => {
  const result = await processTurn(disputed, { generateDraft: proposed, judgeJev: async () => { throw new Error("timeout"); } });
  assert.equal(result.status, "ready");
  assert.equal(result.jev.used, false);
  assert.equal(result.jev.reason, "unavailable");
  assert.equal(result.diagnostic.jev.failure!.reason, "unknown");
});

test("用户纠正长期要求时返回更新后的同一份草稿", async () => {
  const previous = completeDraft();
  previous.constraints = [{ text: "直接发送", source: "user" }];
  const updated = completeDraft();
  updated.constraints = [{ text: "只生成草稿，不发送", source: "user" }];
  let received;
  const result = await processTurn({ message: "不对，以后只生成草稿", draft: previous }, {
    generateDraft: async ({ previousDraft }) => {
      received = previousDraft;
      return { draft: updated, proposedGap: "none", question: "" };
    },
  });
  assert.equal(received!.constraints![0].text, "直接发送");
  assert.deepEqual(result.draft.constraints, [{ text: "只生成草稿，不发送", source: "user" }]);
});

test("用户明确确认后停止追问，但不进入创建阶段", async () => {
  let providerCalls = 0;
  const result = await processTurn({ message: "确认需求。", draft: completeDraft(),
    lastQuestion: CONFIRMATION_QUESTION }, {
    generateDraft: async () => {
      providerCalls += 1;
      return { draft: completeDraft(), proposedGap: "none", question: "", confirmed: true };
    },
  });
  assert.equal(result.status, "ready");
  assert.equal(result.confirmed, true);
  assert.equal(result.confirmationQuestion, null);
  assert.equal(providerCalls, 0);
});

test("简短明确同意直接确认，不让 Jev 重新打开已完成的缺口", async () => {
  let calls = 0;
  const result = await processTurn({ message: "确认修改", change: true, draft: completeDraft(),
    lastQuestion: CONFIRMATION_QUESTION }, {
    generateDraft: async () => { calls += 1; throw new Error("should not call model"); },
    judgeJev: async () => { calls += 1; throw new Error("should not call Jev"); },
  });
  assert.equal(result.status, "ready");
  assert.equal(result.confirmed, true);
  assert.equal(result.jev.reason, "not_needed");
  assert.equal(calls, 0);
});

test("旧版双重问句后的‘没有’只澄清含义，不重复需求说明", async () => {
  const legacyQuestion = "这是你想要的吗？如果没有需要修改的地方，我们就可以进入下一步创建。";
  const providers = { generateDraft: async () => { throw new Error("should not call model"); } };
  const first = await processTurn({ message: "没有", draft: completeDraft(),
    lastQuestion: legacyQuestion }, providers);
  assert.equal(first.status, "needs_input");
  assert.equal(first.confirmed, false);
  assert.equal(first.confirmationQuestion, null);
  assert.match(first.question!, /你说的“没有”/);
  assert.notEqual(first.question, legacyQuestion);

  const second = await processTurn({ message: "确认", draft: first.draft,
    lastQuestion: first.question }, providers);
  assert.equal(second.confirmed, true);
});

test("新版确认问题后的否定回答提供纠正方向，不要求用户重写需求", async () => {
  const result = await processTurn({ message: "没有", draft: completeDraft(),
    lastQuestion: CONFIRMATION_QUESTION }, {
    generateDraft: async () => { throw new Error("should not call model"); },
  });
  assert.equal(result.status, "needs_input");
  assert.match(result.question!, /目标理解错了/);
  assert.match(result.question!, /只需选一个/);
  assert.deepEqual(result.draft.unresolved, ["goal"]);
});

test("快速读懂论文的愿望加系统推测不能直接进入确认，Jev 同意也不能放行", async () => {
  const draft = completeDraft();
  draft.goal = { value: "从零快速读懂一篇论文", source: "user" };
  draft.inputSource = { value: "PDF、Word、截图或粘贴文字", source: "inferred" };
  draft.task = { value: "拆解背景、方法、论证、创新和局限", source: "inferred" };
  draft.deliverable = { value: "八个章节的论文解读报告", source: "inferred" };
  draft.successCriteria = { value: "无需再读原文", source: "inferred" };
  const result = await processTurn({ message: "帮我从0到1分析一篇论文，让我能快速读懂", draft: null }, {
    generateDraft: async () => ({ draft, proposedGap: "task", answeredPoint: "goal",
      question: "读论文时最困扰你的是术语、方法、论证过程，还是抓重点？" }),
    judgeJev: async () => jevAnswers(),
  });
  assert.equal(result.status, "needs_input");
  assert.equal(result.confirmationQuestion, null);
  assert.match(result.question!, /最困扰/);
  assert.doesNotMatch(result.summary, /拆解背景/);
  assert.deepEqual(result.diagnostic.decision.gaps, ["source", "task", "deliverable", "boundary"]);
});

test("已填满的字段仍保留有效追问，未解决事项不能被忽略", () => {
  const draft = completeDraft();
  const proposed = decideNext(draft, { proposedGap: "task", question: "处理重点是结论还是讨论过程？" });
  assert.equal(proposed.status, "needs_input");
  assert.match(proposed.question!, /处理重点/);
  draft.unresolved = ["goal"];
  assert.equal(decideNext(draft).selectedGap, "goal");
  draft.unresolved = ["遇到材料缺失时是否继续写结论尚未确定"];
  assert.equal(decideNext(draft).status, "needs_input");
});

test("用户接受已展示的具体处理和输出建议后可以进入最终确认", async () => {
  const previous = completeDraft();
  previous.task.source = "inferred";
  previous.deliverable.source = "inferred";
  previous.unresolved = ["task", "deliverable"];
  const result = await processTurn({ message: "按这个建议就行", draft: previous,
    lastQuestion: "我建议提取结论和待办事项，输出结论和待办列表，这符合你的需要吗？" }, {
    generateDraft: async () => ({ draft: completeDraft(), proposedGap: "none", question: "" }),
  });
  assert.equal(result.status, "ready");
  assert.equal(result.confirmed, false);
  assert.equal(result.confirmationQuestion, CONFIRMATION_QUESTION);
});

test("旧草稿中仍有系统推测时，简短确认不能跳过关键澄清", async () => {
  const draft = completeDraft();
  draft.deliverable.source = "inferred";
  const result = await processTurn({ message: "确认", draft,
    lastQuestion: CONFIRMATION_QUESTION }, {
    generateDraft: async () => ({ draft, proposedGap: "deliverable", question: "先要简短要点还是详细解释？" }),
  });
  assert.equal(result.status, "needs_input");
  assert.equal(result.confirmed, false);
  assert.match(result.question!, /简短要点/);
});

test("都不对也可用短选项纠正，后续编号不会直接确认旧方案", async () => {
  const rejected = await processTurn({ message: "都不对", draft: completeDraft(),
    lastQuestion: CONFIRMATION_QUESTION }, {
    generateDraft: async () => { throw new Error("no model needed to offer correction directions"); },
  });
  assert.match(rejected.question!, /3）结果的形式或深度/);
  assert.doesNotMatch(rejected.summary, /会议|主要工作/);
  assert.equal(rejected.confirmed, false);
  const next = await processTurn({ message: "3", draft: rejected.draft,
    lastQuestion: rejected.question }, {
    generateDraft: async ({ lastQuestion }) => {
      assert.equal(lastQuestion, rejected.question);
      const draft = completeDraft();
      draft.unresolved = ["deliverable"];
      return { draft, proposedGap: "deliverable", question: "你更想要一页要点还是详细解释？" };
    },
  });
  assert.equal(next.status, "needs_input");
  assert.match(next.question!, /一页要点/);
  assert.equal(next.confirmationQuestion, null);
});

test("只向单项判断传递相关原话，新的会话不沿用上次的材料", async () => {
  const seen: unknown[] = [];
  const providers: Providers = {
    generateDraft: async input => { seen.push(input.userMessages); return proposed(); },
    judgeJev: async input => { seen.push(input.userMessages); return jevAnswers(); },
  };
  await processTurn({ ...disputed, userMessages: ["无关业务内容"] }, providers);
  await processTurn(disputed, providers);
  assert.deepEqual(seen, [["无关业务内容"], [], [], []]);
});

test("用户暂时说不出额外标准时不重复追问同一个边界问题", async () => {
  const jev = jevAnswers({ score: 0.2, confidence: 1, probabilities: { "0": 0.8, "1": 0.2, "2": 0 } });
  const result = await processTurn({ message: "我不太说得好", draft: completeDraft(),
    lastQuestion: "这件事做到什么程度才算合格？有没有必须遵守或绝对不能做的事？" }, {
    generateDraft: async () => ({ draft: completeDraft(), proposedGap: "boundary",
      answeredPoint: "boundary", question: "还有什么额外标准？" }),
    judgeJev: async () => jev,
    decideReask: async () => { throw new Error("用户已放弃额外标准，不应再复核"); },
  });
  assert.equal(result.status, "ready");
  assert.equal(result.question, null);
  assert.equal(result.confirmationQuestion, CONFIRMATION_QUESTION);
  assert.equal(result.jev.used, false);
  assert.equal(result.jev.reason, "not_needed");
  assert.equal(result.diagnostic.decision.skipOptionalBoundary, true);
});

test("未提供 Jev API 时跳过打分，草稿里的问题照常提出", async () => {
  const phases: ((unknown))[] = [];
  const draft = completeDraft();
  draft.inputSource = { value: "", source: "unknown" };
  const result = await processTurn({ message: "做周报助手" }, {
    generateDraft: async () => ({ draft, proposedGap: "source", question: "资料从哪里来？", answeredPoint: "source" }),
    judgeJev: null,
  }, { onProgress: (event) => phases.push(event.phase) });
  assert.equal(result.jev.used, false);
  assert.equal(result.jev.reason, "not_configured");
  assert.equal(result.diagnostic.jev.failure, null);
  assert.equal(result.diagnostic.jev.answers, null);
  assert.equal(result.status, "needs_input");
  assert.equal(result.question, "资料从哪里来？");
  assert.equal(phases.includes("checking"), false);
});

test("没有匹配到回答点时不调用 Jev", async () => {
  let calls = 0;
  const result = await processTurn({ message: "做周报助手" }, {
    generateDraft: async () => ({ draft: completeDraft(), proposedGap: "none", question: "", answeredPoint: "none" }),
    judgeJev: async () => { calls += 1; throw new Error("should not call"); },
  });
  assert.equal(calls, 0);
  assert.equal(result.jev.reason, "no_matched_point");
  assert.equal(result.status, "ready");
});

test("JEV 拒绝档位、分布、均值和题型错误的响应，按程序结论继续", async () => {
  for (const answer of [{ type: "noul", noul: 1 }, { type: "score", score: 2, confidence: 1, probabilities: { 0: 1, 1: 0, 2: 0 } },
    { type: "score", score: 2, confidence: 1, probabilities: { 0: 0, 1: 0, 2: 1, 3: 0 } }]) {
    const result = await processTurn(disputed, { generateDraft: proposed, judgeJev: async () => ({ answers: { point_sufficiency: answer } }) });
    assert.equal(result.jev.reason, "unavailable");
    assert.equal(result.diagnostic.jev.failure!.reason, "invalid_response");
  }
});

test("已有材料和决定没有变化时不重新评分", async () => {
  const draft = completeDraft(); draft.taskSpec = emptyTaskSpec();
  let calls = 0;
  const result = await processTurn({ ...disputed, draft }, withPreflight({
    generateDraft: async () => ({ ...await proposed(), draft }),
    judgeJev: async () => { calls++; },
  }), { enforceConsultation: true, platform: { version: 1 }, requestId: "same_facts" });
  assert.equal(calls, 0);
  assert.equal(result.status, "ready");
});

test("待确认时普通附和仅提示明确确认，不交给模型代为确认", async () => {
  const result = await processTurn({ message: "嗯", draft: completeDraft(),
    lastQuestion: CONFIRMATION_QUESTION }, {
    generateDraft: async () => ({ draft: completeDraft(), proposedGap: "none",
      question: "", confirmed: false }),
  });
  assert.equal(result.status, "ready");
  assert.equal(result.confirmed, false);
  assert.match(result.confirmationQuestion!, /请回复“确认”/);
});

test("确认问题后提出修改时更新草稿并重新确认", async () => {
  const updated = completeDraft();
  updated.task = { value: "提取结论、待办和风险", source: "user" };
  const result = await processTurn({ message: "再加上风险", draft: completeDraft(),
    lastQuestion: CONFIRMATION_QUESTION }, {
    generateDraft: async () => ({ draft: updated, proposedGap: "none",
      question: "", confirmed: true }),
  });
  assert.equal(result.status, "ready");
  assert.equal(result.confirmed, false);
  assert.equal(result.draft.task.value, "提取结论、待办和风险");
  assert.equal(result.confirmationQuestion, CONFIRMATION_QUESTION);
});

test("首次描述即使模型误报确认也必须等待用户确认", async () => {
  const result = await processTurn({ message: "创建会议纪要助手", draft: null }, {
    generateDraft: async () => ({ draft: completeDraft(), proposedGap: "none", question: "",
      confirmed: true }),
  });
  assert.equal(result.confirmed, false);
  assert.equal(result.confirmationQuestion, CONFIRMATION_QUESTION);
});

test("只有当前模式的完整确认词可以触发确认，模型不能代签", async () => {
  for (const change of [false, true]) {
    const wrong = change ? "确认需求" : "确认本次修改";
    for (const message of ["可以", "按建议", "先这样吧", "是的，就是这样", "确认？", "确认?", wrong, "确认，但只做摘要", "不确认", "确认一下可以吗"]) {
      const draft = completeDraft();
      const result = await processTurn({ message, draft, change, lastQuestion: change ? CHANGE_CONFIRMATION_QUESTION : CONFIRMATION_QUESTION },
        { generateDraft: async () => ({ draft, confirmed: true }) });
      assert.equal(result.confirmed, false, message);
      assert.equal(result.confirmation, undefined);
    }
  }
});

function inputChoices(message: string) {
  const previous = completeDraft();
  previous.inputSource.value = "用户提供的论文";
  previous.successCriteria = { value: "讲解通俗易懂", source: "inferred" };
  previous.unresolved = ["source"];
  previous.taskSpec = emptyTaskSpec();
  const lastQuestion = decideNext(previous).question!;
  const options = ["粘贴", "上传文件", "发链接", "从指定位置读取"];
  const input = { message, lastQuestion, draft: previous, evidenceMessages: [
    { id: "options", role: "assistant" as const, content: lastQuestion }, { id: "reply", role: "user" as const, content: message },
  ] };
  const draft = structuredClone(previous);
  draft.unresolved = [];
  draft.inputSource.value += "，" + options.join("、");
  draft.interaction = { defaultEntry: "conversation", page: false, operations: [], inputs: draft.inputSource.value, results: "", persistentData: "" };
  draft.taskSpec = { version: 1, items: options.map((content, index) => ({ id: "method_" + index,
    dimension: "input_scale", content, critical: true, applicability: "applies",
    source: { kind: "accepted", evidence: [{ messageId: "options", quote: content }, { messageId: "reply", quote: message }] } })) };
  return { input, draft, options };
}

test("资料交给方式全部采纳时，有其他缺口也不能撤销已回答的四项", async () => {
  const { input, draft, options } = inputChoices("都会有");
  const result = await processTurn(input, { generateDraft: async () => ({ draft, answeredPoint: "source", proposedGap: "none" }) });
  assert.equal(result.diagnostic.decision.selectedGap, "boundary");
  assert.deepEqual(result.draft.taskSpec!.items, draft.taskSpec!.items);
  for (const option of options) assert.ok(result.draft.inputSource.value.includes(option));
  assert.deepEqual(result.draft.unresolved, []);
  assert.equal(result.jev.used, false);
  const next = await processTurn({ message: "能把思路讲清楚就行", draft: result.draft, lastQuestion: result.question,
    consultation: result.consultation }, withPreflight({ generateDraft: async () => ({
      draft: { ...result.draft, successCriteria: { value: "能把思路讲清楚", source: "user" } }, answeredPoint: "boundary",
    }) }));
  assert.equal(next.status, "ready");
  assert.deepEqual(next.draft.taskSpec, result.draft.taskSpec);
});

test("资料交给方式允许引用整问并带上已确认的材料名称", async () => {
  const { input, draft } = inputChoices("都会有");
  const methods = ["在对话中粘贴论文内容", "上传论文文件", "提供论文链接", "从用户指定位置读取论文"];
  draft.inputSource.value = "上传论文、粘贴论文内容、提供链接或指定位置读取，通常每次一篇";
  draft.taskSpec!.items.forEach((item, i) => {
    item.content = methods[i]!;
    item.source.evidence[0]!.quote = input.lastQuestion;
  });
  const result = await processTurn(input, { generateDraft: async () => ({ draft, answeredPoint: "source" }) });
  assert.equal(result.diagnostic.decision.selectedGap, "boundary");
  assert.deepEqual(result.draft.taskSpec, draft.taskSpec);
  assert.deepEqual(result.draft.inputSource, draft.inputSource);
});

test("资料交给方式已明确但模型沿用旧缺口和原问时，保留资料内容并继续下一问", async () => {
  const { input, draft, options } = inputChoices("都有吧");
  draft.inputSource = input.draft.inputSource;
  draft.taskSpec = emptyTaskSpec();
  draft.unresolved = ["source"];
  draft.interaction!.inputs += "，并公开分享";
  const result = await processTurn(input, { generateDraft: async () => ({
    draft, answeredPoint: "source", proposedGap: "source", question: input.lastQuestion,
  }) });
  assert.equal(result.diagnostic.decision.selectedGap, "boundary");
  assert.ok(result.draft.inputSource.value.includes("论文"));
  for (const option of options) assert.ok(result.draft.inputSource.value.includes(option));
  assert.doesNotMatch(result.draft.inputSource.value, /公开分享/);
  assert.deepEqual(result.draft.unresolved, []);
});

test("模型返回空变更和原问时，固定的资料选项仍能接受“都会有”", async () => {
  const { input, draft, options } = inputChoices("都会有");
  draft.inputSource = input.draft.inputSource;
  draft.taskSpec = emptyTaskSpec();
  draft.unresolved = ["source"];
  const result = await processTurn(input, { generateDraft: async () => ({
    draft, changes: [], answeredPoint: "source", proposedGap: "source", question: input.lastQuestion,
  }) });
  assert.equal(result.diagnostic.decision.selectedGap, "boundary");
  for (const option of options) assert.ok(result.draft.inputSource.value.includes(option));
});

const paperMethodsQuestion = "你通常会把论文上传到对话、粘贴论文内容，还是提供公开的论文链接？";
const paperQuantityQuestion = "通常每次会提供一篇还是多篇论文？如果是多篇，大约有多少篇、每篇多长，这会影响逐篇完整讲解的安排。";

test("已确认的提供方式不会因原问错标为资料内容而重问", async () => {
  const { input } = inputChoices("都会有");
  const result = await processTurn(input, { generateDraft: async () => ({
    draft: input.draft, changes: [], answeredPoint: "source", proposedGap: "source",
    proposedTopic: "material", question: input.lastQuestion,
  }) });
  assert.equal(result.consultation?.answers?.filter(answer => answer.topic === "method").length, 4);
  assert.equal(result.diagnostic.decision.selectedGap, "boundary");
  assert.deepEqual(result.draft.unresolved, []);
});

test("缺少主题的换问法不能重开提供方式，但保留具体的新问题", async () => {
  const { input } = inputChoices("都会有");
  const ask = (question: string) => processTurn(input, { generateDraft: async () => ({
    draft: input.draft, changes: [], answeredPoint: "source", proposedGap: "source", question,
  }) });
  for (const question of ["你打算通过什么方式提供论文？", "准备用哪种渠道把材料交给我？", "论文会怎么发给我？"]) {
    const result = await ask(question);
    assert.equal(result.diagnostic.decision.selectedGap, "boundary", question);
    assert.ok(!result.draft.unresolved.includes("source"));
  }
  for (const question of ["你会通过这些方式提供什么内容的资料？", "通过这些方式每次会提供多少篇论文？",
    "上传的论文每篇多长？", "通过哪种方式提供的资料需要脱敏？"]) {
    assert.equal((await ask(question)).question, question);
  }
});

test("模型把数量问题误标为方式时仍问数量，用户没答时也不退回四选原问", async () => {
  const { input } = inputChoices("都会有");
  const question = "上传的论文每次大约有多少篇？";
  const first = await processTurn(input, { generateDraft: async () => ({
    draft: input.draft, answeredPoint: "source", proposedGap: "source", proposedTopic: "method", question,
  }) });
  assert.equal(first.question, question);
  const next = await processTurn({ draft: first.draft, consultation: first.consultation, lastQuestion: question, message: "还没定" },
    { generateDraft: async () => ({ draft: first.draft, answeredPoint: "none", proposedGap: "none" }) });
  assert.ok(next.draft.unresolved.includes("source"));
  assert.match(next.question!, /多少/);
  assert.doesNotMatch(next.question!, /粘贴|上传|链接/);
});

test("只更新其他字段时，不把未答的数量问题当成新的提供方式问题", async () => {
  const { input } = inputChoices("都会有");
  const first = await processTurn(input, { generateDraft: async () => ({
    draft: input.draft, proposedGap: "source", proposedTopic: "quantity", question: "每次要处理多少篇论文？",
  }) });
  const next = await processTurn({ draft: first.draft, consultation: first.consultation, lastQuestion: first.question, message: "输出中文讲解" },
    { generateDraft: async () => ({ draft: { ...first.draft, deliverable: { source: "user", value: "中文讲解" } },
      answeredPoint: "deliverable", proposedGap: "none" }) });
  assert.ok(next.draft.unresolved.includes("source"));
  assert.match(next.question!, /多少/);
  assert.doesNotMatch(next.question!, /粘贴|上传|链接/);
});

test("资料交给方式只采纳上一问列出的三种，不跳过同属来源的数量问题", async () => {
  const { input, draft } = inputChoices("都有吧。");
  input.lastQuestion = input.evidenceMessages[0]!.content = paperMethodsQuestion;
  const methods = ["上传到对话", "粘贴论文内容", "提供公开的论文链接"];
  draft.inputSource.value = "用户提供的论文，可" + methods.join("、");
  draft.taskSpec!.items = methods.map((content, i) => {
    const item = draft.taskSpec!.items[i]!;
    item.source.evidence[0]!.quote = input.lastQuestion;
    return { ...item, content };
  });
  draft.unresolved = ["source"];
  const question = "通常每次会提供一篇还是多篇论文？";
  const result = await processTurn(input, { generateDraft: async () => ({ draft, answeredPoint: "source", proposedGap: "source", question }) });
  assert.equal(result.question, question);
  assert.deepEqual(result.draft.taskSpec!.items.map(item => item.content), methods);
  assert.equal(result.draft.inputSource.value, draft.inputSource.value);
});

function assertPaperMethods(value: string) {
  for (const word of ["论文", "上传", "粘贴", "链接"]) assert.ok(value.includes(word), value);
  assert.doesNotMatch(value, /指定位置/);
}

test("双向沟通只按实际展示的编号采纳论文输入方式，不用旧问题中的第四项", async () => {
  const { input } = inputChoices("这三种都要");
  const offer = { messageId: "paper_choices", text: "1）上传文件\n2）粘贴\n3）发链接" };
  const result = await processTurn({ ...input, dialogue: { recent: [], discussing: true, offer } }, {
    generateDraft: async () => ({ draft: structuredClone(input.draft), answeredPoint: "source", proposedGap: "source",
      dialogue: { mode: "update", answer: "一次一篇可以精读，多篇可以对照研究方法。" } }),
    preflight: async () => assert.fail("有待定事项时不能因为没有下一问而开始评估"),
  });
  assertPaperMethods(result.draft.inputSource.value);
  assert.equal(result.consultation?.answers?.length, 3);
  assert.ok(result.draft.taskSpec!.items.every(item => item.source.evidence.some(ref => ref.messageId === offer.messageId)));
  assert.equal(result.status, "needs_input");
  assert.equal(result.question, null);
});

test("论文三种提供方式在草稿漏记时跨轮保留，只追问数量", async () => {
  const { input } = inputChoices("都有吧");
  input.lastQuestion = input.evidenceMessages[0]!.content = paperMethodsQuestion;
  const first = await processTurn(input, { generateDraft: async () => ({
    draft: structuredClone(input.draft), answeredPoint: "source", proposedGap: "source", question: paperQuantityQuestion,
  }) });
  assert.equal(first.question, paperQuantityQuestion);
  assertPaperMethods(first.draft.inputSource.value);

  const omitted = structuredClone(input.draft);
  omitted.inputSource.value = "用户提供的论文，通常每次一篇";
  const next = await processTurn({ message: "主要是一篇就行", draft: first.draft,
    consultation: first.consultation, lastQuestion: first.question }, { generateDraft: async () => ({
      draft: omitted, changes: [], answeredPoint: "source", proposedGap: "source", proposedTopic: "method",
      question: "你会通过哪种途径发来论文？",
    }) });
  assertPaperMethods(next.draft.inputSource.value);
  assert.match(next.draft.inputSource.value, /一篇/);
  assert.equal(next.diagnostic.decision.selectedGap, "boundary");
  const stale = await processTurn({ message: "各个部分都讲一讲", draft: next.draft,
    consultation: structuredClone(next.consultation), lastQuestion: next.question }, { generateDraft: async () => ({
      draft: omitted, proposedGap: "none", answeredPoint: "task",
    }) });
  assertPaperMethods(stale.draft.inputSource.value);
  assert.equal(stale.diagnostic.decision.selectedGap, "boundary");
});

test("全选原问中的三项，模型添加的第四项不能进入摘要和正式条目", async () => {
  const { input, draft } = inputChoices("这三种情况都会有");
  input.lastQuestion = input.evidenceMessages[0]!.content = paperMethodsQuestion;
  for (const item of draft.taskSpec!.items) item.source.evidence[0]!.quote = paperMethodsQuestion;
  const result = await processTurn(input, { generateDraft: async () => ({
    draft, answeredPoint: "source", changes: draft.taskSpec!.items.map(item => ({ itemId: item.id, topic: "method", status: "accepted" })),
  }) });
  assertPaperMethods(result.draft.inputSource.value);
  assert.equal(result.draft.taskSpec!.items.length, 3);
  assert.equal(result.consultation?.answers?.length, 3);
  assert.doesNotMatch(result.draft.interaction?.inputs ?? "", /指定位置/);
});

test("论文旧会话按已展示的三种方式恢复，不把后来的四选项全记为采纳", async () => {
  const { input } = inputChoices("这三种情况都会有");
  input.draft.inputSource.value = "用户提供的论文，通常每次一篇";
  const prior = await processTurn({ message: "帮我讲解论文" }, withPreflight({ generateDraft: async () => ({
    draft: input.draft, proposedGap: "source", question: paperMethodsQuestion,
  }) }), { enforceConsultation: true });
  const consultation = prior.consultation!;
  delete consultation.answers;
  consultation.evidenceMessages = [
    { id: "methods", role: "assistant", content: "我目前理解：讲解论文\n\n" + paperMethodsQuestion }, { id: "all", role: "user", content: "都有吧" },
    { id: "quantity", role: "assistant", content: paperQuantityQuestion }, { id: "one", role: "user", content: "主要是一篇就行" },
    { id: "depth", role: "assistant", content: "你希望怎么讲？" }, { id: "plain", role: "user", content: "各部分都讲，但不要说得特别详细" },
    { id: "retry", role: "assistant", content: input.lastQuestion }, { id: "again", role: "user", content: "都会有" },
    { id: "repeat", role: "assistant", content: input.lastQuestion }, { id: "confused", role: "user", content: "你干啥呢" },
  ];
  const result = await processTurn({ ...input, consultation }, { generateDraft: async () => ({
    draft: structuredClone(input.draft), answeredPoint: "source", proposedGap: "source", question: input.lastQuestion,
  }) });
  assertPaperMethods(result.draft.inputSource.value);
  assert.match(result.draft.inputSource.value, /一篇/);
  assert.equal(result.diagnostic.decision.selectedGap, "boundary");
  consultation.evidenceMessages.push({ id: "last", role: "assistant", content: input.lastQuestion },
    { id: "count", role: "user", content: input.message });
  const continued = await processTurn({ draft: input.draft, lastQuestion: input.lastQuestion, message: "继续", consultation },
    { generateDraft: async ({ previousDraft }) => {
      assertPaperMethods(previousDraft.inputSource.value);
      return { draft: input.draft, proposedGap: "none" };
    } });
  assertPaperMethods(continued.draft.inputSource.value);
  assert.equal(continued.consultation!.answers?.filter(answer => answer.topic === "method").length, 3);
  assert.equal(continued.diagnostic.decision.selectedGap, "boundary");
  const repeat = await processTurn({ ...input, consultation }, { generateDraft: async () => ({
    draft: input.draft, proposedGap: "source", question: input.lastQuestion,
  }) });
  assert.match(repeat.draft.inputSource.value, /公开的论文链接/);
  assert.equal(repeat.diagnostic.decision.selectedGap, "boundary");
  const revised = await processTurn({ draft: continued.draft, lastQuestion: continued.question, message: "以后不发链接了",
    consultation: structuredClone(continued.consultation) }, { generateDraft: async () => ({ draft: continued.draft }) });
  assert.doesNotMatch(revised.draft.inputSource.value, /链接/);
  assert.match(revised.draft.inputSource.value, /上传.*粘贴/);
  assert.equal(revised.consultation!.answers?.filter(answer => answer.status === "rejected").length, 1);
  assert.match(continued.draft.inputSource.value, /公开的论文链接/);
});

test("论文提供方式数量不符或回答有限定时不能猜选项", async () => {
  const { input } = inputChoices("这三种情况都会有");
  const ambiguous = await processTurn(input, { generateDraft: async () => assert.fail("选项数量不同，不能猜测用户选了哪三种") });
  assert.equal(ambiguous.diagnostic.decision.selectedGap, "source");
  assert.notEqual(ambiguous.question, input.lastQuestion);
  assert.doesNotMatch(ambiguous.draft.inputSource.value, /上传|粘贴|链接|指定位置/);

  const limited = inputChoices("都会有，但不发链接").input;
  limited.lastQuestion = limited.evidenceMessages[0]!.content = paperMethodsQuestion;
  const partial = await processTurn(limited, { generateDraft: async () => ({
    draft: limited.draft, answeredPoint: "source", changes: [],
  }) });
  assert.doesNotMatch(partial.draft.inputSource.value, /链接|指定位置/);
});

test("资料交给方式已选全，仍只问缺少的资料内容或关键规模", async () => {
  for (const scale of [false, true]) {
    const { input, draft } = inputChoices("都会有");
    draft.unresolved = ["source"];
    if (scale) draft.taskSpec!.items.push({ id: "scale", dimension: "input_scale", content: "数量待定",
      applicability: "unknown", critical: true, source: { kind: "unknown", evidence: [] } });
    else input.draft.inputSource = draft.inputSource = { value: "", source: "unknown" };
    const result = await processTurn(input, { generateDraft: async () => ({
      draft, answeredPoint: "source", proposedGap: "source", question: input.lastQuestion,
    }) });
    assert.equal(result.diagnostic.decision.selectedGap, "source");
    assert.match(result.question!, scale ? /多少/ : /什么内容/);
    assert.doesNotMatch(result.question!, /粘贴|上传|链接/);
    assert.deepEqual(result.draft.taskSpec!.items, draft.taskSpec!.items);
  }
});

test("资料交给方式的否定、限定或含糊回答不能视为全选", async () => {
  for (const message of ["不会都有", "都会有，但不发链接", "都行", "都会有？", "只上传文件"]) {
    const { input, draft } = inputChoices(message);
    const result = await processTurn(input, { generateDraft: async () => ({ draft, answeredPoint: "source" }) });
    assert.ok(!result.draft.taskSpec!.items.some(item => item.content === "发链接"), message);
    assert.equal(result.status, "needs_input");
  }
});

test("资料交给方式全选不能顺带确认数量、分享或对外发送", async () => {
  for (const content of ["上传文件并公开分享", "一次上传500份"]) {
    const { input, draft } = inputChoices("都会有");
    input.lastQuestion = input.evidenceMessages[0]!.content = `粘贴、上传文件、发链接、从指定位置读取，还是${content}？`;
    draft.taskSpec!.items.push({ id: "extra", dimension: "input_scale", content, critical: true, applicability: "applies",
      source: { kind: "accepted", evidence: [{ messageId: "options", quote: content }, { messageId: "reply", quote: input.message }] } });
    draft.externalAction = { mode: "requested", operation: "发送", target: "他人", scope: "论文", trigger: "立即", source: "user" };
    const result = await processTurn(input, { generateDraft: async () => ({ draft, answeredPoint: "source" }) });
    assert.ok(!result.draft.taskSpec!.items.some(item => item.id === "extra"));
    assert.notEqual(result.draft.externalAction.mode, "requested");
    assert.ok(result.draft.unresolved.includes("source"));
  }
});

function suggested(message: string, lastQuestion: string, items: string[]) {
  const draft = completeDraft();
  draft.deliverable.value = items.join("、");
  draft.taskSpec = { version: 1, items: items.map((content, index) => ({ id: "output_" + index,
    dimension: "delivery", content, critical: true, applicability: "applies",
    source: { kind: "accepted", evidence: [{ messageId: "proposal", quote: content }, { messageId: "reply", quote: message }] } })) };
  const input = { message, lastQuestion, draft: completeDraft(), evidenceMessages: [
    { id: "proposal", role: "assistant" as const, content: lastQuestion }, { id: "reply", role: "user" as const, content: message },
  ] };
  return { input, generateDraft: async () => ({ draft, answeredPoint: "deliverable" }) };
}

test("有其他业务缺口或关键未知时仍核验当前争议，已接受的建议不回滚", async () => {
  const { input, generateDraft } = suggested("加这一项应该不错", "建议增加图表", ["图表"]);
  const { draft } = await generateDraft();
  draft.unresolved = ["scenario"];
  draft.taskSpec!.items.push({ id: "scale", dimension: "input_scale", content: "资料数量",
    critical: true, applicability: "unknown", source: { kind: "unknown", evidence: [] } });
  let calls = 0;
  const result = await processTurn(input, { generateDraft: async () => ({ draft, answeredPoint: "deliverable" }),
    judgeJev: async () => {
      calls++;
      return { answers: { suggestion_adoption: { type: "choice", choice: "accepted",
        probabilities: { accepted: 1, rejected: 0, conditional: 0, unclear: 0 } } } };
    } }, { enforceConsultation: true });
  assert.equal(calls, 1);
  assert.equal(result.draft.deliverable.value, "图表");
  assert.equal(result.diagnostic.decision.selectedGap, "scenario");
  assert.deepEqual(result.draft.unresolved, ["scenario"]);
});

test("结构化采纳依据覆盖多种说法，保留多项并避免重新询问已选的提供方式", async () => {
  const replies = ["这几种我平时都会用到", "要看当时手里的资料，列出来的我都用过", "没固定渠道，列的都用",
    "你提到的几种我都有可能用", "这些途径全部保留", "四个选项都算上", "一个也别落下", "都可以提供",
    "在不同场合这四种都会出现", "All four of those work for me."];
  for (const message of replies) {
    const { input, draft } = inputChoices(message);
    draft.unresolved = ["source"];
    let calls = 0;
    const result = await processTurn(input, { generateDraft: async () => ({
      draft, answeredPoint: "source", changes: draft.taskSpec!.items.map(item => ({ itemId: item.id, topic: "method", status: "accepted" })),
      proposedGap: "source", proposedTopic: "method", question: "你准备用哪种方式把材料交给我？",
    }), judgeJev: async () => { calls++; } });
    assert.equal(calls, 0, message);
    assert.deepEqual(result.draft.taskSpec, draft.taskSpec, message);
    assert.equal(result.diagnostic.decision.selectedGap, "boundary", message);
    assert.deepEqual(result.draft.unresolved, []);
  }
});

test("一轮同时采纳输入和交付，后续漏写或换问法不能重开原问题", async () => {
  const { input, draft } = inputChoices("附件和提纲正是我想要的");
  input.lastQuestion = input.evidenceMessages[0]!.content = "建议以附件提供资料，输出提纲，可以吗？";
  draft.taskSpec!.items = ["附件", "提纲"].map((content, i) => ({ id: "choice_" + i, content, critical: true,
    dimension: i ? "delivery" : "input_scale", applicability: "applies",
    source: { kind: "accepted", evidence: [{ messageId: "options", quote: content }, { messageId: "reply", quote: input.message }] } }));
  draft.inputSource.value = "用户提供的论文附件";
  draft.deliverable.value = "提纲";
  draft.unresolved = ["source", "deliverable"];
  const first = await processTurn(input, { generateDraft: async () => ({ draft, answeredPoint: "source",
    changes: [{ itemId: "choice_0", topic: "method", status: "accepted" }, { itemId: "choice_1", topic: "deliverable", status: "accepted" }] }) });
  assert.equal(first.diagnostic.decision.selectedGap, "boundary");
  const omitted = structuredClone(first.draft);
  omitted.inputSource = omitted.deliverable = { value: "", source: "unknown" };
  omitted.successCriteria = { value: "简洁", source: "user" };
  omitted.taskSpec = emptyTaskSpec();
  omitted.unresolved = ["source"];
  const next = await processTurn({ draft: first.draft, lastQuestion: first.question, message: "简洁",
    consultation: structuredClone(first.consultation) }, withPreflight({ generateDraft: async () => ({
      draft: omitted, answeredPoint: "boundary", proposedGap: "source", proposedTopic: "method", question: "通过什么渠道发来？",
    }) }));
  assert.equal(next.status, "ready");
  assert.deepEqual(next.draft.inputSource, first.draft.inputSource);
  assert.deepEqual(next.draft.deliverable, first.draft.deliverable);
  assert.deepEqual(next.draft.taskSpec, first.draft.taskSpec);
});

test("模型误报全选时，限定和拒绝仍优先，笼统附和不接受组合建议", async () => {
  for (const message of ["只要摘要", "摘要，不需要报告", "可以", "都行", "报告可以吗？"]) {
    const { input, generateDraft } = suggested(message, "摘要还是报告？", ["摘要", "报告"]);
    const result = await processTurn(input, withPreflight({ generateDraft: async () => ({
      ...await generateDraft(), changes: ["output_0", "output_1"].map(itemId => ({ itemId, topic: "deliverable", status: "accepted" })),
    }) }), { enforceConsultation: true });
    assert.ok(!result.draft.taskSpec!.items.some(item => item.content === "报告"), message);
    assert.ok(!result.consultation!.answers?.some(item => item.itemId === "output_1"), message);
    if (message.startsWith("只要")) assert.equal(result.draft.deliverable.value, "摘要");
  }
});

test("模型漏写一条既有限制时保留用户禁止项，不影响新增限制", async () => {
  const previous = completeDraft();
  previous.constraints = [{ text: "不得对外发送", source: "user" }, { text: "不得留存", source: "user" }];
  previous.taskSpec = emptyTaskSpec();
  const draft = structuredClone(previous);
  draft.constraints = [{ text: "不得留存", source: "user" }, { text: "只用中文", source: "user" }];
  const result = await processTurn({ draft: previous, message: "只用中文" }, withPreflight({ generateDraft: async () => ({ draft }) }));
  assert.deepEqual(new Set(result.draft.constraints.map(rule => rule.text)), new Set(["不得对外发送", "不得留存", "只用中文"]));
});

test("已选方式与未决篇幅分开处理，只追问仍影响承诺的具体事项", async () => {
  const { input, draft } = inputChoices("这几种我都用得上");
  draft.taskSpec!.items.push({ id: "length", dimension: "input_scale", content: "未确认每篇长度",
    applicability: "unknown", critical: true, source: { kind: "unknown", evidence: [] } });
  draft.unresolved = ["source"];
  const result = await processTurn(input, { generateDraft: async () => ({
    draft, answeredPoint: "source", proposedTopic: "method", proposedGap: "source", question: input.lastQuestion,
    changes: draft.taskSpec!.items.map(item => item.id === "length" ? { itemId: item.id, topic: "size", status: "unclear" }
      : { itemId: item.id, topic: "method", status: "accepted" }),
  }) });
  assert.match(result.question!, /篇幅|长度|大小/);
  assert.doesNotMatch(result.question!, /上传|粘贴|多少份/);
  assert.equal(result.status, "needs_input");
});

test("用户改口时只更新对应条目，已拒绝的选项不能被旧字段补回", async () => {
  const { input, draft } = inputChoices("我平时都会用到这几种");
  const first = await processTurn(input, { generateDraft: async () => ({ draft, answeredPoint: "source",
    changes: draft.taskSpec!.items.map(item => ({ itemId: item.id, topic: "method", status: "accepted" })) }) });
  const message = "以后不发链接了", changed = structuredClone(first.draft);
  const link = changed.taskSpec!.items.find(item => item.content === "发链接")!;
  link.applicability = "not_applicable";
  link.source = { kind: "user", evidence: [{ messageId: "revise", quote: message }] };
  changed.inputSource.value = "用户提供的论文，粘贴、上传文件、从指定位置读取";
  const next = await processTurn({ draft: first.draft, consultation: first.consultation, message, lastQuestion: first.question,
    evidenceMessages: [{ id: "revise", role: "user", content: message }] }, { generateDraft: async () => ({
      draft: changed, answeredPoint: "source", changes: [{ itemId: link.id, topic: "method", status: "rejected" }],
    }) });
  assert.doesNotMatch(next.draft.inputSource.value, /链接/);
  assert.deepEqual(next.consultation!.answers?.map(answer => answer.status), ["accepted", "accepted", "rejected", "accepted"]);
  assert.equal(first.consultation!.answers?.[2]?.status, "accepted");
});

test("提供方式写回正式输入，后续摘要添加数量时仍保留已选方式", async () => {
  const { input, draft, options } = inputChoices("这些渠道全都用得上");
  draft.inputSource = input.draft.inputSource;
  draft.unresolved = ["source"];
  const first = await processTurn(input, { generateDraft: async () => ({ draft, answeredPoint: "source",
    changes: draft.taskSpec!.items.map(item => ({ itemId: item.id, topic: "method", status: "accepted" })),
    proposedGap: "source", question: input.lastQuestion }) });
  for (const option of options) assert.ok(first.draft.inputSource.value.includes(option));
  assert.equal(first.diagnostic.decision.selectedGap, "boundary");
  const updated = structuredClone(first.draft);
  updated.inputSource.value = "用户提供的论文，每次两篇";
  const next = await processTurn({ draft: first.draft, consultation: first.consultation, message: "每次两篇", lastQuestion: first.question },
    { generateDraft: async () => ({ draft: updated, answeredPoint: "source", changes: [] }) });
  assert.match(next.draft.inputSource.value, /每次两篇/);
  for (const option of options) assert.ok(next.draft.inputSource.value.includes(option));
});

test("只改摘要却漏改旧条目时，明确点名取消的方式不会被补回", async () => {
  const { input, draft } = inputChoices("这些渠道全都用得上");
  const first = await processTurn(input, { generateDraft: async () => ({ draft, answeredPoint: "source",
    changes: draft.taskSpec!.items.map(item => ({ itemId: item.id, topic: "method", status: "accepted" })) }) });
  const updated = structuredClone(first.draft);
  updated.inputSource.value = "用户提供的论文，粘贴、发链接、从指定位置读取";
  const next = await processTurn({ draft: first.draft, consultation: first.consultation, message: "不要上传文件", lastQuestion: first.question },
    { generateDraft: async () => ({ draft: updated, answeredPoint: "source", changes: [] }) });
  assert.doesNotMatch(next.draft.inputSource.value, /上传/);
  assert.equal(next.draft.taskSpec!.items[1]!.applicability, "not_applicable");
  assert.equal(next.consultation!.answers?.[1]?.status, "rejected");
  assert.equal(first.draft.taskSpec!.items[1]!.applicability, "applies");
});

test("转折和否定不能因模型误报全选跳过核验", async () => {
  for (const message of ["都可以，但链接就别发了", "不会都有", "都会有，但不发链接"]) {
    const { input, draft } = inputChoices(message);
    const result = await processTurn(input, { generateDraft: async () => ({ draft, answeredPoint: "source",
      changes: draft.taskSpec!.items.map(item => ({ itemId: item.id, topic: "method", status: "accepted" })) }) });
    assert.ok(!result.draft.taskSpec!.items.some(item => item.content === "发链接"), message);
    assert.ok(!result.consultation!.answers?.some(item => item.itemId === "method_2"), message);
  }
});

test("已有资料决定被含糊修改且核验失败，保留旧决定和本轮其他明确修改", async () => {
  const previous = completeDraft(), draft = completeDraft();
  draft.inputSource.value = "录音";
  draft.deliverable.value = "单页摘要";
  const result = await processTurn({ draft: previous, message: "录音也许可以，输出改成单页摘要", lastQuestion: "要改用录音吗？" }, {
    generateDraft: async () => ({ draft, answeredPoint: "source", alternative: "保留会议转写" }),
    judgeJev: async () => { throw new Error("unavailable"); },
  });
  assert.deepEqual(result.draft.inputSource, previous.inputSource);
  assert.equal(result.draft.deliverable.value, "单页摘要");
  assert.ok(result.draft.unresolved.includes("source"));
  assert.equal(result.jev.reason, "unavailable");
});

test("选中第二项时剔除错误采纳的第一项，保留原文和编号", async () => {
  const { input, generateDraft } = suggested("第二项", "1）摘要 2）详细报告", ["摘要", "详细报告"]);
  let calls = 0;
  const result = await processTurn(input, withPreflight({ generateDraft, judgeJev: async () => { calls++; } }), { enforceConsultation: true });
  assert.equal(calls, 0); assert.equal(result.status, "ready");
  assert.deepEqual(result.draft.taskSpec!.items.map(item => item.id), ["output_1"]);
  assert.equal(result.draft.deliverable.value, "详细报告");
  assert.doesNotMatch(result.summary, /摘要/);
});

test("整句引文覆盖多个选项时，按编号匹配实际内容，不能悄悄沿用旧交付", async () => {
  for (const items of [["详细报告"], ["摘要", "详细报告"], ["报告", "详细报告"], ["摘要"]]) {
    const question = items.includes("报告") ? "1）报告 2）详细报告" : "请选择格式，1）摘要 2）详细报告";
    const { input, generateDraft } = suggested("第二项", question, items);
    const candidate = await generateDraft();
    for (const item of candidate.draft.taskSpec!.items) item.source.evidence[0]!.quote = question;
    let calls = 0;
    const result = await processTurn(input, withPreflight({ generateDraft: async () => candidate, judgeJev: async () => { calls++; } }),
      { enforceConsultation: true });
    assert.equal(calls, 0);
    if (!items.includes("详细报告")) {
      assert.equal(result.status, "needs_input"); assert.equal(result.confirmationQuestion, null);
      assert.deepEqual(result.draft.taskSpec!.items, []);
      continue;
    }
    assert.equal(result.status, "ready"); assert.equal(result.draft.deliverable.value, "详细报告");
    assert.deepEqual(result.draft.taskSpec!.items.map(item => item.content), ["详细报告"]);
    assert.equal(result.draft.taskSpec!.items[0]!.source.evidence[0]!.quote, question);
  }
});

test("系统只推荐一项交付时，按建议即可采纳，即使未配置 JEV 也不重复追问", async () => {
  const previous = completeDraft();
  previous.deliverable = { value: "中文周报", source: "inferred" };
  const question = decideNext(previous).question!;
  const { input, generateDraft } = suggested("按建议", question, ["中文周报"]);
  const result = await processTurn({ ...input, draft: previous }, withPreflight({ generateDraft }), { enforceConsultation: true });
  assert.equal(result.status, "ready"); assert.equal(result.question, null);
  assert.deepEqual(result.draft.deliverable, { value: "中文周报", source: "user" });
  assert.equal(result.draft.taskSpec!.items[0]!.source.kind, "accepted");
});

test("只有选项的共用部分被记录时，不把它当作唯一匹配的完整交付", async () => {
  const { input, generateDraft } = suggested("第二项", "1）简要报告 2）详细报告", ["报告"]);
  const result = await processTurn(input, withPreflight({ generateDraft }), { enforceConsultation: true });
  assert.equal(result.status, "needs_input");
  assert.deepEqual(result.draft.taskSpec!.items, []);
  assert.equal(result.confirmationQuestion, null);
});

test("否定句中的候选词不能作为接受依据", async () => {
  for (const [message, hasItem] of [["我不想要报告", true], ["我不想要报告", false], ["不接受报告", true]] as const) {
    const { input, generateDraft } = suggested(message, "需要摘要和报告吗？", ["报告"]);
    const candidate = structuredClone(await generateDraft());
    if (!hasItem) candidate.draft.taskSpec = emptyTaskSpec();
    const result = await processTurn(input, withPreflight({ generateDraft: async () => candidate }), { enforceConsultation: true });
    assert.equal(result.status, "ready");
    assert.deepEqual(result.draft.taskSpec!.items, []);
    assert.deepEqual(result.draft.deliverable, input.draft.deliverable);
  }
});

test("明确说只要摘要、不需要报告时，即使关闭 JEV 也逐项保留选择", async () => {
  const { input, generateDraft } = suggested("只要摘要，不需要报告", "建议提供摘要和报告", ["摘要", "报告"]);
  const result = await processTurn(input, withPreflight({ generateDraft }), { enforceConsultation: true });
  assert.equal(result.status, "ready");
  assert.equal(result.draft.deliverable.value, "摘要");
  assert.deepEqual(result.draft.taskSpec!.items.map(item => item.id), ["output_0"]);
  assert.doesNotMatch(result.summary, /报告/);
});

test("明确拒绝直接排除建议，保留已有交付和当轮禁止外发的限制", async () => {
  const { input, generateDraft } = suggested("不需要详细报告，先别外发", "建议加详细报告", ["详细报告"]);
  let calls = 0;
  const result = await processTurn(input, withPreflight({ generateDraft: async () => {
    const result = await generateDraft();
    result.draft.constraints.push({ source: "user", text: "先别外发" });
    return result;
  }, judgeJev: async () => { calls++; } }), { enforceConsultation: true });
  assert.equal(calls, 0); assert.equal(result.draft.taskSpec!.items.length, 0);
  assert.equal(result.draft.deliverable.value, input.draft.deliverable.value);
  assert.match(result.summary, /先别外发/);
});

test("部分采纳只核对一项，拒绝、歧义和失败均不能写成已接受", async () => {
  for (const choice of ["accepted", "rejected", "conditional", "unclear", "invalid", "unavailable"]) {
    const { input, generateDraft } = suggested("再补一点也行", "建议加详细报告", ["详细报告"]);
    let calls = 0, reviews = 0, request;
    const provider: Providers = { generateDraft, judgeJev: async target => {
      calls++; request = target;
      if (choice === "unavailable") throw new Error("timeout");
      const probabilities = Object.fromEntries(["accepted", "rejected", "conditional", "unclear"].map(key => [key, Number(key === choice)]));
      return { answers: { suggestion_adoption: { type: "choice", choice, probabilities } } };
    }, decideReask: async () => { reviews++; return { reask: false, question: "" }; } };
    const result = await processTurn(input, withPreflight(provider), { enforceConsultation: true });
    assert.equal(calls, 1); assert.equal(request!.suggestion, "详细报告");
    assert.equal("draft" in request!, false); assert.equal("item" in request!, false);
    assert.equal(reviews, Number(["conditional", "unclear"].includes(choice)));
    assert.equal(result.draft.taskSpec!.items.length, Number(choice === "accepted"));
    assert.equal(result.draft.deliverable.value, choice === "accepted" ? "详细报告" : input.draft.deliverable.value);
    assert.equal(result.confirmed, false);
    if (choice === "invalid" || choice === "unavailable") assert.equal(result.status, "needs_input");
  }
});

test("同轮多项争议只判断一个，保留未核对的关键业务点", async () => {
  const { input, generateDraft } = suggested("可以", "建议增加摘要以及详细报告", ["摘要", "详细报告"]);
  let calls = 0;
  const result = await processTurn(input, withPreflight({ generateDraft, judgeJev: async () => {
    calls++;
    return { answers: { suggestion_adoption: { type: "choice", choice: "accepted",
      probabilities: { accepted: .4, rejected: .3, conditional: .3, unclear: 0 } } } };
  }, decideReask: async () => ({ reask: true, question: "你希望单独提供一份摘要吗？" }) }), { enforceConsultation: true });
  assert.equal(calls, 1); assert.equal(result.diagnostic.jev.verdict, "unclear");
  assert.equal(result.status, "needs_input"); assert.deepEqual(result.draft.unresolved, ["deliverable"]);
  assert.equal(result.draft.taskSpec!.items.length, 0);
  assert.equal(result.question, "你希望单独提供一份摘要吗？");
});

test("用户修改的关键项即使复用编号也要有当轮依据，引文无效时不调用判断", async () => {
  const { input, generateDraft } = suggested("其他不变", "建议加报告", ["报告"]);
  const draft = (await generateDraft()).draft;
  const prior = structuredClone(draft);
  const earlier = { id: "earlier", role: "user" as const, content: "完整报告" };
  prior.taskSpec!.items[0]!.content = "完整报告";
  prior.taskSpec!.items[0]!.source = draft.taskSpec!.items[0]!.source = { kind: "user", evidence: [{ messageId: earlier.id, quote: "报告" }] };
  let calls = 0;
  await assert.rejects(processTurn({ ...input, draft: prior, evidenceMessages: [earlier] },
    { generateDraft, judgeJev: async () => { calls++; } }), /没有用户修改依据/);
  assert.equal(calls, 0);
});

test("旧展示缺少绑定或平台发生变化时先展示新评估，再次确认才签发回执", async () => {
  const providers = withPreflight({ generateDraft: async () => ({ draft: completeDraft() }) });
  const original = await processTurn({ message: "制作会议助手" }, providers, { enforceConsultation: true, platform: { version: 1 } });
  for (const version of [1, 2]) {
    const consultation = structuredClone(original.consultation!);
    if (version === 1) delete consultation.displayedReviewHash;
    const request = { message: "确认", lastQuestion: CONFIRMATION_QUESTION, draft: original.draft, consultation };
    const next = await processTurn(request, providers, { platform: { version } });
    assert.equal(next.confirmed, false); assert.equal(next.confirmation, undefined);
    assert.equal(next.status, "ready"); assert.equal(next.confirmationQuestion, CONFIRMATION_QUESTION);
    const confirmed = await processTurn({ ...request, consultation: next.consultation }, providers, { platform: { version } });
    assert.equal(confirmed.confirmed, true);
    assert.equal(confirmed.confirmation!.assessmentId, next.consultation!.assessments.at(-1)!.id);
  }
});

test("模型缺少关键字段时拒绝把残缺草稿标为完成", async () => {
  await assert.rejects(
    processTurn({ message: "创建助手" }, { generateDraft: async () => ({ draft: { goal: "任务" } }) }),
    ProviderError,
  );
});
