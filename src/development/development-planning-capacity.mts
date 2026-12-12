import { InputError } from "../requirements/core.mjs";
import { PLAN_V2_SCHEMA } from "./development-contract.mjs";
import { FIXTURE_LIMITS } from "./development-fixtures.mjs";

export const CASE_MATERIAL_BYTES = 8 * 1024 * 1024;

export function planningCaseAllowances(minimums: number[], legacy = false, mixedGroups: readonly boolean[] = []) {
  const caseLimit = PLAN_V2_SCHEMA.properties.cases.maxItems;
  const capacities = [...minimums];
  let remaining = caseLimit - minimums.reduce((sum, value) => sum + value, 0);
  if (!minimums.length || remaining < 0) throw new InputError("任务验收组合与动作覆盖至少需要超过200例，请在骨架阶段合并重复责任分配。");
  function allocate(targets: number[]) {
    while (remaining > 0) {
      const before = remaining;
      for (const [index, target] of targets.entries()) {
        if (capacities[index]! < target) {
          capacities[index]!++;
          if (--remaining === 0) break;
        }
      }
      if (remaining === before) break;
    }
  }
  const targets = minimums.map(minimum => legacy ? 12 : Math.min(12, Math.max(minimum * 2, minimum + 2)));
  allocate(targets);
  // Give mixed groups only the surplus after every original allowance is funded.
  if (remaining > 0 && mixedGroups.some(Boolean)) allocate(targets.map((originalTarget, index) =>
    mixedGroups[index] ? Math.min(12, originalTarget + minimums[index]!) : originalTarget));
  const total = legacy ? caseLimit : capacities.reduce((sum, value) => sum + value, 0);
  return capacities.map(capacity => ({ capacity, expandedBytes: Math.floor(FIXTURE_LIMITS.planBytes * capacity / total),
    materialBytes: Math.floor(CASE_MATERIAL_BYTES * capacity / total) }));
}
