import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, rm, readFile, symlink, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getProviderConfig } from "../../src/requirements/providers.mjs";
import { startCassetteServer } from "./cassette-server.mjs";
import { readCassette, writeCassette, sampleTarget } from "./cassette.mjs";
import { SamplePrivacy } from "./cassette-privacy.mjs";
import { JourneyReport } from "./report.mjs";
import { dashboardScenario, parseJourneyArgs } from "./scenario.mjs";

test("同一 HTTP 边界透传 JSON 与增量 SSE，磁盘拒绝残留凭据，关闭上游后仅按序回答", { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "neuma-cassette-")), signal = AbortSignal.timeout(16_000);
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = join(root, "first", "data"), next = join(root, "second", "data"), file = join(root, "sample.json");
  const secret = "sk-test-journey-private", opaque = "unit-opaque-private-value";
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const event = (content: string) => "data: " + JSON.stringify({ choices: [{ index: 0, delta: { content } }] }) + "\n\n";
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.headers.authorization !== "Bearer " + secret || req.headers["x-api-key"] !== opaque) return void res.writeHead(403).end();
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "sid=" + opaque });
      res.write(event("sk-test-")); await gate; res.end(event("journey-private") + "data: [DONE]\n\n");
    } else {
      res.writeHead(201, { "content-type": "application/json", "set-cookie": "sid=" + opaque, "x-internal": "private-header" });
      res.end(JSON.stringify({ reply: { value: "Bearer " + secret, nested: { accessToken: opaque } }, source: first, task: body.task, server: req.headers.host }));
    }
  });
  await new Promise<void>(done => upstream.listen(0, "127.0.0.1", done));
  const close = () => new Promise<void>(done => { upstream.close(() => done()); upstream.closeAllConnections(); });
  t.after(() => { release(); return close(); });
  const url = "http://127.0.0.1:" + (upstream.address() as AddressInfo).port + "/v1/chat/completions";
  const config = { ...getProviderConfig({}), chatUrl: url, model: "local-model", apiKey: secret, llmConfigured: true };
  const record = await startCassetteServer({ kind: "record", target: file, config }, first, signal); t.after(record.close);
  const body = (task: string, dir: string, port: number, offset: number) => ({ model: "local-model", task, folder: dir,
    timestamp: 1770000000000 + offset, url: "http://localhost:" + port + "/api", messages: [{ role: "user", content: "确认本次制作" }] });
  const post = (service: typeof record, value: unknown) => service.config.modelFetch!(service.config.chatUrl, { method: "POST", signal,
    headers: { authorization: "Bearer " + secret, "x-api-key": opaque, "content-type": "application/json" }, body: JSON.stringify(value) });
  const liveTask = randomUUID(), replayTask = randomUUID();
  const live = body(liveTask, first, 23101, 0), playback = body(replayTask, next, 43117, 817);
  const json = await post(record, live);
  assert.equal(json.status, 201); assert.equal((await json.json()).reply.value, "Bearer " + secret);
  assert.equal(json.headers.get("x-internal"), "private-header");
  const stream = await post(record, { ...live, stream: true }), reader = stream.body!.getReader();
  const prefix = await reader.read();
  assert.equal(new TextDecoder().decode(prefix.value), event("sk-test-")); // before upstream is allowed to finish
  release(); while (!(await reader.read()).done) { /* drain */ }
  await record.finish(dashboardScenario, new JourneyReport("record")); await close();
  const raw = await readFile(file, "utf8");
  for (const term of [secret, opaque, first, new URL(url).host, "set-cookie", "private-header", liveTask]) assert.ok(!raw.includes(term), term === first ? "local path" : "sensitive bytes");
  const sample = await readCassette(file);
  assert.deepEqual(sample.interactions.map(row => row.response.headers), [{ "content-type": "application/json" }, { "content-type": "text/event-stream" }]);
  const previous = process.env.NEUMA_CASSETTE_TEST_API_KEY;
  let privacy: SamplePrivacy;
  try { process.env.NEUMA_CASSETTE_TEST_API_KEY = opaque; privacy = new SamplePrivacy(next); }
  finally {
    if (previous === undefined) delete process.env.NEUMA_CASSETTE_TEST_API_KEY;
    else process.env.NEUMA_CASSETTE_TEST_API_KEY = previous;
  }
  for (const [i, poison] of [opaque, "Bearer unrelated-unit-value", "/Users/someone/private", "api_key=private-value"].entries()) {
    const poisoned = structuredClone(sample); poisoned.scenario.userTurns[0] = poison;
    const dest = join(root, "unsafe-" + i + ".json");
    await assert.rejects(writeCassette(dest, poisoned, privacy), /安全校验/); await assert.rejects(access(dest), { code: "ENOENT" });
  }
  const fragmented = structuredClone(sample), events = fragmented.interactions[1]!.response.body;
  assert.ok(events.kind === "sse");
  events.events = ["unit-opaque-", "private-value"].map(content => ({ fields: [], json: true, data: { choices: [{ delta: { content } }] } }));
  const unsafeStream = join(root, "unsafe-stream.json");
  await assert.rejects(writeCassette(unsafeStream, fragmented, privacy), /安全校验/);
  await assert.rejects(access(unsafeStream), { code: "ENOENT" });
  const replay = () => startCassetteServer({ kind: "replay", sample }, next, signal);
  const player = await replay(); t.after(player.close);
  const recovered = await (await post(player, playback)).json();
  assert.equal(recovered.task, replayTask); assert.equal(recovered.source, next);
  const sse = await (await post(player, { ...playback, stream: true })).text();
  assert.ok(sse.includes("[DONE]") && !sse.includes(secret));
  const report = new JourneyReport("replay");
  await player.finish(dashboardScenario, report);
  assert.deepEqual(report.observed.cassette, { mode: "replay", total: 2, consumed: 2, upstreamRequests: 0 });
  await post(player, playback);
  await assert.rejects(player.finish(dashboardScenario, report), /第 3 条.*期望 样本已结束.*实际 POST/);
  const missing = await replay(); t.after(missing.close);
  await post(missing, playback);
  await assert.rejects(missing.finish(dashboardScenario, report), /第 2 条.*期望 POST.*缺少请求/);
  const wrong = await replay(); t.after(wrong.close);
  await post(wrong, { ...playback, messages: [{ role: "user", content: "改变了提示词" }] });
  await assert.rejects(wrong.finish(dashboardScenario, report), /第 1 条.*期望 POST.*实际 POST/);
});

test("录制目标拒绝已有文件、仓库和业务目录链接，命令互斥", async t => {
  const root = await mkdtemp(join(tmpdir(), "neuma-cassette-path-")); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, ".neuma")); await symlink(join(root, ".neuma"), join(root, "linked"), "dir");
  for (const path of [join(root, "linked", "sample.json"), join(root, ".env"), join(process.cwd(), "sample.json")])
    await assert.rejects(sampleTarget(path));
  for (const args of [["--record-sample", "a.json"], ["--live", "--record-sample", "a.json"], ["--replay", "a.json", "--live"],
    ["--replay", "a.json", "--scenario", "b.json"]]) assert.throws(() => parseJourneyArgs(args));
});
