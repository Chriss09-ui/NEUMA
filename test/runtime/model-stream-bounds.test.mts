import test from "node:test";
import assert from "node:assert/strict";
import { hostSessionEvent } from "../../src/runtime/execution-runtime.mjs";
import { classifyModelFailure } from "../../src/runtime/execution-runtime.mjs";
import { boundEventStream, boundModelResponse, createModelStreamRewriter, MODEL_STREAM_LIMIT_CODE } from "../../src/runtime/model-stream-bounds.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function chunk(text: string) { return encoder.encode(text); }

function choice(delta: Record<string, unknown>) {
  return { choices: [{ index: 0, delta }] };
}

async function readStream(chunks: Uint8Array[], options?: { assembledCharLimit?: number; lineByteLimit?: number; forwardedByteLimit?: number }) {
  const stream = boundEventStream(new ReadableStream({
    start(controller) { for (const item of chunks) controller.enqueue(item); controller.close(); },
  }), options);
  const reader = stream.getReader(), parts: Uint8Array[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    parts.push(next.value);
  }
  return decoder.decode(Buffer.concat(parts));
}

function payloads(body: string) {
  return body.split("\n").filter(line => line.startsWith("data: ") && line !== "data: [DONE]").map(line => JSON.parse(line.slice(6)) as { choices: { delta: Record<string, unknown> }[] });
}

test("累计全文只转发新增后缀，普通增量保持原样", async () => {
  let full = "";
  const cumulative = ["{", "\"题目\":", "论文"].map(piece => {
    full += piece;
    return `data: ${JSON.stringify(choice({ tool_calls: [{ index: 0, function: { arguments: full } }] }))}\n`;
  });
  const rewritten = payloads(await readStream(cumulative.map(chunk)));
  const forwarded = rewritten.map(item => (item.choices[0]!.delta.tool_calls as { function: { arguments: string } }[])[0]!.function.arguments);
  assert.deepEqual(forwarded, ["{", "\"题目\":", "论文"]);
  assert.equal(forwarded.join(""), full);

  const deltas = ["{", "\"题目\":", "论文"].map(piece => `data: ${JSON.stringify(choice({ tool_calls: [{ index: 0, function: { arguments: piece } }] }))}\n`);
  const passed = payloads(await readStream([chunk(deltas.join(""))]));
  assert.deepEqual(passed.map(item => (item.choices[0]!.delta.tool_calls as { function: { arguments: string } }[])[0]!.function.arguments), ["{", "\"题目\":", "论文"]);
});

test("Responses 保留相同的连续增量，完成快照按每个输出项只计一次", async () => {
  const line = (data: object) => "data: " + JSON.stringify(data) + "\n";
  const delta = line({ type: "response.output_text.delta", output_index: 0, delta: "哈" });
  const message = { type: "message", content: [{ type: "output_text", text: "哈哈" }] };
  const complete = delta + delta + line({ type: "response.output_item.done", output_index: 0, item: message })
    + line({ type: "response.completed", response: { output: [message] } });
  assert.equal(await readStream([chunk(complete)], { assembledCharLimit: 2 }), complete);
  const tool = line({ type: "response.output_item.done", output_index: 1, item: { type: "function_call", arguments: "{}" } });
  await assert.rejects(readStream([chunk(delta + delta + tool)], { assembledCharLimit: 3 }), /NEUMA_MODEL_STREAM_LIMIT/);
});

test("思考字段的累计全文同样只保留新增部分，且跨字节片不被拆开", async () => {
  let full = "";
  const pieces = ["先看", "摘要", "再写结论"];
  const lines = pieces.map(piece => {
    full += piece;
    return `data: ${JSON.stringify(choice({ reasoning_content: full }))}\n`;
  }).join("") + "data: [DONE]\n";
  const bytes = chunk(lines);
  const start = Buffer.from(bytes).indexOf("先");
  assert.ok(start >= 0);
  const split = [bytes.subarray(0, start + 1), bytes.subarray(start + 1, start + 2), bytes.subarray(start + 2)];
  const body = await readStream(split);
  const forwarded = payloads(body).map(item => item.choices[0]!.delta.reasoning_content);
  assert.deepEqual(forwarded, pieces);
  assert.ok(body.endsWith("data: [DONE]\n"));
});

test("工具参数含无效 UTF-8 时按协议错误拒绝，不能替换字节后继续转发", async () => {
  const call = { id: "one", index: 0, function: { name: "edit", arguments: JSON.stringify({ path: "文档" }) } };
  const line = Buffer.from("data: " + JSON.stringify(choice({ tool_calls: [call] })) + "\n\n");
  const start = line.indexOf("文");
  assert.ok(start >= 0);
  line[start] = 0xff;
  await assert.rejects(readStream([line]), (error: Error) => classifyModelFailure(error.message).reason === "api_protocol");
});

test("单轮累计正文超过上限时停止，不再继续转发", async () => {
  const huge = "甲".repeat(50);
  const lines = [huge, huge + "乙".repeat(20)].map(text => `data: ${JSON.stringify(choice({ content: text }))}\n`);
  await assert.rejects(readStream(lines.map(chunk), { assembledCharLimit: 60 }), (error: Error) => error.message.includes(MODEL_STREAM_LIMIT_CODE));
  assert.equal(classifyModelFailure(`${MODEL_STREAM_LIMIT_CODE}: 停止`).reason, "api_output_limit");
  assert.match(classifyModelFailure(`${MODEL_STREAM_LIMIT_CODE}: 停止`).message, /已保存进度保留/);
});

test("非事件流响应不改写", async () => {
  const response = boundModelResponse(new Response("{\"ok\":true}", { status: 200, headers: { "content-type": "application/json" } }));
  assert.equal(await response.text(), "{\"ok\":true}");
  const rewriter = createModelStreamRewriter();
  assert.equal(decoder.decode(rewriter.rewriteLine("data: not-json")), "data: not-json\n");
});

test("流式更新不复制整段回复，结束事件仍复制正文", () => {
  const message = { role: "assistant" as const, content: [{ type: "text" as const, text: "甲".repeat(1000) }] };
  const event = { type: "message_update" as const, message, assistantMessageEvent: { type: "text_delta", delta: "甲", partial: message } };
  const update = hostSessionEvent(event);
  assert.equal(update.type, "message_update");
  assert.equal("message" in update, false);
  assert.deepEqual(update.assistantMessageEvent, { type: "text_delta", delta: "甲" });
  const end = hostSessionEvent({ type: "message_end", message });
  assert.deepEqual(end.message, message);
  if (end.message && Array.isArray(end.message.content) && end.message.content[0] && "text" in end.message.content[0]) end.message.content[0].text = "changed";
  assert.equal(message.content[0]!.text, "甲".repeat(1000));
});

test("无 index 的不同工具即使参数相同也分别转发，累计参数仅转发新增片段", async () => {
  const parts = [["a", '{"n":'], ["b", '{"n":'], ["a", '{"n":1}'], ["b", '{"n":2}']];
  const output = await readStream(parts.map(([id, args]) => chunk("data: " + JSON.stringify(choice({
    tool_calls: [{ id, function: { arguments: args } }],
  })) + "\n\n")));
  assert.deepEqual(payloads(output).map(line => (line.choices[0]!.delta.tool_calls as { function: { arguments: string } }[])[0]!.function.arguments),
    ['{"n":', '{"n":', "1}", "2}"]);
});
