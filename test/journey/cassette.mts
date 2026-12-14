import { constants } from "node:fs";
import { link, lstat, mkdir, open, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, extname, join } from "node:path";
import type { JsonValue } from "../../src/contracts/json.mjs";
import type { ProviderConfig } from "../../src/requirements/requirement-provider-port.mjs";
import { checkedModelProfile, OPENAI_TERRA, resolvedModelProfile } from "../../src/runtime/model-profile.mjs";
import { vertexChatUrl, VERTEX_HYDROGEN_MODEL } from "../../src/runtime/vertex.mjs";
import { isPlainRecord, objectFields } from "../../src/runtime/type-boundary.mjs";
import { artifactParent, parseScenario, safePath, type JourneyScenario } from "./scenario.mjs";
import { mapEvents, type EventFrame } from "./cassette-events.mjs";
import { RequestBindings, SamplePrivacy, sha } from "./cassette-privacy.mjs";

export const LIMIT = 32 * 1024 * 1024;
export const statement = "仅保存请求匹配摘要、白名单响应头和脱敏正文。";
const routes = ["/v1/chat/completions", "/v1/responses", "/v1/systemone"] as const;
export type Route = typeof routes[number];
export interface Match { method: "POST"; path: Route; stage: string; roles: string; sha256: string }
export interface Reply { status: number; headers: { "content-type": string }; body: { kind: "json"; value: JsonValue } | { kind: "sse"; events: EventFrame[] } }
export interface Interaction { request: Match; response: Reply }
type Profile = Omit<ReturnType<typeof checkedModelProfile>, "target">;
interface ModelRecipe { family: "compatible" | "mimo" | "responses" | "vertex" | "hydrogen"; jev: boolean; profile?: Profile }
export interface Cassette {
  schemaVersion: 1;
  metadata: { name: string; recordedOn: string; redaction: string; model: ModelRecipe };
  scenario: JourneyScenario & { expected: { ok: boolean; node?: string } };
  interactions: Interaction[];
}
export function recipe(config: ProviderConfig): ModelRecipe {
  const resolved = resolvedModelProfile(config);
  const family = resolved.api === "openai-responses" ? "responses" : config.modelAuthType === "vertex-adc"
    ? config.model === VERTEX_HYDROGEN_MODEL ? "hydrogen" : "vertex" : /(^|\.)xiaomimimo\.com$/.test(new URL(config.chatUrl).hostname) ? "mimo" : "compatible";
  const { schemaVersion, api, contextWindow, maxOutputTokens, reasoning, input, compat, thinkingLevelMap } = resolved;
  return { family, jev: config.jevConfigured, ...(api === "openai-completions" && resolved.source.kind !== "fallback" && family !== "hydrogen"
    && { profile: { schemaVersion, api, contextWindow, maxOutputTokens, reasoning, input, compat, ...(thinkingLevelMap && { thinkingLevelMap }) } }) };
}
export function playbackConfig(model: ModelRecipe) {
  const vertex = ["vertex", "hydrogen"].includes(model.family);
  const chatUrl = model.family === "responses" ? OPENAI_TERRA.chatUrl : vertex ? vertexChatUrl("replay-project")
    : "http://" + (model.family === "mimo" ? "replay.xiaomimimo.com" : "127.0.0.1") + "/v1/chat/completions";
  const name = model.family === "responses" ? OPENAI_TERRA.model : model.family === "hydrogen" ? VERTEX_HYDROGEN_MODEL : "journey-model";
  return { chatUrl, model: name, apiKey: "journey-local", llmConfigured: true, modelAuthType: vertex ? "vertex-adc" : model.family === "responses" ? "openai" : undefined,
    modelProfile: model.profile ? checkedModelProfile({ ...model.profile, target: { chatUrl, model: name } }) : null,
    jevConfigured: model.jev, jevApiKey: model.jev ? "journey-local" : "", jevModel: "journey-jev" };
}
export function matchRequest(path: Route, body: unknown, bindings: RequestBindings): Match {
  const normalized = bindings.normalize(body, true);
  const obj = objectFields(normalized), messages = obj.messages ?? obj.input, tools = obj.tools;
  // Legacy samples may include a working directory in the system prompt. Bind only this host-owned temporary root.
  const systemCwd = (text: string) => text.replace(/(<cwd>\n)(?:\/private)?<TEMP>[/\\]neuma-activation-page-[a-zA-Z0-9]{6}(?=[/\\]agents[/\\][^\n]+[/\\]workspace\n<\/cwd>)/g, "$1<CANDIDATE_TEMP>");
  const normalizeParts = (parts: unknown) => {
    if (Array.isArray(parts)) for (const part of parts) if (isPlainRecord(part) && typeof part.text === "string") part.text = systemCwd(part.text);
  };
  if (Array.isArray(messages)) for (const message of messages) if (isPlainRecord(message) && ["system", "developer"].includes(String(message.role))) {
    if (typeof message.content === "string") message.content = systemCwd(message.content);
    else normalizeParts(message.content);
  }
  if (typeof obj.instructions === "string") obj.instructions = systemCwd(obj.instructions);
  normalizeParts(objectFields(obj.systemInstruction).parts);
  const roles = Array.isArray(messages) ? messages.map(m => String(objectFields(m).role ?? objectFields(m).type ?? "input")).join(",") : "";
  const names = Array.isArray(tools) ? tools.map(t => String(objectFields(objectFields(t).function).name ?? objectFields(t).name ?? "")) : [];
  const stage = names.find(n => n.startsWith("submit_")) ?? names[0] ?? (path === "/v1/systemone" ? "jev" : "dialog");
  return { method: "POST", path, roles, stage: /^[a-z][\w-]{0,95}$/.test(stage) ? stage : "tools",
    sha256: sha(JSON.stringify([path, normalized])) };
}

function exact(v: unknown, keys: string[]): v is Record<string, unknown> {
  return isPlainRecord(v) && Object.keys(v).every(k => keys.includes(k));
}
const invalid = (): never => { throw new Error("回放样本不符合 v1 契约"); };
function validate(value: unknown, privacy: SamplePrivacy): Cassette {
  if (!exact(value, ["schemaVersion", "metadata", "scenario", "interactions"]) || value.schemaVersion !== 1) return invalid();
  const { metadata, scenario, interactions } = value;
  if (!exact(metadata, ["name", "recordedOn", "redaction", "model"]) || typeof metadata.recordedOn !== "string" || !/^\d{4}-\d\d-\d\d$/.test(metadata.recordedOn)
    || metadata.redaction !== statement || !exact(metadata.model, ["family", "jev", "profile"])
    || !["compatible", "responses", "vertex", "hydrogen", "mimo"].includes(String(metadata.model.family)) || typeof metadata.model.jev !== "boolean"
    || metadata.model.profile !== undefined && (!isPlainRecord(metadata.model.profile) || Object.hasOwn(metadata.model.profile, "target"))) return invalid();
  playbackConfig(metadata.model as unknown as ModelRecipe);
  if (!isPlainRecord(scenario)) return invalid();
  const { expected, ...fields } = scenario;
  const parsed = parseScenario(fields);
  if (parsed.mode !== "mock" || parsed.replaySample !== undefined || parsed.name !== metadata.name || !exact(expected, ["ok", "node"])
    || typeof expected.ok !== "boolean" || (expected.ok ? expected.node !== undefined : typeof expected.node !== "string" || !expected.node)) return invalid();
  if (!Array.isArray(interactions) || !interactions.length || interactions.length > 4096) return invalid();
  for (const row of interactions) {
    if (!exact(row, ["request", "response"])) return invalid();
    const { request, response } = row;
    if (!exact(request, ["method", "path", "stage", "roles", "sha256"]) || request.method !== "POST" || !routes.some(s => s === request.path)
      || typeof request.stage !== "string" || !/^[a-z][\w-]{0,95}$/.test(request.stage) || typeof request.roles !== "string" || !/^[\w,-]*$/.test(request.roles)
      || typeof request.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(request.sha256)) return invalid();
    if (!exact(response, ["status", "headers", "body"]) || typeof response.status !== "number" || !Number.isInteger(response.status) || response.status < 200 || response.status > 599
      || !exact(response.headers, ["content-type"]) || typeof response.headers["content-type"] !== "string") return invalid();
    const ct = response.headers["content-type"], body = response.body;
    if (exact(body, ["kind", "events"]) && body.kind === "sse" && ct === "text/event-stream") {
      if (!Array.isArray(body.events) || !body.events.every(e => exact(e, ["fields", "data", "json"]) && Array.isArray(e.fields)
        && e.fields.every(f => typeof f === "string" && /^(?:[:]|(?:event|id|retry):)/.test(f) && !/[\r\n]/.test(f))
        && (e.json === undefined || e.json === true) && (e.json || e.data === undefined || typeof e.data === "string"))) return invalid();
      mapEvents(body.events, v => { privacy.assertValue(v); return v; });
    } else if (!exact(body, ["kind", "value"]) || body.kind !== "json" || !Object.hasOwn(body, "value") || ct !== "application/json") return invalid();
  }
  privacy.assertValue(value);
  return value as unknown as Cassette;
}
async function samplePath(input: string) {
  const file = await safePath(input);
  if (extname(file) !== ".json" || !basename(file).match(/^[^./\\][^/\\]*$/u) || (await lstat(input).catch(() => null))?.isSymbolicLink())
    throw new Error("样本必须是普通 JSON 文件");
  return file;
}
export async function sampleTarget(input: string) {
  const file = await samplePath(input);
  await artifactParent(dirname(file));
  if (await lstat(file).catch(() => null)) throw new Error("样本目标已存在，请指定新的仓库外文件");
  return file;
}
export async function readCassette(path: string) {
  const file = await open(await samplePath(path), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > LIMIT) return invalid();
    const raw = await file.readFile("utf8"), privacy = new SamplePrivacy();
    privacy.assertText(raw);
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return invalid(); }
    return validate(parsed, privacy);
  } finally { await file.close(); }
}
export async function writeCassette(path: string, sample: Cassette, privacy: SamplePrivacy) {
  const raw = JSON.stringify(sample, null, 2) + "\n";
  privacy.assertText(raw);
  validate(sample, privacy);
  if (Buffer.byteLength(raw) > LIMIT) throw new Error("录制样本超出容量");
  const dest = await sampleTarget(path);
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
  const temp = join(dirname(dest), ".cassette-" + randomUUID());
  const file = await open(temp, "wx", 0o600);
  try {
    try { await file.writeFile(raw); } finally { await file.close(); }
    await link(temp, dest); // publish atomically without ever replacing an existing target
  } finally { await rm(temp, { force: true }); }
}
