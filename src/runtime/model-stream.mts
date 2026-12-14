import type { UnknownRecord } from "../contracts/json.mjs";
import type { AssistantSessionMessage, ModelOutputUsage, SessionContentPart } from "./execution-port.mjs";
import { isArray, isInteger, isRecord, objectFields } from "./type-boundary.mjs";

type Delta = (type: string, value: string) => void;
type Output = AssistantSessionMessage & { content: SessionContentPart[] };
type TextPart = Extract<SessionContentPart, { type: "text" }>;
type ThinkingPart = Extract<SessionContentPart, { type: "thinking" }>;
type Call = Extract<SessionContentPart, { type: "toolCall" }>;
const invalid = () => new Error("Invalid model stream");
const interrupted = () => new Error("Stream ended before a complete response");
const str = (value: unknown) => typeof value === "string" ? value : "";
const count = (value: unknown) => isInteger(value) && value >= 0 ? value : undefined;

export async function* modelEvents(response: Response, signal: AbortSignal): AsyncGenerator<UnknownRecord> {
  if (!response.body || response.headers.get("content-type")?.includes("application/json")) {
    await response.body?.cancel().catch(() => {});
    throw invalid();
  }
  const reader = response.body.getReader(), decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "", fields: string[] = [], event = "";
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      try { buffer += decoder.decode(value, { stream: !done }); } catch { throw invalid(); }
      if (done) buffer += "\n\n";
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        if (buffer[i] !== "\n" && buffer[i] !== "\r") continue;
        if (!done && buffer[i] === "\r" && i + 1 === buffer.length) break;
        const line = buffer.slice(start, i);
        if (buffer[i] === "\r" && buffer[i + 1] === "\n") i++;
        start = i + 1;
        if (line.startsWith("data:")) fields.push(line.slice(5).replace(/^ /, ""));
        else if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (!line) {
          const raw = fields.join("\n").trim(), type = event;
          fields = []; event = "";
          if (type === "error") throw invalid();
          if (raw === "[DONE]") return;
          if (!raw || type === "ping") continue;
          let chunk: unknown;
          try { chunk = JSON.parse(raw); } catch { throw invalid(); }
          if (!isRecord(chunk)) throw invalid();
          yield chunk;
        }
      }
      if (done) break;
      buffer = buffer.slice(start);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function argumentText(value: unknown) {
  if (value !== undefined && typeof value !== "string") throw invalid();
  return value ?? "";
}

// After a complete turn, only repair escapes and append missing container delimiters.
// Discarding an incomplete field can turn a malformed call into a valid no-argument action.
function argumentsOf(raw: string): unknown {
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { /* Some endpoints send unescaped paths and line breaks. */ }
  let inside = false, repaired = "";
  const closers: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inside && ch === "\\") {
      if (/^["\\/bfnrt]$/.test(raw[i + 1] ?? "") || /^u[\da-f]{4}$/i.test(raw.slice(i + 1, i + 6))) repaired += ch + raw[++i]!;
      else repaired += "\\\\";
    } else {
      if (ch === '"') inside = !inside;
      if (!inside) {
        if (ch === "{") closers.push("}");
        else if (ch === "[") closers.push("]");
        else if ((ch === "}" || ch === "]") && closers.pop() !== ch) throw invalid();
      }
      repaired += inside && ch.charCodeAt(0) < 32 ? JSON.stringify(ch).slice(1, -1) : ch;
    }
  }
  if (inside) throw invalid();
  try { return JSON.parse(repaired + closers.reverse().join("")); } catch { throw invalid(); }
}

function usage(raw: UnknownRecord, responses: boolean): ModelOutputUsage {
  const prompt = count(responses ? raw.input_tokens : raw.prompt_tokens);
  const output = count(responses ? raw.output_tokens : raw.completion_tokens);
  const reasoning = count(objectFields(responses ? raw.output_tokens_details : raw.completion_tokens_details).reasoning_tokens);
  const detail = objectFields(responses ? raw.input_tokens_details : raw.prompt_tokens_details);
  const cacheRead = count(detail.cached_tokens ?? raw.prompt_cache_hit_tokens ?? raw.cached_tokens) ?? 0;
  const cacheWrite = count(detail.cache_write_tokens) ?? 0;
  const totalTokens = count(raw.total_tokens) ?? (prompt !== undefined && output !== undefined ? prompt + output : undefined);
  return { ...(prompt !== undefined && { input: Math.max(0, prompt - cacheRead - cacheWrite), cacheRead, cacheWrite }),
    ...(totalTokens !== undefined && { totalTokens }), ...(output !== undefined && { output }), ...(reasoning !== undefined && { reasoning }) };
}

function appendDetails(details: UnknownRecord[], value: unknown) {
  if (!isArray(value)) return;
  for (const part of value) {
    if (!isRecord(part)) continue;
    const key = part.type === "reasoning.text" ? "text" : part.type === "reasoning.summary" ? "summary" : undefined;
    const last = details.at(-1);
    if (key && last && last.type === part.type && typeof part[key] === "string") {
      last[key] = str(last[key]) + part[key];
      for (const field of ["id", "index", "format", "signature"]) if (part[field] !== undefined) last[field] ??= part[field];
    } else if (key ? typeof part[key] === "string" : part.type === "reasoning.encrypted" && typeof part.data === "string") {
      details.push({ ...part });
    }
  }
}

export function chatStream(output: Output, delta: Delta) {
  type Pending = { part: Call; raw: string; index?: number };
  const calls: Pending[] = [], byIndex = new Map<number, Pending>(), byId = new Map<string, Pending>();
  const details: UnknownRecord[] = [];
  let text: TextPart | undefined, thought: ThinkingPart | undefined;
  const thinking = (key: string) => {
    if (!thought) {
      thought = { type: "thinking", thinking: "", thinkingSignature: key };
      output.content.push(thought);
    }
    return thought;
  };
  return {
    accept(chunk: UnknownRecord) {
      if (chunk.error) throw invalid();
      if (typeof chunk.id === "string") output.responseId ??= chunk.id;
      if (typeof chunk.model === "string" && chunk.model !== output.model) output.responseModel ??= chunk.model;
      const choice = objectFields(isArray(chunk.choices) ? chunk.choices[0] : undefined);
      const tokens = chunk.usage ?? choice.usage;
      if (isRecord(tokens)) output.usage = { ...output.usage, ...usage(tokens, false) };
      const block = objectFields(choice.delta);
      if (output.rawStopReason && (block.content || block.tool_calls)) throw invalid();
      if (choice.finish_reason) {
        const reason = choice.finish_reason;
        if (output.rawStopReason && output.rawStopReason !== reason) throw invalid();
        if (reason === "network_error" || reason === "content_filter") throw new Error("Provider finish_reason: " + reason);
        if (reason === "stop" || reason === "end") output.stopReason = "stop";
        else if (reason === "tool_calls" || reason === "function_call") output.stopReason = "toolUse";
        else if (reason === "length") output.stopReason = "length";
        else throw invalid();
        output.rawStopReason = reason;
      }
      if (typeof block.content === "string" && block.content) {
        if (!text) { text = { type: "text", text: "" }; output.content.push(text); }
        text.text += block.content;
        delta("text_delta", block.content);
      }
      for (const field of ["reasoning_content", "reasoning", "reasoning_text"]) {
        const value = str(block[field]);
        if (value) { thinking(field).thinking += value; delta("thinking_delta", value); break; }
      }
      appendDetails(details, block.reasoning_details);
      if (details.length) thinking("");
      if (!isArray(block.tool_calls)) return;
      for (const value of block.tool_calls) {
        const call = objectFields(value), fn = objectFields(call.function);
        const id = str(call.id), name = str(fn.name);
        // Some gateways omit index even for distinct calls in separate events.
        const index = count(call.index);
        if (call.index !== undefined && index === undefined) throw invalid();
        let pending = index === undefined ? undefined : byIndex.get(index);
        if (!pending && id) {
          const known = byId.get(id);
          if (known?.index === undefined || index === undefined) pending = known;
        }
        if (!pending && index === undefined && !id) {
          if (calls.length > 1) throw invalid();
          pending = calls[0];
        }
        if (!pending) {
          const part: Call = { type: "toolCall", id, name, arguments: {} };
          pending = { part, raw: "" };
          calls.push(pending); output.content.push(part);
        }
        if ((id && pending.part.id && pending.part.id !== id) || (name && pending.part.name && name !== pending.part.name)) throw invalid();
        if (index !== undefined) { pending.index = index; byIndex.set(index, pending); }
        if (id) byId.set(id, pending);
        pending.part.id ||= id;
        pending.part.name ||= name;
        const fragment = argumentText(fn.arguments);
        pending.raw += fragment;
        if (fragment) delta("toolcall_delta", fragment);
      }
    },
    finish() {
      if (!output.rawStopReason) throw new Error("Stream ended without finish_reason");
      if (thought && details.length) thought.thinkingSignature = JSON.stringify(details);
      if (output.stopReason !== "length") for (const { part, raw } of calls) part.arguments = argumentsOf(raw);
      if (output.stopReason === "toolUse" && !calls.length) throw invalid();
    },
  };
}

interface Slot { part: Call | TextPart | ThinkingPart; id: string; raw: string; done: boolean }
export function responsesStream(output: Output, delta: Delta) {
  const slots = new Map<number, Slot>();
  const callIds = new Set<string>();
  const complete = (response: UnknownRecord, incomplete: boolean) => {
    if (typeof response.id === "string") output.responseId = response.id;
    if (isRecord(response.usage)) output.usage = usage(response.usage, true);
    if (incomplete || response.status === "incomplete") {
      const reason = objectFields(response.incomplete_details).reason;
      if (reason === "content_filter") throw new Error("Provider finish_reason: content_filter");
      if (reason !== "max_output_tokens") throw invalid();
      output.rawStopReason = "incomplete.max_output_tokens"; output.stopReason = "length";
      return;
    }
    if (response.status !== "completed") throw invalid();
    // Some stateless endpoints attach the encrypted reasoning only to the terminal event.
    if (isArray(response.output)) for (const value of response.output) {
      const item = objectFields(value);
      if (item.type !== "reasoning" || !item.encrypted_content) continue;
      const slot = [...slots.values()].find(entry => entry.id === item.id);
      if (slot?.part.type === "thinking") slot.part.thinkingSignature = JSON.stringify(item);
    }
    if ([...slots.values()].some(slot => !slot.done && slot.part.type === "toolCall")) throw interrupted();
    output.rawStopReason = "completed";
    output.stopReason = output.content.some(part => part.type === "toolCall") ? "toolUse" : "stop";
  };
  return {
    accept(event: UnknownRecord) {
      const type = event.type, response = objectFields(event.response);
      if (type === "error" || type === "response.failed" || event.error) throw invalid();
      if (type === "response.created" && typeof response.id === "string") output.responseId = response.id;
      if (type === "response.completed" || type === "response.incomplete") {
        if (output.stopReason) throw invalid();
        complete(response, type === "response.incomplete"); return;
      }
      const index = count(event.output_index);
      if (index === undefined) {
        if (type === "response.output_item.done" || type === "response.output_item.added") throw invalid();
        return;
      }
      if (output.stopReason) throw invalid();
      let slot = slots.get(index);
      if (type === "response.output_item.added" || type === "response.output_item.done") {
        const item = objectFields(event.item);
        const id = str(item.id);
        if (slot?.done || slot && slot.id !== id) throw invalid();
        if (!slot) {
          let part: Slot["part"];
          if (item.type === "function_call") {
            // Receipts use only call_id. A different item id cannot disambiguate a duplicate call.
            const callId = str(item.call_id);
            if (!id || !callId || !str(item.name) || id.includes("|") || callId.includes("|") || callIds.has(callId)) throw invalid();
            callIds.add(callId);
            part = { type: "toolCall", id: callId + "|" + id, name: str(item.name), arguments: {} };
          } else if (item.type === "message") part = { type: "text", text: "" };
          else if (item.type === "reasoning") part = { type: "thinking", thinking: "" };
          else return;
          slot = { part, id, raw: part.type === "toolCall" ? argumentText(item.arguments) : "", done: false };
          slots.set(index, slot); output.content.push(part);
        }
        if (type === "response.output_item.added") return;
        const part = slot.part;
        if (part.type === "toolCall") {
          if (item.type !== "function_call" || part.id !== str(item.call_id) + "|" + id || part.name !== item.name) throw invalid();
          slot.raw = argumentText(item.arguments) || slot.raw;
        } else if (part.type === "text") {
          if (isArray(item.content)) part.text = item.content.map(value => {
            const entry = objectFields(value); return str(entry.text ?? entry.refusal);
          }).join("");
          part.textSignature = JSON.stringify({ v: 1, id, phase: item.phase });
        } else {
          const summary = isArray(item.summary) && item.summary.length ? item.summary : item.content;
          if (isArray(summary)) part.thinking = summary.map(value => str(objectFields(value).text)).join("\n\n") || part.thinking;
          part.thinkingSignature = JSON.stringify(item);
        }
        slot.done = true;
      } else if (slot && !slot.done) {
        const part = slot.part, value = str(event.delta);
        if (event.item_id !== undefined && slot.id !== event.item_id) throw invalid();
        if (part.type === "text" && (type === "response.output_text.delta" || type === "response.refusal.delta")) {
          part.text += value; delta("text_delta", value);
        } else if (part.type === "thinking" && (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta")) {
          part.thinking += value; delta("thinking_delta", value);
        } else if (part.type === "toolCall" && type === "response.function_call_arguments.delta") {
          if (typeof event.delta !== "string") throw invalid();
          slot.raw += value; delta("toolcall_delta", value);
        } else if (part.type === "toolCall" && type === "response.function_call_arguments.done") {
          if (typeof event.arguments !== "string") throw invalid();
          const final = event.arguments;
          if (final.startsWith(slot.raw) && final.length > slot.raw.length) delta("toolcall_delta", final.slice(slot.raw.length));
          slot.raw = final;
        }
      }
    },
    finish() {
      if (!output.stopReason) throw interrupted();
      if (output.stopReason === "toolUse") {
        for (const { part, raw } of slots.values()) if (part.type === "toolCall") part.arguments = argumentsOf(raw);
      }
    },
  };
}
