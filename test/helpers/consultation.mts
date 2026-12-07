import type { PreflightResponse, RequirementDraft } from "../../src/contracts/requirements.mjs";
import { emptyTaskSpec, TASK_DIMENSIONS } from "../../src/requirements/task-spec.mjs";
import { evaluateConsultation } from "../../src/requirements/consultation.mjs";

// Fixed model answer for orchestration fixtures; quality judgments are tested separately.
export const sufficientPreflight = async (): Promise<PreflightResponse> => ({ verdict: "sufficient", direction: "使用现有工具处理用户已明确的任务",
  adequacy: "当前固定测试任务的输入输出明确，执行结果可由指定断言核验。",
  dimensionChecks: TASK_DIMENSIONS.map((dimension) => ({ dimension, status: "sufficient",
    reason: "测试输入已经明确当前任务的交付范围", requirementIds: ["task", "deliverable"] })), issues: [] });

export const withPreflight = <T extends object>(providers: T) => ({ preflight: sufficientPreflight, ...providers });

export async function assessedDraft(input: RequirementDraft) {
  const draft = { ...input, taskSpec: input.taskSpec ?? emptyTaskSpec() };
  const consultation = await evaluateConsultation({ draft, consultation: null, platform: {}, requestId: "initial_assessment", preflight: sufficientPreflight });
  return { draft, consultation };
}
