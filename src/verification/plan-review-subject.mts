import type { DevelopmentPlan } from "../contracts/development.mjs";
import { InputError } from "../requirements/core.mjs";
import { planningAdmissionFacts } from "../development/development-fixtures.mjs";

export function planReviewSubject(architectureRef: unknown, plan: DevelopmentPlan, planHash: string, version = 1, caseRevisionHash?: string) {
  if (![1, 2, 3].includes(version) || version === 3 && !/^[a-f0-9]{64}$/u.test(caseRevisionHash ?? "")) throw new InputError("独立计划评审绑定版本无效");
  return { mode: "plan", architectureRef, plan, planHash,
    ...(version === 3 ? { caseRevisionHash } : {}),
    ...(version === 2 || version === 3 && Number(plan.schemaVersion) >= 2 ? { admissionFacts: planningAdmissionFacts(plan) } : {}) };
}
