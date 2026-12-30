import type { ToolResult, ToolSchema } from "../contracts/tools.mjs";
import type { AssistantSessionMessage, ExecutionOptions, NeumaTool, SessionContentPart, SessionEvent, SessionMessage } from "./execution-port.mjs";
import { InputError } from "../requirements/core.mjs";
import { createSchemaCompiler } from "./schema-compiler.mjs";
import { toolInputValidation } from "./tool-input-diagnostics.mjs";
import { isRecord } from "./type-boundary.mjs";

type Call = Extract<SessionContentPart, { type: "toolCall" }>;
type Receipt = { result: ToolResult; isError: boolean };
const compile = createSchemaCompiler({ strict: false, ownProperties: true, coerceTypes: false, validateFormats: false });
const compatible = createSchemaCompiler({ strict: false, ownProperties: true, coerceTypes: true, validateFormats: false });
const ambiguous = "无法唯一核对本轮原始工具参数，本次未执行。请按公开结构重新提交。";

function omitOptionalNulls(value: unknown, schema: ToolSchema) {
  if (Array.isArray(value) && schema.items) {
    for (const item of value) omitOptionalNulls(item, schema.items);
  } else if (isRecord(value)) {
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (!Object.hasOwn(value, key)) continue;
      if (value[key] === null && !schema.required?.includes(key) && !child.$ref && !compile(child)(null)) delete value[key];
      else omitOptionalNulls(value[key], child);
    }
  }
}

/** Apply legacy conversions only to a detached copy, after any strict validator has seen the original. */
export function validateToolArguments(tool: Pick<NeumaTool, "name" | "parameters">, args: unknown) {
  const candidate = structuredClone(args);
  omitOptionalNulls(candidate, tool.parameters);
  const check = compile(tool.parameters);
  if (check(candidate) || (compatible(tool.parameters)(candidate) && check(candidate))) return candidate;
  throw new InputError("工具参数未通过结构校验");
}

export function registeredTools(options: ExecutionOptions) {
  const tools = new Map<string, NeumaTool>();
  for (const tool of options.customTools ?? []) {
    if (!tool.name || tools.has(tool.name)) throw new InputError("工具名称缺失或重复");
    tools.set(tool.name, tool);
  }
  for (const [name, validate] of Object.entries(options.rawInputValidators ?? {}))
    if (!tools.has(name) || typeof validate !== "function") throw new InputError("原始工具参数校验配置无效");
  return (purpose: string, retryAttempt: number): NeumaTool[] => {
    const names = options.toolAvailability ? options.toolAvailability({ purpose, retryAttempt }) : [...tools.keys()];
    if (!Array.isArray(names) || new Set(names).size !== names.length || names.some(name => !tools.has(name)))
      throw new InputError("本轮工具范围必须是已注册工具的子集");
    // The current allowlist controls declarations and actual dispatch, including on a retry.
    const selected = new Set(names);
    return [...tools.values()].filter(tool => selected.has(tool.name));
  };
}

const failure = (text: string): Receipt => ({ result: { content: [{ type: "text", text }], details: {} }, isError: true });

async function prepare(call: Call, tool: NeumaTool, options: ExecutionOptions): Promise<Receipt | { args: unknown }> {
  const original = structuredClone(call.arguments);
  const input = { toolName: call.name, toolCallId: call.id, args: tool.prepareArguments?.(original) ?? original };
  const validator = Object.hasOwn(options.rawInputValidators ?? {}, call.name) ? options.rawInputValidators![call.name] : undefined;
  const decision = await validator?.(input);
  let args: unknown;
  try { args = validateToolArguments(tool, input.args); }
  catch (error) {
    if (!(error instanceof InputError)) throw error;
    const replacement = await options.toolErrorResult?.(input);
    if (replacement) return { result: replacement, isError: true };
    const feedback = toolInputValidation(input.args, tool.parameters, { root: call.name });
    return failure(JSON.stringify({ executed: false, reason: "sdk_validation", ...(!feedback.valid ? feedback : {}),
      nextAction: "工具参数未通过结构校验，本次未执行。按具体字段修正；未修改参数的重试不能解决此错误。" }));
  }
  if (validator && decision?.valid !== true) {
    const reason = decision?.reason;
    return failure(typeof reason === "string" && reason.length <= 16000 ? reason : ambiguous);
  }
  return { args };
}

export async function dispatchTools(message: AssistantSessionMessage, tools: NeumaTool[], options: ExecutionOptions,
  signal: AbortSignal, emit: (event: SessionEvent) => void, save: (message: SessionMessage) => void, interrupted?: () => boolean | Promise<boolean>) {
  const calls = message.content?.filter((part): part is Call => part.type === "toolCall") ?? [];
  if (!calls.length) return false;
  const allowed = new Map(tools.map(tool => [tool.name, tool]));
  const skipped = () => failure("用户已补充要求，当前工具尚未执行。请根据补充重新判断。");
  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call.id, (counts.get(call.id) ?? 0) + 1);
  const start = async (call: Call): Promise<Receipt | (() => Promise<Receipt>)> => {
    signal.throwIfAborted();
    const info = { toolName: call.name, toolCallId: call.id, args: call.arguments };
    emit({ type: "tool_execution_start", ...info });
    if (interrupted && await interrupted()) return skipped();
    const tool = allowed.get(call.name);
    if (message.stopReason === "length") return failure("模型输出被截断，本批工具均未执行。");
    if (!tool) return failure("当前轮未开放该工具，本次未执行。请使用本轮声明的工具。");
    if (!call.id || call.id.length > 512 || counts.get(call.id) !== 1) return failure(ambiguous);
    signal.throwIfAborted();
    const prepared = await prepare(call, tool, options);
    if ("result" in prepared) return prepared;
    return async () => {
      signal.throwIfAborted();
      if (interrupted && await interrupted()) return skipped();
      signal.throwIfAborted();
      try {
        const result = await tool.execute(call.id, prepared.args, signal, (update: unknown) => {
          if (!signal.aborted) emit({ type: "tool_execution_update", ...info, result: update });
        });
        return { result, isError: false };
      } catch (error) {
        if (!(error instanceof InputError)) signal.throwIfAborted();
        return failure(error instanceof Error ? error.message : "工具执行失败");
      }
    };
  };
  const record = (call: Call, { result, isError }: Receipt) => {
    // Delay throwing until all sibling rejections have been saved, irrespective of call order.
    if (!isError && signal.aborted) return false;
    const identity = { toolName: call.name, toolCallId: call.id, isError };
    const receipt = { role: "toolResult" as const, ...identity, content: result.content, details: result.details, timestamp: Date.now() };
    save(receipt);
    emit({ type: "tool_execution_end", ...identity, args: call.arguments, result });
    emit({ type: "message_end", message: receipt });
    return !isError && result.terminate === true;
  };
  const terminated: boolean[] = [];
  if (calls.some(call => allowed.get(call.name)?.executionMode === "sequential")) {
    for (const call of calls) {
      const run = await start(call);
      terminated.push(record(call, typeof run === "function" ? await run() : run));
    }
  } else {
    // Validation callbacks can update controller state or throw. Finish them in order before starting any work.
    const batch = [];
    for (const call of calls) batch.push(await start(call));
    const results = await Promise.allSettled(batch.map(item => typeof item === "function" ? item() : item));
    // A failed sibling must not hide the receipt of a completed operation.
    for (const [index, entry] of results.entries())
      if (entry.status === "fulfilled") terminated.push(record(calls[index]!, entry.value));
    const failure = results.find(item => item.status === "rejected");
    if (failure) throw failure.reason;
  }
  signal.throwIfAborted();
  return !terminated.every(Boolean);
}
