import { assistantTurns } from "../applications/browser-check-contract.mjs";
import { InputError } from "../requirements/core.mjs";
import { applyRepairUpdates } from "../runtime/repair-scheduler.mjs";
import { toolInputValidation } from "../runtime/tool-input-diagnostics.mjs";
import { planReviewSubject } from "../verification/plan-review-subject.mjs";
import type { DevelopmentPlan } from "../contracts/development.mjs";
import { caseDecisionSchema } from "./development-case-arbitration.mjs";
import { hashValue, validatePlan } from "./development-contract.mjs";
import type { DevelopmentContext, DevelopmentEvidence, DevelopmentSummaryRecord } from "./development-controller-types.mjs";
import { developmentContentLimit, noteDevelopmentRejection } from "./development-policy.mjs";
import { TASK_ARBITRATION_LIMIT, type CaseDecision } from "./development-self-test.mjs";
import type { DevelopmentController } from "./development.mjs";

export interface AssistantCheckRevision {
  reportId: string;
  previousPlanHash: string;
  path: string;
  reviewedHash: string;
  outcome: "revised" | "rejected" | "blocked";
}

const owner = "assistant-check";
const reviewTarget = "assistant-check-prompt";
const root = "/application/page/assistantCheck";

export function failedAssistantAction(report: Pick<DevelopmentEvidence, "results">) {
  return report.results.find(row => row.caseId === "host_browser" && row.status === "failed"
    && row.step === "助手动作" && typeof row.actionId === "string" && typeof row.evidenceId === "string");
}

function failedTurn(plan: DevelopmentPlan, failure: NonNullable<ReturnType<typeof failedAssistantAction>>) {
  const turns = assistantTurns(plan.application?.page?.assistantCheck);
  const candidates = turns.flatMap((turn, index) => turn.expectAction === failure.actionId
    && (failure.turn === undefined || failure.turn === index + 1) ? [{ turn, index }] : []);
  if (candidates.length !== 1) return;
  const { turn, index } = candidates[0]!;
  return { turn, path: index === 0 ? root + "/prompt" : `${root}/followUps/${index - 1}/prompt` };
}

export function assistantCheckRepair(record: DevelopmentSummaryRecord) {
  const { plan, planHash, architectureRef } = record;
  if (!plan || !planHash || hashValue(plan) !== planHash) return;
  const delivery = record.deliveries?.findLast(row => row.failureReportId && row.package.planHash === planHash);
  if (!delivery) return;
  const report = record.reports?.find(row => row.id === delivery.failureReportId && row.mode === "runtime"
    && row.status === "failed" && row.planHash === planHash && row.codeHash === delivery.package.codeHash
    && row.architectureRef && hashValue(row.architectureRef) === hashValue(architectureRef));
  const failure = report && failedAssistantAction(report);
  const target = failure && failedTurn(plan, failure);
  if (!report || !failure || !target) return;
  const subjectHash = hashValue({ mode: "integration", architectureRef, plan, planHash, report, codeHash: report.codeHash });
  const review = record.reviews?.findLast(row => row.mode === "integration" && row.subjectHash === subjectHash
    && row.planHash === planHash && row.codeHash === report.codeHash);
  if (review?.verdict !== "revise" || review.issues.some(issue => issue.blocking && ["architecture", "environment"].includes(issue.kind))) return;
  const findings = review.issues.filter(issue => issue.blocking && issue.kind === "plan" &&
    (issue.candidatePaths?.includes(target.path)
      // Older reviewers described this field in prose. Require the exact recorded browser evidence.
      || !issue.candidatePaths?.length && issue.description.includes(String(failure.evidenceId))
      && /assistantCheck/iu.test(issue.description) && /prompt/iu.test(issue.description + issue.remedy)));
  if (findings.length) return { ...target, report, failure, findings };
}

export function canResumeAssistantCheck(record: DevelopmentSummaryRecord) {
  const repair = assistantCheckRepair(record);
  if (repair) return !record.assistantCheckRevisions?.some(row => row.reportId === repair.report.id && row.outcome === "blocked");
  if (record.needsReplan || !record.plan || !record.planHash || hashValue(record.plan) !== record.planHash) return false;
  return record.assistantCheckRevisions?.some(row => row.outcome === "revised" && row.reviewedHash === record.planHash
    && record.reports?.some(report => report.id === row.reportId && report.planHash === row.previousPlanHash && failedAssistantAction(report))
    && record.planAttempts?.some(({ planHash, review }) => planHash === row.reviewedHash && review.verdict === "pass"
      && review.subjectVersion === 3 && /^[a-f0-9]{64}$/u.test(review.caseRevisionHash ?? "")
      && review.subjectHash === hashValue(planReviewSubject(record.architectureRef, record.plan!, planHash, 3, review.caseRevisionHash))));
}

export async function reviseAssistantCheck(controller: DevelopmentController, ctx: DevelopmentContext, repair: NonNullable<ReturnType<typeof assistantCheckRepair>>) {
  const record = ctx.record, plan = record.plan!, previousPlanHash = record.planHash!;
  const { path, turn, report, failure, findings } = repair;
  const rows = record.assistantCheckRevisions ??= [];
  const previous = rows.filter(row => row.reportId === report.id && row.previousPlanHash === previousPlanHash && row.path === path);
  const last = previous.at(-1);
  if (last?.outcome === "blocked") return { status: "blocked", summary: "独立评审发现上游阻断，须处理原评语后才能订正助手验收。" };
  if (rows.filter(row => row.path === path).length >= TASK_ARBITRATION_LIMIT)
    return { status: "failed", summary: "该轮助手验收提问已达到用例仲裁上限，原用例、证据和订正记录已保存。" };
  const feedback = last && record.planAttempts.findLast(row => row.planHash === last.reviewedHash)?.review;
  const revision = { target: reviewTarget, caseId: failure.caseId, previousPlanHash, reportId: report.id, path,
    codeHash: report.codeHash, originalTurn: turn, failure, findings };
  await controller.phase(ctx, "planning", "正在订正上线验收的助手提问…");
  const schema = { ...caseDecisionSchema, properties: { ...caseDecisionSchema.properties,
    kind: { type: "string", enum: ["case"] }, guidance: { type: "string", enum: [""] },
    updates: { ...caseDecisionSchema.properties!.updates, minItems: 1, maxItems: 1 } } };
  const candidate = (decision: CaseDecision) => {
    const update = decision.updates[0]!;
    if (update.path !== path || typeof update.value !== "string" || update.value.trim() === turn.prompt.trim())
      throw new InputError(`只允许订正失败轮的提问 ${path}，须提供实际变化。`);
    const corrected = validatePlan(applyRepairUpdates(plan, [update]), { architecture: record.architecture });
    if (hashValue(applyRepairUpdates(corrected, [{ path, value: turn.prompt }])) !== previousPlanHash)
      throw new InputError("助手验收订正改变了原提问之外的计划字段。");
    return corrected;
  };
  const handle = await controller.role(ctx, { kind: "planner", counter: record.planning, limit: null, blocker: false,
    scope: { target: reviewTarget, reportId: report.id, previousPlanHash, path, attempt: previous.length },
    contentOwner: owner, submission: { name: "submit_case_arbitration", schema, page: true,
      instruction: "只订正指定的助手验收提问。让用户以自然措辞明确要求执行原预期动作，并给出该场景必要的参数和目标。只交 kind=case、reason、空 guidance 与 caseRevision.path 的一处替换。保留原动作和结果断言。禁止在提问中提供正确答案或要求伪造证据。" },
    diagnose: (_value, error) => [{ path, reason: "case_decision_invalid",
      remedy: error instanceof InputError ? error.message : "按失败轮及原验收要求订正后再提交。" }],
    validate: value => {
      if (!toolInputValidation(value, schema).valid) throw new InputError("须提交含依据的单处提问订正。");
      const decision = value as CaseDecision;
      if (!decision.reason.trim()) throw new InputError("订正须说明与原验收的对应关系。");
      candidate(decision);
      return decision;
    } });
  let decision: CaseDecision;
  try {
    decision = await controller.ask(ctx, handle, { ...controller.base(ctx), mode: "case_arbitration",
      caseRevision: revision, ...(feedback ? { feedback } : {}) });
  } finally { await controller.dispose(ctx, handle); }
  const corrected = candidate(decision), reviewedHash = hashValue(corrected);
  const review = await controller.review(ctx, "plan", { plan: corrected, planHash: reviewedHash, caseRevision: {
    ...revision, prompt: decision.updates[0]!.value, rationale: decision.reason,
    instruction: "仅核对该轮新旧提问和原动作、结果断言。新提问须明确要求原操作，保留业务目标及场景，避免在提问中给出断言答案或要求伪造回执。此处通过只批准订正，实际效果仍由原浏览器验收检查。" } });
  const blocked = review.verdict === "blocked" || review.issues.some(issue => issue.blocking && ["architecture", "environment"].includes(issue.kind));
  if (review.verdict === "pass") await controller.freezeRepairPlan(ctx, corrected);
  record.planAttempts.push({ plan: corrected, planHash: reviewedHash, review });
  record.pendingReview = null;
  delete handle.reference.pendingResult;
  rows.push({ reportId: report.id, previousPlanHash, path, reviewedHash,
    outcome: review.verdict === "pass" ? "revised" : blocked ? "blocked" : "rejected" });
  if (review.verdict === "pass") controller.acceptAssistantCheckPlan(ctx, corrected, reviewedHash);
  else noteDevelopmentRejection(record, owner, { reportId: report.id, subjectHash: review.subjectHash }, review);
  await controller.save(ctx);
  if (blocked) return { status: "blocked", summary: review.summary };
  if ((record.retryPolicy?.content[owner]?.count ?? 0) >= developmentContentLimit(record, owner))
    return { status: "failed", summary: "助手验收提问订正达到退回上限，原用例与评语已保存。" };
}
