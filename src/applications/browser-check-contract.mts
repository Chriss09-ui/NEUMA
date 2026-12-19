import { Ajv } from "ajv";
import type { AssistantCheck, BrowserCheck } from "../contracts/application.mjs";
import type { ToolSchema } from "../contracts/tools.mjs";
import { isPlainRecord } from "../runtime/type-boundary.mjs";

const selector = { type: "string", minLength: 1, maxLength: 500, pattern: "^(?![\\s\\S]*>>)(?=[\\s\\S]*\\S)[^\\x00]+$" };
const actionId = { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_-]{0,79}$" };
const step = (kinds: string[], fields: Record<string, ToolSchema>) => ({
  type: "object", properties: { kind: { type: "string", enum: kinds }, ...fields }, required: ["kind", ...Object.keys(fields)], additionalProperties: false,
});
const text = { type: "string", maxLength: 4000 };
const unit = { type: "number", minimum: 0, maximum: 1 };
const point = { type: "object", properties: { x: unit, y: unit }, required: ["x", "y"], additionalProperties: false };
const line = { selector, from: point, to: point };
export const PAGE_KEYS = ["Enter", "Space", "Escape", "ArrowUp", "ArrowRight", "ArrowDown", "ArrowLeft", "Home", "End", "Backspace", "Delete"];
const assertions = [step(["assert-visible", "assert-hidden", "assert-changed"], { selector }), step(["assert-text"], { selector, value: text }),
  step(["assert-number"], { selector, value: { type: "number" }, tolerance: { type: "number", minimum: 0 } }),
  step(["assert-line"], { ...line, tolerance: { type: "number", minimum: 0, maximum: 8 } })];
export const BROWSER_CHECKS_SCHEMA = {
  type: "array", maxItems: 40, description: "新页面必填。按核心路径操作并断言结果。selector 为 CSS，assert-text 匹配包含文本，assert-changed 比较实际绘制。",
  items: { anyOf: [step(["wait-visible", "click", "hover"], { selector }),
    step(["fill"], { selector, value: text }), step(["range"], { selector, value: { type: "number" } }), step(["action"], { actionId, input: {} }),
    step(["press"], { selector, key: { type: "string", enum: PAGE_KEYS } }),
    step(["wheel"], { selector, at: point, deltaY: { type: "integer", minimum: -1200, maximum: 1200, not: { const: 0 } } }),
    step(["drag"], line), ...assertions] },
} satisfies ToolSchema;
const prompt = { type: "string", minLength: 1, maxLength: 2000, pattern: "\\S" };
const turn = { type: "object", properties: { prompt, expectViewId: { ...prompt, maxLength: 160 }, expectReply: { ...prompt, maxLength: 400 },
  expectAction: actionId, expectPageChecks: { type: "array", minItems: 1, maxItems: 8, items: { anyOf: assertions } },
  expectState: { type: "object", properties: { key: actionId,
    value: { anyOf: [text, { type: "number" }, { type: "boolean" }, { type: "null" }] } }, required: ["key", "value"], additionalProperties: false } },
  required: ["prompt", "expectViewId", "expectReply"], additionalProperties: false,
  dependencies: { expectAction: ["expectPageChecks"], expectPageChecks: ["expectAction"] } };
export const ASSISTANT_CHECK_SCHEMA = { description: "页面助手用一轮 prompt 或 version=2 的连续发话。每次驱动页面同时填写公开动作及其可见结果。",
  anyOf: [{ type: "object", properties: { prompt }, required: ["prompt"], additionalProperties: false },
    { type: "object", properties: { prompt, expectAction: actionId, expectPageChecks: turn.properties.expectPageChecks },
      required: ["prompt", "expectAction", "expectPageChecks"], additionalProperties: false },
    { ...turn, properties: { ...turn.properties, version: { type: "integer", enum: [2] }, followUps: { type: "array", minItems: 1, maxItems: 3, items: turn } },
      required: [...turn.required, "version", "followUps"] }],
} satisfies ToolSchema;

/** Reconstruct the exact schema hashed into historical work assignments. Never use it to accept new input. */
export function historicalBrowserFields(assistant: boolean) {
  const selector = { type: "string", minLength: 1, maxLength: 500 };
  const browserChecks = { type: "array", maxItems: 40, description: assistant
    ? "新页面必填。按核心路径操作并断言结果。selector 为 CSS，assert-text 匹配包含文本，assert-changed 比较实际绘制。"
    : "可选，按顺序在候选页面执行。selector 为 CSS。assert-text 等待文本包含 value；assert-changed 比较操作前后的真实绘制。",
    items: { anyOf: [step(["wait-visible", "click", "assert-visible", "assert-hidden", "assert-changed"], { selector }),
      step(["fill", "assert-text"], { selector, value: text }), step(["range"], { selector, value: { type: "number" } }),
      step(["action"], { actionId, input: {} })] } };
  const checks = [step(["assert-visible", "assert-hidden", "assert-changed"], { selector }), step(["assert-text"], { selector, value: text })];
  const assistantCheck = { description: "启用页面助手时必填一轮业务发话。驱动页面更新时同时填写公开动作及其可见结果。",
    anyOf: [{ type: "object", properties: { prompt }, required: ["prompt"], additionalProperties: false },
      { type: "object", properties: { prompt, expectAction: actionId, expectPageChecks: {
        type: "array", minItems: 1, maxItems: 8, items: { anyOf: checks } } },
        required: ["prompt", "expectAction", "expectPageChecks"], additionalProperties: false }] };
  return { browserChecks, ...(assistant && { assistantCheck }) };
}

const ajv = new Ajv();
export const validBrowserChecks = ajv.compile<BrowserCheck[]>(BROWSER_CHECKS_SCHEMA);
export const validAssistantCheck = ajv.compile<AssistantCheck>(ASSISTANT_CHECK_SCHEMA);
export const interaction = (step: BrowserCheck) => ["click", "fill", "range", "action", "hover", "press", "drag", "wheel"].includes(step.kind);
export const assistantTurns = (check?: AssistantCheck) => check ? [check, ...check.followUps ?? []] : [];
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
    if (first < 0) issues.push({ field: "browserChecks", reason: "interaction_missing", remedy: '缺少真实交互，在结果断言前加入 click、fill、range、hover、press、wheel、drag 或 action，如 {"kind":"click","selector":"#apply"}。' });
    if (steps.some(step => "from" in step && step.from.x === step.to.x && step.from.y === step.to.y))
      issues.push({ field: "browserChecks", reason: "points_identical", remedy: "拖动或直线检查应给出两个不同的相对位置。" });
    if (!steps.slice(first + 1).some(result)) issues.push({ field: "browserChecks", reason: "result_assertion_missing", remedy: '缺少交互后的可观察结果，加入 assert-visible、assert-hidden、assert-text 或 assert-changed，如 {"kind":"assert-text","selector":"#result","value":"待发货订单 3 笔"}。' });
  }
  const check = page.assistantCheck;
  if (assistantEnabled === true && check === undefined)
    issues.push({ field: "assistantCheck", reason: "assistant_check_missing", remedy: '启用助手的页面须填写 assistantCheck。问答用 {"prompt":"请解释当前筛选结果"}；驱动页面更新时再填 expectAction 和 expectPageChecks。' });
  else if (check !== undefined) {
    if (assistantEnabled === false || !validAssistantCheck(check) || assistantTurns(check).some(turn => turn.expectPageChecks?.some(step => !result(step))))
      issues.push({ field: "assistantCheck", reason: "assistant_check_invalid", remedy: assistantEnabled === false ? "该页面未启用助手，请移除 assistantCheck。" : "填写非空 prompt。动作更新须同时给出 expectAction 和 expectPageChecks，后者含 1–8 条 assert-* 结果断言，文本期望须非空。" });
    else if (assistantTurns(check).some(turn => turn.expectAction && !(Array.isArray(actions) && actions.some(action => isPlainRecord(action) && action.id === turn.expectAction))))
      issues.push({ field: "assistantCheck", reason: "assistant_action_unknown", remedy: "expectAction 必须引用 application.actions 中实际交付的公开动作 id。" });
  }
  return issues;
}
