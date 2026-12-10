import type { JsonValue } from "../../src/contracts/json.mjs";
import { isPlainRecord } from "../../src/runtime/type-boundary.mjs";

export interface EventFrame { fields: string[]; data?: JsonValue; json?: boolean }
export function parseEvents(raw: string): EventFrame[] {
  return raw.replace(/\r\n?/g, "\n").split(/\n\n+/).filter(text => text.trim()).map(text => {
    const fields: string[] = [], data: string[] = [];
    for (const line of text.split("\n")) {
      if (/^data(?:$|:)/.test(line)) data.push(line.replace(/^data:? ?/, ""));
      else if (line) fields.push(line);
    }
    if (!data.length) return { fields };
    const body = data.join("\n");
    try { return { fields, data: JSON.parse(body) as JsonValue, json: true }; }
    catch { return { fields, data: body }; }
  });
}
export function renderEvent(frame: EventFrame) {
  const data = frame.json ? JSON.stringify(frame.data) : String(frame.data);
  return [...frame.fields, ...(frame.data === undefined ? [] : data.split("\n").map(line => "data: " + line))].join("\n") + "\n\n";
}

interface Piece { object: Record<string, unknown>; key: string }
/** A token, path or JSON argument may span multiple HTTP chunks AND model events. */
export function mapEvents(frames: EventFrame[], transform: (v: JsonValue) => JsonValue): EventFrame[] {
  const result = structuredClone(frames), lanes = new Map<string, Piece[]>();
  function lane(group: string, object: Record<string, unknown>, key: string) {
    if (typeof object[key] !== "string") return;
    const id = group + "/" + key, list = lanes.get(id) ?? [];
    list.push({ object, key }); lanes.set(id, list);
  }
  for (const frame of result) {
    if (typeof frame.data === "string" && !frame.json && frame.data !== "[DONE]") lane("text", frame as unknown as Record<string, unknown>, "data");
    if (!isPlainRecord(frame.data)) continue;
    if (typeof frame.data.type === "string" && frame.data.type.endsWith(".delta"))
      lane([frame.data.type, frame.data.output_index, frame.data.content_index, frame.data.item_id].join("/"), frame.data, "delta");
    if (!Array.isArray(frame.data.choices)) continue;
    for (const choice of frame.data.choices) {
      if (!isPlainRecord(choice) || !isPlainRecord(choice.delta)) continue;
      const group = "choice/" + (choice.index ?? 0), delta = choice.delta;
      for (const key of Object.keys(delta)) lane(group, delta, key);
      if (isPlainRecord(delta.function_call)) lane(group + "/function", delta.function_call, "arguments");
      if (Array.isArray(delta.tool_calls)) for (const [index, call] of delta.tool_calls.entries()) if (isPlainRecord(call) && isPlainRecord(call.function)) {
        const tool = group + "/tool/" + (call.index ?? index);
        lane(tool, call.function, "arguments"); lane(tool, call.function, "name");
      }
    }
  }
  for (const parts of lanes.values()) {
    const original = parts.map(p => p.object[p.key]).join(""), mapped = transform(original);
    if (typeof mapped === "string" && mapped !== original) {
      let offset = 0;
      for (const [i, p] of parts.entries()) {
        let end = i === parts.length - 1 ? mapped.length : Math.min(mapped.length, offset + String(p.object[p.key]).length);
        if (end > offset && /[\uD800-\uDBFF]/.test(mapped[end - 1]!) && end < mapped.length) end++;
        p.object[p.key] = mapped.slice(offset, end);
        offset = end;
      }
    }
  }
  return result.map(frame => ({
    fields: frame.fields.map(line => String(transform(line))),
    ...(frame.data === undefined ? {} : { data: transform(frame.data) }), ...(frame.json && { json: true }),
  }));
}
