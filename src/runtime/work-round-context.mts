import { createHash } from "node:crypto";
import type { ContextEvent, SessionMessage } from "./execution-port.mjs";
import { objectFields } from "./type-boundary.mjs";

const textOf = (message: SessionMessage) => typeof message.content === "string" ? message.content
  : message.content?.length === 1 && message.content[0]?.type === "text" ? message.content[0].text : undefined;

const keyOf = (message: SessionMessage) => JSON.stringify({ role: message.role,
  content: typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content,
  ...("toolCallId" in message ? { toolCallId: message.toolCallId } : {}) });

function archiveKey(message: ContextEvent["messages"][number]) {
  const content = Array.isArray(message.content) ? message.content.filter(part => part.type !== "thinking") : message.content;
  return createHash("sha256").update(String(message.timestamp ?? "")).update(keyOf({ ...message, content })).digest("base64");
}

export function createWorkRoundProjection(prior: SessionMessage[], submissions?: readonly string[]) {
  if (!submissions?.length) {
    const excluded = new Set(prior.map(keyOf));
    return (messages: ContextEvent["messages"], opening: string) => projectWorkRound(messages, opening, excluded);
  }
  // Only compaction needs archive matching. Hold native references, then index public content by digest on demand.
  const snapshot = prior.slice();
  let archived: Set<string> | undefined;
  const isArchived = (message: SessionMessage) => {
    archived ??= new Set(snapshot.map(archiveKey));
    return archived.has(archiveKey(message));
  };
  return (messages: ContextEvent["messages"], opening: string) => selectWorkRound(messages, opening, isArchived, submissions);
}

function isRoundReminder(message: SessionMessage, submissions: readonly string[], inCurrentRound: boolean) {
  let text = textOf(message);
  if (!text) return false;
  if (text.trimStart().startsWith("{")) {
    try {
      const packet = objectFields(JSON.parse(text));
      if (packet.submissionContinuation) return true;
      // Injected repair sessions can wrap the plain reminder with formatCorrection.
      if (typeof packet.message !== "string" || !packet.formatCorrection || packet.message.trimStart().startsWith("{")) return false;
      text = packet.message;
    } catch { return false; }
  }
  return inCurrentRound || submissions.some(name => text.includes(name));
}

function afterCompaction(messages: SessionMessage[], opening: string, isArchived: (message: SessionMessage) => boolean, submissions?: readonly string[]) {
  const calls = new Set<string>();
  let inCurrentRound = false;
  const complete = messages.filter(message => {
    if (!["assistant", "toolResult"].includes(message.role) && !(submissions?.length && message.role === "user" && isRoundReminder(message, submissions, inCurrentRound))) return false;
    if (!inCurrentRound && isArchived(message)) return false;
    // Native history is chronological. A later reply or reminder may repeat one in the archive.
    if (submissions?.length && message.role !== "toolResult") inCurrentRound = true;
    if (message.role === "assistant" && Array.isArray(message.content)) for (const block of message.content)
      if (block.type === "toolCall" && "id" in block && typeof block.id === "string") calls.add(block.id);
    return message.role !== "toolResult" || "toolCallId" in message && typeof message.toolCallId === "string" && calls.has(message.toolCallId);
  });
  return [{ role: "user", content: [{ type: "text" as const, text: opening }] }, ...complete];
}

/** Only slice the request view. The signed assistant message and every companion tool result travel together. */
export function projectWorkRound(messages: SessionMessage[], opening: string, excluded?: ReadonlySet<string>, submissions?: readonly string[]): ContextEvent["messages"] {
  return selectWorkRound(messages, opening, message => excluded?.has(keyOf(message)) === true, submissions);
}

function selectWorkRound(messages: SessionMessage[], opening: string, isArchived: (message: SessionMessage) => boolean, submissions?: readonly string[]): ContextEvent["messages"] {
  const start = messages.findLastIndex(message => message.role === "user" && textOf(message) === opening);
  const round = start >= 0 ? messages.slice(start) : afterCompaction(messages, opening, isArchived, submissions);
  if (!submissions?.length) return round;
  const results = new Set<string>();
  for (let index = round.length - 1; index > 0; index--) {
    const message = round[index]!;
    if (message.role === "toolResult" && message.toolCallId) results.add(message.toolCallId);
    if (message.role !== "assistant") continue;
    const parts = Array.isArray(message.content) ? message.content : [];
    const calls = parts.filter(part => part.type === "toolCall");
    const submitted = calls.some(call => submissions.includes(call.name)) && calls.every(call => results.has(call.id));
    // Within an ask, a user message after a normal text stop is the host's continuation.
    const textStop = message.stopReason === "stop" && !calls.length && round[index + 1]?.role === "user"
      && (typeof message.content === "string" ? message.content.length > 0
        : parts.every(part => part.type === "text" || part.type === "thinking") && parts.some(part => part.type === "text" && part.text.length > 0));
    if (submitted || textStop) return [round[0]!, ...round.slice(index)];
    results.clear();
  }
  return round;
}
