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
