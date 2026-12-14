import type { UnknownRecord } from "../contracts/json.mjs";
import type { ModelCompat, ResolvedModelProfile, ThinkingLevel } from "../contracts/model.mjs";
import type { AssistantSessionMessage, ContextEvent, ExecutionOptions, NeumaTool, SessionContentPart } from "./execution-port.mjs";
import type { FetchPort } from "./model-idle-timeout.mjs";
import { estimateMessageTokens } from "./history-compaction.mjs";
import { modelBaseUrl } from "./model-failure.mjs";
import { modelMessages } from "./model-messages.mjs";
import { chatStream, modelEvents, responsesStream } from "./model-stream.mjs";
import { isArray, isInteger, objectFields } from "./type-boundary.mjs";
import { vertexProjectAt, vertexReplayHooks } from "./vertex.mjs";

interface ModelRequest {
  config: ExecutionOptions["config"]; profile: ResolvedModelProfile; messages: ContextEvent["messages"];
  systemPrompt: string; tools: NeumaTool[]; maxOutputTokens: number; reasoningMode: "off" | "auto";
  signal: AbortSignal; fetch: FetchPort; onDelta: (type: string, delta: string) => void; onChunk: (value: unknown) => void;
  sessionId?: string | undefined;
}

export function resolveThinkingLevel(profile: ResolvedModelProfile, mode: "off" | "auto"): ThinkingLevel {
  if (!profile.reasoning) return "off";
  const levels: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const allowed = levels.filter(level => {
    const mapped = profile.thinkingLevelMap?.[level];
    return mapped !== null && (mapped !== undefined || level !== "xhigh" && level !== "max");
  });
  const start = levels.indexOf(mode === "auto" ? "medium" : "off");
  return allowed.find(level => levels.indexOf(level) >= start) ?? allowed.at(-1) ?? "off";
}

function compatibility(profile: ResolvedModelProfile): ModelCompat {
  const host = new URL(profile.target.baseUrl!).hostname;
  const deepseek = host === "api.deepseek.com", zai = host === "api.z.ai" || host === "open.bigmodel.cn";
  const together = host === "api.together.ai" || host === "api.together.xyz";
  const moonshot = host === "api.moonshot.ai" || host === "api.moonshot.cn", router = host === "openrouter.ai";
  const ling = host === "api.ant-ling.com", nvidia = host === "integrate.api.nvidia.com", gateway = host === "gateway.ai.cloudflare.com";
  const legacy = deepseek || zai || together || moonshot || nvidia || gateway || ling || host === "chutes.ai";
  const standard = !legacy && !["api.cerebras.ai", "api.x.ai", "opencode.ai", "api.cloudflare.com"].includes(host);
  return {
    supportsDeveloperRole: standard && (!router || /^(openai|anthropic)\//.test(profile.target.model ?? "")),
    supportsStore: standard, supportsReasoningEffort: !(host === "api.x.ai" || zai || moonshot || together || gateway || nvidia || ling),
    requiresReasoningContentOnAssistantMessages: deepseek, maxTokensField: legacy ? "max_tokens" : "max_completion_tokens",
    thinkingFormat: deepseek ? "deepseek" : zai ? "zai" : together ? "together" : ling ? "ant-ling" : router ? "openrouter" : "openai",
    sessionAffinityFormat: router ? "openrouter" : "openai", sendSessionAffinityHeaders: router || profile.api === "openai-responses",
    ...profile.compat,
  };
}

function reasoningParams(profile: ResolvedModelProfile, compat: ModelCompat, level: ThinkingLevel, limit: number): UnknownRecord {
  if (!profile.reasoning) return {};
  const enabled = level !== "off", mapped = profile.thinkingLevelMap?.[level], effort = mapped ?? (enabled ? level : "none");
  if (profile.api === "openai-responses") return enabled
    ? { reasoning: { effort, summary: "auto" }, include: ["reasoning.encrypted_content"] } : { reasoning: { effort } };
  const values: UnknownRecord = {};
  if (compat.supportsReasoningEffort && (enabled || mapped)) values.reasoning_effort = effort;
  switch (compat.thinkingFormat) {
    case "deepseek":
    case "zai":
      if (!enabled) delete values.reasoning_effort;
      values.thinking = enabled ? { type: "enabled", ...(compat.thinkingFormat === "zai" && { clear_thinking: false }) } : { type: "disabled" };
      break;
    case "qwen": values.enable_thinking = enabled; break;
    case "qwen-chat-template": values.chat_template_kwargs = { enable_thinking: enabled, preserve_thinking: true }; delete values.reasoning_effort; break;
    case "chat-template": delete values.reasoning_effort; break;
    case "baseten": if (compat.chatTemplateArgs?.enable_thinking) values.chat_template_args = { enable_thinking: enabled }; break;
    case "openrouter": values.reasoning = { effort }; delete values.reasoning_effort; break;
    case "ant-ling": if (enabled && mapped) values.reasoning = { effort }; delete values.reasoning_effort; break;
    case "together": values.reasoning = { enabled }; break;
    case "string-thinking": values.thinking = effort; delete values.reasoning_effort; break;
  }
  const budgetField = compat.thinkingTokenBudgetField ?? (compat.supportsThinkingTokenBudget ? "thinking_token_budget" : undefined);
  if (enabled && budgetField && limit > 1024) {
    const budget = level === "minimal" ? 1024 : level === "low" ? 2048 : level === "medium" ? 8192 : 16384;
    values[budgetField] = Math.min(budget, limit - 1024);
  }
  return values;
}

function applyCacheControl(messages: UnknownRecord[], tools: UnknownRecord[]) {
  const cache = { type: "ephemeral" };
  const last = tools.at(-1);
  if (last) last.cache_control = cache;
  for (const message of [messages.find(m => m.role === "system" || m.role === "developer"),
    messages.findLast(m => m.role === "user" || m.role === "assistant" || m.role === "tool")]) {
    if (!message) continue;
    if (typeof message.content === "string" && message.content) message.content = [{ type: "text", text: message.content, cache_control: cache }];
    else if (isArray(message.content)) {
      const part = message.content.findLast(block => objectFields(block).type === "text");
      if (part) objectFields(part).cache_control = cache;
    }
  }
}

// Reported usage only covers its original prefix. A newer prepended summary invalidates that measurement.
function availableOutput(request: ModelRequest, tools: UnknownRecord[]) {
  let used = Math.ceil(request.systemPrompt.length / 4) + (tools.length ? Math.ceil(JSON.stringify(tools).length / 4) : 0);
  let latest = 0;
  for (const message of request.messages) {
    if (message.role === "system") continue;
    const measured = message.usage?.totalTokens, timestamp = isInteger(message.timestamp) ? message.timestamp : 0;
    if (isInteger(measured) && measured > 0 && message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted"
      && timestamp >= latest) used = measured;
    else used += estimateMessageTokens(message);
    latest = Math.max(latest, timestamp);
  }
  return Math.max(1, Math.min(request.maxOutputTokens, request.profile.contextWindow - used - 4096));
}

async function payload(request: ModelRequest, provider: string, compat: ModelCompat) {
  const { profile, systemPrompt, sessionId } = request;
  const responses = profile.api === "openai-responses";
  const messages = await modelMessages(request.messages, systemPrompt, profile, provider, compat);
  const declarations: UnknownRecord[] = request.tools.map(({ name, description, parameters }) => ({
    name, description, parameters, ...(compat.supportsStrictMode && { strict: false }),
  }));
  const limit = availableOutput(request, declarations);
  const level = resolveThinkingLevel(profile, request.reasoningMode);
  const common = { model: request.config.model, stream: true, ...reasoningParams(profile, compat, level, limit) };
  if (responses) return { ...common, input: messages, store: false, max_output_tokens: Math.max(16, limit),
    ...(sessionId && { prompt_cache_key: sessionId.slice(0, 64) }),
    ...(declarations.length && { tools: declarations.map(tool => ({ type: "function", ...tool })) }) };
  const tools: UnknownRecord[] = declarations.map(tool => ({ type: "function", function: tool }));
  if (compat.cacheControlFormat === "anthropic") applyCacheControl(messages, tools);
  return { ...common, messages, [compat.maxTokensField!]: limit,
    ...(compat.supportsUsageInStreaming !== false && { stream_options: { include_usage: true } }),
    ...(compat.supportsStore && { store: false }),
    ...(sessionId && profile.target.baseUrl === "https://api.openai.com/v1" && { prompt_cache_key: sessionId.slice(0, 64) }),
    ...((tools.length || messages.some(m => m.role === "tool")) && { tools }),
    ...(tools.length && compat.zaiToolStream && { tool_stream: true }) };
}

async function httpFailure(response: Response): Promise<never> {
  const reader = response.body?.getReader();
  let message = "";
  if (reader) {
    const decoder = new TextDecoder();
    try {
      while (message.length < 64 * 1024) {
        const { value, done } = await reader.read();
        if (done) break;
        message += decoder.decode(value.subarray(0, 64 * 1024), { stream: true });
      }
    } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  // Do not propagate provider text. Gateways may echo private request bodies in errors.
  const reason = /context.{0,40}(length|window|overflow)|maximum.{0,15}context|too many tokens|prompt.{0,20}too long|max_tokens_exceeded/i.test(message)
    ? " context length exceeded" : /model_not_found/i.test(message) ? " model_not_found" : "";
  throw Object.assign(new Error("HTTP " + response.status + reason), { status: response.status });
}

export async function requestModel(request: ModelRequest): Promise<AssistantSessionMessage> {
  const { config, signal, profile, sessionId } = request;
  signal.throwIfAborted();
  const base = modelBaseUrl(config.chatUrl), responses = profile.api === "openai-responses";
  const vertex = config.modelAuthType === "vertex-adc";
  const provider = vertex ? "neuma-vertex-" + vertexProjectAt(config.chatUrl) : "neuma";
  const replay = vertex ? vertexReplayHooks(config) : undefined;
  const compat = compatibility(profile), headers = new Headers({ "content-type": "application/json", accept: "text/event-stream" });
  if (!vertex && config.modelAuthType !== "none" && config.apiKey) headers.set("authorization", "Bearer " + config.apiKey);
  if (sessionId && compat.sendSessionAffinityHeaders) {
    if (compat.sessionAffinityFormat === "openrouter") headers.set("x-session-id", sessionId);
    else {
      if (compat.sessionAffinityFormat === "openai") headers.set("session_id", sessionId);
      headers.set("x-client-request-id", sessionId);
    }
  }
  const body = await payload(request, provider, compat);
  const serialized = JSON.stringify(replay ? replay.onPayload(body) : body);
  if (profile.inputLimits?.maxRequestBytes && Buffer.byteLength(serialized) > profile.inputLimits.maxRequestBytes)
    throw new Error("Model input exceeds context length");
  signal.throwIfAborted();
  const output: AssistantSessionMessage & { content: SessionContentPart[] } = {
    role: "assistant", model: config.model!, provider, api: profile.api, timestamp: Date.now(), content: [],
  };
  const response = await request.fetch(base + (responses ? "/responses" : "/chat/completions"),
    { method: "POST", headers, body: serialized, signal, redirect: "error" });
  if (!response.ok) return httpFailure(response);
  const stream = responses ? responsesStream(output, request.onDelta) : chatStream(output, request.onDelta);
  for await (const chunk of modelEvents(response, signal)) {
    request.onChunk(chunk);
    replay?.onProviderStreamEvent(chunk);
    stream.accept(chunk);
  }
  signal.throwIfAborted();
  stream.finish();
  return output;
}
