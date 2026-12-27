import { InputError, ProviderError } from "../requirements/core.mjs";
import { DEFAULT_JEV_MODEL, jevRequestDiagnostic, requestJevDecision } from "../requirements/providers.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import { hashValue, validateReview } from "./development-contract.mjs";
import { inspectDevelopmentCode } from "./development-workspace.mjs";
import type { DevelopmentReview } from "../contracts/development.mjs";
import type { DevelopmentController } from "./development.mjs";
import type { DevelopmentContext } from "./development-controller-types.mjs";
import type { DevelopmentSnapshot } from "./development-workspace.mjs";
import { FAILURE_ACCEPTANCE_GUIDE } from "../verification/acceptance-contract.mjs";
import { jevMaterialOverflow } from "../runtime/jev-material.mjs";
import { developmentJudgmentState, developmentJudgmentStateV4, developmentJudgmentStateV5, developmentJudgmentStateV6, developmentJudgmentStateV7, fitDevelopmentJudgmentV7, pageJudgmentMaterials, type JudgmentPayload, type JudgmentScope, type JudgmentCode } from "./development-judgment-materials.mjs";
import { reviewerProbeReceipts } from "./development-review-probe.mjs";
import type { DevelopmentReviewRound } from "./development-review-round.mjs";
import { ACTION_CASE_GUIDE, HISTORICAL_PAGE_CHECK_GUIDE, PAGE_CHECK_GUIDE } from "./development-prompts.mjs";
import { historicalDevelopmentTestCapabilities } from "./development-test-capabilities.mjs";

interface Assessment { necessity: number; strictness: number; basis: string; route: "pass" | "revise" }
interface Receipt { stateHash: string; attempts: number; longContextRetry?: true; formatFailures: number; responses: unknown[]; assessment: Assessment | null }
export interface DevelopmentJudgmentCheckpoint {
  version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10; previousPolicy?: DevelopmentJudgmentCheckpoint; bindingHash: string; original: DevelopmentReview; receipts: Record<string, Receipt>;
  effective: DevelopmentReview | null; hash: string;
}
const rubric = { version: "development-group-jev-v1", necessityAtLeast: 75, strictnessBelow: 50, questions: {
  necessity: { type: "score", instructions: "判断本组这一条阻断意见所要求的最小必要修复。以确认需求、当前研发阶段、实际代码和程序报告为准，评语不是事实。规划检查任务和测试，任务评审只要求当前及已完成任务，整体评审检查完整交付。混合意见只评真实缺陷，不把附带优化算成必改。",
    criteria: ["问题不存在，当前资料已满足要求。", "只有命名、目录、写法或可选优化偏好。", "有改进空间，但不妨碍已确认功能及必要验证。", "具体材料证明需求遗漏、功能错误或必要测试缺口，当前必须修复。", "核心功能缺失、违反硬性约束或已有实际执行失败，必须修复。"] },
  strictness: { type: "score", instructions: "判断打回是否超出已确认需求和当前研发职责。允许功能等价的实现，不强加框架、多层抽象、每个内部函数的独立设计或重复测试。未来任务未实现不构成当前任务缺陷。真实代码和测试问题仍需处理，不能沿用架构阶段免写代码细节的标准。",
    criteria: ["仅针对当前真实缺陷，修复要求适当。", "略保守，但仍是必要修复。", "要求混合真实问题与不必要扩展，应采用最小修复。", "主要是未确认功能、写法偏好、过度设计或重复验证。", "完全基于偏好或未来任务阻拦，当前要求已满足。"] },
  basis: { type: "choice", instructions: "记录材料是否支持本条意见。只记录依据，不另设补查、置信度或暂停出口；合法评分仅产生通过或打回修改。程序实际测试结果保持原状。",
    criteria: { supported: "材料支持意见所述事实。", contradicted: "材料反证全部阻断主张。", unproven: "现有材料不足以确认意见。" } },
} };
const historicalRubrics = { 1: rubric, 2: { ...rubric, version: "development-group-jev-v2", failureAcceptanceGuide: FAILURE_ACCEPTANCE_GUIDE },
  3: { ...rubric, version: "development-group-jev-v3", failureAcceptanceGuide: FAILURE_ACCEPTANCE_GUIDE },
  4: { ...rubric, version: "development-group-jev-v4", failureAcceptanceGuide: FAILURE_ACCEPTANCE_GUIDE },
  5: { ...rubric, version: "development-group-jev-v5", failureAcceptanceGuide: FAILURE_ACCEPTANCE_GUIDE },
  6: { ...rubric, version: "development-group-jev-v6", failureAcceptanceGuide: FAILURE_ACCEPTANCE_GUIDE, questions: {
    necessity: { ...rubric.questions.necessity, instructions: "只评当前责任范围内的最小修复。真实缺陷、冻结测试失败、遗漏确认需求或违反安全隔离边界，必要分高、过严分低。沿完整入口、下游保护和回退核对反例。本组 reviewerProbes 对同一输入的实际结果反证所称错误时，basis=contradicted，必要分为0。摘录未显示的部分及未执行的探针不能证明输出。" },
    strictness: { ...rubric.questions.strictness, instructions: "task/integration 的计划和正式报告用例已冻结，开发者无权追加临时用例。冻结测试通过、常规输入和合理边界/回退已满足且局限已说明时，逆推内部步长、采样点、阈值的病态输入或额外数学完备性要求，过严分至少50（量表2）。与通过实测相冲突的无验证静态猜测、复审中无具体回归或已确认硬要求违反的新门槛，同样降为建议。按 reviewRound 的上轮阻断与文件变化判断。" },
    basis: { ...rubric.questions.basis, instructions: "按冻结计划、实测报告、代码路径和本组只读探针核对评语。探针只证明这个输入的观察结果，不能替代验收。输入输出的字节数超过摘录时只凭可见内容判断。反证选 contradicted，未核实选 unproven，有直接依据选 supported。" },
  } } };

// Keep already issued receipts bound to the material and rubric they actually saw.
const issuedRubrics = { ...historicalRubrics, 7: { ...historicalRubrics[6], version: "development-group-jev-v7" },
  8: { ...historicalRubrics[6], version: "development-group-jev-v8", questions: {
    necessity: { ...rubric.questions.necessity, instructions: "只评当前责任范围内的最小修复。真实缺陷、冻结测试失败、遗漏确认需求或违反安全隔离边界，必要分高、过严分低。实测或完整代码路径证明确认需求内的常规有效输入被系统性拒绝、降级或无法从承诺入口使用，属于核心能力缺失，必要性应进入3–4档。冻结样例通过不能反证不同输入的缺陷。沿入口、下游保护与回退核对 reviewerProbes，只有同一输入、同一入口、同一业务主张被实际结果反证，才判 contradicted，必要分为0。" },
    strictness: { ...rubric.questions.strictness, instructions: "task/integration 的计划和正式报告用例已冻结，开发者无权追加临时用例。常规能力、合理边界和约定降级均已满足时，仅为超出需求的完备性、病态输入或实现偏好打回，过严分至少50（量表2）。已有证据证明确认范围内的能力缺失时，不适用该保护。按 reviewRound 的上轮阻断与文件变化判断，复审无具体回归或明确违反硬要求、安全边界的新增门槛只作建议。" },
    basis: { ...rubric.questions.basis, instructions: "按冻结计划、实测报告、完整代码路径和本组只读探针核对评语。探针 passed 仅表示执行与契约检查通过，没有业务断言，不能替代验收。只凭可见摘录判断，未执行或未展示的结果不能作证。仅同一输入、同一入口、同一业务主张被实际结果反证时选 contradicted；有直接依据选 supported，证据不足选 unproven。" },
  } } };

function assess(response: unknown, version: DevelopmentJudgmentCheckpoint["version"]): Assessment {
  const answers = objectFields(objectFields(response).answers);
  const score = (input: unknown) => {
    const raw = objectFields(input), probabilities = objectFields(raw.probabilities);
    if (raw.type !== "score" || typeof raw.score !== "number" || !Number.isFinite(raw.score) || raw.score < 0 || raw.score > 4
      || typeof raw.confidence !== "number" || !Number.isFinite(raw.confidence) || raw.confidence < 0 || raw.confidence > 1
      || Object.keys(probabilities).sort().join() !== "0,1,2,3,4"
      || Object.values(probabilities).some(p => typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1)
      || Math.abs(Object.values(probabilities).reduce<number>((sum, p) => sum + Number(p), 0) - 1) > .02
      || Math.abs(Object.entries(probabilities).reduce((sum, [level, p]) => sum + Number(level) * Number(p), 0) - raw.score) > .06)
      throw new InputError("研发 JEV 分数结构无效。");
    return raw.score * 25;
  };
  const scoredNecessity = score(answers.necessity), strictness = score(answers.strictness), basis = objectFields(answers.basis), p = objectFields(basis.probabilities);
  if (basis.type !== "choice" || !["supported", "contradicted", "unproven"].includes(String(basis.choice))
    || Object.keys(p).sort().join() !== "contradicted,supported,unproven"
    || Object.values(p).some(p => typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1)
    || Math.abs(Object.values(p).reduce<number>((sum, p) => sum + Number(p), 0) - 1) > .02)
    throw new InputError("研发 JEV 依据判断结构无效。");
  const necessity = version >= 6 && basis.choice === "contradicted" ? 0 : scoredNecessity;
  return { necessity, strictness, basis: String(basis.choice), route: necessity >= 75 && strictness < 50 ? "revise" : "pass" };
}
const seal = (value: DevelopmentJudgmentCheckpoint) => {
  const { hash: _hash, ...body } = value;
  return { ...body, hash: hashValue(body) };
};
export function readDevelopmentJudgment(value: DevelopmentJudgmentCheckpoint) {
  const { hash, ...body } = value;
  if (![1, 2, 3, 4, 5, 6, 7, 8, 9, 10].includes(value.version) || hash !== hashValue(body) || !/^[a-f0-9]{64}$/u.test(value.bindingHash)
    || !value.receipts || !value.original || !Array.isArray(value.original.issues)) throw new InputError("研发 JEV 判定记录无效。");
  for (const [id, receipt] of Object.entries(value.receipts)) {
    if (!value.original.issues.some(issue => issue.id === id && issue.blocking)
      || !Number.isSafeInteger(receipt.attempts) || receipt.attempts < 0 || !Array.isArray(receipt.responses)
      || receipt.longContextRetry !== undefined && (receipt.longContextRetry !== true || receipt.attempts < 2)
      || receipt.responses.length > receipt.attempts || !Number.isSafeInteger(receipt.formatFailures) || receipt.formatFailures < 0 || receipt.formatFailures > 3
      || !/^[a-f0-9]{64}$/u.test(receipt.stateHash)
      || receipt.assessment && !value.previousPolicy?.receipts[id]?.assessment && hashValue(receipt.assessment) !== hashValue(assess(receipt.responses.at(-1), value.version)))
      throw new InputError("研发 JEV 的原意见、响应或累计用量无法核验。");
  }
  if (value.previousPolicy !== undefined) {
    const previous = value.previousPolicy;
    if (!previous || value.version < 3 || previous.version >= value.version || previous.effective !== null
      || hashValue(previous.original) !== hashValue(value.original)) throw new InputError("研发 JEV 策略升级来源无效。");
    readDevelopmentJudgment(previous);
    for (const [id, old] of Object.entries(previous.receipts)) {
      const next = value.receipts[id];
      if (!next || next.attempts < old.attempts || next.formatFailures < old.formatFailures || old.longContextRetry && !next.longContextRetry
        || hashValue(next.responses.slice(0, old.responses.length)) !== hashValue(old.responses)
        || (old.assessment ? hashValue(next) !== hashValue(old) : next.assessment && next.responses.length === old.responses.length))
        throw new InputError("研发 JEV 策略升级丢失旧评分、用量或响应。");
    }
  }
  if (value.effective && value.original.issues.some(issue => issue.blocking && !value.receipts[issue.id]?.assessment))
    throw new InputError("已完成研发 JEV 判定缺少原始评分。");
  return value;
}

function historicalState(version: 1 | 2, ctx: DevelopmentContext, groupId: string, mode: string, issue: DevelopmentReview["issues"][number],
  payload: JudgmentPayload, code: JudgmentCode, scope?: JudgmentScope) {
  const taskIds = new Set([...(issue.taskIds ?? []), ...(payload.task ? [payload.task.id] : [])]);
  if (!taskIds.size && scope?.kind === "cases") for (const row of payload.plan.cases)
    if (scope.ids.includes(row.id)) taskIds.add(row.taskId);
  const tasks = payload.plan.tasks.filter(task => taskIds.has(task.id));
  const files = new Set([...(issue.files ?? []), ...tasks.flatMap(task => task.files), ...(scope?.kind === "files" ? scope.ids : [])]);
  if (code && !files.size) for (const file of code.files) files.add(file.path);
  const caseIds = new Set(payload.plan.cases.filter(row => scope?.kind === "cases" ? scope.ids.includes(row.id)
    : !taskIds.size || taskIds.has(row.taskId)).map(row => row.id));
  const report = payload.report ? { ...payload.report, results: payload.report.results.filter(row => caseIds.has(row.caseId)),
    reportHash: hashValue(payload.report), totalResults: payload.report.results.length,
    resultIndex: payload.report.results.map(row => ({ caseId: row.caseId, status: row.status, reason: row.reason ?? null })) } : null;
  const facts = objectFields(payload.caseFacts);
  const state = { stage: `研发独立评审：${mode}`, groupId, scope: scope ?? { kind: "whole-object", ids: [] }, objection: issue,
    requirements: ctx.record.architecture.requirements, design: ctx.record.architecture.design,
    plan: { ...payload.plan, cases: payload.plan.cases.filter(row => caseIds.has(row.id)) },
    code: code ? [...files].map(path => {
      const content = code.contents.get(path);
      return content ? { path, exists: true, content: content.toString("utf8") }
        : { path, exists: false, notice: "当前快照没有此文件；结合任务阶段判断是否应已实现，缺失事实本身不等于当前任务有错。" };
    }) : [],
    currentTaskId: payload.task?.id ?? null, completedTaskIds: ctx.record.tasks.filter(task => task.status === "verified").map(task => task.id),
    report, runtimeCapabilities: ctx.record.architecture.runtimeCapabilities ?? null,
    ...(version === 2 ? { failureAcceptanceGuide: FAILURE_ACCEPTANCE_GUIDE, testCapabilities: historicalDevelopmentTestCapabilities() } : {}),
    programFacts: { admissionFacts: payload.admissionFacts ?? null, caseFacts: payload.caseFacts ? { ...facts,
      cases: Array.isArray(facts.cases) ? facts.cases.filter(row => caseIds.has(String(objectFields(row).caseId))) : [] } : null },
    routing: { necessityAtLeast: 75, strictnessBelow: 50, otherwise: "pass" },
    instruction: "仅判定本组这一条阻断意见，保留其他组职责。以实际材料判断，不能把评语当需求或把未执行当成功。合法评分只有通过和打回修改；程序测试失败仍由程序拦住。" };
  return state;
}

export async function judgeDevelopmentReview(controller: DevelopmentController, ctx: DevelopmentContext, groupId: string,
  mode: string, original: DevelopmentReview, payload: JudgmentPayload, snapshot?: DevelopmentSnapshot, scope?: JudgmentScope, round?: DevelopmentReviewRound): Promise<DevelopmentReview> {
  const key = hashValue({ subjectHash: original.subjectHash, original }), saved = ctx.record.reviewJudgments?.[key];
  if (!controller.config?.jevApiKey && !saved) return original;
  const probes = snapshot ? reviewerProbeReceipts(ctx.record, { subjectHash: original.subjectHash, groupId, codeHash: snapshot.hash }) : [];
  const prior = issuedRubrics[8];
  const pageGuide = ctx.record.pageProbes ? PAGE_CHECK_GUIDE : HISTORICAL_PAGE_CHECK_GUIDE;
  const planningGuide = mode === "plan" ? ACTION_CASE_GUIDE + (payload.plan.application?.page ? pageGuide : "") : "";
  const rubrics = { ...issuedRubrics,
    9: { ...prior, version: "development-group-jev-v9", questions: { ...prior.questions,
      strictness: { ...prior.questions.strictness, instructions: prior.questions.strictness.instructions + planningGuide } } },
    10: { ...prior, version: "development-group-jev-v10", questions: { ...prior.questions,
      strictness: { ...prior.questions.strictness, instructions: prior.questions.strictness.instructions + planningGuide } } } };
  // Planning reviews through v8 were bound without round evidence, including on re-review.
  const evidenceRound = (version: DevelopmentJudgmentCheckpoint["version"]) => mode === "plan" && version < 9 ? undefined : round;
  const binding = (version: DevelopmentJudgmentCheckpoint["version"]) => hashValue({ runId: ctx.record.id, architectureRef: ctx.record.architectureRef, groupId, mode, rubric: rubrics[version],
    subjectHash: original.subjectHash, planHash: payload.planHash, codeHash: snapshot?.hash ?? null, reportId: payload.report?.id ?? null,
    ...(version >= 3 ? { scope: scope ?? null, reportHash: payload.report ? hashValue(payload.report) : null } : {}),
    ...(version >= 6 ? { reviewEvidenceHash: hashValue({ probes, reviewRound: evidenceRound(version) ?? null }) } : {}),
    model: controller.config.jevModel || (version <= 9 ? "jev-1.14.0" : DEFAULT_JEV_MODEL), original });
  const currentVersion = !saved ? 10 : saved.version < 6 ? 6 : saved.version;
  let checkpoint = saved ? structuredClone(readDevelopmentJudgment(saved))
    : seal({ version: currentVersion, bindingHash: binding(currentVersion), original: structuredClone(original), receipts: {}, effective: null, hash: "" });
  const persist = async () => {
    controller.guard(ctx); (ctx.record.reviewJudgments ??= {})[key] = seal(structuredClone(checkpoint)); await controller.save(ctx);
  };
  if (!saved) await persist();
  const issues = original.issues.filter(row => row.blocking);
  const code = snapshot && issues.length ? await inspectDevelopmentCode((await controller.workspace.validateSnapshot(snapshot, ctx.record.agentId)).path) : null;
  if (snapshot && code && code.hash !== snapshot.hash) throw new InputError("研发 JEV 读取的代码与冻结快照不一致。");
  const stateFor = (version: DevelopmentJudgmentCheckpoint["version"], issue: DevelopmentReview["issues"][number]) => {
    if (version === 1 || version === 2) return historicalState(version, ctx, groupId, mode, issue, payload, code, scope);
    if (version === 3) return developmentJudgmentState(ctx, groupId, mode, issue, payload, code, scope);
    if (version === 4) return developmentJudgmentStateV4(ctx, groupId, mode, issue, payload, code, scope);
    if (version === 5) return developmentJudgmentStateV5(ctx, groupId, mode, issue, payload, code, scope);
    if (version === 10) {
      const { state, anchors } = developmentJudgmentStateV7(ctx, groupId, mode, issue, payload, code, scope, probes, evidenceRound(version));
      const material = payload.plan.application?.page ? pageJudgmentMaterials(state, mode, payload) : state;
      if ("pageAcceptance" in material) {
        const checks = objectFields(material.pageAcceptance);
        for (const field of Object.keys(checks)) if (checks[field] === undefined) delete checks[field];
      }
      const assembled = payload.caseRevision ? { ...material, caseRevision: payload.caseRevision } : material;
      return fitDevelopmentJudgmentV7(assembled, rubrics[10].questions, anchors, payload.plan, scope);
    }
    const state = developmentJudgmentStateV6(ctx, groupId, mode, issue, payload, code, scope, probes, evidenceRound(version));
    const material = version === 7 || version >= 8 && payload.plan.application?.page ? pageJudgmentMaterials(state, mode, payload) : state;
    if (version >= 8 && "pageAcceptance" in material) {
      // Bind only the optional page fields present in the JSON sent for scoring.
      const checks = objectFields(material.pageAcceptance);
      for (const field of Object.keys(checks)) if (checks[field] === undefined) delete checks[field];
    }
    return payload.caseRevision ? { ...material, caseRevision: payload.caseRevision } : material;
  };
  const verifySource = (source: DevelopmentJudgmentCheckpoint) => {
    if (source.previousPolicy) verifySource(source.previousPolicy);
    if (source.bindingHash !== binding(source.version) || hashValue(source.original) !== hashValue(original))
      throw new InputError("研发 JEV 判定与当前计划、代码或报告不一致，原用量保留。");
    for (const issue of issues) {
      const receipt = source.receipts[issue.id];
      if (receipt && !source.previousPolicy?.receipts[issue.id]?.assessment && receipt.stateHash !== hashValue(stateFor(source.version, issue)))
        throw new InputError("研发 JEV 评分材料版本不一致。");
    }
  };
  verifySource(checkpoint);
  if (checkpoint.version !== currentVersion && checkpoint.effective === null) {
    const previousPolicy = structuredClone(checkpoint);
    for (const issue of issues) {
      const receipt = checkpoint.receipts[issue.id];
      if (receipt && !receipt.assessment) receipt.stateHash = hashValue(stateFor(currentVersion, issue));
    }
    checkpoint = seal({ ...checkpoint, version: currentVersion, bindingHash: binding(currentVersion), previousPolicy });
    await persist();
  }
  for (const issue of issues) {
    if (checkpoint.receipts[issue.id]?.assessment) continue;
    const state = stateFor(checkpoint.version, issue);
    const overflow = jevMaterialOverflow(state, rubrics[checkpoint.version].questions);
    if (overflow) throw Object.assign(new InputError("本条研发争议材料超过普通 JEV 输入预算，请缩小引用范围。"), {
      diagnostic: { stage: "development", phase: ctx.record.phase, role: "jev", reason: "review_judgment_material_capacity",
        groupId, issueId: issue.id, ...overflow } });
    const stateHash = hashValue(state), receipt: Receipt = checkpoint.receipts[issue.id] ??= { stateHash, attempts: 0, formatFailures: 0, responses: [], assessment: null };
    if (receipt.stateHash !== stateHash) throw new InputError("研发 JEV 评分材料版本不一致。");
    while (!receipt.assessment && receipt.formatFailures < 3) {
      let response: unknown;
      try {
        response = await requestJevDecision({ config: controller.config, state, questions: rubrics[checkpoint.version].questions, signal: ctx.signal,
          onAttempt: async () => {
            receipt.attempts++;
            await persist();
          } });
      } catch (error) {
        if (objectFields(error).name === "AbortError") throw error;
        ctx.signal.throwIfAborted();
        const diagnostic = objectFields(objectFields(error).diagnostic);
        if (!(error instanceof ProviderError) && typeof diagnostic.reason !== "string" && typeof diagnostic.httpStatus !== "number") throw error;
        if (diagnostic.reason !== "invalid_json") throw Object.assign(new InputError(error instanceof Error ? error.message : "研发 JEV 请求未完成。"),
          { diagnostic: { stage: "development", phase: ctx.record.phase, role: "jev", reason: "review_judgment_request",
            groupId, issueId: issue.id, ...jevRequestDiagnostic(diagnostic, state, receipt.attempts) } });
        response = { error: "invalid_json" };
      }
      receipt.responses.push(response);
      try { receipt.assessment = assess(response, checkpoint.version); }
      catch (error) { if (!(error instanceof InputError)) throw error; receipt.formatFailures++; }
      await persist();
    }
    if (!receipt.assessment) throw Object.assign(new InputError("本组研发 JEV 连续三次返回无效格式，已保存原报告和计数。"),
      { diagnostic: { stage: "development", phase: ctx.record.phase, role: "jev", reason: "review_judgment_format", groupId, issueId: issue.id } });
  }
  const effective = structuredClone(original);
  for (const issue of effective.issues.filter(row => row.blocking)) {
    const decision = checkpoint.receipts[issue.id]!.assessment!;
    if (decision.route === "pass") {
      issue.blocking = false;
      issue.remedy = `本组 JEV 撤销强制修改，作为建议保留（必要分 ${decision.necessity}，过严分 ${decision.strictness}）。原报告与评分留档；不表示代码已修改。`;
    }
  }
  effective.verdict = effective.issues.some(row => row.blocking) ? "revise" : "pass";
  effective.summary = `本组${effective.verdict === "pass" ? "通过" : "需要修改"}；保留 ${effective.issues.filter(row => row.blocking).length} 项必要修改，JEV 原始评分已保存。`;
  validateReview(effective, { subjectHash: original.subjectHash, plan: payload.plan });
  if (checkpoint.effective && hashValue(checkpoint.effective) !== hashValue(effective)) throw new InputError("研发 JEV 保存结论与评分不符。");
  if (!checkpoint.effective) { checkpoint.effective = effective; await persist(); }
  return effective;
}
