import { createHash } from "node:crypto";
import type { UnknownRecord } from "../contracts/json.mjs";
import type { ModelCompat, ResolvedModelProfile } from "../contracts/model.mjs";
import type { ContextEvent, SessionContentPart, SessionMessage } from "./execution-port.mjs";
import { isArray, isRecord, objectFields } from "./type-boundary.mjs";

type Image = Extract<SessionContentPart, { type: "image" }>;
type ImageBounds = NonNullable<NonNullable<ResolvedModelProfile["inputLimits"]>["images"]>;
const parts = (message: SessionMessage): SessionContentPart[] => typeof message.content === "string"
  ? [{ type: "text", text: message.content }] : message.content ?? [];
const text = (message: SessionMessage) => parts(message).filter(part => part.type === "text").map(part => part.text).join("\n");
const imageUrl = (part: Image) => "data:" + part.mimeType + ";base64," + part.data;

async function resize(part: Image, limits: NonNullable<ImageBounds["resize"]>): Promise<Image> {
  const { default: sharp } = await import("sharp");
  const bytes = Buffer.from(part.data, "base64");
  const { width, height } = await sharp(bytes).metadata();
  const ceiling = limits.maxBytes ?? Number.MAX_SAFE_INTEGER;
  if (width <= (limits.maxWidth ?? width) && height <= (limits.maxHeight ?? height) && bytes.length <= ceiling) return part;
  let scale = Math.min(1, (limits.maxWidth ?? width) / width, (limits.maxHeight ?? height) / height);
  for (let attempt = 0; attempt < 6; attempt++) {
    const resized = await sharp(bytes).rotate().resize({ width: Math.max(1, Math.floor(width * scale)),
      height: Math.max(1, Math.floor(height * scale)), fit: "inside", withoutEnlargement: true }).jpeg({ quality: limits.jpegQuality ?? 80 }).toBuffer();
    if (resized.length <= ceiling) return { type: "image", mimeType: "image/jpeg", data: resized.toString("base64") };
    scale *= Math.min(0.8, Math.sqrt(ceiling / resized.length));
  }
  throw new Error("Image exceeds model input limit");
}

// Supply missing results only to the model. Never write synthetic receipts or replay a tool.
function transcript(messages: ContextEvent["messages"], systemPrompt: string) {
  const result: SessionMessage[] = [], pending = new Map<string, string>();
  if (systemPrompt) result.push({ role: "system", content: systemPrompt });
  const flush = () => {
    for (const [toolCallId, toolName] of pending) result.push({ role: "toolResult", toolCallId, toolName, isError: true, content: "No result provided" });
    pending.clear();
  };
  for (const msg of messages) {
    // Historical system entries contain previous prompts, working directories and tool declarations.
    if (msg.role === "system") continue;
    if (msg.role === "toolResult") {
      if (msg.toolCallId && pending.delete(msg.toolCallId)) result.push(msg);
    } else {
      flush();
      if (msg.role === "assistant") {
        if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;
        for (const block of parts(msg)) if (block.type === "toolCall") pending.set(block.id, block.name);
        result.push(msg);
      } else if (msg.role === "user") result.push(msg);
      else if (msg.role === "custom") result.push({ ...msg, role: "user" });
      else if (msg.summary) {
        const name = msg.role === "branchSummary" ? "历史分支摘要" : "先前对话摘要";
        result.push({ role: "user", content: [{ type: "text", text: name + "\n<summary>\n" + msg.summary + "\n</summary>" }] });
      }
    }
  }
  flush();
  return result;
}

function signature(value: string | undefined): unknown {
  if (!value) return;
  try { return JSON.parse(value); } catch { return; }
}

function chatAssistant(message: SessionMessage, same: boolean, compat: ModelCompat, reasoning: boolean): UnknownRecord | undefined {
  const blocks = parts(message), calls = blocks.filter(block => block.type === "toolCall");
  const output: UnknownRecord = { role: "assistant" };
  let content = blocks.filter(block => block.type === "text").map(block => block.text).filter(value => value.trim()).join("");
  const thinking = blocks.filter(block => block.type === "thinking");
  const thought = thinking.map(block => block.thinking).filter(Boolean).join("\n");
  if (same) {
    const details = thinking.map(block => signature(block.thinkingSignature)).find(isArray)
      ?? calls.map(call => signature(call.thoughtSignature)).filter(isRecord);
    if (details.length) output.reasoning_details = details;
    else if (thought) {
      const key = thinking[0]?.thinkingSignature;
      if (compat.requiresThinkingAsText) content = [thought, content].filter(Boolean).join("\n");
      else if (key === "reasoning_content" || key === "reasoning_text" || key === "reasoning") output[key] = thought;
    }
  }
  if (reasoning && compat.requiresReasoningContentOnAssistantMessages) output.reasoning_content ??= "";
  if (!content && !calls.length) return;
  output.content = content || (compat.requiresAssistantAfterToolResult ? "" : null);
  if (calls.length) output.tool_calls = calls.map(call => ({ id: chatId(call.id), type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.arguments) } }));
  return output;
}

function chatId(id: string) {
  if (!id.includes("|")) return id;
  // Responses stores call_id|item.id. Keep both components unique on a switch to Chat.
  const normalized = id.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (normalized.length <= 40) return normalized;
  return normalized.slice(0, 27) + "_" + createHash("sha256").update(id).digest("hex").slice(0, 12);
}

function responsesAssistant(message: SessionMessage, same: boolean): UnknownRecord[] {
  const items: UnknownRecord[] = [];
  for (const part of parts(message)) {
    if (part.type === "thinking" && same) {
      const original = objectFields(signature(part.thinkingSignature));
      if (original.type === "reasoning") items.push(original);
    } else if (part.type === "text") {
      const saved = same ? part.textSignature : undefined, signed = objectFields(signature(saved));
      const id = signed.v === 1 ? signed.id : saved;
      items.push({ role: "assistant", type: "message", status: "completed",
        ...(typeof id === "string" && id.length <= 64 && { id }),
        ...((signed.phase === "commentary" || signed.phase === "final_answer") && { phase: signed.phase }),
        content: [{ type: "output_text", text: part.text, annotations: [] }] });
    } else if (part.type === "toolCall") {
      const [callId, itemId] = part.id.split("|");
      items.push({ type: "function_call", call_id: callId, ...(same && itemId?.startsWith("fc_") && { id: itemId }),
        name: part.name, arguments: JSON.stringify(part.arguments) });
    }
  }
  return items;
}

export async function modelMessages(messages: ContextEvent["messages"], systemPrompt: string,
  profile: ResolvedModelProfile, provider: string, compat: ModelCompat) {
  const responses = profile.api === "openai-responses";
  const input: UnknownRecord[] = [], images: Image[] = [];
  const bridge = () => {
    if (compat.requiresAssistantAfterToolResult && input.at(-1)?.role === "tool")
      input.push({ role: "assistant", content: "I have processed the tool results." });
  };
  const flushImages = () => {
    if (!images.length) return;
    bridge();
    input.push({ role: "user", content: [{ type: "text", text: "Attached image(s) from tool result:" },
      ...images.splice(0).map(part => ({ type: "image_url", image_url: { url: imageUrl(part) } }))] });
  };
  const limits = profile.inputLimits?.images, compatibleImages = profile.input.includes("image");
  let imageCount = 0;
  const normalized = new Map<string, Image>();
  for (const message of transcript(messages, systemPrompt)) {
    if (message.role !== "toolResult") flushImages();
    if (message.role === "system") {
      input.push({ role: profile.reasoning && compat.supportsDeveloperRole ? "developer" : "system", content: text(message) });
    } else if (message.role === "assistant") {
      const same = message.provider === provider && message.api === profile.api && message.model === profile.target.model;
      if (responses) input.push(...responsesAssistant(message, same));
      else {
        const assistant = chatAssistant(message, same, compat, profile.reasoning);
        if (assistant) input.push(assistant);
      }
    } else {
      const content: UnknownRecord[] = [], attachments: Image[] = [];
      for (const part of parts(message)) {
        if (part.type === "text" && part.text) content.push({ type: responses ? "input_text" : "text", text: part.text });
        if (part.type !== "image" || !compatibleImages) continue;
        imageCount++;
        if (imageCount > (limits?.maxPerRequest ?? Infinity) || attachments.length >= (limits?.maxPerMessage ?? Infinity))
          throw new Error("Image count exceeds model input limit");
        const image = normalized.get(part.data) ?? (limits?.resize ? await resize(part, limits.resize) : part);
        normalized.set(part.data, image);
        attachments.push(image);
        content.push(responses ? { type: "input_image", image_url: imageUrl(image), detail: "auto" }
          : { type: "image_url", image_url: { url: imageUrl(image) } });
      }
      if (message.role === "user") {
        bridge();
        if (content.length) input.push({ role: "user", content: !responses && typeof message.content === "string" ? message.content : content });
      } else {
        const value = text(message) || (attachments.length ? "(see attached image)" : "(no tool output)");
        if (responses) input.push({ type: "function_call_output", call_id: message.toolCallId!.split("|", 1)[0], output: attachments.length ? content : value });
        else {
          input.push({ role: "tool", tool_call_id: chatId(message.toolCallId!), content: value,
            ...(compat.requiresToolResultName && message.toolName && { name: message.toolName }) });
          images.push(...attachments);
        }
      }
    }
  }
  flushImages();
  return input;
}
