import { InputError } from "../requirements/core.mjs";
import { applyRepairUpdates, validateRepairResult } from "../runtime/repair-scheduler.mjs";
import { toolInputValidation } from "../runtime/tool-input-diagnostics.mjs";
import type { ToolSchema } from "../contracts/tools.mjs";
import { hashValue, validatePlan } from "./development-contract.mjs";
import { noteDevelopmentRejection } from "./development-policy.mjs";
import { inspectDevelopmentCode } from "./development-workspace.mjs";
import { ownsPageResources } from "./development-context.mjs";
import { selfTestMismatch, TASK_ARBITRATION_LIMIT, type CaseDecision, type SelfTestFailure } from "./development-self-test.mjs";
import type { DevelopmentController } from "./development.mjs";
import type { DevelopmentContext, DevelopmentRunRecord, TaskProgress } from "./development-controller-types.mjs";

const explanation = { type: "string", minLength: 1, maxLength: 2000 };
export const caseDecisionSchema: ToolSchema = { type: "object", additionalProperties: false, required: ["kind", "reason", "guidance", "updates"],
  properties: { kind: { type: "string", enum: ["code", "case"] }, reason: explanation, guidance: { type: "string", maxLength: 2000 },
    updates: { type: "array", maxItems: 24, items: { type: "object", additionalProperties: false,
      required: ["path", "value"], properties: { path: { type: "string", maxLength: 500 }, value: {} } } } } };
const instruction = "你是本任务的规划方。按原需求、宿主事实或独立计算核对 caseRevision 和冻结代码。代码错时提交 kind=code、具体 guidance、空 updates。用例错时提交 kind=case、独立依据 reason、空 guidance，以及相对该用例的局部替换 updates（例如 /assertions/0/expectedJson，保持原值的 JSON 编码）。保留原验收目标和覆盖。修改须由独立计划评审确认，不能照抄实际输出作为预期。";
const reviewInstruction = "逐项对照旧用例、失败证据、规划依据和确认的需求。只有修正了用例错误且没有降低真实需求标准才能通过。";
const correctionInstruction = "本轮只允许 kind=case。对照原用例、失败报告和上轮评审意见，修正被退回的订正。提供独立依据 reason、空 guidance 和相对原用例的最小替换 updates，保留原编号、归属和覆盖。不能改判代码错误绕过复评。";

function revisedPlan(record: DevelopmentRunRecord, caseId: string, decision: CaseDecision) {
  const plan = record.plan!, index = plan.cases.findIndex(row => row.id === caseId);
  if (index < 0 || !decision.updates.length || decision.guidance.trim()) throw new InputError("用例裁决须引用原冻结用例并提供实际订正。");
  const original = plan.cases[index]!;
  const fixedFields = ["id", "taskId", "acceptanceId", "kind"];
  const paths = Object.keys(original).filter(key => !fixedFields.includes(key)).map(key => `/${key}`);
  const patch = validateRepairResult({ baseHash: hashValue(original), issueIds: [caseId], summary: decision.reason, updates: decision.updates },
    { issueIds: [caseId], paths }, original);
  const corrected = applyRepairUpdates(original, patch.updates);
  const candidate = validatePlan({ ...plan, cases: plan.cases.map((test, i) => i === index ? corrected : test) }, { architecture: record.architecture, stored: true });
  if (candidate.cases[index]!.assertions.length < original.assertions.length) throw new InputError("用例订正须保留原断言覆盖。");
  const unchanged = { ...candidate, cases: candidate.cases.map((row, i) => i === index ? plan.cases[index]! : row) };
  if (hashValue(unchanged) !== record.planHash) throw new InputError("局部修订改变了争议用例以外的冻结内容。");
  if (hashValue(candidate) === record.planHash) throw new InputError("修订后的用例没有变化。");
  return candidate;
}

function readDecision(value: unknown, record: DevelopmentRunRecord, caseId: string, reviewingCorrection: boolean) {
  if (!toolInputValidation(value, caseDecisionSchema).valid) throw new InputError("裁决须给出 kind、reason、guidance 和 updates。");
  const decision = value as CaseDecision;
  if (!decision.reason.trim()) throw new InputError("请说明裁决的独立依据。");
  if (decision.kind === "case") revisedPlan(record, caseId, decision);
  else if (reviewingCorrection || !decision.guidance.trim() || decision.updates.length)
    throw new InputError("代码问题须给出具体修改指引并保留原用例。已被评审退回的用例订正须先解决阻断意见。");
  return structuredClone(decision);
}

export async function arbitrateSelfTest(controller: DevelopmentController, ctx: DevelopmentContext, task: TaskProgress, failure: SelfTestFailure) {
  const record = ctx.record, { report, result, signature } = failure, caseId = result.caseId;
  const rows = record.caseArbitrations ??= [], previous = rows.filter(row => row.taskId === task.id);
  const terminal = (reason: string, message: string, status = "failed") => ({ status, message,
    diagnostic: { stage: "development", phase: record.phase, reason, taskId: task.id, caseId, reportId: report.id, signature, consecutive: failure.count } });
  const last = previous.at(-1);
  const guided = previous.find(row => row.signature === signature && row.outcome === "guided");
  if (guided)
    return terminal("self_test_guidance_failed", `研发层「${task.title}」开发自测中，用例 ${caseId} 按指引复测仍出现同一失败，已结束该任务。请核对原报告和规划指引「${guided.decision!.guidance}」。`);
  if (last?.outcome === "blocked" && last.reportId === report.id)
    return terminal("case_revision_blocked", `规划修订用例 ${caseId} 时独立评审发现上游阻断，须处理原评语后再验收。`, "blocked");
  let row = previous.find(item => !item.outcome);
  if (row && (row.reportId !== report.id || row.signature !== signature || row.planHash !== record.planHash))
    throw new InputError("待处理裁决与原报告或冻结计划不一致。");
  if (!row) {
    if (previous.length >= TASK_ARBITRATION_LIMIT)
      return terminal("self_test_arbitration_limit", `研发层「${task.title}」的 ${previous.length} 次规划仲裁已用完，用例 ${caseId} 仍未解决。任务已失败，原报告和裁决已保存。`);
    row = { taskId: task.id, reportId: report.id, signature, planHash: record.planHash!, caseId,
      ...(record.planningArtifact ? { previousArtifactHash: record.planningArtifact.hash } : {}),
      ...(failure.objection ? { objection: failure.objection } : {}) };
    rows.push(row);
    await controller.save(ctx);
  }
  await controller.phase(ctx, "planning", `规划正在核对「${task.title}」的失败用例 ${caseId}…`);
  const test = record.plan!.cases.find(item => item.id === caseId)!;
  const handoff = record.handoffs.findLast(item => item.taskId === task.id);
  const rejected = previous.findLast(item => item.outcome === "rejected" && item.reportId === report.id && item.signature === signature);
  const feedback = rejected && record.planAttempts.findLast(item => item.planHash === rejected.reviewedHash)?.review;
  const revision = { caseId, previousPlanHash: row.planHash, reportId: report.id, codeHash: report.codeHash,
    originalCase: test, failure: selfTestMismatch(result), consecutive: failure.count,
    ...(row.objection ? { objection: row.objection } : {}), ...(handoff ? { developer: { summary: handoff.summary, knownIssues: handoff.knownIssues } } : {}) };
  if (!row.decision) {
    if (!report.codeHash || !/^[0-9a-f]{64}$/u.test(report.codeHash)) throw new InputError("自测报告缺少可核对的代码快照。");
    const root = await controller.storage.directory(record.agentId, `development/snapshots/${report.codeHash}`);
    const inspected = await inspectDevelopmentCode(root);
    if (inspected.hash !== report.codeHash) throw new InputError("自测代码快照与失败报告不匹配。");
    const files = [...new Set([test.entrypoint ?? record.plan!.entrypoint, ...(record.plan!.tasks.find(item => item.id === test.taskId)?.files ?? []), ...task.files])];
    const code = files.slice(0, 8).map(path => ({ path, excerpt: inspected.contents.get(path)?.toString("utf8").slice(0, 600) ?? null }));
    const scope = { taskId: task.id, planHash: row.planHash, reportId: report.id, signature, attempt: rows.indexOf(row) };
    const handle = await controller.role(ctx, { kind: "planner", counter: record.planning, limit: null, scope, blocker: false,
      contentOwner: `case:${task.id}`, tools: await controller.workspace.snapshotTools({ agentId: record.agentId, path: root, hash: inspected.hash, files: inspected.files }),
      submission: { name: "submit_case_arbitration", instruction: feedback ? correctionInstruction : instruction,
        page: test.kind === "node-check" || ownsPageResources(record.plan!.tasks.find(item => item.id === test.taskId), record.plan!.application?.page),
        schema: feedback ? { ...caseDecisionSchema, properties: { ...caseDecisionSchema.properties,
          kind: { type: "string", enum: ["case"] }, guidance: { type: "string", enum: [""] },
          updates: { ...caseDecisionSchema.properties!.updates, minItems: 1 } } } : caseDecisionSchema },
      diagnose: (_value, error) => [{ path: "arbitration", reason: "case_decision_invalid",
        remedy: error instanceof InputError ? error.message : "按裁决字段说明和上次独立评语修正本条提交。" }],
      validate: value => readDecision(value, record, caseId, Boolean(feedback)) });
    try {
      row.decision = await controller.ask(ctx, handle, { ...controller.base(ctx), mode: "case_arbitration",
        caseRevision: { ...revision, code, fullResultSection: "caseResult" }, caseResult: result, ...(feedback ? { feedback } : {}) });
      delete handle.reference.pendingResult;
      await controller.save(ctx);
    } finally { await controller.dispose(ctx, handle); }
  }
  if (row.decision.kind === "code") {
    row.outcome = "guided"; task.nextAction = "implement";
    await controller.save(ctx); return;
  }
  const plan = revisedPlan(record, caseId, row.decision), planHash = hashValue(plan);
  const review = await controller.review(ctx, "plan", { plan, planHash,
    caseRevision: { ...revision, rationale: row.decision.reason, instruction: reviewInstruction } });
  if (review.verdict === "pass") await controller.freezeRepairPlan(ctx, plan);
  record.planAttempts.push({ plan, planHash, review });
  record.pendingReview = null;
  row.reviewedHash = planHash;
  if (review.verdict !== "pass") {
    const blocked = review.verdict === "blocked" || review.issues.some(issue => issue.blocking && ["architecture", "environment"].includes(issue.kind));
    row.outcome = blocked ? "blocked" : "rejected";
    noteDevelopmentRejection(record, `case:${task.id}`, { reportId: report.id, subjectHash: review.subjectHash }, review);
    await controller.save(ctx);
    if (blocked) return terminal("case_revision_blocked", review.summary, "blocked");
    return;
  }
  row.outcome = "revised";
  if (record.planningArtifact) row.approvedArtifactHash = record.planningArtifact.hash;
  controller.acceptPlan(ctx, plan, planHash, test.taskId);
  await controller.save(ctx);
}
