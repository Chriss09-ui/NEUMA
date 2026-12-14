import type { AssistantSessionMessage, ExecutionOptions, ModelOutputUsage, NeumaTool } from "./execution-port.mjs";
import type { ToolSchema } from "../contracts/tools.mjs";
import { objectFields, isArray, isInteger } from "./type-boundary.mjs";
import { toolFragmentKey } from "./model-stream-bounds.mjs";

interface RawCall { bytes: number; text: string; complete: boolean; id?: string }

const MAX_RAW_ARGUMENT_BYTES = 1024 * 1024;
const STOP_REASONS = new Set(["stop", "length", "tool_calls", "function_call", "content_filter", "network_error"]);
const valueType = (value: unknown) => value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

function argumentShape(value: unknown, schema: ToolSchema) {
  const fields = [];
  for (const key of Object.keys(schema?.properties ?? {}).slice(0, 48)) {
    const descriptor = value && typeof value === "object" ? Object.getOwnPropertyDescriptor(value, key) : undefined;
    if (!descriptor) continue;
    const item = descriptor.value;
    fields.push({ field: key, type: descriptor.get || descriptor.set ? "accessor" : valueType(item),
      ...(typeof item === "string" ? { bytes: Buffer.byteLength(item) } : Array.isArray(item) ? { length: item.length } : {}) });
  }
  return { type: valueType(value), fields };
}

// Raw argument strings live only until normalization finishes. Diagnostics contain schema names,
// types and bounded sizes, never submitted strings, unknown property names or provider payloads.
export function requestDiagnostics({ onToolDiagnostic, onOutputLimit }: ExecutionOptions, currentTools: NeumaTool[]) {
  const tools = new Map(currentTools.map(tool => [tool.name, tool]));
  const rawCalls = new Map<string, RawCall>();
  let rawStopReason: string | null = null, usage: Record<string, number> | null = null, retainedRawBytes = 0;
  const reportedOutput: ModelOutputUsage = {};
  function onChunk(chunk: unknown) {
    if (!onToolDiagnostic && !onOutputLimit) return;
    const data = objectFields(chunk), choices = data.choices;
    const choice = objectFields(isArray(choices) ? choices[0] : undefined);
    const rawUsage = data.usage ?? choice.usage;
    if (onOutputLimit && rawUsage) {
      const fields = objectFields(rawUsage);
      const reasoning = objectFields(fields.completion_tokens_details).reasoning_tokens;
      if (isInteger(fields.completion_tokens) && fields.completion_tokens >= 0) reportedOutput.output = fields.completion_tokens;
      if (isInteger(reasoning) && reasoning >= 0) reportedOutput.reasoning = reasoning;
    }
    if (data.type === "response.incomplete") {
      const totals = objectFields(objectFields(data.response).usage), reasoning = objectFields(totals.output_tokens_details).reasoning_tokens;
      if (isInteger(totals.output_tokens)) reportedOutput.output = totals.output_tokens;
      if (isInteger(reasoning)) reportedOutput.reasoning = reasoning;
    }
    if (!onToolDiagnostic) return;
    if (typeof choice?.finish_reason === "string") rawStopReason = STOP_REASONS.has(choice.finish_reason) ? choice.finish_reason : "other";
    if (data.usage) {
      usage = {};
      for (const key of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
        const value = objectFields(data.usage)[key];
        if (isInteger(value) && value >= 0) usage[key] = value;
      }
    }
    const calls = objectFields(choice.delta).tool_calls;
    for (const [position, rawCall] of (isArray(calls) ? calls : []).entries()) {
      const call = objectFields(rawCall);
      const key = toolFragmentKey(call, position);
      if (!rawCalls.has(key) && rawCalls.size >= 256) continue;
      const saved: RawCall = rawCalls.get(key) ?? { bytes: 0, text: "", complete: true };
      if (typeof call.id === "string" && call.id.length <= 512) saved.id = call.id;
      if (typeof objectFields(call.function).arguments === "string") {
        const bytes = Buffer.byteLength((objectFields(call.function).arguments as string));
        saved.bytes += bytes;
        if (saved.complete && retainedRawBytes + bytes <= MAX_RAW_ARGUMENT_BYTES) {
          saved.text += (objectFields(call.function).arguments as string); retainedRawBytes += bytes;
        } else {
          retainedRawBytes -= Buffer.byteLength(saved.text);
          saved.complete = false; saved.text = "";
        }
      }
      rawCalls.set(key, saved);
    }
  }
  async function finish(message: AssistantSessionMessage) {
    if (message.stopReason === "length") onOutputLimit?.(reportedOutput);
    if (onToolDiagnostic) {
      for (const call of message.content ?? []) {
        if (call.type !== "toolCall" || !tools.has(call.name)) continue;
        const raw = [...rawCalls.values()].find((item) => item.id === call.id);
        let parsed, valid = false;
        if (raw?.complete) {
          try { parsed = JSON.parse(raw.text); valid = true; } catch { /* Type metadata records malformed JSON without its contents. */ }
        }
        await onToolDiagnostic({ stage: "arguments", toolName: call.name,
          raw: { available: Boolean(raw), complete: raw?.complete ?? false, bytes: raw?.bytes ?? 0, validJson: valid,
            ...(valid ? { shape: argumentShape(parsed, tools.get(call.name)!.parameters as ToolSchema) } : {}) },
          parsed: argumentShape(call.arguments, tools.get(call.name)!.parameters as ToolSchema),
          stopReason: ["stop", "length", "toolUse", "error", "aborted"].includes(message.stopReason ?? "") ? message.stopReason : "other",
          rawStopReason, ...(usage && Object.keys(usage).length ? { usage } : {}) });
      }
      rawCalls.clear();
      retainedRawBytes = 0;
    }
  }
  return { onChunk, finish };
}
