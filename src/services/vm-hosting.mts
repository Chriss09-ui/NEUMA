import { randomUUID } from "node:crypto";
import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { agentId } from "../agents/agent-storage.mjs";
import { exportDelivery, hostingCandidates, receiveDelivery } from "../agents/agent-hosting.mjs";
import type { PrototypeAgents } from "../agents/agent-prototype.mjs";
import type { CloudScheduleSummary, CloudScheduleView, ScheduleView } from "../contracts/schedules.mjs";
import type { VmBinding, VmCachedOnline, VmOnlineView, VmRemoteAgent, VmRemoteGateway, VmView } from "../contracts/vm-hosting.mjs";
import { InputError } from "../requirements/core.mjs";
import { readJson, sendJson } from "../runtime/http-json.mjs";
import type { HttpRequest, HttpResponse } from "../runtime/http-port.mjs";
import { isArray, isInteger, objectFields } from "../runtime/type-boundary.mjs";
import { validateScheduleView, type Schedules } from "./schedules.mjs";
import { normalizeGatewayPublicUrl } from "./service-gateway.mjs";
import { atomicJSON, readJSON } from "./service-files.mjs";
import { openVmTunnel, vmTarget, type OpenTunnel, type VmTunnel } from "./vm-tunnel.mjs";
import { discoverFingerprint, vmLogin } from "./vm-ssh.mjs";
import { VmLoginStore } from "./vm-login.mjs";

const maxPackage = 64 * 1024 * 1024;
const identifier = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value);
const unavailable = (statusCode?: number) => Object.assign(
  new InputError("无法核对远端 NEUMA。请确认虚拟机已开启接收部署，且两端支持相同的托管协议。"),
  { reason: "vm_peer_unavailable", ...(statusCode !== undefined ? { statusCode } : {}) },
);
const changed = () => new InputError("绑定已变化，请刷新后重新确认目标虚拟机。");

function remoteGateway(input: unknown): VmRemoteGateway | undefined {
  if (input === undefined || input === null) return undefined;
  const { enabled, status, actionIds, conversationEnabled, deliveryVersion, availableDeliveryVersion, availableConversationVersion, availableActions } = objectFields(input);
  if (typeof enabled !== "boolean" || typeof status !== "string" || !isArray(actionIds) || typeof conversationEnabled !== "boolean" || !isArray(availableActions)) return undefined;
  const validActionIds = actionIds.filter((item): item is string => typeof item === "string" && item.length <= 120);
  const validActions = availableActions.flatMap(item => {
    const fields = objectFields(item);
    return typeof fields.id === "string" && typeof fields.title === "string"
      ? [{ id: fields.id.slice(0, 120), title: fields.title.slice(0, 200) }] : [];
  });
  return {
    enabled,
    status: status.slice(0, 40),
    actionIds: validActionIds,
    conversationEnabled,
    ...(typeof deliveryVersion === "string" ? { deliveryVersion } : {}),
    ...(typeof availableDeliveryVersion === "string" ? { availableDeliveryVersion } : {}),
    ...(typeof availableConversationVersion === "string" ? { availableConversationVersion } : {}),
    availableActions: validActions,
  };
}

function remoteAgent(input: unknown): VmRemoteAgent {
  const { id, name, revision, activity, blocked, gateway } = objectFields(input);
  if (typeof name !== "string" || name.length > 480 || !isInteger(revision) || revision < 1
    || typeof activity !== "string" || typeof blocked !== "string") throw unavailable();
  const parsedGateway = remoteGateway(gateway);
  return { id: agentId(id), name, revision, activity, blocked, ...(parsedGateway ? { gateway: parsedGateway } : {}) };
}

async function peerRequest(tunnel: VmTunnel, signal: AbortSignal, payload?: unknown) {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  if (body && Buffer.byteLength(body) > maxPackage) throw new InputError("托管包超过 64 MiB，未发送。");
  if (!tunnel.alive()) throw unavailable();
  try {
    const response = await fetch("http://127.0.0.1:" + tunnel.port + "/api/vm/peer", {
      headers: { "x-neuma-hosting": "1", "content-type": "application/json" },
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(body ? 120_000 : 5000)]),
      ...(body ? { method: "POST", body } : {})
    });
    const reader = response.body?.getReader();
    if (!reader) throw unavailable();
    const chunks: Buffer[] = [];
    let bytes = 0;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if ((bytes += chunk.value.length) > 2 * 1024 * 1024) { await reader.cancel(); throw unavailable(); }
      chunks.push(Buffer.from(chunk.value));
    }
    const rawText = Buffer.concat(chunks).toString("utf8");
    let reply: Record<string, unknown> = {};
    try { reply = objectFields(JSON.parse(rawText)); } catch { reply = {}; }
    if (!response.ok || !tunnel.alive()) {
      if (body && (response.status === 400 || response.status === 403 || response.status === 409) && typeof reply.error === "string") {
        const fields = objectFields(payload);
        const prefix = fields.schedule !== undefined || fields.gateway !== undefined ? "" : "虚拟机未接收：";
        throw new InputError(prefix + reply.error.slice(0, 180));
      }
      throw unavailable(response.status);
    }
    return reply;
  } catch (error) {
    if (error instanceof InputError) throw error;
    const fields = objectFields(payload);
    if (fields.schedule !== undefined) throw new InputError("未收到云端定时任务回执。请刷新后核对云端状态。");
    if (fields.gateway !== undefined) throw new InputError("未收到云端接口配置回执。请刷新后核对云端状态。");
    throw body ? new InputError("未收到部署回执。请重连并核对远端列表后再操作。") : unavailable();
  }
}

async function diagnoseTunnelPeerFailure(tunnel: VmTunnel, target: { port: number; auth?: string }, statusCode: number | undefined, signal: AbortSignal): Promise<string> {
  const forward = tunnel.forwardFailure?.();
  if (forward === "prohibited")
    return `SSH 已登录，但当前账号被服务器禁止了端口转发（administratively prohibited）。请改用允许回环转发的专用普通账号，或在服务器 sshd 中仅放行转发到 127.0.0.1:${target.port}。`;
  if (forward === "refused")
    return `SSH 登录和端口转发正常，但远端 127.0.0.1:${target.port} 没有服务监听。请在服务器上安装 NEUMA 并运行 neuma vm setup。`;
  if (tunnel.alive() && statusCode !== undefined) {
    try {
      const response = await fetch("http://127.0.0.1:" + tunnel.port + "/api/health", {
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      });
      const reader = response.body?.getReader();
      const chunks: Buffer[] = [];
      let bytes = 0;
      if (reader) {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.length;
          if (bytes > 65536) { await reader.cancel(); break; }
          chunks.push(Buffer.from(chunk.value));
        }
      }
      const text = Buffer.concat(chunks).toString("utf8");
      let health: Record<string, unknown> = {};
      try { health = objectFields(JSON.parse(text)); } catch { health = {}; }
      const isNeuma = objectFields(health.runtime).engine === "neuma" || objectFields(health.pi).engine === "neuma";
      if (isNeuma) {
        if (response.status === 503 || health.state === "starting")
          return "SSH 已连通，远端 NEUMA 正在启动中，请稍后重试。";
        if (statusCode === 403)
          return "SSH 和远端 NEUMA 均已连通，但远端未开启接收部署。请在服务器上运行 neuma vm setup（或设置 NEUMA_VM_RECEIVE=1）后重试。";
        if (statusCode === 404)
          return "SSH 和远端 NEUMA 均已连通，但远端版本不支持虚拟机托管协议 v1。请升级远端 NEUMA 后重试。";
        return "SSH 和远端 NEUMA 均已连通，但托管协议核对失败。请确认两端 NEUMA 版本一致。";
      }
      return `SSH 登录和端口转发正常，但远端 127.0.0.1:${target.port} 运行的不是 NEUMA 服务。请核对远端 NEUMA 端口。`;
    } catch { /* fall through to default diagnostic */ }
  }
  return target.auth !== "system"
    ? "SSH 已登录，但无法访问远端 NEUMA。请检查端口转发、远端服务和接收部署设置。"
    : "无法核对远端 NEUMA。请确认虚拟机已开启接收部署，且两端支持相同的托管协议。";
}

interface VmCacheRecord {
  version: 1;
  workspaceId: string;
  syncedAt: number;
  configured: boolean;
  hostOnly: boolean;
  publicUrl?: string;
  agents: VmRemoteAgent[];
  supported: boolean;
  schedules: ScheduleView | null;
  scheduleError?: string;
}

const emptyScheduleView = (): ScheduleView => ({ unread: 0, latest: null, agents: [], schedules: [], runs: [] });

function parseOptionalPublicUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try { return normalizeGatewayPublicUrl(value); } catch { return undefined; }
}

async function inspect(tunnel: VmTunnel, signal: AbortSignal, expected?: string) {
  const value = await peerRequest(tunnel, signal);
  if (value.protocol !== 1 || !identifier(value.workspaceId) || !isArray(value.agents)
    || typeof value.configured !== "boolean") throw unavailable(200);
  if (expected && value.workspaceId !== expected) throw new InputError("远端工作区已改变。请核对 SSH 目标，确认后解绑并重新绑定。");
  const agents = value.agents.map(remoteAgent);
  const publicUrl = parseOptionalPublicUrl(value.publicUrl);
  const hasScheduleError = typeof value.scheduleError === "string" && value.scheduleError.trim().length > 0;
  const parsedSchedules = value.schedules !== undefined ? validateScheduleView(value.schedules) : null;
  const supported = parsedSchedules !== null || hasScheduleError;
  const online: VmOnlineView = {
    port: tunnel.port,
    configured: value.configured,
    ...(value.hostOnly === true ? { hostOnly: true } : {}),
    ...(publicUrl ? { publicUrl } : {}),
    agents,
  };
  const cache: VmCacheRecord = {
    version: 1,
    workspaceId: value.workspaceId,
    syncedAt: Date.now(),
    configured: value.configured,
    hostOnly: value.hostOnly === true,
    ...(publicUrl ? { publicUrl } : {}),
    agents,
    supported,
    schedules: parsedSchedules,
    ...(hasScheduleError ? { scheduleError: String(value.scheduleError).slice(0, 200) } : {}),
  };
  return { workspaceId: value.workspaceId, online, cache };
}

function readCacheRecord(raw: unknown, expectedWorkspaceId: string): VmCacheRecord | null {
  try {
    const { version, workspaceId, syncedAt, configured, hostOnly, publicUrl, agents, supported, schedules, scheduleError } = objectFields(raw);
    if (version !== 1 || workspaceId !== expectedWorkspaceId || !isInteger(syncedAt) || syncedAt < 0
      || typeof configured !== "boolean" || !isArray(agents) || typeof supported !== "boolean") return null;
    const parsedAgents = agents.map(remoteAgent);
    const parsedPublicUrl = parseOptionalPublicUrl(publicUrl);
    const parsedSchedules = schedules === null || schedules === undefined ? null : validateScheduleView(schedules);
    return {
      version: 1,
      workspaceId,
      syncedAt,
      configured,
      hostOnly: hostOnly === true,
      ...(parsedPublicUrl ? { publicUrl: parsedPublicUrl } : {}),
      agents: parsedAgents,
      supported,
      schedules: parsedSchedules,
      ...(typeof scheduleError === "string" && scheduleError.trim() ? { scheduleError: scheduleError.slice(0, 200) } : {}),
    };
  } catch {
    return null;
  }
}

const PROXY_FORWARD_HEADERS = [
  "authorization", "content-type", "accept", "content-length", "transfer-encoding",
  "mcp-session-id", "mcp-protocol-version", "last-event-id", "user-agent",
] as const;

export class VmHosting {
  private tunnel: VmTunnel | undefined;
  private busy = false;
  private identity: Promise<string> | undefined;
  private readonly bindingFile: string;
  private readonly cacheFile: string;
  private readonly logins: VmLoginStore;
  private cache: VmCacheRecord | null = null;
  constructor(private readonly agents: PrototypeAgents, private readonly receiving: boolean,
    private readonly open: OpenTunnel = openVmTunnel, private readonly hostOnly = false,
    private readonly schedules: Schedules | null = null,
    private readonly gatewayPublicUrl: string | null = null) {
    this.bindingFile = join(agents.storage.dataDir, "vm-binding.json");
    this.cacheFile = join(agents.storage.dataDir, "vm-cache.json");
    this.logins = new VmLoginStore(agents.storage.dataDir);
  }

  close() { this.tunnel?.close(); this.tunnel = undefined; }

  private async saveCache(record: VmCacheRecord | null) {
    this.cache = record;
    try { await atomicJSON(this.cacheFile, record); } catch { /* Cache is best-effort offline snapshot. */ }
  }

  private async loadCache(workspaceId: string): Promise<VmCacheRecord | null> {
    if (this.cache && this.cache.workspaceId === workspaceId) return this.cache;
    const raw = await readJSON(this.cacheFile).catch(() => null);
    const parsed = raw === null ? null : readCacheRecord(raw, workspaceId);
    if (parsed) this.cache = parsed;
    return parsed;
  }

  private cachedOnlineFrom(record: VmCacheRecord | null): VmCachedOnline | null {
    if (!record) return null;
    return {
      syncedAt: record.syncedAt,
      configured: record.configured,
      ...(record.hostOnly ? { hostOnly: true } : {}),
      ...(record.publicUrl ? { publicUrl: record.publicUrl } : {}),
      agents: record.agents,
    };
  }

  async proxyGateway(request: IncomingMessage, response: ServerResponse, signal: AbortSignal) {
    if (this.hostOnly) return sendJson(response, 404, { error: "云端节点请直接访问 /gateway/ 路径。", reason: "gateway_not_found" });
    const tunnel = this.tunnel;
    if (!tunnel?.alive()) return sendJson(response, 503, { error: "云端虚拟机未连接，请先在本机 NEUMA 中连接虚拟机。", reason: "vm_offline" });
    let parsedUrl: URL;
    try { parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1"); }
    catch { return sendJson(response, 400, { error: "请求地址无效。", reason: "invalid_request" }); }
    if (!parsedUrl.pathname.startsWith("/cloud/gateway/v1/agents/") && !parsedUrl.pathname.startsWith("/cloud/gateway/mcp/")) {
      return sendJson(response, 404, { error: "云端接口路径无效。", reason: "gateway_not_found" });
    }
    const targetPath = parsedUrl.pathname.slice("/cloud".length) + parsedUrl.search;
    const headers: Record<string, string> = { host: `127.0.0.1:${tunnel.port}` };
    for (const key of PROXY_FORWARD_HEADERS) {
      const value = request.headers[key];
      if (typeof value === "string") headers[key] = value;
      else if (Array.isArray(value) && value.length) headers[key] = value.join(", ");
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        response.removeListener("close", onClose);
        resolve();
      };
      const upstream = httpRequest({
        hostname: "127.0.0.1",
        port: tunnel.port,
        method: request.method ?? "GET",
        path: targetPath,
        headers,
        agent: false,
      }, (upstreamRes) => {
        if (response.destroyed || response.writableEnded) { upstreamRes.resume(); finish(); return; }
        const outHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (v === undefined) continue;
          const lower = k.toLowerCase();
          if (lower === "connection" || lower === "keep-alive") continue;
          outHeaders[k] = v;
        }
        response.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
        upstreamRes.pipe(response);
        upstreamRes.once("end", finish);
        upstreamRes.once("error", () => { if (!response.writableEnded) response.end(); finish(); });
      });
      const onAbort = () => { upstream.destroy(); finish(); };
      const onClose = () => { if (!response.writableEnded) upstream.destroy(); finish(); };
      signal.addEventListener("abort", onAbort, { once: true });
      response.once("close", onClose);
      upstream.once("error", () => {
        if (!response.headersSent && !response.destroyed) {
          sendJson(response, 502, { error: "无法通过隧道访问云端接口，请检查虚拟机连接状态。", reason: "vm_gateway_unreachable" });
        } else if (!response.writableEnded && !response.destroyed) {
          response.end();
        }
        finish();
      });
      if (signal.aborted) { onAbort(); return; }
      request.pipe(upstream);
    });
  }

  private toCloudScheduleView(binding: VmBinding, connected: boolean, record: VmCacheRecord | null): CloudScheduleView {
    const view = record?.schedules ?? emptyScheduleView();
    return {
      bound: true,
      connected,
      supported: record ? record.supported : true,
      host: binding.host,
      bindingId: binding.bindingId,
      configured: record?.configured ?? false,
      ...(connected && this.tunnel?.alive() ? { remotePort: this.tunnel.port } : {}),
      ...(record ? { syncedAt: record.syncedAt } : {}),
      ...(record?.scheduleError ? { error: record.scheduleError } : {}),
      ...view,
    };
  }

  async cloudScheduleView(signal: AbortSignal): Promise<CloudScheduleView | null> {
    if (this.hostOnly) return null;
    let binding: VmBinding | null;
    try { binding = await this.binding(); } catch { return null; }
    if (!binding) return null;
    const tunnel = this.tunnel;
    if (tunnel?.alive()) {
      try {
        const result = await inspect(tunnel, signal, binding.workspaceId);
        await this.saveCache(result.cache);
        return this.toCloudScheduleView(binding, true, result.cache);
      } catch {
        this.close();
      }
    }
    const cached = await this.loadCache(binding.workspaceId);
    return this.toCloudScheduleView(binding, false, cached);
  }

  async cloudScheduleSummary(signal: AbortSignal): Promise<CloudScheduleSummary | null> {
    const full = await this.cloudScheduleView(signal);
    if (!full) return null;
    const { agents: _a, schedules: _s, runs: _r, ...summary } = full;
    return summary;
  }

  async changeCloudSchedule(input: Record<string, unknown>, signal: AbortSignal): Promise<CloudScheduleView> {
    if (this.hostOnly) throw new InputError("当前为云端托管节点，请直接管理当前工作空间的定时任务。");
    const binding = await this.binding();
    if (!binding) throw new InputError("尚未绑定云端虚拟机，请先在设置中绑定虚拟机。");
    if (typeof input.bindingId === "string" && input.bindingId !== binding.bindingId) throw changed();
    const tunnel = this.tunnel;
    if (!tunnel?.alive()) throw new InputError("云端虚拟机未连接，请先重连后再操作云端定时任务。");
    const cached = await this.loadCache(binding.workspaceId);
    if (cached && !cached.supported) {
      throw new InputError("远端 NEUMA 版本较旧，暂不支持在本机直接管理云端定时任务。请升级远端 NEUMA 后重试。");
    }
    const allowedKeys = ["action", "id", "ids", "title", "message", "agentId", "delivery", "frequency", "date", "time", "zone"] as const;
    const schedule: Record<string, unknown> = {};
    for (const key of allowedKeys) if (input[key] !== undefined) schedule[key] = input[key];
    const reply = await peerRequest(tunnel, signal, { protocol: 1, workspaceId: binding.workspaceId, schedule });
    const parsed = validateScheduleView(reply.schedules);
    if (reply.workspaceId !== binding.workspaceId || !parsed) {
      throw new InputError("远端 NEUMA 版本较旧或返回无效，无法在本机完成云端定时任务操作。");
    }
    const nextCache: VmCacheRecord = {
      version: 1,
      workspaceId: binding.workspaceId,
      syncedAt: Date.now(),
      configured: cached?.configured ?? false,
      hostOnly: cached?.hostOnly ?? false,
      agents: cached?.agents ?? [],
      supported: true,
      schedules: parsed,
    };
    await this.saveCache(nextCache);
    return this.toCloudScheduleView(binding, true, nextCache);
  }

  private async workspaceId() {
    const file = join(this.agents.storage.dataDir, "vm-workspace.json");
    const raw = await readJSON(file);
    if (raw !== null) {
      const { workspaceId, version } = objectFields(raw);
      if (version !== 1 || !identifier(workspaceId)) throw unavailable();
      return workspaceId;
    }
    const workspaceId = randomUUID();
    await atomicJSON(file, { version: 1, workspaceId });
    return workspaceId;
  }

  private async binding(): Promise<VmBinding | null> {
    const raw = await readJSON(this.bindingFile);
    if (raw === null) return null;
    const { version, workspaceId, bindingId, localPort, primary, remembered } = objectFields(raw);
    const target = vmTarget(raw);
    if (version !== 1 || !identifier(workspaceId) || !identifier(bindingId)
      || (remembered !== undefined && typeof remembered !== "boolean")
      || (target.auth === "system" ? remembered === true : !target.fingerprint)
      || (primary !== undefined && typeof primary !== "boolean")
      || !isInteger(localPort) || localPort < 1024 || localPort > 65535) throw changed();
    return { ...target, workspaceId, bindingId, localPort, primary: primary === true, remembered: remembered === true };
  }

  // Local NEUMA remains the creation studio; never hijack startup to redirect to the cloud host.
  async landing(_signal: AbortSignal, _localPort: string) {
    return null;
  }

  private async peer(request: HttpRequest, response: HttpResponse, signal: AbortSignal) {
    if (!this.receiving || request.headers.origin !== undefined || request.headers["x-neuma-hosting"] !== "1")
      return sendJson(response, 403, { error: "未开放虚拟机部署。" });
    const workspaceId = await (this.identity ??= this.workspaceId());
    if (request.method === "GET") {
      const { activities } = await this.agents.activitySnapshot();
      const status = new Map<string, string>();
      for (const item of activities) {
        if (!status.has(item.agentId) || item.status === "running"
          || item.status === "queued" && status.get(item.agentId) !== "running") status.set(item.agentId, item.status);
      }
      for (const { task } of this.agents.applications.running.values()) status.set(task.agentId, "running");
      const candidates = hostingCandidates(this.agents);
      const agents = await Promise.all(candidates.map(async agent => {
        let gateway: VmRemoteGateway | undefined;
        if (this.agents.gateway) {
          try { gateway = await this.agents.gateway.capabilitySummary(agent.id); } catch { /* ignore individual gateway read issue */ }
        }
        return { ...agent, activity: status.get(agent.id) ?? "idle", ...(gateway ? { gateway } : {}) };
      }));
      let schedules: ScheduleView | undefined;
      let scheduleError: string | undefined;
      if (this.schedules) {
        try { schedules = this.schedules.view(); }
        catch (error) { scheduleError = error instanceof InputError ? error.message : "远端定时任务暂时不可用。"; }
      }
      return sendJson(response, 200, {
        protocol: 1, workspaceId, agents, configured: !!this.agents.config.llmConfigured, hostOnly: this.hostOnly,
        ...(this.gatewayPublicUrl ? { publicUrl: this.gatewayPublicUrl } : {}),
        ...(schedules ? { schedules } : {}),
        ...(scheduleError ? { scheduleError } : {}),
      });
    }
    if (request.method !== "POST") return sendJson(response, 405, { error: "请求方式无效。" });
    const body = await readJson(request, maxPackage);
    if (body.protocol !== 1 || body.workspaceId !== workspaceId) throw changed();
    if (body.schedule !== undefined) {
      if (!this.schedules) return sendJson(response, 403, { error: "远端未开启定时任务服务。" });
      const schedules = await this.schedules.change(objectFields(body.schedule));
      return sendJson(response, 200, { workspaceId, schedules });
    }
    if (body.gateway !== undefined) {
      const gatewayService = this.agents.gateway;
      if (!gatewayService) return sendJson(response, 403, { error: "远端未开启对外接口网关。" });
      const req = objectFields(body.gateway);
      const targetId = agentId(req.id);
      if (req.action === "revoke") {
        await gatewayService.revoke(targetId);
        return sendJson(response, 200, { workspaceId, gateway: await gatewayService.capabilitySummary(targetId) });
      }
      if (req.action !== "configure") throw new InputError("未知的远端接口操作。");
      const summary = await gatewayService.capabilitySummary(targetId);
      const rawActionIds = isArray(req.actionIds) ? req.actionIds.filter((item): item is string => typeof item === "string") : [];
      const includeConversation = req.includeConversation === true;
      const conversationVersion = includeConversation ? summary.availableConversationVersion : undefined;
      if (includeConversation && !conversationVersion) throw new InputError("该远端助手当前暂不支持对话接口，请确认已部署并激活。");
      const deliveryVersion = summary.availableDeliveryVersion || conversationVersion;
      if (!deliveryVersion) throw new InputError("该远端助手尚未就绪，暂无法开启对外接口。");
      if (!rawActionIds.length && !conversationVersion) throw new InputError("请至少选择一项允许开放的对话或动作能力。");
      const configured = await gatewayService.configure(targetId, {
        actionIds: rawActionIds,
        deliveryVersion,
        ...(conversationVersion ? { conversationVersion } : {}),
      });
      return sendJson(response, 200, { workspaceId, token: configured.token, gateway: await gatewayService.capabilitySummary(targetId) });
    }
    const receipt = await receiveDelivery(this.agents, body.delivery, signal);
    return sendJson(response, 200, { ...receipt, workspaceId });
  }

  async route(path: string, request: HttpRequest, response: HttpResponse, signal: AbortSignal) {
    if (path === "/api/vm/peer") return this.peer(request, response, signal);
    if (path !== "/api/vm" || request.method !== "POST") return sendJson(response, 404, { error: "托管入口无效。" });
    const body = await readJson(request, 96 * 1024);
    if (this.busy) throw new InputError("正在处理虚拟机操作，请稍后刷新。");
    this.busy = true;
    try {
      if (body.action === "fingerprint") {
        if (await this.binding()) throw changed();
        return sendJson(response, 200, { fingerprint: await discoverFingerprint(vmTarget(body), signal) });
      }
      return sendJson(response, 200, await this.control(body, signal));
    }
    finally { this.busy = false; }
  }

  private async control(body: Record<string, unknown>, signal: AbortSignal): Promise<VmView> {
    const binding = await this.binding();
    const view: VmView = { receiving: this.receiving, hostOnly: this.hostOnly, canRemember: process.platform === "darwin",
      binding, local: hostingCandidates(this.agents), online: null };
    const action = body.action;
    if (action === "status" && !binding) return view;
    if (action === "bind" || action === "reconnect") {
      if (action === "bind" ? !!binding : !binding || binding.bindingId !== body.bindingId) throw changed();
      if (binding && this.tunnel?.alive()) return this.control({ action: "status" }, signal);
      const target = binding ?? vmTarget(body);
      const login = binding?.remembered ? await this.logins.load(binding) : vmLogin(target, body.login);
      const remember = !binding && body.remember === true;
      if (remember && (!view.canRemember || !login)) throw new InputError("当前登录方式不支持保存，请关闭记住登录信息。");
      const tunnel = await this.open(target, signal, binding?.localPort, login);
      try {
        const { workspaceId, online, cache } = await inspect(tunnel, signal, binding?.workspaceId);
        if (workspaceId === await (this.identity ??= this.workspaceId())) throw new InputError("不能将当前工作区绑定给自己。");
        signal.throwIfAborted();
        if (!binding) {
          const bindingId = remember && login ? await this.logins.save(target, login) : randomUUID();
          view.binding = { ...target, workspaceId, localPort: tunnel.port, bindingId, primary: false, remembered: remember };
          try {
            signal.throwIfAborted();
            await atomicJSON(this.bindingFile, { version: 1, ...view.binding });
          } catch (error) {
            if (remember) await this.logins.remove(bindingId);
            throw error;
          }
        }
        await this.saveCache(cache);
        this.close();
        this.tunnel = tunnel;
        return { ...view, online };
      } catch (error) {
        if (error instanceof InputError && error.reason === "vm_peer_unavailable") {
          const rawStatus = objectFields(error).statusCode;
          const statusCode = typeof rawStatus === "number" ? rawStatus : undefined;
          const diagnosed = await diagnoseTunnelPeerFailure(tunnel, target, statusCode, signal);
          tunnel.close();
          throw new InputError(diagnosed);
        }
        tunnel.close();
        throw error;
      }
    }
    if (!binding || action !== "status" && body.bindingId !== binding.bindingId) throw changed();
    if (action === "primary" && body.primary === false) {
      view.binding = { ...binding, primary: false };
      await atomicJSON(this.bindingFile, { version: 1, ...view.binding });
      return this.control({ action: "status" }, signal);
    }
    if (action === "unbind") {
      if (binding.remembered) await this.logins.remove(binding.bindingId);
      await atomicJSON(this.bindingFile, null);
      await this.saveCache(null);
      this.close();
      return { ...view, binding: null, cachedOnline: null };
    }
    const tunnel = this.tunnel;
    if (action === "status" && !tunnel?.alive()) {
      const cached = await this.loadCache(binding.workspaceId);
      return { ...view, cachedOnline: this.cachedOnlineFrom(cached) };
    }
    if (!tunnel?.alive()) throw unavailable();
    try {
      const inspected = await inspect(tunnel, signal, binding.workspaceId);
      await this.saveCache(inspected.cache);
      view.online = inspected.online;
    } catch {
      this.close();
      const cached = await this.loadCache(binding.workspaceId);
      return { ...view, cachedOnline: this.cachedOnlineFrom(cached), problem: "已失去连接，请重新连接并核对远端工作区。" };
    }
    if (action === "status") return view;
    if (action === "primary" && body.primary === true)
      throw new InputError("云端仅用于托管已交付助手，制作与主工作空间固定保留在本机。");
    if (action === "gateway_configure" || action === "gateway_revoke") {
      const id = agentId(body.id);
      if (!view.online.agents.some(agent => agent.id === id)) throw new InputError("远端尚未部署这个助手，请先部署到云端。");
      const gatewayPayload = action === "gateway_revoke"
        ? { action: "revoke", id }
        : {
          action: "configure",
          id,
          actionIds: isArray(body.actionIds) ? body.actionIds.filter((item): item is string => typeof item === "string") : [],
          includeConversation: body.includeConversation === true,
        };
      const reply = await peerRequest(tunnel, signal, { protocol: 1, workspaceId: binding.workspaceId, gateway: gatewayPayload });
      if (reply.workspaceId !== binding.workspaceId) throw unavailable();
      if (action === "gateway_configure" && typeof reply.token !== "string") {
        throw new InputError("远端 NEUMA 版本较旧，请升级远端后再从本机开启云端对外接口。");
      }
      const afterGateway = await inspect(tunnel, signal, binding.workspaceId);
      await this.saveCache(afterGateway.cache);
      view.online = afterGateway.online;
      return action === "gateway_configure" ? { ...view, gatewayToken: String(reply.token) } : view;
    }
    if (action !== "deploy") throw new InputError("未知的托管操作。");
    const id = agentId(body.id);
    const existingRemote = view.online.agents.find(agent => agent.id === id);
    if (existingRemote) {
      if (typeof body.revision !== "number" || body.revision <= existingRemote.revision)
        throw new InputError("远端已是版本 " + existingRemote.revision + "，仅支持部署更高版本以升级。");
      if (existingRemote.activity === "running" || existingRemote.activity === "queued")
        throw new InputError("远端助手正在执行任务，请等待完成后再升级版本。");
    }
    const delivery = await exportDelivery(this.agents, id, body.revision);
    const receipt = await peerRequest(tunnel, signal, { protocol: 1, workspaceId: binding.workspaceId, delivery });
    if (receipt.workspaceId !== binding.workspaceId || receipt.id !== id || receipt.revision !== body.revision) throw unavailable();
    const afterDeploy = await inspect(tunnel, signal, binding.workspaceId);
    await this.saveCache(afterDeploy.cache);
    view.online = afterDeploy.online;
    if (!view.online.agents.some(agent => agent.id === id && agent.revision === body.revision)) throw unavailable();
    return view;
  }
}
