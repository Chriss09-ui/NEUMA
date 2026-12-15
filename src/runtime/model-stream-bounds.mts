import { isArray, isInteger, isRecord, objectFields } from "./type-boundary.mjs";

export const MODEL_STREAM_LIMIT_CODE = "NEUMA_MODEL_STREAM_LIMIT";
/** Unique text retained from one model reply, across body, reasoning and tool arguments. */
export const MODEL_STREAM_ASSEMBLED_CHAR_LIMIT = 1_500_000;
/** One server-sent line. A cumulative fragment is one line, so this stays above a normal reply. */
export const MODEL_STREAM_LINE_BYTE_LIMIT = 2 * 1024 * 1024;
/** Bytes forwarded to the model client after cumulative fragments are reduced to their new suffix. */
export const MODEL_STREAM_FORWARDED_BYTE_LIMIT = 8 * 1024 * 1024;

const textDecoder = new TextDecoder("utf-8", { fatal: true });
const textEncoder = new TextEncoder();

export function modelStreamLimitError() {
  return Object.assign(new Error(`${MODEL_STREAM_LIMIT_CODE}: 这一轮模型回复超出单次接收上限，已停止接收；已保存进度保留`), {
    code: MODEL_STREAM_LIMIT_CODE, reason: "stream_limit",
  });
}

interface StreamBoundOptions {
  assembledCharLimit?: number;
  lineByteLimit?: number;
  forwardedByteLimit?: number;
}

function limit(value: number | undefined, fallback: number) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError("模型流接收上限无效");
  return value;
}

function responseItemChars(value: unknown) {
  const item = objectFields(value);
  const length = (part: unknown) => typeof part === "string" ? part.length : 0;
  let size = length(item.arguments) + length(item.input) + length(item.encrypted_content);
  for (const parts of [item.content, item.summary]) {
    if (isArray(parts)) for (const part of parts) size += length(objectFields(part).text) + length(objectFields(part).refusal);
  }
  return size;
}

class ByteQueue {
  private parts: Uint8Array[] = [];
  private start = 0;
  bytes = 0;

  push(chunk: Uint8Array) {
    if (!chunk.byteLength) return;
    this.parts.push(chunk.slice());
    this.bytes += chunk.byteLength;
  }

  private find(target: number) {
    let seen = 0;
    for (let index = 0; index < this.parts.length; index++) {
      const part = this.parts[index]!;
      const from = index === 0 ? this.start : 0;
      for (let offset = from; offset < part.length; offset++) if (part[offset] === target) return seen + offset - from;
      seen += part.length - from;
    }
    return -1;
  }

  private take(count: number) {
    const out = new Uint8Array(count);
    let filled = 0;
    while (filled < count) {
      const part = this.parts[0];
      if (!part) break;
      const take = Math.min(part.length - this.start, count - filled);
      out.set(part.subarray(this.start, this.start + take), filled);
      filled += take;
      this.start += take;
      this.bytes -= take;
      if (this.start >= part.length) { this.parts.shift(); this.start = 0; }
    }
    return out;
  }

  takeLine() {
    const newline = this.find(10);
    if (newline < 0) return null;
    const line = this.take(newline);
    this.take(1);
    return line;
  }

  takeRest() { return this.bytes ? this.take(this.bytes) : null; }
}

/** One tracker per response choice. The position in a delta is not a persistent call index. */
export function toolFragmentSlots() {
  type Slot = { key: number; id?: string; index?: number };
  const slots: Slot[] = [], byIndex = new Map<number, Slot>(), byId = new Map<string, Slot>();
  const invalid = () => new Error("Invalid model stream");
  return (frame: unknown[]) => {
    const seen = new Set<Slot>();
    return frame.map(call => {
      if (!isRecord(call)) throw invalid();
      const { index, id } = call;
      if (index !== undefined && (!isInteger(index) || index < 0)
        || id != null && (typeof id !== "string" || id.length > 512)) throw invalid();
      const indexed = index === undefined ? undefined : byIndex.get(index), named = id ? byId.get(id) : undefined;
      if (indexed && named && indexed !== named) throw invalid();
      let slot = indexed ?? named;
      if (!slot && index === undefined && !id) {
        if (frame.length !== 1 || slots.length !== 1) throw invalid();
        slot = slots[0];
      }
      if (!slot) {
        // A new bare index cannot identify an earlier ID-only call (or vice versa).
        // Splitting here could leave a partial first call that looks executable after JSON repair.
        if (!id && byIndex.size < slots.length || index === undefined && byId.size < slots.length) throw invalid();
        slot = { key: slots.length };
        slots.push(slot);
      }
      // Only distinct calls can appear side by side. Never coalesce a duplicate into one execution.
      if (seen.has(slot) || slot.id && id && slot.id !== id
        || slot.index !== undefined && index !== undefined && slot.index !== index) throw invalid();
      seen.add(slot);
      if (index !== undefined) { slot.index = index; byIndex.set(index, slot); }
      if (id) { slot.id = id; byId.set(id, slot); }
      return { key: slot.key, call };
    });
  };
}

/** Reduce a repeated full fragment to the unseen suffix. Ordinary deltas do not start with the text already forwarded. */
export function createModelStreamRewriter(options: StreamBoundOptions = {}) {
  const assembledCharLimit = limit(options.assembledCharLimit, MODEL_STREAM_ASSEMBLED_CHAR_LIMIT);
  const forwardedByteLimit = limit(options.forwardedByteLimit, MODEL_STREAM_FORWARDED_BYTE_LIMIT);
  const assembled = new Map<string, string>();
  const trackers = new Map<number, ReturnType<typeof toolFragmentSlots>>();
  const responseItemSizes = new Map<number, number>();
  let chars = 0, forwarded = 0;
  const countChars = (growth: number) => {
    chars += growth;
    if (chars > assembledCharLimit) throw modelStreamLimitError();
  };
  const countResponseItem = (index: number, size: number) => {
    const previous = responseItemSizes.get(index) ?? 0;
    if (size <= previous) return;
    countChars(size - previous);
    responseItemSizes.set(index, size);
  };
  const take = (key: string, incoming: string) => {
    const previous = assembled.get(key) ?? "";
    const cumulative = previous.length > 0 && incoming.startsWith(previous);
    const next = cumulative ? incoming : previous + incoming;
    const growth = next.length - previous.length;
    countChars(growth);
    assembled.set(key, next);
    return cumulative ? incoming.slice(previous.length) : incoming;
  };
  const rewriteValue = (value: unknown) => {
    const root = objectFields(value);
    if (typeof root.type === "string" && root.type.startsWith("response.")) {
      // Responses deltas are literal. Its completion events repeat each item's full content.
      const index = isInteger(root.output_index) ? root.output_index : 0;
      if (typeof root.delta === "string") countResponseItem(index, (responseItemSizes.get(index) ?? 0) + root.delta.length);
      if (typeof root.arguments === "string") countResponseItem(index, root.arguments.length);
      if (root.item) countResponseItem(index, responseItemChars(root.item));
      const output = objectFields(root.response).output;
      if (isArray(output)) output.forEach((item, index) => countResponseItem(index, responseItemChars(item)));
      return false;
    }
    if (!isArray(root.choices)) return false;
    for (const [choiceIndex, choice] of root.choices.entries()) {
      const delta = objectFields(objectFields(choice).delta);
      if (typeof delta.content === "string") delta.content = take(`content:${choiceIndex}`, delta.content);
      for (const field of ["reasoning_content", "reasoning", "reasoning_text"] as const)
        if (typeof delta[field] === "string") delta[field] = take(`${field}:${choiceIndex}`, delta[field]);
      if (isArray(delta.tool_calls)) {
        const track = trackers.get(choiceIndex) ?? toolFragmentSlots();
        trackers.set(choiceIndex, track);
        for (const { call, key } of track(delta.tool_calls)) {
          const fn = objectFields(call.function), custom = objectFields(call.custom);
          if (typeof fn.arguments === "string") fn.arguments = take(`arguments:${choiceIndex}:${key}`, fn.arguments);
          if (typeof custom.input === "string") custom.input = take(`custom:${choiceIndex}:${key}`, custom.input);
        }
      }
      if (isArray(delta.reasoning_details)) for (const [detailIndex, detail] of delta.reasoning_details.entries()) {
        const row = objectFields(detail), identity = `${row.type}:${isInteger(row.index) ? row.index : detailIndex}`;
        for (const field of ["text", "summary", "data"] as const)
          if (typeof row[field] === "string") row[field] = take(`detail:${choiceIndex}:${identity}:${field}`, row[field]);
      }
    }
    return true;
  };
  return { rewriteLine(line: string) {
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    let rewritten = text;
    if (text.startsWith("data:")) {
      const payload = text.startsWith("data: ") ? text.slice(6) : text.slice(5);
      if (payload && payload !== "[DONE]") {
        let value: unknown;
        try { value = JSON.parse(payload); } catch { /* Multi-line SSE is parsed after framing. */ }
        if (rewriteValue(value)) rewritten = `data: ${JSON.stringify(value)}`;
      }
    }
    const bytes = textEncoder.encode(`${rewritten}\n`);
    if (forwarded + bytes.byteLength > forwardedByteLimit) throw modelStreamLimitError();
    forwarded += bytes.byteLength;
    return bytes;
  } };
}

export function boundEventStream(source: ReadableStream<Uint8Array>, options: StreamBoundOptions = {}): ReadableStream<Uint8Array> {
  const lineByteLimit = limit(options.lineByteLimit, MODEL_STREAM_LINE_BYTE_LIMIT);
  const reader = source.getReader(), queue = new ByteQueue(), rewriter = createModelStreamRewriter(options);
  const emit = (controller: ReadableStreamDefaultController<Uint8Array>, line: Uint8Array) => {
    if (line.byteLength > lineByteLimit) throw modelStreamLimitError();
    let text: string;
    try { text = textDecoder.decode(line); }
    catch { throw new Error("Invalid model stream"); }
    controller.enqueue(rewriter.rewriteLine(text));
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        for (;;) {
          const line = queue.takeLine();
          if (line) { emit(controller, line); return; }
          const next = await reader.read();
          if (next.done) {
            const rest = queue.takeRest();
            if (rest?.byteLength) emit(controller, rest);
            controller.close();
            return;
          }
          if (next.value.byteLength > lineByteLimit || !next.value.includes(10) && queue.bytes + next.value.byteLength > lineByteLimit)
            throw modelStreamLimitError();
          queue.push(next.value);
        }
      } catch (error) {
        await reader.cancel(error).catch(() => {});
        throw error;
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  }, { highWaterMark: 0 });
}

export function boundModelResponse(response: Response, options: StreamBoundOptions = {}) {
  const type = response.headers.get("content-type") ?? "";
  if (!response.ok || !response.body || type.includes("application/json") && !type.includes("event-stream")) return response;
  if (type && !type.includes("event-stream") && !type.includes("text/plain") && !type.includes("octet-stream")) return response;
  return new Response(boundEventStream(response.body, options), { status: response.status, statusText: response.statusText, headers: response.headers });
}
