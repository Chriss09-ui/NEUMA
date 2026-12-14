import { InputError } from "../requirements/core.mjs";
import { modelIdleTimeoutMessage } from "./model-idle-timeout.mjs";
import { isInteger, objectFields } from "./type-boundary.mjs";
import type { ModelRequestRejection } from "./execution-port.mjs";

const failures = {
  request_blocked: { reason: "request_blocked", message: "本地运行控制已停止后续模型请求，该请求没有发出；请检查任务停止原因" },
  auth_timeout: { reason: "api_idle_timeout", message: modelIdleTimeoutMessage("auth") },
  api_idle_timeout: { reason: "api_idle_timeout", message: modelIdleTimeoutMessage() },
  api_authentication: { reason: "api_authentication", message: "模型接口认证失败，请检查 API Key 和访问权限" },
  api_rate_limit: { reason: "api_rate_limit", message: "模型接口请求过于频繁或额度不足，请稍后再试" },
  api_not_found: { reason: "api_not_found", message: "模型或接口地址不存在，请检查接口地址和模型名" },
  api_unavailable: { reason: "api_unavailable", message: "模型服务暂时不可用，请稍后再试" },
  api_context: { reason: "api_context", message: "模型接口无法接收当前上下文，请检查模型的上下文配置" },
  stream_limit: { reason: "api_output_limit", message: "这一轮模型回复过长，已停止接收；已保存进度保留" },
  api_output_limit: { reason: "api_output_limit", message: "本轮模型输出额度已用完，完整结果尚未提交；请先检查思考设置、材料规模和请求额度" },
  api_rejected: { reason: "api_rejected", message: "模型服务未返回可用结果，请检查该模型的内容限制或更换模型后重试" },
  api_stream_interrupted: { reason: "api_stream_interrupted", message: "模型响应流提前结束，尚未收到完整结果，请重试" },
  api_protocol: { reason: "api_protocol", message: "模型接口返回的流式或工具调用格式不兼容，请检查接口是否支持流式工具调用" },
  api_connection: { reason: "api_connection", message: "模型接口连接失败或中断，请检查网络和接口地址" },
  api_error: { reason: "api_error", message: "模型接口请求未完成，请重试，并确认模型支持工具调用" },
};

export function classifyModelFailure(value: unknown = "") {
  const text = String(value);
  // A stored, sanitized failure must remain classifiable on a later turn.
  const known = Object.values(failures).find(item => item.message === text);
  if (known) return { ...known };
  if (/\bNEUMA_MODEL_CALL_BLOCKED\b/u.test(text))
    return { ...failures.request_blocked };
  const authTimeout = modelIdleTimeoutMessage("auth");
  if (text.includes(authTimeout)) return { ...failures.auth_timeout };
  if (/NEUMA_MODEL_IDLE_TIMEOUT|UND_ERR_(?:HEADERS|BODY)_TIMEOUT|连续.{0,30}未(?:收到|返回).{0,20}响应/i.test(text))
    return { ...failures.api_idle_timeout };
  if (/^(?:HTTP\s*)?(?:401|403)\b|unauthorized|authentication|invalid api.?key|forbidden/i.test(text))
    return { ...failures.api_authentication };
  if (/^(?:HTTP\s*)?429\b|rate.?limit|too many requests/i.test(text))
    return { ...failures.api_rate_limit };
  if (/^(?:HTTP\s*)?404\b|model.{0,30}not found|model_not_found/i.test(text))
    return { ...failures.api_not_found };
  if (/^(?:HTTP\s*)?5\d\d\b|overloaded|service unavailable/i.test(text))
    return { ...failures.api_unavailable };
  if (/context.{0,40}(length|window|overflow)|maximum.{0,15}context|too many tokens|prompt.{0,20}too long/i.test(text))
    return { ...failures.api_context };
  if (text.includes("NEUMA_MODEL_STREAM_LIMIT"))
    return { ...failures.stream_limit };
  if (/truncated response|output.{0,20}(limit|tokens)|max(?:imum)?.{0,15}(?:completion|output).{0,15}tokens/i.test(text))
    return { ...failures.api_output_limit };
  if (/finish_reason:\s*content_filter/i.test(text))
    return { ...failures.api_rejected };
  if (/Stream ended without finish_reason|stream ended before|terminated/i.test(text))
    return { ...failures.api_stream_interrupted };
  if (/invalid.{0,20}(?:stream|json)|unexpected.{0,20}(?:json|token)|finish_reason:/i.test(text)
    && !/finish_reason:\s*network_error/i.test(text))
    return { ...failures.api_protocol };
  if (/connection|ECONN|ENOTFOUND|fetch failed|network|socket|terminated|timed?\s*out/i.test(text))
    return { ...failures.api_connection };
  return { ...failures.api_error };
}

export function modelRequestRejection(error: unknown, { purpose, retryAttempt }: { purpose: string; retryAttempt: number }): ModelRequestRejection {
  const field = (value: unknown, key: string): unknown => {
    try { return Object.getOwnPropertyDescriptor(objectFields(value), key)?.value; } catch { return undefined; }
  };
  const admission = field(error, "requestAdmission"), diagnostic = field(error, "diagnostic");
  const reason = field(admission, "reason") ?? field(diagnostic, "reason") ?? field(error, "reason");
  const reasons = new Set<unknown>(["request_limit", "output_reservation_limit", "repeated_tool_error", "phase_complete",
    "turn_limit", "model_call_limit", "module_output_limit", "module_failed", "cancelled", "review_repair_stalled"]);
  const result: ModelRequestRejection = { reason: "request_blocked", requestSent: false,
    source: field(admission, "source") === "real_test_guard" ? "real_test_guard" : "model_call_policy",
    causeReason: reasons.has(reason) ? reason : "policy_blocked",
    purpose: purpose === "compaction" ? "compaction" : "agent",
    retryAttempt: isInteger(retryAttempt) && retryAttempt >= 0 && retryAttempt <= 5 ? retryAttempt : 0 };
  for (const key of ["used", "limit"] as const) {
    const value = field(admission, key);
    if (isInteger(value) && value >= 0) result[key] = value;
  }
  return result;
}

export function modelBaseUrl(chatUrl: unknown) {
  try {
    const url = new URL(chatUrl as string);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || !url.pathname.endsWith("/chat/completions")) throw new Error();
    url.pathname = url.pathname.slice(0, -"/chat/completions".length);
    return url.href.replace(/\/$/, "");
  } catch { throw new InputError("模型接入需要以 /chat/completions 结尾的模型接口地址"); }
}
