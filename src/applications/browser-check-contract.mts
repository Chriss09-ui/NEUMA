import { Ajv } from "ajv";
import type { BrowserCheck } from "../contracts/application.mjs";
import type { ToolSchema } from "../contracts/tools.mjs";

const selector = { type: "string", minLength: 1, maxLength: 500 };
const step = (kinds: string[], fields: Record<string, ToolSchema>) => ({
  type: "object", properties: { kind: { type: "string", enum: kinds }, ...fields }, required: ["kind", ...Object.keys(fields)], additionalProperties: false,
});

export const BROWSER_CHECKS_SCHEMA = {
  type: "array", maxItems: 40, description: "可选，按顺序在候选页面执行。selector 为 CSS。assert-text 等待文本包含 value；assert-changed 比较操作前后的真实绘制。",
  items: { anyOf: [
    step(["wait-visible", "click", "assert-visible", "assert-hidden", "assert-changed"], { selector }),
    step(["fill", "assert-text"], { selector, value: { type: "string", maxLength: 4000 } }),
    step(["range"], { selector, value: { type: "number" } }),
    step(["action"], { actionId: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_-]{0,79}$" }, input: {} }),
  ] },
} satisfies ToolSchema;

export const validBrowserChecks = new Ajv().compile<BrowserCheck[]>(BROWSER_CHECKS_SCHEMA);
