import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { agentId } from "../agents/agent-storage.mjs";
import { exportDelivery, hostingCandidates, receiveDelivery } from "../agents/agent-hosting.mjs";
import type { PrototypeAgents } from "../agents/agent-prototype.mjs";
import type { VmBinding, VmRemoteAgent, VmView } from "../contracts/vm-hosting.mjs";
import { InputError } from "../requirements/core.mjs";
import { readJson, sendJson } from "../runtime/http-json.mjs";
import type { HttpRequest, HttpResponse } from "../runtime/http-port.mjs";
import { isArray, isInteger, objectFields } from "../runtime/type-boundary.mjs";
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

function remoteAgent(input: unknown): VmRemoteAgent {
  const { id, name, revision, activity, blocked } = objectFields(input);
  if (typeof name !== "string" || name.length > 480 || !isInteger(revision) || revision < 1
    || typeof activity !== "string" || typeof blocked !== "string") throw unavailable();
  return { id: agentId(id), name, revision, activity, blocked };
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
      if (body && response.status === 400 && typeof reply.error === "string")
        throw new InputError("虚拟机未接收：" + reply.error.slice(0, 180));
      throw unavailable(response.status);
    }
    return reply;
  } catch (error) {
    if (error instanceof InputError) throw error;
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

async function inspect(tunnel: VmTunnel, signal: AbortSignal, expected?: string) {
  const value = await peerRequest(tunnel, signal);
  if (value.protocol !== 1 || !identifier(value.workspaceId) || !isArray(value.agents)
    || typeof value.configured !== "boolean") throw unavailable(200);
  if (expected && value.workspaceId !== expected) throw new InputError("远端工作区已改变。请核对 SSH 目标，确认后解绑并重新绑定。");
  return { workspaceId: value.workspaceId, online: { port: tunnel.port, configured: value.configured, agents: value.agents.map(remoteAgent) } };
}

export class VmHosting {
  private tunnel: VmTunnel | undefined;
  private busy = false;
  private identity: Promise<string> | undefined;
  private readonly bindingFile: string;
  private readonly logins: VmLoginStore;
  constructor(private readonly agents: PrototypeAgents, private readonly receiving: boolean,
    private readonly open: OpenTunnel = openVmTunnel) {
    this.bindingFile = join(agents.storage.dataDir, "vm-binding.json");
    this.logins = new VmLoginStore(agents.storage.dataDir);
  }

  close() { this.tunnel?.close(); this.tunnel = undefined; }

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

  async landing(signal: AbortSignal, localPort: string) {
    const fallback = "/?local=1&offline=1#settings";
    try {
      const binding = await this.binding();
      if (!binding?.primary) return null;
      if (this.busy) return fallback;
      this.busy = true;
      try {
        const view = await this.control({ action: "reconnect", bindingId: binding.bindingId }, signal);
        if (!view.online || !view.binding?.primary) return fallback;
        return "http://127.0.0.1:" + view.online.port + "/?vm=1&from=" + localPort;
      } finally { this.busy = false; }
    } catch { return fallback; }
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
      const agents = hostingCandidates(this.agents).map(agent => ({ ...agent, activity: status.get(agent.id) ?? "idle" }));
      return sendJson(response, 200, { protocol: 1, workspaceId, agents, configured: !!this.agents.config.llmConfigured });
    }
    if (request.method !== "POST") return sendJson(response, 405, { error: "请求方式无效。" });
    const body = await readJson(request, maxPackage);
    if (body.protocol !== 1 || body.workspaceId !== workspaceId) throw changed();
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
    const view: VmView = { receiving: this.receiving, canRemember: process.platform === "darwin",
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
        const { workspaceId, online } = await inspect(tunnel, signal, binding?.workspaceId);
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
      this.close();
      return { ...view, binding: null };
    }
    const tunnel = this.tunnel;
    if (action === "status" && !tunnel?.alive()) return view;
    if (!tunnel?.alive()) throw unavailable();
    try {
      view.online = (await inspect(tunnel, signal, binding.workspaceId)).online;
    } catch {
      this.close();
      return { ...view, problem: "已失去连接，请重新连接并核对远端工作区。" };
    }
    if (action === "status") return view;
    if (action === "primary" && body.primary === true) {
      view.binding = { ...binding, primary: true };
      await atomicJSON(this.bindingFile, { version: 1, ...view.binding });
      return view;
    }
    if (action !== "deploy") throw new InputError("未知的托管操作。");
    const id = agentId(body.id);
    if (view.online.agents.some(agent => agent.id === id)) throw new InputError("远端已有相同编号的助手，未覆盖。");
    const delivery = await exportDelivery(this.agents, id, body.revision);
    const receipt = await peerRequest(tunnel, signal, { protocol: 1, workspaceId: binding.workspaceId, delivery });
    if (receipt.workspaceId !== binding.workspaceId || receipt.id !== id || receipt.revision !== body.revision) throw unavailable();
    view.online = (await inspect(tunnel, signal, binding.workspaceId)).online;
    if (!view.online.agents.some(agent => agent.id === id && agent.revision === body.revision)) throw unavailable();
    return view;
  }
}
