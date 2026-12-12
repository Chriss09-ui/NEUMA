import { Ajv } from "ajv";
import type { AssistantCheck, BrowserCheck } from "../contracts/application.mjs";
import type { ToolSchema } from "../contracts/tools.mjs";
import { isPlainRecord } from "../runtime/type-boundary.mjs";

const selector = { type: "string", minLength: 1, maxLength: 500 };
const actionId = { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_-]{0,79}$" };
const step = (kinds: string[], fields: Record<string, ToolSchema>) => ({
  type: "object", properties: { kind: { type: "string", enum: kinds }, ...fields }, required: ["kind", ...Object.keys(fields)], additionalProperties: false,
});
const text = { type: "string", maxLength: 4000 };
const assertions = [step(["assert-visible", "assert-hidden", "assert-changed"], { selector }), step(["assert-text"], { selector, value: text })];
export const BROWSER_CHECKS_SCHEMA = {
  type: "array", maxItems: 40, description: "新页面必填。按核心路径操作并断言结果。selector 为 CSS，assert-text 匹配包含文本，assert-changed 比较实际绘制。",
  items: { anyOf: [step(["wait-visible", "click", "assert-visible", "assert-hidden", "assert-changed"], { selector }),
    step(["fill", "assert-text"], { selector, value: text }), step(["range"], { selector, value: { type: "number" } }), step(["action"], { actionId, input: {} })] },
} satisfies ToolSchema;
const prompt = { type: "string", minLength: 1, maxLength: 2000, pattern: "\\S" };
export const ASSISTANT_CHECK_SCHEMA = { description: "启用页面助手时必填一轮业务发话。驱动页面更新时同时填写公开动作及其可见结果。",
  anyOf: [{ type: "object", properties: { prompt }, required: ["prompt"], additionalProperties: false },
    { type: "object", properties: { prompt, expectAction: actionId, expectPageChecks: {
      type: "array", minItems: 1, maxItems: 8, items: { anyOf: assertions } } },
      required: ["prompt", "expectAction", "expectPageChecks"], additionalProperties: false }],
} satisfies ToolSchema;

const ajv = new Ajv();
export const validBrowserChecks = ajv.compile<BrowserCheck[]>(BROWSER_CHECKS_SCHEMA);
export const validAssistantCheck = ajv.compile<AssistantCheck>(ASSISTANT_CHECK_SCHEMA);
const interaction = (step: BrowserCheck) => ["click", "fill", "range", "action"].includes(step.kind);
const result = (step: BrowserCheck) => step.kind.startsWith("assert-") && (step.kind !== "assert-text" || !!step.value.trim());

/** Check new submissions and package creation. Historical reads validate only the fields actually recorded. */
export function pageAcceptanceIssues(page: unknown, actions: unknown, assistantEnabled?: boolean) {
  const issues: { field: "browserChecks" | "assistantCheck"; reason: string; remedy: string }[] = [];
  if (!isPlainRecord(page)) return issues;
  const steps = page.browserChecks;
  if (steps === undefined || Array.isArray(steps) && !steps.length)
    issues.push({ field: "browserChecks", reason: "core_checks_missing", remedy: '填写 browserChecks，至少一次核心交互和随后的结果断言，如 [{"kind":"click","selector":"#apply"},{"kind":"assert-text","selector":"#result","value":"待发货订单 3 笔"}]。' });
  else if (!validBrowserChecks(steps))
    issues.push({ field: "browserChecks", reason: "core_checks_invalid", remedy: "按 browserChecks 公开步骤填写，click/fill/range 使用 selector，action 使用 actionId 和 input；文本断言使用 selector 和 value。" });
  else {
    const first = steps.findIndex(interaction);
    if (first < 0) issues.push({ field: "browserChecks", reason: "interaction_missing", remedy: '缺少真实交互，在结果断言前加入 click、fill、range 或 action，如 {"kind":"click","selector":"#apply"}。' });
    if (!steps.slice(first + 1).some(result)) issues.push({ field: "browserChecks", reason: "result_assertion_missing", remedy: '缺少交互后的可观察结果，加入 assert-visible、assert-hidden、assert-text 或 assert-changed，如 {"kind":"assert-text","selector":"#result","value":"待发货订单 3 笔"}。' });
  }
  const check = page.assistantCheck;
  if (assistantEnabled === true && check === undefined)
    issues.push({ field: "assistantCheck", reason: "assistant_check_missing", remedy: '启用助手的页面须填写 assistantCheck。问答用 {"prompt":"请解释当前筛选结果"}；驱动页面更新时再填 expectAction 和 expectPageChecks。' });
  else if (check !== undefined) {
    if (assistantEnabled === false || !validAssistantCheck(check) || check.expectPageChecks?.some(step => !result(step)))
      issues.push({ field: "assistantCheck", reason: "assistant_check_invalid", remedy: assistantEnabled === false ? "该页面未启用助手，请移除 assistantCheck。" : "填写非空 prompt。动作更新须同时给出 expectAction 和 expectPageChecks，后者含 1–8 条 assert-* 结果断言，文本期望须非空。" });
    else if (check.expectAction && !(Array.isArray(actions) && actions.some(action => isPlainRecord(action) && action.id === check.expectAction)))
      issues.push({ field: "assistantCheck", reason: "assistant_action_unknown", remedy: "expectAction 必须引用 application.actions 中实际交付的公开动作 id。" });
  }
  return issues;
}
