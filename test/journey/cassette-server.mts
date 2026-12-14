import { createServer, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { ProviderConfig } from "../../src/requirements/requirement-provider-port.mjs";
import { vertexRequestAuthorization } from "../../src/runtime/vertex.mjs";
import { modelBaseUrl } from "../../src/runtime/model-failure.mjs";
import { getProviderConfig, JEV_DECISION_URL } from "../../src/requirements/providers.mjs";
import { cleanValue, RequestBindings, SamplePrivacy } from "./cassette-privacy.mjs";
import { mapEvents, parseEvents, renderEvent } from "./cassette-events.mjs";
import { LIMIT, matchRequest, playbackConfig, recipe, statement, writeCassette, type Cassette, type Interaction, type Match, type Route } from "./cassette.mjs";
import type { JourneyScenario } from "./scenario.mjs";
import { JourneyFault, type JourneyReport } from "./report.mjs";

export type CassetteMode = { kind: "record"; target: string; config: ProviderConfig } | { kind: "replay"; sample: Cassette };
function summary(match?: Match) {
  return match ? [match.method, match.path, match.stage, match.roles.slice(-65), match.sha256.slice(0, 16)].join(" ") : "样本已结束";
}
function drift(index: number, expected: Match | undefined, actual: string) {
  return new JourneyFault("replay", "第 " + (index + 1) + " 条模型交互发生漂移。期望 " + summary(expected) + "，实际 " + actual + "。");
}
async function send(res: ServerResponse, chunk: Uint8Array | string, signal: AbortSignal) {
  if (!res.write(chunk)) await once(res, "drain", { signal });
}
export async function startCassetteServer(mode: CassetteMode, dataDir: string, signal: AbortSignal) {
  const source = mode.kind === "record" ? mode.config : { ...getProviderConfig({}), ...playbackConfig(mode.sample.metadata.model) };
  if (!source.llmConfigured) throw new JourneyFault("recording", "当前进程没有提供模型上游配置。");
  const url = new URL(source.chatUrl), base = modelBaseUrl(source.chatUrl);
  const endpoints = new Map<Route, string>([["/v1/chat/completions", source.chatUrl], ["/v1/responses", base + "/responses"]]);
  if (source.jevConfigured) endpoints.set("/v1/systemone", JEV_DECISION_URL);
  const privacy = new SamplePrivacy(dataDir, url), bindings = new RequestBindings(privacy);
  if (mode.kind === "record") {
    for (const secret of [source.apiKey, source.jevApiKey, source.openaiApiKey]) privacy.protect(secret);
  }
  const stopped = new AbortController(), authorization = randomUUID(), interactions: Interaction[] = [];
  const requests: { name: string }[] = [], errors: string[] = [];
  let origin = "", position = 0, forwarded = 0, failure: JourneyFault | undefined, bytes = 0;
  function fail(error: JourneyFault) {
    if (!failure) { failure = error; errors.push(error.message); stopped.abort(error); }
    return failure;
  }
  const server = createServer(async (req, res) => {
    if (req.headers["x-neuma-journey"] !== authorization || req.headers.host !== new URL(origin).host) { res.writeHead(403).end(); return; }
    const path = req.url as Route, endpoint = endpoints.get(path);
    if (req.method !== "POST" || !endpoint) {
      if (mode.kind === "replay") fail(drift(position, mode.sample.interactions[position]?.request, "未登记的接口或方法"));
      res.writeHead(404).end(); return;
    }
    const disconnected = new AbortController();
    res.once("close", () => { if (!res.writableEnded) disconnected.abort(); });
    const active = AbortSignal.any([signal, stopped.signal, disconnected.signal]);
    try {
      active.throwIfAborted();
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > LIMIT) throw new Error("请求过大");
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString("utf8"), body: unknown = JSON.parse(raw);
      const headers = new Headers();
      for (const [name, val] of Object.entries(req.headers)) if (typeof val === "string" &&
        !["host", "connection", "transfer-encoding", "content-length", "accept-encoding", "x-neuma-journey"].includes(name)) headers.set(name, val);
      privacy.protectHeaders(headers);
      const request = matchRequest(path, body, bindings), index = position;
      if (mode.kind === "replay") {
        const row = mode.sample.interactions[index];
        if (!row || row.request.sha256 !== request.sha256 || row.request.path !== path || row.request.stage !== request.stage || row.request.roles !== request.roles)
          throw fail(drift(index, row?.request, summary(request)));
        position++; requests.push({ name: request.stage });
        const { response } = row;
        const restore = (v: Parameters<RequestBindings["restore"]>[0]) => bindings.restore(v, path === "/v1/systemone" ? source.jevModel : source.model, new URL(origin).host);
        res.writeHead(response.status, response.headers);
        if (response.body.kind === "json") res.end(JSON.stringify(restore(response.body.value)));
        else {
          for (const frame of mapEvents(response.body.events, restore)) await send(res, renderEvent(frame), active);
          res.end();
        }
        return;
      }
      position++; requests.push({ name: request.stage });
      headers.set("accept-encoding", "identity");
      let init: RequestInit = { method: "POST", headers, body: raw, redirect: "manual", signal: active };
      const authorize = path === "/v1/chat/completions" && vertexRequestAuthorization(source);
      if (authorize) init = await authorize(endpoint, init);
      privacy.protectHeaders(new Headers(init.headers));
      forwarded++;
      const upstream = await fetch(endpoint, init);
      privacy.protectHeaders(upstream.headers);
      const mime = upstream.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      const type = mime === "text/event-stream" ? mime : mime && /^application\/(?:[\w.+-]+\+)?json$/.test(mime) ? "application/json" : null;
      if (!type || !upstream.body) { await upstream.body?.cancel(); throw new Error("上游正文格式无效"); }
      const safeHeaders = { "content-type": type }, received: Uint8Array[] = [];
      // Fetch decodes the body. Keep end-to-end response semantics on the live leg,
      // while persisting only the independently constructed whitelist above.
      const liveHeaders = new Headers(upstream.headers);
      for (const name of ["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "trailer", "upgrade"]) liveHeaders.delete(name);
      res.writeHead(upstream.status, upstream.statusText, { ...Object.fromEntries(liveHeaders), "set-cookie": liveHeaders.getSetCookie() });
      res.flushHeaders();
      for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
        bytes += chunk.byteLength;
        if (bytes > LIMIT) throw new Error("交互过大");
        received.push(chunk); await send(res, chunk, active);
      }
      const content = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(received));
      const sanitize = (v: unknown) => bindings.normalize(v, false);
      const responseBody = type === "text/event-stream" ? { kind: "sse" as const, events: mapEvents(parseEvents(content), sanitize) }
        : { kind: "json" as const, value: sanitize(JSON.parse(content)) };
      interactions[index] = { request, response: { status: upstream.status, headers: safeHeaders, body: responseBody } };
      res.end();
    } catch {
      if (!signal.aborted && !failure) fail(new JourneyFault(mode.kind === "record" ? "recording" : "replay", "第 " + Math.max(1, position) + " 条交互的 HTTP 正文、传输或样本绑定未完成。"));
      if (!res.headersSent) res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "模型交互已停止" } }));
    }
  });
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const config: ProviderConfig = { ...source, modelFetch: async (input, init) => {
    const href = input instanceof Request ? input.url : String(input);
    const path = [...endpoints].find(([, target]) => target === href)?.[0];
    if (!path) throw fail(mode.kind === "replay" ? drift(position, mode.sample.interactions[position]?.request, "未登记的模型接口")
      : new JourneyFault("recording", "隔离实例请求了上游以外的模型接口。"));
    const request = new Request(input, init), headers = new Headers(request.headers);
    headers.set("x-neuma-journey", authorization);
    return fetch(origin + path, { method: request.method, headers, body: await request.arrayBuffer(), signal: request.signal, redirect: "error" });
  } };
  return { config, url: origin, requests, errors, signal: stopped.signal,
    denyNetwork() { throw fail(new JourneyFault("replay", "本次回放请求了样本之外的外部资料，已在联网前拦截。")); },
    async finish(scenario: JourneyScenario, report: JourneyReport) {
      report.observed.cassette = { mode: mode.kind, consumed: position,
        total: mode.kind === "record" ? interactions.length : mode.sample.interactions.length, upstreamRequests: forwarded };
      if (failure) throw failure;
      if (mode.kind === "replay") {
        const expected = mode.sample.scenario.expected;
        if ((!report.diagnostic || report.diagnostic.node === expected.node) && position < mode.sample.interactions.length)
          throw drift(position, mode.sample.interactions[position]?.request, "旅程已结束，缺少请求");
        if (!report.diagnostic && !expected.ok) throw new JourneyFault("replay", "样本预期在" + expected.node + "停止，本次旅程却已通过。");
      } else {
        if (!position || Object.keys(interactions).length !== position) throw new JourneyFault("recording", "没有收全可回放的模型交互，未保存样本。");
        const portable = cleanValue({ ...scenario, mode: "mock" }, privacy) as unknown as JourneyScenario;
        try {
          await writeCassette(mode.target, { schemaVersion: 1, metadata: { name: portable.name, redaction: statement,
            recordedOn: new Date().toISOString().slice(0, 10), model: recipe(source) }, scenario: { ...portable,
            expected: report.diagnostic ? { ok: false, node: report.diagnostic.node } : { ok: true } }, interactions }, privacy);
        } catch (error) { throw new JourneyFault("recording", error instanceof Error ? error.message : "未能安全保存样本。"); }
      }
    },
    async close() { stopped.abort(); server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); },
  };
}
