import type { IncomingMessage, ServerResponse, Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrototypeAgents } from "../agents/agent-prototype.mjs";
import type {ApplicationAction,ApplicationTask,TaskSource} from "../contracts/application.mjs";
export interface GatewayDescriptor {deliveryVersion:string;agent?:unknown;manifest:{actions:Pick<ApplicationAction,"id"|"title"|"inputSchema"|"outputSchema">[]}}
export interface GatewayTask {id:string;agentId:string;actionId:string;deliveryVersion:string;status:string;source:TaskSource;result?:unknown;error?:unknown;createdAt?:string;updatedAt?:string;progress?:unknown;artifacts?:{snapshotId?:string;path?:string;[key:string]:unknown}[];[key:string]:unknown}
import type { UnknownRecord } from "../contracts/json.mjs";
import type { JsonSchemaType, CallToolResult } from "@modelcontextprotocol/server";
import { objectFields, errorField, isRecord, isInteger, isArray } from "../runtime/type-boundary.mjs";
import { GatewayTurnError, GatewayTurns, ownsTurn } from "./gateway-turns.mjs";
interface GatewayBase { schemaVersion: 1; agentId: string; actionIds: string[]; conversationVersion?: string; updatedAt?: string }
export interface GatewayGrant extends GatewayBase { enabled: true; port: number; tokenHash: string; grantId: string; deliveryVersion: string }
interface GatewayDisabled extends GatewayBase { enabled: false; port?: number | undefined; tokenHash?: string; grantId?: string; deliveryVersion?: string }
export type GatewayRecord = GatewayGrant | GatewayDisabled;
export interface GatewayVerification {status:string;mode:string;checkedAt?:string;scope?:string;reason?:string;evidenceSaved?:boolean}
export interface GatewaySubmission extends Record<string,unknown>{mutationId:string;actionId:string;deliveryVersion:string}
export type GatewayAgents = {storage:Pick<PrototypeAgents["storage"],"ready"|"agentIds">&{readJson(...args:Parameters<PrototypeAgents["storage"]["readJson"]>):Promise<unknown>;writeJson(...args:Parameters<PrototypeAgents["storage"]["writeJson"]>):Promise<unknown>};readTaskArtifact?:(id:string,taskId:string,index:number,options:{offset:number;limit:number;signal?:AbortSignal})=>Promise<Omit<Awaited<ReturnType<PrototypeAgents["readTaskArtifact"]>>,"path">&{path?:string}>} & Partial<Pick<PrototypeAgents,"verifyGatewayAcceptance"|"invalidateGatewayAcceptance">> & {agents?:Map<string,{developmentRef?:{id:string};execution?:{kind?:string;codeHash:string}}>;removing?:{has(id:string):boolean};builds?:{has(id:string):boolean};applications:{
  descriptor(id:string):Promise<GatewayDescriptor>;
  submit(id:string,body:GatewaySubmission,options:{source:TaskSource}):Promise<{taskId:string;task?:GatewayTask|undefined}>;
  cancel(id:string,taskId:string):Promise<{task:GatewayTask}>;
  store:{get(id:string,taskId:string):Promise<GatewayTask>;list(id:string,options?:{scope:string}):Promise<GatewayTask[]>};
}};
import { createServer } from "node:http";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { McpServer, fromJsonSchema } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { agentId } from "../agents/agent-storage.mjs";
import { fileURLToPath } from "node:url";
import { GATEWAY_REQUEST_BYTES } from "../runtime/runtime-capability-contract.mjs";
import { TASK_ARTIFACT_PAGE_BYTES } from "../applications/task-artifacts.mjs";
import { MAX_RUNTIME_FILE_BYTES } from "../runtime/file-limits.mjs";
import { InputError } from "../requirements/core.mjs";
import { publicInputContractFailure } from "../applications/application-errors.mjs";

const FILE = "private/gateway.json";
const ARTIFACT_PAGE_BYTES = TASK_ARTIFACT_PAGE_BYTES;
const AUTH_RATE_WINDOW_MS = 60_000;
const AUTH_RATE_MAX_FAILURES = 20;
const AUTH_RATE_MAX_BUCKETS = 2000;
const UNIFIED_RATE_WINDOW_MS = 60_000;
const UNIFIED_RATE_MAX_REQUESTS = 240;
const UNIFIED_RATE_MAX_MUTATIONS = 30;
const UNIFIED_RATE_MAX_BUCKETS = 2000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export interface GatewayRateLimits {
  authWindowMs?: number;
  authMaxFailures?: number;
  authMaxBuckets?: number;
  unifiedWindowMs?: number;
  unifiedMaxRequests?: number;
  unifiedMaxMutations?: number;
  unifiedMaxBuckets?: number;
}

export function normalizeGatewayPublicUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\0\r\n\s]/.test(trimmed)) throw new InputError("公网网关地址无效，请填写形如 https://agents.example.com 的域名根地址。");
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { throw new InputError("公网网关地址格式无效，请填写完整 URL（例如 https://agents.example.com）。"); }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") {
    throw new InputError("公网网关地址只需填写协议和域名（如 https://agents.example.com），不能包含路径、参数或凭据。");
  }
  const loopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new InputError("跨机器公网网关地址必须使用 https://，避免 API Key 明文传输。");
  }
  return parsed.origin;
}

export function isLoopbackHostHeader(hostHeader: string): boolean {
  if (!hostHeader || /[\0\r\n\s/@\\?#]/.test(hostHeader)) return false;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return !parsed.username && !parsed.password && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
      && parsed.pathname === "/" && !parsed.search && !parsed.hash;
  } catch { return false; }
}

function isAllowedUnifiedOrigin(originHeader: string, publicOrigin: string | null): boolean {
  if (publicOrigin && originHeader === publicOrigin) return true;
  try {
    const parsed = new URL(originHeader);
    return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch { return false; }
}

function parseUnifiedGatewayPath(pathname: string, prefix: string): { id: string; innerPath: string } | null {
  if (!pathname.startsWith(prefix + "/")) return null;
  const innerPath = pathname.slice(prefix.length);
  const mcpMatch = /^\/mcp\/([\w-]+)$/.exec(innerPath);
  if (mcpMatch) return { id: agentId(mcpMatch[1]), innerPath };
  const apiMatch = /^\/v1\/agents\/([\w-]+)(?:\/.*)?$/.exec(innerPath);
  if (apiMatch) return { id: agentId(apiMatch[1]), innerPath };
  return null;
}
const gatewayFailure = Symbol("gatewayFailure");
const fail = (reason: string, message: string, statusCode = 400) => Object.assign(new Error(message), { reason, statusCode, [gatewayFailure]: true });
function taggedFailure(error: unknown): error is ReturnType<typeof fail> | GatewayTurnError { return error instanceof GatewayTurnError || Boolean(error && typeof error === "object" && gatewayFailure in error && error[gatewayFailure]); }
function publicFailure(error: unknown) {
  const input = publicInputContractFailure(error);
  if (input) return { statusCode: 400, payload: input };
  return taggedFailure(error) ? { statusCode: error.statusCode, payload: { error: error.message, reason: error.reason } }
    : { statusCode: error instanceof InputError && errorField(error, "reason") === "output_contract_failed" ? 500 : 400,
      payload: { error: "接口调用未完成，请检查操作与运行状态", reason: "gateway_failed" } };
}
const taskView = (task: UnknownRecord) => ({ taskId: task.id ?? task.taskId, deliveryVersion: task.deliveryVersion, actionId: task.actionId,
  ...(objectFields(task.source).kind === "gateway_turn" ? { conversationId: objectFields(task.source).conversationId } : {}),
  status: task.status, progress: task.progress, result: task.result, error: task.error, artifacts: task.artifacts ?? [], createdAt: task.createdAt, updatedAt: task.updatedAt });
function sharedTask(task: GatewayTask, grant: GatewayGrant) {
  return ownsTurn(task, grant) || (task.agentId === grant.agentId && task.deliveryVersion === grant.deliveryVersion
    && task.source?.scope === "private" && task.source.gatewayGrant === grant.grantId && grant.actionIds.includes(task.actionId));
}
function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(value));
}
async function body(request: IncomingMessage): Promise<UnknownRecord> {
  if (!request.headers["content-type"]?.split(";")[0]!.trim().includes("application/json")) throw fail("invalid_request", "请求需要使用 JSON");
  let size = 0; const chunks = [];
  for await (const chunk of request) { size += chunk.length; if (size > GATEWAY_REQUEST_BYTES) throw fail("request_too_large", "请求超过大小限制", 413); chunks.push(chunk); }
  try { const value = JSON.parse(Buffer.concat(chunks).toString("utf8")); if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(); return value; }
  catch { throw fail("invalid_request", "请求需要有效 JSON 对象"); }
}
function exact(value: unknown, fields: string[]): asserts value is UnknownRecord {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((field) => !fields.includes(field))) throw fail("invalid_request", "请求包含无效字段");
}

export class ServiceGateway {
  declare agents: GatewayAgents; declare storage: GatewayAgents["storage"]; servers: Map<string, Server>; errors: Map<string, { reason: unknown; message: unknown }>; queues: Map<string, Promise<unknown>>; transports: Set<NodeStreamableHTTPServerTransport>; grantRevisions: Map<string, number>; closing: boolean; permanent: boolean; suspended: boolean; ready: Promise<void>; closePromise?: Promise<void> | null;

  private readonly turns: GatewayTurns | undefined;
  private readonly authFailures = new Map<string, { count: number; resetAt: number }>();
  private readonly unifiedRates = new Map<string, { count: number; resetAt: number }>();
  private readonly authWindowMs: number;
  private readonly authMaxFailures: number;
  private readonly authMaxBuckets: number;
  private readonly unifiedWindowMs: number;
  private readonly unifiedMaxRequests: number;
  private readonly unifiedMaxMutations: number;
  private readonly unifiedMaxBuckets: number;
  constructor({ agents, storage = agents.storage, turns, limits }: { agents: GatewayAgents; storage?: GatewayAgents["storage"]; turns?: GatewayTurns; limits?: GatewayRateLimits }) {
    this.turns = turns;
    this.authWindowMs = limits?.authWindowMs ?? AUTH_RATE_WINDOW_MS;
    this.authMaxFailures = limits?.authMaxFailures ?? AUTH_RATE_MAX_FAILURES;
    this.authMaxBuckets = limits?.authMaxBuckets ?? AUTH_RATE_MAX_BUCKETS;
    this.unifiedWindowMs = limits?.unifiedWindowMs ?? UNIFIED_RATE_WINDOW_MS;
    this.unifiedMaxRequests = limits?.unifiedMaxRequests ?? UNIFIED_RATE_MAX_REQUESTS;
    this.unifiedMaxMutations = limits?.unifiedMaxMutations ?? UNIFIED_RATE_MAX_MUTATIONS;
    this.unifiedMaxBuckets = limits?.unifiedMaxBuckets ?? UNIFIED_RATE_MAX_BUCKETS;
    Object.assign(this, { agents, storage }); this.servers = new Map(); this.errors = new Map(); this.queues = new Map(); this.transports = new Set(); this.grantRevisions = new Map(); this.closing = false; this.permanent = false; this.suspended = false;
    this.ready = this.restore(); this.ready.catch(() => {});
  }
  async record(id: string): Promise<GatewayRecord> {
    agentId(id); const input = await this.storage.readJson(id, FILE, { maxBytes: 128 * 1024 });
    const value = input ? objectFields(input) : null;
    if (!value) return { schemaVersion: 1, agentId: id, enabled: false, actionIds: [] };
    if (value.schemaVersion !== 1 || value.agentId !== id || !isArray(value.actionIds) || value.actionIds.some((id) => typeof id !== "string")
      || value.conversationVersion !== undefined && (typeof value.conversationVersion !== "string" || !value.conversationVersion)
      || typeof value.enabled !== "boolean" || value.enabled && (!isInteger(value.port) || value.port < 1 || value.port > 65535
      || !/^[a-f0-9]{64}$/.test(String(value.tokenHash ?? "")) || typeof value.grantId !== "string" || typeof value.deliveryVersion !== "string")) throw fail("invalid_gateway_record", "接口配置无法读取，请保留文件后重试");
    return value as typeof value & GatewayRecord;
  }
  async restore() {
    await this.storage.ready;
    for (const id of await this.storage.agentIds()) {
      const record = await this.record(id); if (!record.enabled) continue;
      try { await this.listen(id, record.port); } catch (error) { this.errors.set(id, { reason: errorField(error, "reason") ?? "gateway_start_failed", message: errorField(error, "message") }); }
    }
  }
  async serial<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(id) ?? Promise.resolve(), next = previous.catch(() => {}).then(operation); this.queues.set(id, next);
    try { return await next; } finally { if (this.queues.get(id) === next) this.queues.delete(id); }
  }
  async listen(id: string, port = 0) {
    if (this.closing) throw fail("gateway_closed", "接口服务正在关闭");
    if (this.servers.has(id)) return (this.servers.get(id)!.address() as AddressInfo).port;
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw fail("invalid_gateway_port", "接口端口无效");
    const server = createServer((request, response) => this.handle(id, request, response).catch((error) => {
      if (!response.headersSent) { const failure = publicFailure(error); json(response, failure.statusCode, failure.payload); }
      else response.end();
    }));
    server.requestTimeout = 60000; server.headersTimeout = 10000; server.keepAliveTimeout = 1000;
    try { await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); }); }
    catch (error) { server.close(); throw fail(errorField(error, "code") === "EADDRINUSE" ? "gateway_port_busy" : "gateway_start_failed", errorField(error, "code") === "EADDRINUSE" ? "原接口端口已被占用，请关闭占用程序后重试" : "本机接口启动失败"); }
    this.servers.set(id, server); this.errors.delete(id); server.unref(); return (server.address() as AddressInfo).port;
  }
  view(record: GatewayRecord) {
    const address = record.port ? `http://127.0.0.1:${record.port}` : null;
    return { enabled: record.enabled, status: this.suspended && record.enabled ? "suspended" : this.errors.has(record.agentId) ? "failed" : record.enabled ? "running" : "disabled",
      port: record.port ?? null, deliveryVersion: record.deliveryVersion ?? null, actionIds: record.actionIds,
      ...(record.conversationVersion ? { conversationVersion: record.conversationVersion } : {}),
      apiUrl: address ? `${address}/v1/agents/${record.agentId}` : null, mcpUrl: address ? `${address}/mcp/${record.agentId}` : null,
      bridge: address ? { command: process.execPath, args: [fileURLToPath(new URL("./mcp-bridge.mjs", import.meta.url)), `${address}/mcp/${record.agentId}`], env: { NEUMA_MCP_TOKEN: "填入本机接口令牌" } } : null,
      ...(this.errors.get(record.agentId) ?? {}) };
  }
  async config(id: string) { await this.ready; return this.view(await this.record(id)); }
  async conversationVersion(id: string) { return (await this.turns?.runtime(id))?.version; }
  async capabilitySummary(id: string) {
    await this.ready;
    const record = await this.record(id);
    const view = this.view(record);
    const conversationVersion = await this.conversationVersion(id);
    let deliveryVersion: string | undefined;
    let availableActions: { id: string; title: string }[] = [];
    try {
      const descriptor = await this.agents.applications.descriptor(id);
      deliveryVersion = descriptor.deliveryVersion;
      availableActions = descriptor.manifest.actions.map((action) => ({ id: action.id, title: action.title || action.id }));
    } catch {
      deliveryVersion = conversationVersion;
    }
    const effectiveDelivery = deliveryVersion || conversationVersion;
    const outdated = Boolean(view.enabled && (
      view.deliveryVersion !== effectiveDelivery
      || (view.conversationVersion && view.conversationVersion !== conversationVersion)
    ));
    return {
      enabled: view.enabled,
      status: outdated ? "outdated" : view.status,
      actionIds: view.actionIds,
      conversationEnabled: Boolean(view.enabled && view.conversationVersion),
      ...(view.deliveryVersion ? { deliveryVersion: view.deliveryVersion } : {}),
      ...(effectiveDelivery ? { availableDeliveryVersion: effectiveDelivery } : {}),
      ...(conversationVersion ? { availableConversationVersion: conversationVersion } : {}),
      availableActions,
    };
  }
  private rateBucketKey(id: string, request: IncomingMessage, trustedProxy: boolean): string {
    const remoteIp = request.socket?.remoteAddress || "unknown";
    let forwarded = "";
    if (trustedProxy && typeof request.headers["x-forwarded-for"] === "string") {
      // Read the right-most hop appended by the trusted reverse proxy, never client-controlled leading entries.
      const parts = request.headers["x-forwarded-for"].split(",").map((part) => part.trim()).filter(Boolean);
      forwarded = parts.at(-1) || "";
    }
    return `${id}:${forwarded || remoteIp}`;
  }
  private checkRateLimit(bucketKey: string, now: number) {
    const entry = this.authFailures.get(bucketKey);
    if (!entry) return;
    if (entry.resetAt <= now) { this.authFailures.delete(bucketKey); return; }
    if (entry.count >= this.authMaxFailures) throw fail("gateway_rate_limited", "认证失败次数过多，请稍后重试", 429);
  }
  private recordAuthFailure(bucketKey: string, now: number) {
    const existing = this.authFailures.get(bucketKey);
    if (existing && existing.resetAt > now) {
      existing.count += 1;
      return;
    }
    if (existing) this.authFailures.delete(bucketKey);
    if (this.authFailures.size >= this.authMaxBuckets) {
      for (const [key, entry] of this.authFailures) if (entry.resetAt <= now) this.authFailures.delete(key);
    }
    if (this.authFailures.size >= this.authMaxBuckets) {
      // Evict a non-banned bucket first so spoofed floods cannot clear active bans.
      let evicted = false;
      for (const [key, entry] of this.authFailures) {
        if (entry.count < this.authMaxFailures) { this.authFailures.delete(key); evicted = true; break; }
      }
      if (!evicted) {
        const oldest = this.authFailures.keys().next().value;
        if (oldest !== undefined) this.authFailures.delete(oldest);
      }
    }
    this.authFailures.set(bucketKey, { count: 1, resetAt: now + this.authWindowMs });
  }
  private consumeUnifiedRate(bucketKey: string, limit: number, now = Date.now()) {
    const existing = this.unifiedRates.get(bucketKey);
    if (existing && existing.resetAt > now) {
      if (existing.count >= limit) throw fail("gateway_rate_limited", "接口调用过于频繁，请稍后重试", 429);
      existing.count += 1;
      return;
    }
    if (existing) this.unifiedRates.delete(bucketKey);
    if (this.unifiedRates.size >= this.unifiedMaxBuckets) {
      for (const [key, entry] of this.unifiedRates) if (entry.resetAt <= now) this.unifiedRates.delete(key);
      if (this.unifiedRates.size >= this.unifiedMaxBuckets) {
        const oldest = this.unifiedRates.keys().next().value;
        if (oldest !== undefined) this.unifiedRates.delete(oldest);
      }
    }
    this.unifiedRates.set(bucketKey, { count: 1, resetAt: now + this.unifiedWindowMs });
  }
  private async authenticateUnified(id: string, request: IncomingMessage, publicUrl?: string | null) {
    if (this.closing) throw fail("gateway_closed", "接口服务正在关闭", 503);
    await this.ready;
    const normalizedPublic = publicUrl ? normalizeGatewayPublicUrl(publicUrl) : null;
    const publicHost = normalizedPublic ? new URL(normalizedPublic).host.toLowerCase() : null;
    const hostHeader = (request.headers.host ?? "").trim().toLowerCase();
    const isLoopback = isLoopbackHostHeader(hostHeader);
    const isPublicHost = Boolean(publicHost && hostHeader === publicHost);
    if (!isLoopback && !isPublicHost) throw fail("invalid_gateway_origin", "接口仅接受本机回环或已配置公网域名的已授权调用", 403);
    if (request.headers.origin && !isAllowedUnifiedOrigin(request.headers.origin, normalizedPublic)) {
      throw fail("invalid_gateway_origin", "接口拒绝未授权的浏览器跨站来源", 403);
    }
    const now = Date.now();
    const bucketKey = this.rateBucketKey(id, request, isPublicHost);
    this.checkRateLimit(bucketKey, now);
    const record = await this.record(id);
    const match = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/);
    if (!record.enabled || !match || !/^[a-f0-9]{64}$/.test(record.tokenHash ?? "")
      || !timingSafeEqual(Buffer.from(hash(match[1]!), "hex"), Buffer.from(record.tokenHash!, "hex"))) {
      this.recordAuthFailure(bucketKey, now);
      throw fail("gateway_unauthorized", "接口令牌无效或已撤销", 401);
    }
    this.authFailures.delete(bucketKey);
    this.consumeUnifiedRate(`req:${id}`, this.unifiedMaxRequests, now);
    const descriptor = await this.currentGrant(id, record);
    return { record, descriptor };
  }
  private async descriptor(id: string, conversationVersion?: string): Promise<GatewayDescriptor> {
    if (!conversationVersion) return this.agents.applications.descriptor(id);
    const runtime = await this.turns?.runtime(id);
    if (!runtime || runtime.version !== conversationVersion) throw fail("delivery_changed", "对话绑定的智能体版本已变化，请刷新接口", 409);
    if (["node-action", "managed-service"].includes(runtime.agent.execution?.kind ?? "")) {
      const application = await this.agents.applications.descriptor(id);
      if (application.agent !== runtime.agent) throw fail("delivery_changed", "智能体版本已变化，请刷新接口", 409);
      return application;
    }
    return { agent: runtime.agent, deliveryVersion: runtime.version, manifest: { actions: [] } };
  }
  async configure(id: string, input: unknown) {
    agentId(id); await this.ready; if (this.suspended) await this.resume();
    return this.serial(id, async () => {
      exact(input, ["actionIds", "deliveryVersion", "conversationVersion"]);
      const conversationVersion = input.conversationVersion;
      if (conversationVersion !== undefined && (typeof conversationVersion !== "string" || !conversationVersion))
        throw fail("invalid_request", "请选择当前可用的智能体对话版本");
      const descriptor = await this.descriptor(id, conversationVersion);
      if (input.deliveryVersion !== descriptor.deliveryVersion) throw fail("delivery_changed", "交付版本已变化，请刷新后选择需要发布的操作", 409);
      if (!Array.isArray(input.actionIds) || !input.actionIds.length && !conversationVersion || input.actionIds.length > 80 || new Set(input.actionIds).size !== input.actionIds.length
        || input.actionIds.some((actionId) => !descriptor.manifest.actions.some((action) => action.id === actionId))) throw fail("invalid_gateway_actions", "请选择已交付并允许外部调用的操作");
      const previous = await this.record(id), token = randomBytes(32).toString("base64url"), grantId = randomUUID();
      const port = await this.listen(id, previous.port ?? 0);
      const record: GatewayRecord = { schemaVersion: 1, agentId: id, enabled: true, port, deliveryVersion: descriptor.deliveryVersion, actionIds: [...input.actionIds],
        ...(conversationVersion ? { conversationVersion } : {}), tokenHash: hash(token), grantId, updatedAt: new Date().toISOString() };
      try { await this.storage.writeJson(id, FILE, record); }
      catch { if (!previous.enabled) await this.stop(id); throw fail("gateway_persistence_failed", "接口授权未能保存，请重试"); }
      this.grantRevisions.set(id, (this.grantRevisions.get(id) ?? 0) + 1);
      let invalidationFailed = false;
      if (previous.enabled) {
        await this.turns?.interrupt(id);
        try { if (previous.actionIds.length) await this.agents.invalidateGatewayAcceptance?.({ agentId: id, deliveryVersion: previous.deliveryVersion, grantId: previous.grantId }); }
        catch { invalidationFailed = true; }
      }
      const verification = invalidationFailed ? await this.verificationFailed(id, record) : await this.verify(id, record, token);
      return { ...this.view(record), token, tokenShownOnce: true, verification };
    });
  }
  async revoke(id: string) {
    agentId(id); await this.ready;
    return this.serial(id, async () => {
      const record = await this.record(id);
      const next: GatewayRecord = { schemaVersion: 1, agentId: id, enabled: false, port: record.port, actionIds: [], updatedAt: new Date().toISOString() };
      await this.storage.writeJson(id, FILE, next);
      this.grantRevisions.set(id, (this.grantRevisions.get(id) ?? 0) + 1);
      await this.stop(id); this.errors.delete(id);
      await this.turns?.interrupt(id);
      if (record.actionIds.length) await this.agents.invalidateGatewayAcceptance?.({ agentId: id, deliveryVersion: record.deliveryVersion, grantId: record.grantId });
      return this.view(next);
    });
  }
  async authenticate(id: string, request: IncomingMessage) {
    const server = this.servers.get(id), port = (server?.address() as AddressInfo | null | undefined)?.port;
    if (!port || ![ `127.0.0.1:${port}`, `localhost:${port}` ].includes(request.headers.host ?? "")
      || request.headers.origin && ![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(request.headers.origin)) throw fail("invalid_gateway_origin", "接口只接受本机已授权调用", 403);
    const record = await this.record(id), match = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/);
    if (!record.enabled || !match || !/^[a-f0-9]{64}$/.test(record.tokenHash ?? "") || !timingSafeEqual(Buffer.from(hash(match[1]!), "hex"), Buffer.from(record.tokenHash!, "hex"))) throw fail("gateway_unauthorized", "接口令牌无效或已撤销", 401);
    const descriptor = await this.currentGrant(id, record);
    return { record, descriptor };
  }
  async currentGrant(id: string, grant: GatewayGrant) {
    const revision = this.grantRevisions.get(id) ?? 0;
    let current: GatewayRecord, descriptor: GatewayDescriptor;
    try {
      current = await this.record(id);
      if (!current.enabled || current.grantId !== grant.grantId) throw fail("gateway_unauthorized", "接口授权已改变或已撤销", 401);
      descriptor = await this.descriptor(id, grant.conversationVersion);
    } finally {
      if (revision !== (this.grantRevisions.get(id) ?? 0)) throw fail("gateway_unauthorized", "接口授权已改变或已撤销", 401);
    }
    // Async record and snapshot reads cannot authorize a request across a local grant or active-delivery change.
    const active = this.agents.agents instanceof Map ? this.agents.agents.get(id) : null;
    if (current.deliveryVersion !== grant.deliveryVersion || descriptor.deliveryVersion !== grant.deliveryVersion
      || grant.conversationVersion && !this.turns?.matchesVersion(id, grant.conversationVersion)
      || this.agents.agents instanceof Map && (!active || active !== descriptor.agent
        || grant.deliveryVersion !== grant.conversationVersion && `${active.developmentRef?.id}:${active.execution?.codeHash}` !== descriptor.deliveryVersion
        || this.agents.removing?.has(id) || this.agents.builds?.has(id)))
      throw fail("delivery_changed", "接口绑定的交付版本已变化，请刷新授权", 409);
    return descriptor;
  }
  async submit(id: string, grant: GatewayGrant, input: unknown) {
    exact(input, ["actionId", "input", "mutationId", "deliveryVersion"]);
    await this.currentGrant(id, grant);
    if (input.deliveryVersion !== grant.deliveryVersion) throw fail("delivery_changed", "请求的交付版本已变化，请刷新接口说明", 409);
    if (typeof input.actionId !== "string" || !grant.actionIds.includes(input.actionId)) throw fail("action_not_shared", "这个操作未被授权给外部调用", 403);
    if (typeof input.mutationId !== "string" || !/^[\w-]{8,100}$/.test(input.mutationId)) throw fail("invalid_request", "请提供稳定的任务请求编号，避免重复执行");
    const result = await this.agents.applications.submit(id, { ...input, mutationId: hash(`${grant.grantId}:${input.mutationId}`) } as GatewaySubmission, { source: { kind: "application", scope: "private", gatewayGrant: grant.grantId } });
    await this.currentGrant(id, grant);
    return { taskId: result.taskId, deliveryVersion: grant.deliveryVersion, status: result.task?.status ?? "queued" };
  }
  async task(id: string, grant: GatewayGrant, taskId: unknown) {
    await this.currentGrant(id, grant); const checkedTaskId = agentId(taskId);
    const task = await this.agents.applications.store.get(id, checkedTaskId);
    if (!sharedTask(task, grant)) throw fail("task_not_shared", "当前接口无权读取这个任务", 404);
    await this.currentGrant(id, grant);
    return this.withProgress(task);
  }
  private withProgress(task: GatewayTask): GatewayTask {
    const progress = task.status === "running" ? this.turns?.progress(task.id) : undefined;
    return progress ? { ...task, progress } : task;
  }
  async cancel(id: string, grant: GatewayGrant, input: unknown) {
    exact(input, ["taskId", "deliveryVersion"]);
    if (input.deliveryVersion !== grant.deliveryVersion) throw fail("delivery_changed", "请求的交付版本已变化", 409);
    const task = await this.task(id, grant, input.taskId);
    const cancelled = ownsTurn(task, grant) && this.turns ? await this.turns.cancel(id, task.id) : (await this.agents.applications.cancel(id, task.id)).task;
    await this.currentGrant(id, grant); return taskView(cancelled);
  }
  private async submitTurn(id: string, grant: GatewayGrant, input: unknown) {
    const turns = this.turns;
    if (!grant.conversationVersion || !turns) throw fail("conversation_not_shared", "此接口尚未授权智能体对话", 403);
    exact(input, ["message", "files", "conversationId", "mutationId", "deliveryVersion"]);
    if (input.deliveryVersion !== grant.deliveryVersion) throw fail("delivery_changed", "请求需要当前交付版本", 409);
    const check = async () => {
      if (this.closing) throw fail("gateway_closed", "接口服务正在关闭");
      await this.currentGrant(id, grant);
    };
    return this.serial(id, async () => {
      const result = await turns.submit(grant, input, check).catch((error: unknown) => {
        if (error instanceof InputError && errorField(error, "reason") === "application_conflict")
          throw fail("mutation_conflict", "这个请求编号已用于其他输入，请使用新编号", 409);
        throw error;
      });
      await check();
      return result;
    });
  }
  async readArtifact(id: string, grant: GatewayGrant, input: unknown) {
    exact(input, ["taskId", "artifactIndex", "deliveryVersion", "offset", "limit"]);
    if (input.deliveryVersion !== grant.deliveryVersion) throw fail("delivery_changed", "产物需要当前交付版本", 409);
    const offset = input.offset ?? 0, limit = input.limit ?? ARTIFACT_PAGE_BYTES;
    if (!isInteger(input.artifactIndex) || input.artifactIndex < 0 || !isInteger(offset) || offset < 0
      || !isInteger(limit) || limit < 1 || limit > ARTIFACT_PAGE_BYTES) throw fail("invalid_artifact_range", "产物编号或分页范围无效");
    const task = await this.task(id, grant, input.taskId);
    if (!Array.isArray(task.artifacts) || input.artifactIndex >= task.artifacts.length) throw fail("artifact_not_shared", "这个任务没有对应的已登记产物", 404);
    if (typeof this.agents.readTaskArtifact !== "function") throw fail("artifact_snapshot_unavailable", "这个产物没有可读取的交付快照", 409);
    let artifact;
    try { artifact = await this.agents.readTaskArtifact(id, agentId(input.taskId), input.artifactIndex, { offset, limit }); }
    catch (error) {
      if (error instanceof InputError && ["artifact_snapshot_unavailable", "artifact_snapshot_invalid"].includes(String(errorField(error, "reason"))))
        throw fail(String(errorField(error, "reason")), errorField(error, "reason") === "artifact_snapshot_unavailable" ? "这个产物没有可核实的交付快照" : "产物快照完整性校验未通过", 409);
      throw error;
    }
    await this.task(id, grant, input.taskId);
    const bytes = typeof artifact?.data === "string" && artifact.data.length <= 4 * Math.ceil(limit / 3) ? Buffer.from(artifact.data, "base64") : null;
    if (!artifact || artifact.encoding !== "base64" || typeof artifact.data !== "string" || artifact.data.length > 4 * Math.ceil(limit / 3)
      || artifact.offset !== offset || !Number.isSafeInteger(artifact.size) || artifact.size < 0 || artifact.size > MAX_RUNTIME_FILE_BYTES || !/^[a-f0-9]{64}$/.test(artifact.sha256 ?? "")
      || typeof artifact.name !== "string" || !artifact.name || artifact.name.includes("\0") || !bytes || bytes.toString("base64") !== artifact.data
      || bytes.length > limit || offset > artifact.size || offset + bytes.length > artifact.size
      || artifact.nextOffset !== (offset + bytes.length < artifact.size ? offset + bytes.length : null)
      || artifact.nextOffset !== null && bytes.length === 0)
      throw fail("invalid_artifact_snapshot", "产物快照校验未通过", 409);
    return { taskId: input.taskId, deliveryVersion: grant.deliveryVersion, artifactIndex: input.artifactIndex,
      name: artifact.name, size: artifact.size, sha256: artifact.sha256, encoding: "base64", data: artifact.data, offset, nextOffset: artifact.nextOffset };
  }
  async verify(id:string,grant:GatewayGrant,token:string):Promise<GatewayVerification> {
    const view = this.view(grant), checkedAt = new Date().toISOString(), expectedActions = [...grant.actionIds].sort();
    let client;
    try {
      const response = await fetch(`${view.apiUrl}/actions`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
      const catalog = objectFields(await response.json()), actions = isArray(catalog.actions) ? catalog.actions.map((action) => objectFields(action).id).sort() : undefined;
      if (response.status !== 200 || catalog.deliveryVersion !== grant.deliveryVersion || catalog.conversationVersion !== grant.conversationVersion || JSON.stringify(actions) !== JSON.stringify(expectedActions))
        throw fail("gateway_verification_failed", "HTTP 操作发现未通过核验");
      client = new Client({ name: "NEUMA-local-gateway-check", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(view.mcpUrl!), { requestInit: { headers: { authorization: `Bearer ${token}` } } }), { signal: AbortSignal.timeout(5000) });
      const tools = (await client.listTools({}, { signal: AbortSignal.timeout(5000) })).tools.map((tool) => tool.name).sort();
      const expectedTools = [...expectedActions.map((action) => `run_${action}`), ...(grant.conversationVersion ? ["ask_agent"] : []), "get_task", "cancel_task", "read_artifact"].sort();
      if (JSON.stringify(tools) !== JSON.stringify(expectedTools)) throw fail("gateway_verification_failed", "MCP 工具发现未通过核验");
      await this.currentGrant(id, grant);
      const evidence = { grantId: grant.grantId, actionIds: [...grant.actionIds], api: { actions, status: 200 }, mcp: { tools },
        checkedAt, mode: "actual", status: "passed" };
      if (grant.actionIds.length) await this.agents.verifyGatewayAcceptance?.({ agentId: id, deliveryVersion: grant.deliveryVersion, evidence });
      return { status: "passed", checkedAt, mode: "actual", scope: "authorized_http_mcp_catalogs" };
    } catch {
      return this.verificationFailed(id, grant, checkedAt);
    } finally { await client?.close().catch(() => {}); }
  }
  async verificationFailed(id:string,grant:GatewayGrant,checkedAt=new Date().toISOString()):Promise<GatewayVerification> {
    const evidence = { grantId: grant.grantId, actionIds: [...grant.actionIds], checkedAt,
      mode: "actual", status: "failed", reason: "gateway_verification_failed" };
    try { if (grant.actionIds.length) await this.agents.verifyGatewayAcceptance?.({ agentId: id, deliveryVersion: grant.deliveryVersion, evidence }); }
    catch { return { status: "failed", checkedAt, mode: "actual", reason: "gateway_verification_failed", evidenceSaved: false }; }
    return { status: "failed", checkedAt, mode: "actual", reason: "gateway_verification_failed" };
  }
  async handle(id: string, request: IncomingMessage, response: ServerResponse) {
    const { record, descriptor } = await this.authenticate(id, request), url = new URL(request.url!, `http://${request.headers.host}`);
    return this.dispatch(id, record, descriptor, url.pathname, url, request, response, false);
  }
  async handleUnified(request: IncomingMessage, response: ServerResponse, options: { prefix: string; publicUrl?: string | null }) {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const parsed = parseUnifiedGatewayPath(url.pathname, options.prefix);
      if (!parsed) throw fail("gateway_not_found", "接口不存在", 404);
      const { record, descriptor } = await this.authenticateUnified(parsed.id, request, options.publicUrl);
      await this.dispatch(parsed.id, record, descriptor, parsed.innerPath, url, request, response, true);
    } catch (error) {
      if (!response.headersSent) {
        const failure = publicFailure(error);
        json(response, failure.statusCode, failure.payload);
      } else {
        response.end();
      }
    }
  }
  private async dispatch(id: string, record: GatewayGrant, descriptor: GatewayDescriptor, pathname: string, url: URL, request: IncomingMessage, response: ServerResponse, unified = false) {
    const base = `/v1/agents/${id}`;
    if (pathname === `/mcp/${id}`) return this.mcp(id, record, descriptor, request, response, unified);
    if (pathname === `${base}/actions` && request.method === "GET") {
      return json(response, 200, { deliveryVersion: record.deliveryVersion, ...(record.conversationVersion ? { conversationVersion: record.conversationVersion } : {}),
        actions: descriptor.manifest.actions.filter((action) => record.actionIds.includes(action.id)).map(({ id, title, inputSchema, outputSchema }) => ({ id, title, inputSchema, outputSchema })) });
    }
    if (pathname === `${base}/turns` && request.method === "POST") {
      if (unified) this.consumeUnifiedRate(`sub:${id}`, this.unifiedMaxMutations);
      return json(response, 202, await this.submitTurn(id, record, await body(request)));
    }
    if (pathname === `${base}/tasks` && request.method === "POST") {
      if (unified) this.consumeUnifiedRate(`sub:${id}`, this.unifiedMaxMutations);
      return json(response, 202, await this.submit(id, record, await body(request)));
    }
    if (pathname === `${base}/tasks` && request.method === "GET") {
      if (url.searchParams.get("deliveryVersion") !== record.deliveryVersion) throw fail("delivery_changed", "读取任务需要当前交付版本", 409);
      const tasks = (await this.agents.applications.store.list(id, record.conversationVersion ? undefined : { scope: "private" })).filter(task => sharedTask(task, record));
      await this.currentGrant(id, record);
      return json(response, 200, { deliveryVersion: record.deliveryVersion, tasks: tasks.map(task => taskView(this.withProgress(task))) });
    }
    const artifact = pathname.match(new RegExp(`^${base}/tasks/([\\w-]{1,80})/artifacts/(0|[1-9]\\d*)$`));
    if (artifact && request.method === "GET") {
      if ([...url.searchParams.keys()].some((key) => !["deliveryVersion", "offset", "limit"].includes(key))) throw fail("invalid_request", "产物读取不接受文件路径或其他参数");
      const range = (key: string, fallback: number) => {
        const raw = url.searchParams.get(key);
        if (raw === null) return fallback;
        if (!/^(0|[1-9]\d*)$/.test(raw)) throw fail("invalid_artifact_range", "产物分页范围无效");
        return Number(raw);
      };
      return json(response, 200, await this.readArtifact(id, record, { taskId: artifact[1], artifactIndex: Number(artifact[2]),
        deliveryVersion: url.searchParams.get("deliveryVersion"), offset: range("offset", 0), limit: range("limit", ARTIFACT_PAGE_BYTES) }));
    }
    const match = pathname.match(new RegExp(`^${base}/tasks/([\\w-]{1,80})(?:/(cancel))?$`));
    if (match && request.method === "GET" && !match[2]) {
      if (url.searchParams.get("deliveryVersion") !== record.deliveryVersion) throw fail("delivery_changed", "读取任务需要当前交付版本", 409);
      return json(response, 200, taskView(await this.task(id, record, match[1])));
    }
    if (match && request.method === "POST" && match[2] === "cancel") return json(response, 200, await this.cancel(id, record, { ...await body(request), taskId: match[1] }));
    throw fail("gateway_not_found", "接口不存在", 404);
  }
  async mcp(id: string, grant: GatewayGrant, descriptor: GatewayDescriptor, request: IncomingMessage, response: ServerResponse, unified = false) {
    const server = new McpServer({ name: `NEUMA-${id}`, version: "1.0.0" });
    const version = { type: "string" as const, const: grant.deliveryVersion! }, taskInput = fromJsonSchema<UnknownRecord>({ type: "object", properties: { taskId: { type: "string" }, deliveryVersion: version }, required: ["taskId", "deliveryVersion"], additionalProperties: false });
    const result = (value: UnknownRecord): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value });
    const outputSchema = fromJsonSchema<UnknownRecord>({ type: "object", properties: { taskId: { type: "string" }, deliveryVersion: version, status: { type: "string" } }, required: ["taskId", "deliveryVersion", "status"], additionalProperties: true });
    const guarded = (operation: (input: UnknownRecord) => Promise<CallToolResult>) => async (input: UnknownRecord): Promise<CallToolResult> => { try { return await operation(input); } catch (error) {
      const rejected = publicInputContractFailure(error);
      if (rejected) return { isError: true, content: [{ type: "text", text: JSON.stringify(rejected) }] };
      throw new Error(taggedFailure(error) ? error.message : "接口操作未完成，请检查输入与智能体运行状态");
    } };
    for (const action of descriptor.manifest.actions.filter((item) => grant.actionIds.includes(item.id))) server.registerTool(`run_${action.id}`, {
      title: action.title || action.id, description: "提交已授权操作，返回任务编号；通过 get_task 查询进度与结果。",
      inputSchema: fromJsonSchema<UnknownRecord>({ type: "object", properties: { input: action.inputSchema as JsonSchemaType, mutationId: { type: "string", pattern: "^[A-Za-z0-9_-]{8,100}$" }, deliveryVersion: version }, required: ["input", "mutationId", "deliveryVersion"], additionalProperties: false }),
      outputSchema,
    }, guarded(async (input) => {
      if (unified) this.consumeUnifiedRate(`sub:${id}`, this.unifiedMaxMutations);
      return result(await this.submit(id, grant, { ...input, actionId: action.id }));
    }));
    if (grant.conversationVersion) {
      const agent = objectFields(descriptor.agent), profile = objectFields(agent.profile);
      const name = String(profile.name || agent.name || id);
      server.registerTool("ask_agent", { title: `委派给${name}`, description: `让${name}处理自然语言任务。${profile.description || ""} 返回 taskId 和 conversationId。用 get_task 读取回复和产物；追问时传回 conversationId。`,
        inputSchema: fromJsonSchema<UnknownRecord>({ type: "object", properties: {
          message: { type: "string", minLength: 1, maxLength: 12000 }, conversationId: { type: "string", pattern: "^[a-f0-9]{32}$" },
          files: { type: "array", maxItems: 10, items: { type: "object", properties: { name: { type: "string" }, data: { type: "string", description: "完整的 base64 文件内容" } }, required: ["name", "data"], additionalProperties: false } },
          mutationId: { type: "string", pattern: "^[A-Za-z0-9_-]{8,100}$", description: "同一轮重试沿用原值，新任务或追问使用新值" }, deliveryVersion: version,
        }, required: ["message", "mutationId", "deliveryVersion"], additionalProperties: false }), outputSchema,
      }, guarded(async input => {
        if (unified) this.consumeUnifiedRate(`sub:${id}`, this.unifiedMaxMutations);
        return result(await this.submitTurn(id, grant, input));
      }));
    }
    server.registerTool("get_task", { description: "读取本次授权创建的任务状态和结果。", inputSchema: taskInput, outputSchema }, guarded(async ({ taskId, deliveryVersion }) => {
      if (deliveryVersion !== grant.deliveryVersion) throw fail("delivery_changed", "任务版本已变化");
      return result(taskView(await this.task(id, grant, taskId)));
    }));
    server.registerTool("cancel_task", { description: "停止本次授权创建的任务；已经发生的外部操作不会撤回。", inputSchema: taskInput, outputSchema }, guarded(async (input) => result(await this.cancel(id, grant, input))));
    server.registerTool("read_artifact", { description: "分页读取当前授权任务登记的不可变产物快照；按nextOffset续读base64字节，并核对完整sha256和size。不能提供任意文件路径。",
      inputSchema: fromJsonSchema<UnknownRecord>({ type: "object", properties: { taskId: { type: "string" }, deliveryVersion: version,
        artifactIndex: { type: "integer", minimum: 0 }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: ARTIFACT_PAGE_BYTES } },
      required: ["taskId", "deliveryVersion", "artifactIndex"], additionalProperties: false }),
    }, guarded(async (input) => result(await this.readArtifact(id, grant, input))));
    const transport = new NodeStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: GATEWAY_REQUEST_BYTES });
    this.transports.add(transport);
    response.once("close", () => { this.transports.delete(transport); void transport.close(); void server.close(); });
    await server.connect(transport); await transport.handleRequest(request, response);
  }
  async stop(id: string) {
    const server = this.servers.get(id); if (!server) return;
    this.servers.delete(id); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  async resume() {
    await this.closePromise;
    if (this.permanent) throw fail("gateway_closed", "本机接口已随应用关闭");
    if (!this.suspended) { await this.ready; return; }
    this.closing = false; this.suspended = false; this.ready = this.restore(); await this.ready;
  }
  close({ permanent = false } = {}) {
    if (permanent) this.permanent = true;
    if (this.closePromise) return this.closePromise;
    this.closing = true; this.suspended = true;
    this.closePromise = (async () => {
      await this.ready.catch(() => {}); await Promise.allSettled([...this.queues.values()]);
      try { await this.turns?.interrupt(); }
      finally {
        await Promise.allSettled([...this.transports].map((transport) => transport.close()));
        await Promise.all([...this.servers.keys()].map((id) => this.stop(id)));
      }
    })().finally(() => { this.closePromise = null; });
    return this.closePromise;
  }
}
export { ServiceGateway as Gateway };
