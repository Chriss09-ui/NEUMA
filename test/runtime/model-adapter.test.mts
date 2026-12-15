import test from "node:test";
import assert from "node:assert/strict";
import type { UnknownRecord } from "../../src/contracts/json.mjs";
import type { ModelConfig } from "../../src/contracts/model.mjs";
import type { ContextEvent } from "../../src/runtime/execution-port.mjs";
import { requestModel, resolveThinkingLevel } from "../../src/runtime/model-adapter.mjs";
import { OPENAI_TERRA, resolvedModelProfile } from "../../src/runtime/model-profile.mjs";
import { boundModelResponse } from "../../src/runtime/model-stream-bounds.mjs";
import { isRecord, objectFields } from "../../src/runtime/type-boundary.mjs";
import { VERTEX_HYDROGEN_MODEL, vertexChatUrl } from "../../src/runtime/vertex.mjs";

const alias = { model: "gateway", chatUrl: "https://fixture.example.test/v1/chat/completions" };
const user = { role: "user", content: "开始" };
const event = (delta: unknown, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const completed = (output: unknown[] = []) => ({ type: "response.completed", response: { status: "completed", output } });
function records(value: unknown): UnknownRecord[] {
  assert.ok(Array.isArray(value) && value.every(isRecord));
  return value;
}

async function send(events: unknown[], config: ModelConfig = alias, messages: ContextEvent["messages"] = [user]) {
  const deltas: [string, string][] = [], raw: unknown[] = [];
  let request: UnknownRecord = {}, headers = new Headers(), calls = 0, url = "";
  const message = await requestModel({
    config, profile: resolvedModelProfile(config), messages, systemPrompt: "安全提示", tools: [],
    maxOutputTokens: 8192, reasoningMode: "auto", signal: new AbortController().signal,
    onDelta: (key, value) => deltas.push([key, value]), onChunk: value => raw.push(value),
    fetch: async (input, init) => {
      url = String(input); headers = new Headers(init!.headers);
      request = objectFields(JSON.parse(String(init!.body))); calls++;
      const body = events.map(value => ": ping\r\n\r\ndata: " + JSON.stringify(value) + "\r\n\r\n").join("");
      return boundModelResponse(new Response(body + "data: [DONE]\r\n\r\n", { headers: { "content-type": "text/event-stream" } }));
    },
  });
  assert.equal(calls, 1);
  return { message, request, headers, url, deltas, raw };
}

test("兼容模式按索引合并工具参数，累计内容只记一次，结束后继续读取用量", async () => {
  const call = (index: number, args: string) => ({ index, id: "t" + index, function: { name: "read", arguments: args } });
  const config = { ...alias, modelAuthType: "none", apiKey: "ignored" };
  const result = await send([event({ content: "好", tool_calls: [call(0, '{"a":'), call(1, '{"b":')] }),
    event({ content: "好的", tool_calls: [call(1, '"ok"}'), call(0, '{"a":[1,2]')] }, "tool_calls"),
    { choices: [], usage: { completion_tokens: 8, completion_tokens_details: { reasoning_tokens: 5 },
      prompt_tokens: 23, prompt_tokens_details: { cached_tokens: 9, cache_write_tokens: 4 } } }], config);
  assert.equal(result.url, alias.chatUrl); assert.equal(result.headers.has("authorization"), false);
  assert.deepEqual(result.message.content, [{ type: "text", text: "好的" },
    { type: "toolCall", id: "t0", name: "read", arguments: { a: [1, 2] } },
    { type: "toolCall", id: "t1", name: "read", arguments: { b: "ok" } }]);
  assert.deepEqual(result.message.usage, { input: 10, output: 8, reasoning: 5, totalTokens: 31, cacheRead: 9, cacheWrite: 4 });
  assert.equal(result.raw.length, 3);
});

test("省略 index 时按调用 ID 组合交错参数，无法判断归属的分片拒绝执行", async () => {
  const frame = (id: string | undefined, args: string) => event({ tool_calls: [{ id, function: { name: "read", arguments: args } }] });
  const frames = [frame("first", '{"a":'), frame("second", '{"a":'), frame("second", "2}"), frame("first", "1}")];
  const { message } = await send([...frames, event({}, "tool_calls")]);
  assert.deepEqual(message.content, [
    { type: "toolCall", id: "first", name: "read", arguments: { a: 1 } },
    { type: "toolCall", id: "second", name: "read", arguments: { a: 2 } },
  ]);
  await assert.rejects(send([...frames.slice(0, 2), frame(undefined, "2}"), event({}, "tool_calls")]), /Invalid model stream/);
});

test("工具帧通过已知 ID 和索引交替续传，冲突或同帧重用编号时拒绝整轮", async () => {
  const part = (args: string, id?: string, index?: number) => ({ id, index, function: { name: "read", arguments: args } });
  const first = part('{"x":', "one"), second = part('{"x":', "two", 8);
  const begin = event({ tool_calls: [first, second] });
  const { message } = await send([begin, event({ tool_calls: [part('{"x":1', "one", 3), part("2}", "two")] }),
    event({ tool_calls: [part("}", undefined, 3)] }, "tool_calls")]);
  assert.deepEqual(message.content?.map(call => call.type === "toolCall" && call.arguments), [{ x: 1 }, { x: 2 }]);
  const complete = event({ tool_calls: [part("{}", "one"), part("{}", "two", 8)] });
  for (const calls of [[part("", "one", 8)], [part("", "two", 9)], [part("", "three", 8)], [part("", undefined, 9)],
    [part("", "one"), part("", "one")], [part("", "two"), part("", undefined, 8)]]) {
    await assert.rejects(send([complete, event({ tool_calls: calls }, "tool_calls")]), /Invalid model stream/);
  }
  await assert.rejects(send([event({ tool_calls: [part("{}", undefined, 3)] }),
    event({ tool_calls: [part("", "one")] }, "tool_calls")]), /Invalid model stream/);
});

test("工具参数只修补转义和缺失尾括号，不丢弃错误字段或补全截断的字符串", async () => {
  const call = (args: unknown) => event({ tool_calls: [{ index: 0, id: "t", function: { name: "probe", arguments: args } }] });
  const end = event({}, "tool_calls");
  for (const raw of [{ invalid: true }, "not-json", "{invalid}", '{"unknown":', '{"x":1,"extra":', '{"path":"partial', '{"item":2}other'])
    await assert.rejects(send([call(raw), end]), /Invalid model stream/);
  const { message } = await send([call('{"items":[{"value":"a\\q\nb"}'), end]);
  assert.deepEqual(message.content, [{ type: "toolCall", id: "t", name: "probe", arguments: { items: [{ value: "a\\q\nb" }] } }]);
  const limit = event({}, "length");
  assert.equal((await send([call('{"path":"partial'), limit])).message.stopReason, "length");
  await assert.rejects(send([call("{}"), limit, end]), /Invalid model stream/);
});

test("Responses 拒绝非字符串工具参数及相互矛盾的结束事件", async () => {
  const call = { type: "function_call", id: "fc_1", call_id: "c1", name: "probe" };
  const start = { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } };
  const done = { ...start, type: "response.output_item.done", item: { ...call, arguments: "{}" } };
  const bad = { invalid: true };
  for (const frames of [
    [{ ...done, item: { ...call, arguments: bad } }],
    [start, { type: "response.function_call_arguments.delta", output_index: 0, delta: bad }, done],
    [start, { type: "response.function_call_arguments.done", output_index: 0, arguments: bad }, done],
    [done, { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } }],
  ]) await assert.rejects(send([...frames, completed()], OPENAI_TERRA), /Invalid model stream/);
});

test("Responses 同轮按 call_id 唯一绑定工具回执，拒绝重复或含分隔符的编号", async () => {
  const call = (call_id: string, id: string) => ({ type: "function_call", name: "probe", arguments: "{}", call_id, id });
  const first = call("c1", "fc_1");
  const pair = (second: typeof first) => send([
    { type: "response.output_item.added", output_index: 0, item: { ...first, arguments: "" } },
    { type: "response.output_item.done", output_index: 0, item: first },
    { type: "response.output_item.done", output_index: 1, item: second },
    completed([first, second]),
  ], OPENAI_TERRA);
  const { message } = await pair(call("c2", "fc_2"));
  assert.deepEqual(message.content?.map(part => part.type === "toolCall" && part.id), ["c1|fc_1", "c2|fc_2"]);
  for (const second of [call("c1", "fc_2"), call("c1|other", "fc_2"), call("c2", "fc_2|other")])
    await assert.rejects(pair(second), /Invalid model stream/);
});

test("未收到完整结束事件时不交付工具调用，响应过滤和达到上限分别处理", async () => {
  await assert.rejects(send([event({ content: "{}" })]), /without finish_reason/);
  const call = { id: "fc_1", type: "function_call", name: "read", call_id: "c1", arguments: "{}" };
  const open = { type: "response.output_item.added", output_index: 0, item: call };
  await assert.rejects(send([open, completed()], OPENAI_TERRA), /ended before/);
  await assert.rejects(send([{ ...open, type: "response.output_item.done" }], OPENAI_TERRA), /ended before/);
  const incomplete = (reason: string) => ({ type: "response.incomplete",
    response: { status: "incomplete", incomplete_details: { reason }, usage: { output_tokens: 25 } } });
  await assert.rejects(send([incomplete("content_filter")], OPENAI_TERRA), /content_filter/);
  const result = await send([incomplete("max_output_tokens")], OPENAI_TERRA);
  assert.equal(result.message.stopReason, "length");
  assert.equal(result.message.usage?.output, 25);
  assert.equal(result.message.usage?.reasoning, undefined);
});

test("Responses 回放补齐终态推理密文，保留重复增量，按 call_id 回填工具回执", async () => {
  const item = (output_index: number, value: unknown) => ({ type: "response.output_item.done", output_index, item: value });
  const thought = { id: "rs_1", type: "reasoning", summary: [] };
  const call = { id: "fc_1", type: "function_call", name: "read", call_id: "c1", arguments: "{}" };
  const start = { type: "response.output_item.added", output_index: 1, item: { type: "message", id: "msg_1" } };
  const delta = { type: "response.output_text.delta", output_index: 1, delta: "哈" };
  const text = item(1, { ...start.item, phase: "commentary", content: [{ type: "output_text", text: "哈哈" }] });
  const encrypted = { ...thought, encrypted_content: "fixture-opaque" };
  const first = await send([item(0, thought), start, delta, delta, text, item(2, call), completed([encrypted, text.item, call])], OPENAI_TERRA);
  assert.equal(first.url, OPENAI_TERRA.responsesUrl);
  assert.equal(first.request.store, false); assert.deepEqual(first.request.include, ["reasoning.encrypted_content"]);
  assert.deepEqual(first.deltas, [["text_delta", "哈"], ["text_delta", "哈"]]);
  assert.equal(first.message.stopReason, "toolUse");
  const messages = [user, structuredClone(first.message), { role: "toolResult", toolCallId: "c1|fc_1", content: "ok" }];
  const next = await send([completed()], OPENAI_TERRA, messages);
  const input = records(next.request.input);
  assert.deepEqual(input.find(value => value.type === "reasoning"), encrypted);
  assert.equal(input.find(value => value.type === "message")?.phase, "commentary");
  assert.deepEqual(input.find(value => value.type === "function_call"), call);
  assert.deepEqual(input.at(-1), { type: "function_call_output", call_id: "c1", output: "ok" });
  const other = await send([event({ content: "OK" }, "stop")], alias, messages);
  assert.doesNotMatch(JSON.stringify(other.request), /fixture-opaque|c1\|fc_1/);
  const replay = records(other.request.messages);
  const id = records(replay.find(item => item.role === "assistant")?.tool_calls)[0]?.id;
  assert.equal(id, "c1_fc_1");
  assert.equal(replay.at(-1)?.tool_call_id, id);
});

test("恢复时只发送本轮系统提示及工具声明，将压缩摘要与当前用户输入区分", async () => {
  const stale = { role: "system", content: "old-instruction", sections: { preamble: "old-prompt", cwd: "old-working-directory" },
    toolsAdded: [{ name: "old-tool" }] };
  const failed = { role: "assistant", stopReason: "aborted", content: "old-aborted" };
  const { request } = await send([event({ content: "OK" }, "stop")], alias, [stale,
    { role: "compactionSummary", summary: "已完成一组" }, failed, user]);
  assert.doesNotMatch(JSON.stringify(request), /old-/);
  const messages = records(request.messages);
  assert.deepEqual(messages[0], { role: "system", content: "安全提示" });
  assert.match(String(records(messages[1]?.content)[0]?.text), /<summary>\n已完成一组\n<\/summary>/);
  assert.deepEqual(messages.at(-1), user);
});

test("Vertex 后到的签名回到原调用，不跨项目重放。孤立调用只补错误回执", async () => {
  const config = { chatUrl: vertexChatUrl("office-demo-123"), model: VERTEX_HYDROGEN_MODEL, modelAuthType: "vertex-adc" };
  const call = { index: 0, id: "taskA", function: { name: "read", arguments: "{}" } };
  const extra_content = { google: { thought_signature: "fixture-opaque" } };
  const first = await send([event({ tool_calls: [call] }), event({ tool_calls: [{ index: 0, extra_content }] }, "tool_calls")], config);
  const messages = [user, first.message, user], response = [event({ content: "OK" }, "stop")];
  const next = await send(response, config, messages);
  const recordsIn = records(next.request.messages);
  assert.deepEqual(records(recordsIn.find(value => value.role === "assistant")?.tool_calls)[0]?.extra_content, extra_content);
  assert.equal(recordsIn.find(value => value.role === "tool")?.content, "No result provided");
  assert.equal(messages.length, 3);
  const switched = await send(response, { ...config, chatUrl: vertexChatUrl("office-demo-456") }, messages);
  assert.doesNotMatch(JSON.stringify(switched.request), /fixture-opaque/);
});

test("思考档位尊重不支持关闭的声明，长输入下仅收窄实际请求额度", async () => {
  const glm = { chatUrl: "https://api.z.ai/api/coding/paas/v4/chat/completions", model: "glm-5.3" };
  assert.equal(resolveThinkingLevel(resolvedModelProfile(glm), "off"), "low");
  assert.equal(resolveThinkingLevel(resolvedModelProfile(glm), "auto"), "high");
  const request = (count: number) => send([event({ content: "OK" }, "stop")], alias, [{ role: "user", content: "x".repeat(count) }]);
  assert.equal((await request(72000)).request.max_tokens, 8192);
  assert.equal((await request(96000)).request.max_tokens, 32768 - 4096 - 24000 - 1);
  assert.equal(resolvedModelProfile(alias).maxOutputTokens, 16384);
});

test("按目录尺寸缩小发送副本，工具图片放在完整回执组之后，保留原始历史", async () => {
  const { default: sharp } = await import("sharp");
  const original = await sharp({ create: { width: 2400, height: 120, channels: 3, background: "white" } }).png().toBuffer();
  const image = { type: "image" as const, mimeType: "image/png", data: original.toString("base64") };
  const first = { role: "user", content: [image] };
  const calls = ["a", "b"].map(id => ({ type: "toolCall" as const, name: "read", id, arguments: {} }));
  const { request } = await send([event({ content: "OK" }, "stop")],
    { model: "mimo-v2.6-pro", chatUrl: "https://api.xiaomimimo.com/v1/chat/completions" },
    [first, { role: "assistant", content: calls }, { role: "toolResult", toolCallId: "a", content: [image] },
      { role: "toolResult", toolCallId: "b", content: "b" }]);
  const messages = records(request.messages);
  assert.deepEqual(messages.slice(-3).map(m => m.role), ["tool", "tool", "user"]);
  const url = (input: unknown) => String(objectFields(records(input).find(part => part.type === "image_url")?.image_url).url);
  const direct = url(messages[1]?.content);
  assert.equal(url(messages.at(-1)?.content), direct);
  assert.match(direct, /^data:image\/jpeg;base64,/);
  assert.equal((await sharp(Buffer.from(direct.split(",")[1]!, "base64")).metadata()).width, 2000);
  assert.equal(image.data, original.toString("base64"));
});
