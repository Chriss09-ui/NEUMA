import type { FidelityJudgmentCheckpoint, FidelityJudgmentReceipt, FidelityReport, FidelityRestriction } from "../contracts/architecture.mjs";
import type { UnknownRecord } from "../contracts/json.mjs";
import type { ModelConfig } from "../contracts/model.mjs";
import { InputError } from "../requirements/core.mjs";
import { DEFAULT_JEV_MODEL, jevRequestDiagnostic, requestJevDecision } from "../requirements/providers.mjs";
import { jevMaterialOverflow, recordRows } from "../runtime/jev-material.mjs";
import { FROZEN_PAGE_JUDGMENT_BOUNDARY, PLATFORM_BOUNDARIES } from "../runtime/platform-boundaries.mjs";
import { repairHash } from "../runtime/repair-scheduler.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import { judgmentMaterials, judgmentRequirementContext } from "./architecture-judgment-materials.mjs";
import { architectureJudgmentRoute, architectureJudgmentScore } from "./architecture-review-judgment.mjs";

const questions = {
  necessity: { type: "score", instructions: "仅判断本条限制是否改变已确认的有效输入、用户义务或交付结果，且必须在架构阶段修改。以需求与引用的原文为准。",
    criteria: ["原承诺已保留。", "仅有表达或实现偏好。", "可改进但仍能交付。", "具体限制改变已确认的业务范围，必须修订。", "直接排除必需输入或交付。"] },
  strictness: { type: "score", instructions: "判断这条范围异议是否强加未确认的要求或后续研发细节。承认需求已约定的降级交付和平台的真实回执。",
    criteria: ["完全属于已确认要求。", "稍保守但必要。", "混合必要和额外要求。", "主要强加额外条件。", "等价交付已满足，异议完全过严。"] },
};
const platformBoundaries = [PLATFORM_BOUNDARIES.workspaceReceipt, PLATFORM_BOUNDARIES.fallback, FROZEN_PAGE_JUDGMENT_BOUNDARY, PLATFORM_BOUNDARIES.isolation].join("\n");
type ParentReview = { bindingHash: string; reviewHash: string };
interface Materials { original: FidelityReport; context: unknown; parent: ParentReview }
interface Options extends Materials {
  config: ModelConfig; checkpoint?: FidelityJudgmentCheckpoint | undefined; signal?: AbortSignal | undefined;
  save(value: FidelityJudgmentCheckpoint): Promise<void>; request?: typeof requestJevDecision;
}
function stop(reason: string, message: string, details: UnknownRecord = {}): never {
  throw Object.assign(new InputError(message), { diagnostic: { stage: "architecture", role: "reviewer", phase: "evaluating", reason, ...details } });
}
function invalid(): never { return stop("fidelity_judgment_binding", "范围裁决的原报告、评审绑定或评分回执无法核验。"); }

function judgmentState(context: unknown, objection: FidelityRestriction) {
  const source = objectFields(context), candidate = objectFields(source.candidate);
  const requirement = recordRows(source.requirements).find(row => row.id === objection.requirementId);
  if (!requirement) invalid();
  const interaction = objectFields(candidate.interaction), execution = objectFields(candidate.execution);
  return { requirement, ...judgmentRequirementContext(source.confirmedRequirementContext, source.deferredVerifications,
    new Set([objection.requirementId]), [], []),
    materials: judgmentMaterials(source, [{ source: "candidate", path: objection.candidatePath }], []),
    design: { profile: candidate.profile ?? null, page: interaction.page ?? null, operations: interaction.operations ?? null,
      defaultEntry: interaction.defaultEntry ?? null, language: execution.language ?? null, hosting: execution.hosting ?? null, state: objectFields(candidate.state).mode ?? null },
    platformBoundaries, objection };
}

function assess(response: unknown): FidelityJudgmentReceipt["assessment"] {
  const answers = objectFields(objectFields(response).answers);
  try {
    const necessity = architectureJudgmentScore(answers.necessity).score, strictness = architectureJudgmentScore(answers.strictness).score;
    return { necessity, strictness, route: architectureJudgmentRoute(necessity, strictness) };
  } catch (error) { if (!(error instanceof InputError)) throw error; return null; }
}

// Rebuild v1 receipts exactly. A historical score cannot fill gaps in an unproven report.
function legacyEffectiveReport(original: FidelityReport, receipts: FidelityJudgmentReceipt[]): FidelityReport {
  const restrictions = original.restrictions.filter((_, index) => receipts[index]!.assessment!.route === "revise");
  const retained = new Set(restrictions.map(row => row.requirementId));
  return { ...original, verdict: restrictions.length ? original.verdict : "preserved", restrictions,
    checks: original.checks.map(row => retained.has(row.requirementId) ? row
      : { requirementId: row.requirementId, admissionPreserved: true, deliveryPreserved: true, newUnconfirmedRestriction: false }) };
}

function binding({ original, parent }: Materials) {
  return repairHash({ version: 1, parentBinding: parent.bindingHash, reviewHash: parent.reviewHash, original, questions, platformBoundaries });
}

/** A repair source must reproduce its effective findings from the original report and actual scores. */
export function verifyFidelityJudgment(saved: FidelityJudgmentCheckpoint, materials: Materials) {
  const { hash, ...body } = saved;
  if (saved.version !== 1 || hash !== repairHash(body) || saved.bindingHash !== binding(materials)
    || repairHash(saved.original) !== repairHash(materials.original) || saved.original.verdict === "preserved" || !saved.original.restrictions.length
    || !Array.isArray(saved.receipts) || saved.receipts.length > saved.original.restrictions.length) invalid();
  for (const [index, receipt] of saved.receipts.entries()) {
    if (index > 0 && !saved.receipts[index - 1]!.assessment || typeof receipt.model !== "string" || !receipt.model
      || receipt.stateHash !== repairHash(judgmentState(materials.context, saved.original.restrictions[index]!))
      || !Number.isSafeInteger(receipt.attempts) || receipt.attempts < 0 || !Array.isArray(receipt.responses) || !Array.isArray(receipt.transportFailures)) invalid();
    const failedAttempts = new Set<number>();
    for (const failure of receipt.transportFailures) {
      if (!Number.isSafeInteger(failure.attempt) || failure.attempt < 1 || failure.attempt > receipt.attempts || failedAttempts.has(failure.attempt)
        || !["connection", "http", "response_read"].includes(failure.reason) || failure.reason === "http" && !Number.isInteger(failure.httpStatus)) invalid();
      failedAttempts.add(failure.attempt);
    }
    let last = 0, failures = 0, score: FidelityJudgmentReceipt["assessment"] = null;
    for (const { attempt, response } of receipt.responses) {
      if (score || failures >= 3 || !Number.isSafeInteger(attempt) || attempt <= last || attempt > receipt.attempts || failedAttempts.has(attempt)) invalid();
      last = attempt; score = assess(response); if (!score) failures++;
    }
    if (failures !== receipt.formatFailures || repairHash(score) !== repairHash(receipt.assessment)) invalid();
  }
  if (saved.effective !== null && (saved.receipts.length !== saved.original.restrictions.length || saved.receipts.some(row => !row.assessment)
    || repairHash(saved.effective) !== repairHash(legacyEffectiveReport(saved.original, saved.receipts)))) invalid();
  return saved.effective && saved.original.verdict === "unproven" ? saved.original : saved.effective;
}

export async function judgeArchitectureFidelity(options: Options): Promise<FidelityReport> {
  const { original, config, signal } = options;
  signal?.throwIfAborted();
  if (options.checkpoint !== undefined) {
    const completed = verifyFidelityJudgment(options.checkpoint, options);
    if (completed) return structuredClone(completed);
  }
  if (original.verdict === "preserved" || !original.restrictions.length || original.verdict === "unproven" && !options.checkpoint) return original;
  const checkpoint: FidelityJudgmentCheckpoint = options.checkpoint ? structuredClone(options.checkpoint)
    : { version: 1, bindingHash: binding(options), original: structuredClone(original), receipts: [], effective: null, hash: "" };
  const persist = async () => {
    const { hash, ...body } = checkpoint;
    checkpoint.hash = repairHash(body);
    try { await options.save(structuredClone(checkpoint)); }
    catch { stop("fidelity_judgment_storage", "范围裁决回执未能保存，请核对存储后沿原记录继续。"); }
    signal?.throwIfAborted();
  };
  if (!options.checkpoint) await persist();
  for (const [index, restriction] of original.restrictions.entries()) {
    signal?.throwIfAborted();
    if (checkpoint.receipts[index]?.assessment) continue;
    const state = judgmentState(options.context, restriction), overflow = jevMaterialOverflow(state, questions);
    if (overflow) stop("fidelity_judgment_material_capacity", "本条范围异议超过 JEV 普通输入容量，原报告已保存。", { index, ...overflow });
    const model = config.jevModel || DEFAULT_JEV_MODEL;
    const receipt = checkpoint.receipts[index] ??= { model, stateHash: repairHash(state), attempts: 0, responses: [], transportFailures: [], assessment: null, formatFailures: 0 };
    if (receipt.model !== model) invalid();
    while (!receipt.assessment && receipt.formatFailures < 3) {
      let response: unknown;
      try {
        response = await (options.request ?? requestJevDecision)({ config, state, questions, signal,
          onAttempt: async () => { signal?.throwIfAborted(); receipt.attempts++; await persist(); },
          onTransportFailure: async failure => { receipt.transportFailures.push({ attempt: receipt.attempts, ...failure }); await persist(); } });
      } catch (error) {
        if (objectFields(error).name === "AbortError") throw error;
        signal?.throwIfAborted();
        const diagnostic = objectFields(objectFields(error).diagnostic);
        if (diagnostic.reason === "fidelity_judgment_storage") throw error;
        if (diagnostic.reason !== "invalid_json") stop("fidelity_judgment_request", "本条范围裁决请求未完成，已保存原报告与实际请求次数。",
          { index, ...jevRequestDiagnostic(diagnostic, state, receipt.attempts) });
        response = { error: "invalid_json" };
      }
      receipt.responses.push({ attempt: receipt.attempts, response });
      receipt.assessment = assess(response);
      if (!receipt.assessment) receipt.formatFailures++;
      await persist();
    }
    if (!receipt.assessment) stop("fidelity_judgment_format", "本条范围裁决连续三次返回无效评分，原报告和响应已保存。", { index });
  }
  checkpoint.effective = legacyEffectiveReport(original, checkpoint.receipts);
  await persist();
  return original.verdict === "unproven" ? original : checkpoint.effective;
}
