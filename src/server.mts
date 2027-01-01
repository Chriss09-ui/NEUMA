import { ConversationController } from "./runtime/conversation-controller.mjs";
import { queueScope } from "./runtime/conversation-queue.mjs";
import { latestAgentDraft } from "./main/main-store.mjs";
import { readJson, sendJson } from "./runtime/http-json.mjs";
import type { ServerAgents, ServerProjects, ServerPromptPort, ServerMainPort, ServerCollaborationPort } from "./server-port.mjs";
import type { SkillRoutePort } from "./skills/skill-api.mjs";
import type { OpenTunnel } from "./services/vm-tunnel.mjs";
import { VmHosting } from "./services/vm-hosting.mjs";
import { sanitizeRemoteTarget, VmHostAuth, VmHostAuthError } from "./services/vm-host-auth.mjs";
import { isLoopbackHostHeader, normalizeGatewayPublicUrl } from "./services/service-gateway.mjs";
import { Schedules, scheduleHost } from "./services/schedules.mjs";
import type { HttpRequest, HttpResponse } from "./runtime/http-port.mjs";
import { Writable } from "node:stream";
import { type IncomingMessage, ServerResponse as NodeServerResponse } from "node:http";
import { objectFields } from "./runtime/type-boundary.mjs";
import type { RawMaterial } from "./contracts/material.mjs";
import type { ProviderConfig, Providers } from "./requirements/requirement-provider-port.mjs";
import type { Progress } from "./runtime/execution-port.mjs";
type RequirementTurnResult = Awaited<ReturnType<RequirementSessions["turn"]>>;
type ProcessRequirement = (body: unknown, options?: Parameters<RequirementSessions["turn"]>[2]) => Promise<RequirementTurnResult>;
type PromptPort = ServerPromptPort;
export interface RequestHandlerOptions {
  vmReceive?: boolean; vmHostOnly?: boolean; vmHostSecret?: string | null; vmPairingKeySource?: () => Promise<Buffer>;
  gatewayPublicUrl?: string | null; openVmTunnel?: OpenTunnel;
  config?: Partial<ProviderConfig>; providers?: Providers; dataDir?: string; envPath?: string; cwd?: string; port?: number; instanceId?: string | null;
  pickProjectFolder?: ReturnType<typeof createProjectFolderPicker>; projects?: ServerProjects; skillManager?: SkillRoutePort;
  pickSkillFolder?: ReturnType<typeof createProjectFolderPicker>; modelConnectionTester?(config: Partial<ProviderConfig>, body: Record<string, unknown>, options: { signal: AbortSignal }): unknown | Promise<unknown>;
  agentModelConnectionTester?(config: Partial<ProviderConfig>, body: Record<string, unknown>, options: { signal: AbortSignal }): unknown | Promise<unknown>;
  jevConnectionTester?(config: Partial<ProviderConfig>, body: Record<string, unknown>, options: { signal: AbortSignal }): unknown | Promise<unknown>;
  projectAgent?: ServerPromptPort; prototypeAgents?: ServerAgents; requirementSessions?: RequirementSessions;
  collaboration?: ServerCollaborationPort; mainAgent?: ServerMainPort;
}
export interface RequestHandler { (request: HttpRequest, response: HttpResponse): Promise<unknown>; ready: Promise<void>; dispose(): Promise<void> }
import { createServer } from "node:http";
import { constants } from "node:fs";
import { open, readFile, realpath } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { InputError, ProviderError } from "./requirements/core.mjs";
import { RequirementSessions } from "./requirements/requirement-sessions.mjs";
import { REQUIREMENT_REQUEST_MAX_BYTES } from "./requirements/requirement-limits.mjs";
import { getProviderConfig, makeProviders } from "./requirements/providers.mjs";
import { createRequirementSystemVerifier } from "./agents/requirement-verification.mjs";
import { ProjectManager } from "./projects/projects.mjs";
import { createProjectFolderPicker } from "./projects/project-folder-picker.mjs";
import { ProjectAgent, createProjectAnalyzer } from "./projects/project-agent.mjs";
import { PrototypeAgents } from "./agents/agent-prototype.mjs";
import { configEnv, settingsUpdates, settingsView, writeEnvFile } from "./settings.mjs";
import { testAgentModelConnection, testJevConnection, testModelConnection } from "./model-connection.mjs";
import { APP_VERSION } from "./app-metadata.mjs";
import { SkillManager } from "./skills/skill-manager.mjs";
import { routeSkills } from "./skills/skill-api.mjs";
import { CollaborationService } from "./collaboration/groups.mjs";
import { routeCollaboration } from "./collaboration/collaboration-api.mjs";
import { MainAgent } from "./main/main-agent.mjs";
import { MAX_MATERIAL_BYTES } from "./materials/material-formats.mjs";
import { routeApplication } from "./applications/application-api.mjs";
import { publicInputContractFailure } from "./applications/application-errors.mjs";
import { routeServices } from "./services/service-api.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KATEX_ROOT = dirname(fileURLToPath(import.meta.resolve("katex")));
const VENDOR = new Map<string, [string, string]>([
  ["/vendor/marked.mjs", [fileURLToPath(import.meta.resolve("marked")), "text/javascript; charset=utf-8"]],
  ["/vendor/katex/katex.mjs", [resolve(KATEX_ROOT, "katex.mjs"), "text/javascript; charset=utf-8"]],
  ["/vendor/katex/katex.min.css", [resolve(KATEX_ROOT, "katex.min.css"), "text/css; charset=utf-8"]],
]);
const FONT_TYPES = { woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf" };

function vendorAsset(path: string): [string, string] | null {
  const fixed = VENDOR.get(path);
  if (fixed) return fixed;
  const font = /^\/vendor\/katex\/fonts\/(KaTeX_[A-Za-z0-9_-]+\.(woff2|woff|ttf))$/.exec(path);
  return font ? [resolve(KATEX_ROOT, "fonts", font[1]!), FONT_TYPES[font[2] as keyof typeof FONT_TYPES]] : null;
}

const PUBLIC = new Map<string, [string, string]>([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/conversation-queue.js", ["conversation-queue.js", "text/javascript; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/page-elements.js", ["page-elements.js", "text/javascript; charset=utf-8"]],
  ["/library-selection.js", ["library-selection.js", "text/javascript; charset=utf-8"]],
  ["/confirm-dialog.js", ["confirm-dialog.js", "text/javascript; charset=utf-8"]],
  ["/ui-types.js", ["ui-types.js", "text/javascript; charset=utf-8"]],
  ["/agents.js", ["agents.js", "text/javascript; charset=utf-8"]],
  ["/agent-conversations.js", ["agent-conversations.js", "text/javascript; charset=utf-8"]],
  ["/agent-runtime.js", ["agent-runtime.js", "text/javascript; charset=utf-8"]],
  ["/operation-view.js", ["operation-view.js", "text/javascript; charset=utf-8"]],
  ["/agent-attachments.js", ["agent-attachments.js", "text/javascript; charset=utf-8"]],
  ["/agent-build-view.js", ["agent-build-view.js", "text/javascript; charset=utf-8"]],
  ["/agent-details.js", ["agent-details.js", "text/javascript; charset=utf-8"]],
  ["/agent-details-view.js", ["agent-details-view.js", "text/javascript; charset=utf-8"]],
  ["/artifact-download.js", ["artifact-download.js", "text/javascript; charset=utf-8"]],
  ["/agent-avatar.js", ["agent-avatar.js", "text/javascript; charset=utf-8"]],
  ["/group-avatar.js", ["group-avatar.js", "text/javascript; charset=utf-8"]],
  ["/select-menu.js", ["select-menu.js", "text/javascript; charset=utf-8"]],
  ["/agent-avatar-motion.js", ["agent-avatar-motion.js", "text/javascript; charset=utf-8"]],
  ["/assets/brand/neuma-mark.png", ["assets/brand/neuma-mark.png", "image/png"]],
  ["/assets/avatars/core.png", ["assets/avatars/core.png", "image/png"]],
  ...["cut", "shield", "trapezoid", "disc", "diamond", "pentagon"].map((shape): [string, [string, string]] =>
    [`/assets/avatars/${shape}-mask.png`, [`assets/avatars/${shape}-mask.png`, "image/png"]]),
  ["/state.js", ["state.js", "text/javascript; charset=utf-8"]],
  ["/shell.js", ["shell.js", "text/javascript; charset=utf-8"]],
  ["/panel-resize.js", ["panel-resize.js", "text/javascript; charset=utf-8"]],
  ["/sidebar-history.js", ["sidebar-history.js", "text/javascript; charset=utf-8"]],
  ["/sidebar-motion.js", ["sidebar-motion.js", "text/javascript; charset=utf-8"]],
  ["/settings.js", ["settings.js", "text/javascript; charset=utf-8"]],
  ["/vm-hosting.js", ["vm-hosting.js", "text/javascript; charset=utf-8"]],
  ["/schedules.js", ["schedules.js", "text/javascript; charset=utf-8"]],
  ["/skills.js", ["skills.js", "text/javascript; charset=utf-8"]],
  ["/skills-view.js", ["skills-view.js", "text/javascript; charset=utf-8"]],
  ["/projects.js", ["projects.js", "text/javascript; charset=utf-8"]],
  ["/project-view.js", ["project-view.js", "text/javascript; charset=utf-8"]],
  ["/runtime.js", ["runtime.js", "text/javascript; charset=utf-8"]],
  ["/runtime-view.js", ["runtime-view.js", "text/javascript; charset=utf-8"]],
  ["/chat-ui.js", ["chat-ui.js", "text/javascript; charset=utf-8"]],
  ["/chat-quotes.js", ["chat-quotes.js", "text/javascript; charset=utf-8"]],
  ["/chat-quote-view.js", ["chat-quote-view.js", "text/javascript; charset=utf-8"]],
  ...["flowchart", "flowchart-data", "flowchart-layout", "flowchart-graph"].map((name): [string, [string, string]] => [`/${name}.js`, [`${name}.js`, "text/javascript; charset=utf-8"]]),
  ["/rich-text.js", ["rich-text.js", "text/javascript; charset=utf-8"]],
  ...["collaboration-api", "group-view", "group-materials", "group-capabilities", "group-decisions", "group-context", "group-context-items", "group-mention-composer", "groups", "main-agent", "main-context", "main-materials"].map((name): [string, [string, string]] => [`/${name}.js`, [`${name}.js`, "text/javascript; charset=utf-8"]]),
  ...["application-api", "application-bridge", "application-context", "application-assistant", "application-tasks", "application-workspace", "agent-connections", "agent-cloud", "agent-services"].map((name): [string, [string, string]] => [`/${name}.js`, [`${name}.js`, "text/javascript; charset=utf-8"]]),
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
]);

function safeFailure(error: unknown, config: Partial<ProviderConfig>) {
  const inputContract = publicInputContractFailure(error);
  if (inputContract) return { status: 400, payload: { ...inputContract,
    diagnostic: { stage: "input", reason: inputContract.reason, providerModel: config.model || null } } };
  if (error instanceof InputError && ["input_contract_rejected", "output_contract_failed"].includes(error.reason ?? "")) {
    const output = error.reason === "output_contract_failed";
    return { status: output ? 500 : 400, payload: {
      error: output ? "操作执行结果不符合交付契约，请检查或重新生成当前版本" : "输入不符合操作契约",
      reason: error.reason, diagnostic: { stage: output ? "application" : "input", reason: error.reason, providerModel: config.model || null },
    } };
  }
  const stateReason = error instanceof InputError && ["conversation_conflict", "conversation_deleted", "group_deleted", "conversation_schema_upgrade_required", "requirement_conflict", "requirement_version_conflict", "memory_conflict"].includes(error.reason ?? "") ? error.reason : null;
  const inputReason = error instanceof InputError && ["requirement_not_ready", "requirement_confirmation_context", "input_rejected"].includes(error.reason ?? "") ? error.reason : null;
  const conflict = error instanceof InputError && (error.code === "SKILL_CONFLICT" || stateReason || ["collaboration_conflict", "main_conflict", "application_conflict", "connection_conflict"].includes(error.reason ?? ""));
  const status = conflict ? 409 : error instanceof InputError ? 400 : error instanceof ProviderError ? 502 : 500;
  const message = error instanceof InputError || error instanceof ProviderError ? error.message : "服务暂时无法处理，请重试";
  const diagnostic = error instanceof ProviderError || (error instanceof InputError && error.code === "PROJECT_ADD_FAILED" && error.diagnostic) ? error.diagnostic : error instanceof InputError
    ? { stage: "input", reason: inputReason ?? "invalid_request" } : { stage: "server", reason: "internal_error" };
  return { status, payload: { error: message, diagnostic: { ...objectFields(diagnostic), providerModel: config.model || null },
    ...(inputReason || stateReason ? { reason: inputReason ?? stateReason } : {}),
    ...(error instanceof InputError && ["PROJECT_REMOVE_STOP_FAILED", "SKILL_CONFLICT"].includes(String(error.code)) ? { code: error.code } : {}) } };
}

const inlineMaterialTypes = new Set(["application/pdf", "image/png", "image/jpeg", "image/webp", "image/gif", "image/tiff"]);
const binaryHeaders = (name: string, mimeType: string, download = false) => ({
  "content-type": inlineMaterialTypes.has(mimeType) ? mimeType : "application/octet-stream",
  "content-disposition": `${download || !inlineMaterialTypes.has(mimeType) ? "attachment" : "inline"}; filename="attachment"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)}`,
  "cache-control": "no-store", "x-content-type-options": "nosniff",
  "content-security-policy": "sandbox; default-src 'none'",
});

async function sendMaterialFile(response: HttpResponse, file: RawMaterial, download: boolean, signal?: AbortSignal) {
  const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (info.size > MAX_MATERIAL_BYTES) throw new InputError("材料超过 20 MiB，请缩小文件后重新上传");
    if (!info.isFile() || info.nlink !== 1 || info.size !== file.size)
      throw new InputError("材料原文件已改变或无法读取，请重新上传");
    signal?.throwIfAborted();
    response.writeHead(200, { ...binaryHeaders(file.name, file.mimeType, download), "content-length": info.size });
    if (!(response instanceof Writable || response instanceof NodeServerResponse)) throw new TypeError("材料响应必须是可写流");
    await pipeline(handle.createReadStream({ autoClose: false }), response, { signal });
  } finally { await handle.close(); }
}

async function streamProjectReply(queues: ConversationController, domain: "agent" | "project", response: HttpResponse, agent: PromptPort, body: Record<string, unknown>, config: Partial<ProviderConfig>, signal?: AbortSignal) {
  response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.flushHeaders?.();
  const write = (event: unknown) => {
    if (!signal?.aborted && !response.destroyed && !response.writableEnded) response.write!(`${JSON.stringify(event)}\n`);
  };
  const disconnected = () => {
    if (!body.queue && !response.writableEnded) void agent.cancel!(body.sessionId as string).catch(() => {});
  };
  response.on!("close", disconnected);
  try {
    if (response.destroyed) return;
    signal?.throwIfAborted();
    const result = body.queue
      ? await queues.execute(domain, body, (input, progress, options) => agent.prompt!(input, progress, options), write)
      : await agent.prompt!(body, write, { signal });
    write({ type: "done", result });
  } catch (error) {
    write({ type: "error", ...safeFailure(error, config).payload });
  } finally {
    response.removeListener!("close", disconnected);
    response.end();
  }
}

async function streamProjectSetup(response: HttpResponse, action: (options: { signal: AbortSignal; onProgress: Progress }) => Promise<unknown>, config: Partial<ProviderConfig>, externalSignal?: AbortSignal) {
  const controller = new AbortController();
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
  const disconnected = () => { if (!response.writableEnded) controller.abort(); };
  response.on!("close", disconnected);
  response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
  response.flushHeaders?.();
  const write = (event: unknown) => {
    if (!controller.signal.aborted && !response.destroyed && !response.writableEnded) response.write!(`${JSON.stringify(event)}\n`);
  };
  try {
    if (response.destroyed) return;
    signal.throwIfAborted();
    write({ type: "status", label: "正在添加并检查项目…" });
    const project = await action({ signal, onProgress: write });
    write({ type: "done", result: { project } });
  } catch (error) { write({ type: "error", ...safeFailure(error, config).payload }); }
  finally { response.removeListener!("close", disconnected); response.end(); }
}

function requirementReply(result: RequirementTurnResult) {
  if (typeof result.reply === "string" && result.reply) return result.reply;
  if (result.confirmed) return `需求已确认。保存成功后将提交制作。\n${result.summary}`;
  if (result.status === "ready") return `我整理出的需求是：\n${result.summary}\n\n${result.confirmationQuestion}`;
  return `${result.summary}\n\n${result.question}`;
}

async function buildAgentReply(request: HttpRequest, response: HttpResponse, agents: Pick<ServerAgents, "build">, body: Record<string, unknown>, config: Partial<ProviderConfig>, forceStreaming = false, externalSignal?: AbortSignal) {
  const controller = new AbortController();
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
  const streaming = forceStreaming || request.headers.accept?.includes("application/x-ndjson");
  const disconnected = () => { if (!response.writableEnded) controller.abort(); };
  response.on?.("close", disconnected);
  const write = (event: unknown) => {
    if (!signal.aborted && !response.destroyed && !response.writableEnded) response.write!(`${JSON.stringify(event)}\n`);
  };
  try {
    signal.throwIfAborted();
    if (streaming) {
      response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" });
      response.flushHeaders?.();
    }
    const result = await agents.build!(body, { signal, onProgress: streaming ? write : () => {} });
    if (!signal.aborted && !response.destroyed) {
      if (streaming) write({ type: "done", result });
      else sendJson(response, 200, result);
    }
  } catch (error) {
    if (!signal.aborted && !response.destroyed) {
      const failure = safeFailure(error, config);
      if (streaming) write({ type: "error", ...failure.payload });
      else sendJson(response, failure.status, failure.payload);
    }
  } finally {
    response.removeListener?.("close", disconnected);
    if (streaming) response.end();
  }
}

async function streamRequirementReply(response: HttpResponse, body: Record<string, unknown>, config: Partial<ProviderConfig>, externalSignal: AbortSignal | undefined, processRequirement: ProcessRequirement) {
  const controller = new AbortController();
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
  const disconnected = () => {
    if (!response.writableEnded) controller.abort();
  };
  response.on!("close", disconnected);
  response.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.flushHeaders?.();
  const write = (event: unknown) => {
    if (!response.destroyed && !response.writableEnded && !signal.aborted) response.write!(`${JSON.stringify(event)}\n`);
  };
  try {
    if (response.destroyed) return;
    write({ type: "status", phase: "thinking", label: "正在整理需求…" });
    const result = await processRequirement(body, { signal, onProgress: write });
    signal.throwIfAborted();
    const reply = requirementReply(result);
    write({ type: "text-start" });
    write({ type: "text-delta", delta: reply });
    write({ type: "done", result: { ...result, reply,
      diagnostic: { ...objectFields(result.diagnostic), reply: { mode: "direct" }, providerModel: config.model || null } } });
  } catch (error) {
    if (!signal.aborted) write({ type: "error", ...safeFailure(error, config).payload });
  } finally {
    response.removeListener!("close", disconnected);
    response.end();
  }
}


function isCreationRoute(method: string, path: string) {
  if (path === "/api/main" || path.startsWith("/api/main/")) return true;
  if (path === "/api/requirements" || path.startsWith("/api/requirements/")) return true;
  if (path === "/api/projects" || path.startsWith("/api/projects/")) return true;
  if (path === "/api/skills" || path.startsWith("/api/skills/")) return true;
  if (method !== "POST") return false;
  if (path === "/api/agents/build" || /^\/api\/agents\/[\w-]+\/build(?:\/|$)/.test(path)) return true;
  if (/^\/api\/agents\/[\w-]+\/operations$/.test(path)) return true;
  if (/^\/api\/agents\/[\w-]+\/requirements$/.test(path)) return true;
  if (/^\/api\/agents\/[\w-]+\/development(?:\/|$)/.test(path)) return true;
  return false;
}

export function createRequestHandler({ config = getProviderConfig(), providers: injectedProviders,
  dataDir = resolve(ROOT, ".neuma"), envPath = resolve(ROOT, ".env"),
  cwd = ROOT,
  port = Number(process.env.PORT || 3000), instanceId = null,
  vmReceive = process.env.NEUMA_VM_RECEIVE === "1", vmHostOnly = process.env.NEUMA_VM_HOST_ONLY === "1",
  vmHostSecret = process.env.NEUMA_VM_HOST_SECRET ?? null, vmPairingKeySource,
  gatewayPublicUrl = process.env.NEUMA_GATEWAY_PUBLIC_URL ?? null, openVmTunnel,
  pickProjectFolder = createProjectFolderPicker(),
  projects = new ProjectManager({ dataDir, blockedPort: port,
    analyzeProject: createProjectAnalyzer({ config, dataDir }) }),
  skillManager = new SkillManager({ dataDir, getProjects: () => projects.list?.() ?? [] }),
  pickSkillFolder = createProjectFolderPicker(),
  modelConnectionTester = testModelConnection,
  agentModelConnectionTester = testAgentModelConnection,
  jevConnectionTester = testJevConnection,
  projectAgent = new ProjectAgent({ config, manager: projects, cwd, dataDir }),
  prototypeAgents = new PrototypeAgents({ config, cwd, dataDir, enforceRequirementConfirmation: true }),
  requirementSessions: injectedRequirementSessions,
  collaboration: injectedCollaboration, mainAgent: injectedMainAgent }: RequestHandlerOptions = {}): RequestHandler {
  const requirementProviders = () => makeProviders(config, fetch, {
    verifySystemIssues: createRequirementSystemVerifier({ services: prototypeAgents.services, connections: prototypeAgents.connections }),
    research: async ({ query, url }, { signal, platform }) => {
    const options = { agentId: "requirements-preflight", scope: "public-technical-research", signal,
      allowNetwork: objectFields(objectFields(platform).network).allowNetwork !== false };
    if (!prototypeAgents.web) throw new InputError("只读资料核实通道尚未配置");
    return url ? prototypeAgents.web.fetch!({ url }, options) : prototypeAgents.web.search!({ query, maxResults: 5 }, options);
  } });
  let providers = injectedProviders ?? requirementProviders();
  let requirementSessions = injectedRequirementSessions;
  const getRequirementSessions = () => requirementSessions ??= new RequirementSessions({ dataDir, agents: prototypeAgents });
  const processRequirement: ProcessRequirement = (body, options) => getRequirementSessions().turn(body, providers, options);
  let collaboration = injectedCollaboration, mainAgent = injectedMainAgent;
  const getCollaboration = () => collaboration ??= new CollaborationService({ dataDir, agents: prototypeAgents });
  const getMainAgent = () => mainAgent ??= new MainAgent({ config, dataDir, agents: prototypeAgents,
    collaboration: getCollaboration(), getRequirementProviders: () => providers });
  const queues = new ConversationController(dataDir);
  const resolvedGatewayPublicUrl = gatewayPublicUrl && gatewayPublicUrl.trim() ? normalizeGatewayPublicUrl(gatewayPublicUrl) : null;
  const hostAuth = new VmHostAuth({ dataDir, secret: vmHostSecret });
  let settingsQueue: Promise<unknown> = Promise.resolve();
  const schedules = prototypeAgents instanceof PrototypeAgents
    ? new Schedules(dataDir, scheduleHost(prototypeAgents, async () => { await settingsQueue; })) : null;
  const hosting = prototypeAgents instanceof PrototypeAgents
    ? new VmHosting(prototypeAgents, vmReceive, openVmTunnel, vmHostOnly, schedules, resolvedGatewayPublicUrl, 60_000, hostAuth, vmPairingKeySource) : null;
  let state = "starting";
  const activeRequests = new Map<AbortController, Promise<void>>();
  const beginRequest = () => {
    const controller = new AbortController();
    let settled!: () => void;
    activeRequests.set(controller, new Promise<void>((done) => { settled = done; }));
    return { controller, release: () => { activeRequests.delete(controller); settled(); } };
  };
  const saveSettings = (body: Record<string, unknown>) => {
    const result = settingsQueue.then(async () => {
      const updates = settingsUpdates(body, config);
      const nextConfig = getProviderConfig({ ...configEnv(config), ...updates });
      try { await writeEnvFile(envPath, updates); }
      catch { throw new InputError("无法写入本机 .env 文件，请检查文件权限"); }
      await queues.stop();
      await mainAgent?.close!({ permanent: false });
      await collaboration?.close!({ permanent: false });
      Object.assign(config, nextConfig);
      if (!injectedProviders) providers = requirementProviders();
      // Keep the file, active config and session reset in the same save order.
      await projectAgent.dispose?.();
      await prototypeAgents.close!();
      await prototypeAgents.services?.restore!();
      await prototypeAgents.gateway?.resume!();
      return settingsView(config);
    });
    settingsQueue = result.catch(() => {});
    return result;
  };
  const handler = async (request: HttpRequest, response: HttpResponse) => {
    if (["stopping", "stopped"].includes(state)) return sendJson(response, 503, { ok: false, state, version: APP_VERSION, instanceId });
    const { controller: requestController, release: releaseRequest } = beginRequest();
    const stopRequest = () => { request.destroy?.(); response.destroy?.(); };
    const requestDisconnected = () => { if (!response.writableEnded) requestController.abort(); };
    requestController.signal.addEventListener("abort", stopRequest, { once: true });
    response.on?.("close", requestDisconnected);
    try {
      let address;
      try { address = new URL(request.url ?? "/", "http://localhost"); }
      catch { throw new InputError("请求地址无效"); }
      const path = address.pathname;
      if (prototypeAgents instanceof PrototypeAgents && prototypeAgents.gateway
        && (path.startsWith("/gateway/v1/agents/") || path.startsWith("/gateway/mcp/"))) {
        await handler.ready;
        await settingsQueue;
        requestController.signal.throwIfAborted();
        return await prototypeAgents.gateway.handleUnified(request as IncomingMessage, response as NodeServerResponse, {
          prefix: "/gateway",
          publicUrl: resolvedGatewayPublicUrl,
        });
      }
      const host = request.headers.host;
      const origin = request.headers.origin;
      const hasSocket = Boolean(objectFields(request).socket);
      const validHost = host === undefined ? !hasSocket : isLoopbackHostHeader(host);
      const badOrigin = Boolean(origin && (!host || origin !== `http://${host}`));
      const crossSite = request.headers["sec-fetch-site"] === "cross-site";
      if (path.startsWith("/cloud/gateway/")) {
        if (!validHost || badOrigin || crossSite) {
          return sendJson(response, 403, { error: "本机云端代理仅允许从本机访问", reason: "invalid_gateway_origin" });
        }
        await handler.ready;
        await settingsQueue;
        requestController.signal.throwIfAborted();
        if (!hosting) return sendJson(response, 404, { error: "当前环境未开启云端托管代理。", reason: "gateway_not_found" });
        return await hosting.proxyGateway(request as IncomingMessage, response as NodeServerResponse, requestController.signal);
      }
      if (path.startsWith("/api/") || !validHost) {
        if (!validHost || badOrigin || crossSite) {
          return sendJson(response, 403, { error: "管理操作仅允许从本机 NEUMA 页面发起" });
        }
      }
      if (request.method === "GET" && path === "/api/health") {
        const runtime = { engine: "neuma", configured: config.llmConfigured };
        return sendJson(response, state === "ready" ? 200 : 503, {
          ok: state === "ready", version: APP_VERSION, state, instanceId,
          llmConfigured: config.llmConfigured,
          jevConfigured: config.jevConfigured,
          jevModel: config.jevModel,
          hostOnly: vmHostOnly,
          hostAuth: hostAuth.enabled,
          experimental: true,
          runtime, pi: runtime, // Compatibility key for installed clients that still read pi.configured.
        });
      }
      await handler.ready;
      if (request.method === "GET" && path === "/api/vm/session") {
        const { hash } = sanitizeRemoteTarget(address.searchParams.get("target"));
        const rawFrom = address.searchParams.get("from");
        const fromPort = rawFrom && /^\d{1,5}$/.test(rawFrom) ? Number(rawFrom) : 0;
        const fromParam = fromPort > 0 && fromPort <= 65535 ? `&from=${fromPort}` : "";
        const headers: Record<string, string> = {
          location: `/?vm=1${fromParam}${hash}`,
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        };
        if (hostAuth.enabled) {
          const { cookieHeader } = hostAuth.redeemTicket(address.searchParams.get("ticket"), request);
          headers["set-cookie"] = cookieHeader;
        }
        response.writeHead(302, headers);
        return response.end();
      }
      if (hostAuth.enabled && path.startsWith("/api/")) {
        if (path === "/api/vm/peer") hostAuth.assertHeader(request);
        else hostAuth.assertHeaderOrCookie(request);
      }
      if (hosting && request.method === "GET" && path === "/" && !address.search &&
        request.headers.host && /^(?:localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(request.headers.host)
        && !["cross-site", "same-site"].includes(request.headers["sec-fetch-site"] ?? "")) {
        const location = await hosting.landing(requestController.signal, request.headers.host.split(":").at(-1)!);
        if (location) {
          response.writeHead(302, { location, "cache-control": "no-store" });
          return response.end();
        }
      }
      // A model change closes several runtimes in sequence. New API work waits
      // until every runtime has released the old connection.
      if (path.startsWith("/api/")) { await settingsQueue; requestController.signal.throwIfAborted(); }
      if (vmHostOnly && isCreationRoute(request.method ?? "", path))
        return sendJson(response, 403, { error: "当前为云端托管节点，仅运行已部署的成品助手。请在本机 NEUMA 中制作或迭代助手后再部署。" });
      if (hosting && request.method === "GET" && path === "/api/vm/open")
        return await hosting.openRemote(request, response, address, requestController.signal, port);
      if (hosting && (path === "/api/vm" || path === "/api/vm/peer"))
        return await hosting.route(path, request, response, requestController.signal);
      if (schedules && path === "/api/schedules") {
        if (request.method === "GET") {
          if (address.searchParams.has("summary")) {
            const local = schedules.summary();
            const cloud = hosting ? await hosting.cloudScheduleSummary(requestController.signal) : null;
            return sendJson(response, 200, cloud ? { ...local, cloud } : local);
          }
          const local = schedules.view();
          const cloud = hosting ? await hosting.cloudScheduleView(requestController.signal) : null;
          return sendJson(response, 200, cloud ? { ...local, cloud } : local);
        }
        if (request.method === "POST") {
          const body = await readJson(request, 32768);
          if (body.location === "cloud") {
            if (!hosting) throw new InputError("当前环境不支持云端定时任务。");
            const cloud = await hosting.changeCloudSchedule(body, requestController.signal);
            return sendJson(response, 200, { ...schedules.view(), cloud });
          }
          const local = await schedules.change(body);
          const cloud = hosting ? await hosting.cloudScheduleView(requestController.signal) : null;
          return sendJson(response, 200, cloud ? { ...local, cloud } : local);
        }
        return sendJson(response, 405, { error: "请求方式无效。" });
      }
      if (path === "/api/conversation-queue" && request.method === "POST")
        return sendJson(response, 200, { queue: await queues.request(await readJson(request)) });
      if (await routeCollaboration({ queues, request, response, address, getCollaboration, getMainAgent,
        readBody: (maxBytes?: number) => readJson(request, maxBytes), sendJson, sendMaterialFile, safeFailure, config, signal: requestController.signal })) return;
      if (await routeServices({ request, response, address, agents: prototypeAgents,
        readBody: (maxBytes?: number) => readJson(request, maxBytes), sendJson, signal: requestController.signal })) return;
      if (await routeApplication({ request, response, address, agents: prototypeAgents,
        readBody: (maxBytes?: number) => readJson(request, maxBytes), sendJson, signal: requestController.signal })) return;
      if (path === "/api/skills" || path.startsWith("/api/skills/")) {
        const result = await routeSkills({ method: request.method ?? "", path, manager: skillManager,
          readBody: (maxBytes?: number) => readJson(request, maxBytes), signal: requestController.signal,
          pickFolder: ({ purpose, signal }) => pickSkillFolder({ signal,
            prompt: purpose === "source" ? "选择要查找 skill 的文件夹" : "选择要导入的 skill 文件夹" }) });
        if (result && !requestController.signal.aborted) return sendJson(response, 200, result.value);
        if (requestController.signal.aborted) return;
        return sendJson(response, 404, { error: "页面不存在" });
      }
      if (request.method === "GET" && path === "/api/settings") {
        return sendJson(response, 200, settingsView(config));
      }
      if (request.method === "POST" && path === "/api/settings") {
        return sendJson(response, 200, await saveSettings(await readJson(request)));
      }
      if (request.method === "POST" && path === "/api/settings/test-model") {
        const result = await modelConnectionTester(config, await readJson(request, 8_192), { signal: requestController.signal });
        if (!requestController.signal.aborted) return sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && path === "/api/settings/test-agent-model") {
        const result = await agentModelConnectionTester(config, await readJson(request, 8_192), { signal: requestController.signal });
        if (!requestController.signal.aborted) return sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && path === "/api/settings/test-jev") {
        const result = await jevConnectionTester(config, await readJson(request, 8_192), { signal: requestController.signal });
        if (!requestController.signal.aborted) return sendJson(response, 200, result);
        return;
      }
      if (request.method === "GET" && path === "/api/agent-requirements") return sendJson(response, 200, await prototypeAgents.getRequirements!());
      const agentRequirement = path.match(/^\/api\/agents\/([\w-]+)\/requirements$/);
      if (request.method === "GET" && agentRequirement)
        return sendJson(response, 200, { draft: await latestAgentDraft(dataDir, agentRequirement[1]!) });
      if (request.method === "POST" && agentRequirement) {
        const body = await readJson(request, REQUIREMENT_REQUEST_MAX_BYTES);
        return sendJson(response, 200, body.requirementSessionId
          ? await getRequirementSessions().save(body.requirementSessionId as string, agentRequirement[1]!, { name: body.name, draft: body.draft }, prototypeAgents)
          : await prototypeAgents.saveRequirements!(agentRequirement[1]!, body));
      }
      const agentConversation = path.match(/^\/api\/agents\/([\w-]+)\/conversation$/);
      if (agentConversation && request.method === "GET")
        return sendJson(response, 200, await prototypeAgents.getConversation!(agentConversation[1]!));
      if (agentConversation && request.method === "POST")
        return sendJson(response, 200, await prototypeAgents.saveConversation!(agentConversation[1]!, await readJson(request, 20_000_000)));
      const agentConversations = path.match(/^\/api\/agents\/([\w-]+)\/conversations$/);
      if (agentConversations && request.method === "GET")
        return sendJson(response, 200, await prototypeAgents.listConversations!(agentConversations[1]!));
      const conversationRecord = path.match(/^\/api\/agents\/([\w-]+)\/conversations\/([\w-]+)(?:\/(remove))?$/);
      if (conversationRecord) {
        const [, id, cid, action] = conversationRecord as [string, string, string, string?];
        if (!action && request.method === "GET") return sendJson(response, 200, await prototypeAgents.getConversationRecord!(id, cid));
        if (request.method === "POST") {
          const body = await readJson(request, 20_000_000);
          return sendJson(response, 200, action === "remove" ? await queues.remove(queueScope("agent", cid, id), () => prototypeAgents.removeConversation!(id, cid))
            : await prototypeAgents.saveConversationRecord!(id, cid, body));
        }
      }
      const acceptedOperation = path.match(/^\/api\/agents\/([\w-]+)\/operations(?:\/([\w-]+)(?:\/(cancel))?)?$/);
      if (acceptedOperation) {
        const [, id, operationId, action] = acceptedOperation;
        if (request.method === "POST" && !operationId) {
          const body = await readJson(request, REQUIREMENT_REQUEST_MAX_BYTES), { kind, ...input } = body;
          if (kind !== "build" && kind !== "development") throw new InputError("制作任务类型无效");
          return sendJson(response, 200, await prototypeAgents.submitOperation!(kind, { ...input, id }, { signal: requestController.signal }));
        }
        if (request.method === "GET" && operationId && !action) return sendJson(response, 200, await prototypeAgents.operation!(id!, operationId, address.searchParams.get("after")));
        if (request.method === "POST" && operationId && action === "cancel") {
          const body = await readJson(request); if (typeof body.generation !== "string") throw new InputError("停止任务需要当前执行编号");
          return sendJson(response, 200, await prototypeAgents.cancelOperation!(id!, operationId, body.generation));
        }
      }
      if (request.method === "POST" && path === "/api/agents/build") {
        return await buildAgentReply(request, response, prototypeAgents, await readJson(request, REQUIREMENT_REQUEST_MAX_BYTES), config, false, requestController.signal);
      }
      const buildCancellation = path.match(/^\/api\/agents\/([\w-]+)\/build\/cancel$/);
      if (request.method === "POST" && buildCancellation) {
        if (Object.keys(await readJson(request)).length) throw new InputError("终止生成请求不接受额外参数");
        return sendJson(response, 200, await prototypeAgents.cancelBuild!(buildCancellation[1]!));
      }
      if (request.method === "POST" && path === "/api/agents/turn") {
        const body = await readJson(request);
        if (request.headers.accept?.includes("application/x-ndjson")) return await streamProjectReply(queues, "agent", response, prototypeAgents, body, config, requestController.signal);
        const result = body.queue
          ? await queues.execute("agent", body, (input, progress, options) => prototypeAgents.prompt!(input, progress, options))
          : await prototypeAgents.prompt!(body, undefined, { signal: requestController.signal });
        if (!requestController.signal.aborted) return sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && path === "/api/agents/cancel") {
        return sendJson(response, 200, await prototypeAgents.cancel!((await readJson(request)).sessionId as string));
      }
      if (request.method === "GET" && path === "/api/agent-profiles") return sendJson(response, 200, await prototypeAgents.getProfiles!());
      const trialImage = path.match(/^\/api\/agents\/([\w-]+)\/development\/(dev_[a-f0-9]{32})\/(trial_[a-f0-9]{32})\/([01])\.png$/);
      if (request.method === "GET" && trialImage && prototypeAgents.readDevelopmentImage) {
        const [, agent, run, trial, index] = trialImage;
        const bytes = await prototypeAgents.readDevelopmentImage(agent!, run!, trial!, Number(index)).catch(() => null);
        if (!bytes) return sendJson(response, 404, { error: "无法读取这次检查的截图" });
        response.writeHead(200, { "content-type": "image/png", "content-length": bytes.length, "cache-control": "no-store",
          "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin" });
        return response.end(bytes);
      }
      const developmentQuery = path.match(/^\/api\/agents\/([\w-]+)\/development(?:\/(stream|cancel|page-library))?$/);
      if (developmentQuery) {
        const [, id, action] = developmentQuery as [string, string, string?];
        if (request.method === "GET" && !action) return sendJson(response, 200, { development: await prototypeAgents.getDevelopment!(id, address.searchParams.get("runId") ?? undefined) });
        if (request.method === "POST") {
          const body = await readJson(request);
          if (action === "page-library") return sendJson(response,200,await prototypeAgents.decidePageLibrary!(id,body));
          if (Object.keys(body).some((key) => key !== "resume") || (body.resume !== undefined && typeof body.resume !== "boolean"))
            throw new InputError("研发请求只接受布尔类型的 resume 参数");
          if (action === "cancel") return sendJson(response, 200, await prototypeAgents.cancelDevelopment!(id));
          return await buildAgentReply(request, response, { build: (_body, options) => prototypeAgents.develop!(id, { resume: body.resume as boolean | undefined ?? false, ...options }) },
            body, config, action === "stream", requestController.signal);
        }
      }
      const agentQuery = path.match(/^\/api\/agents\/([\w-]+)$/);
      if (request.method === "GET" && agentQuery) return sendJson(response, 200, { agent: await prototypeAgents.get!(agentQuery[1]!),
        ...(prototypeAgents.currentOperation ? { operationReference: await prototypeAgents.currentOperation(agentQuery[1]!) } : {}),
        architecture: await prototypeAgents.getArchitecture?.(agentQuery[1]!) ?? null,
        ...(prototypeAgents.getActiveRuntime ? { activeRuntime: await prototypeAgents.getActiveRuntime!(agentQuery[1]!) } : {}),
        ...(prototypeAgents.getDevelopment ? { development: await prototypeAgents.getDevelopment!(agentQuery[1]!) } : {}),
        ...(prototypeAgents.applications ? { application: await prototypeAgents.applications.summary!(agentQuery[1]!).catch(() => ({ manifest: null, pageReady: false, actions: [], deliveryVersion: null })),
          connectionRequirements: await prototypeAgents.connectionRequirements!(agentQuery[1]!),
          tasks: (await prototypeAgents.applications.store!.list(agentQuery[1]!, { scope: "private" })).slice(-20) } : {}) });
      const agentProfile = path.match(/^\/api\/agents\/([\w-]+)\/profile$/);
      if (request.method === "POST" && agentProfile) return sendJson(response, 200, await prototypeAgents.setProfile!(agentProfile[1]!, await readJson(request)));
      const agentMemory = path.match(/^\/api\/agents\/([\w-]+)\/memory$/);
      if (request.method === "GET" && agentMemory) return sendJson(response, 200, await prototypeAgents.getMemory!(agentMemory[1]!));
      if (request.method === "POST" && agentMemory) {
        const { memory, expectedMemory } = await readJson(request);
        return sendJson(response, 200, await prototypeAgents.setMemory!(agentMemory[1]!, memory, expectedMemory));
      }
      const attachments = path.match(/^\/api\/agents\/([\w-]+)\/attachments$/);
      if (attachments) {
        const id = attachments[1]!;
        if (request.method === "GET") return sendJson(response, 200, await prototypeAgents.listAttachments!(id));
        if (request.method === "POST") {
          const length = request.headers["content-length"];
          if (length !== undefined && (!/^\d+$/.test(String(length)) || Number(length) > MAX_MATERIAL_BYTES))
            throw new InputError("单个上传文件不能超过 20 MiB");
          const result = await prototypeAgents.uploadAttachment!(id, { name: address.searchParams.get("name"),
            mimeType: address.searchParams.get("mimeType") || request.headers["content-type"], source: request, signal: requestController.signal });
          if (!requestController.signal.aborted) return sendJson(response, 200, result);
          return;
        }
      }
      const attachment = path.match(/^\/api\/agents\/([\w-]+)\/attachments\/([\w-]+)(?:\/(raw|preview|image))?$/);
      if (attachment && request.method === "GET") {
        const [, id, attachmentId, action] = attachment as [string, string, string, string?];
        if (!action) return sendJson(response, 200, await prototypeAgents.getAttachment!(id, attachmentId));
        if (action === "raw") return await sendMaterialFile(response, await prototypeAgents.attachmentRaw!(id, attachmentId),
          address.searchParams.get("download") === "1", requestController.signal);
        const offset = address.searchParams.get("offset"), page = address.searchParams.get("page");
        const number = (value: string | null, fallback: number) => {
          if (value === null) return fallback;
          if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new InputError("材料读取位置无效");
          return Number(value);
        };
        if (action === "preview") {
          const result = await prototypeAgents.attachmentPreview!(id, attachmentId, { offset: number(offset, 0), signal: requestController.signal });
          if (!requestController.signal.aborted) return sendJson(response, 200, result);
          return;
        }
        const result = await prototypeAgents.attachmentImage!(id, attachmentId, { page: number(page, 1),
          ...(address.searchParams.has("imageId") ? { imageId: address.searchParams.get("imageId") } : {}), signal: requestController.signal });
        requestController.signal.throwIfAborted();
        response.writeHead(200, { ...binaryHeaders("material.png", result.mimeType),
          ...(typeof result.pageCount === "number" && Number.isSafeInteger(result.pageCount) && result.pageCount > 0 ? { "x-material-page-count": String(result.pageCount) } : {}),
          ...(typeof result.page === "number" && Number.isSafeInteger(result.page) && result.page > 0 ? { "x-material-page": String(result.page) } : {}) });
        response.end(Buffer.from(result.data, "base64")); return;
      }
      const agentFiles = path.match(/^\/api\/agents\/([\w-]+)\/files$/);
      if (request.method === "GET" && agentFiles) return sendJson(response, 200, await prototypeAgents.files!(agentFiles[1]!));
      const agentFile = path.match(/^\/api\/agents\/([\w-]+)\/file$/);
      if (request.method === "GET" && agentFile) {
        const filePath = address.searchParams.get("path");
        if (address.searchParams.get("download") === "1") {
          const file = await prototypeAgents.downloadFile!(agentFile[1]!, filePath as string, { signal: requestController.signal });
          requestController.signal.throwIfAborted();
          response.writeHead(200, { ...binaryHeaders(file.name!, "application/octet-stream", true), "content-length": file.content!.length });
          response.end(file.content); return;
        }
        return sendJson(response, 200, await prototypeAgents.file!(agentFile[1]!, filePath as string));
      }
      const agentRemoval = path.match(/^\/api\/agents\/([\w-]+)\/remove$/);
      if (request.method === "POST" && agentRemoval) {
        await readJson(request);
        return sendJson(response, 200, await queues.removeAgent(agentRemoval[1]!, () => prototypeAgents.remove!(agentRemoval[1]!)));
      }
      if (request.method === "GET" && path === "/api/projects") {
        return sendJson(response, 200, { projects: await projects.list!(), pendingAdditions: projects.pendingAdds?.size ?? 0 });
      }
      if (request.method === "GET" && path === "/api/projects/failures") {
        return sendJson(response, 200, { failures: await projects.failures!({ limit: 10 }) });
      }
      if (request.method === "GET" && path === "/api/projects/runtime") {
        const { controller, release } = beginRequest();
        const disconnected = () => { if (!response.writableEnded) controller.abort(); };
        response.on!("close", disconnected);
        try {
          if (response.destroyed) return;
          const snapshot = await projects.runtime!({ signal: controller.signal });
          if (!controller.signal.aborted) sendJson(response, 200, snapshot);
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        } finally { response.removeListener!("close", disconnected); release(); }
        return;
      }
      if (request.method === "POST" && path === "/api/projects/pick-folder") {
        await readJson(request);
        const { controller, release } = beginRequest();
        const disconnected = () => { if (!response.writableEnded) controller.abort(); };
        response.on!("close", disconnected);
        try {
          if (response.destroyed) return;
          const result = await pickProjectFolder({ signal: controller.signal });
          if (!controller.signal.aborted) sendJson(response, 200, result);
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        } finally {
          response.removeListener!("close", disconnected);
          release();
        }
        return;
      }
      if (request.method === "POST" && path === "/api/projects/turn") {
        const body = await readJson(request);
        if (request.headers.accept?.includes("application/x-ndjson")) return await streamProjectReply(queues, "project", response, projectAgent, body, config, requestController.signal);
        const result = body.queue
          ? await queues.execute("project", body, (input, progress, options) => projectAgent.prompt!(input, progress, options))
          : await projectAgent.prompt!({ ...body, message: body.message, sessionId: body.sessionId }, undefined, { signal: requestController.signal });
        if (!requestController.signal.aborted) return sendJson(response, 200, result);
        return;
      }
      if (request.method === "POST" && path === "/api/projects/cancel") {
        const body = await readJson(request);
        return sendJson(response, 200, await projectAgent.cancel!(body.sessionId as string));
      }
      if (request.method === "POST" && path === "/api/projects") {
        const body = await readJson(request);
        if (request.headers.accept?.includes("application/x-ndjson")) return await streamProjectSetup(response, (options) => projects.add!(body, options), config, requestController.signal);
        return sendJson(response, 200, { project: await projects.add!(body, { signal: requestController.signal }) });
      }
      const operation = path.match(/^\/api\/projects\/([\w-]+)\/(configure|inspect|start|stop|remove)$/);
      if (request.method === "POST" && operation) {
        const body = await readJson(request), [, id, action] = operation as [string, string, string];
        if (action === "remove" && body.confirm !== true) throw new InputError("请确认移除项目记录");
        if (action === "inspect" && request.headers.accept?.includes("application/x-ndjson")) return await streamProjectSetup(response, (options) => projects.inspect!(id, options), config, requestController.signal);
        const project = action === "configure" ? await projects.configure!(id, body)
          : action === "remove" ? await projects.remove!(id, { removeOnly: body.removeOnly ?? false }) : await projects[action as "inspect" | "start" | "stop"]!(id!, action === "inspect" ? { signal: requestController.signal } : undefined!);
        return sendJson(response, 200, { project });
      }
      const requirementSession = path.match(/^\/api\/requirements\/sessions\/([\w-]+)$/);
      if (request.method === "GET" && requirementSession)
        return sendJson(response, 200, await getRequirementSessions().state(requirementSession[1]!));
      if (request.method === "POST" && path === "/api/requirements/turn") {
        const body = await readJson(request, REQUIREMENT_REQUEST_MAX_BYTES);
        const { controller, release } = beginRequest();
        const disconnected = () => { if (!response.writableEnded) controller.abort(); };
        response.on?.("close", disconnected);
        try {
          if (request.headers.accept?.includes("application/x-ndjson"))
            return await streamRequirementReply(response, body, config, controller.signal, processRequirement);
          const result = await processRequirement(body, { signal: controller.signal });
          if (!controller.signal.aborted) return sendJson(response, 200, { ...result,
            diagnostic: { ...objectFields(result.diagnostic), providerModel: config.model || null } });
        } catch (error) { if (!controller.signal.aborted) throw error; }
        finally { response.removeListener?.("close", disconnected); release(); }
        return;
      }
      const vendor = request.method === "GET" ? vendorAsset(path) : null;
      if (vendor) {
        const [file, contentType] = vendor;
        let content;
        try { content = await readFile(file); }
        catch (error) {
          if (objectFields(error).code === "ENOENT") return sendJson(response, 404, { error: "页面不存在" });
          throw error;
        }
        response.writeHead(200, { "content-type": contentType, "cache-control": "no-store", "x-content-type-options": "nosniff" });
        return response.end(content);
      }
      const asset = request.method === "GET" ? PUBLIC.get(path) : null;
      if (asset) {
        const [name, contentType] = asset;
        const content = await readFile(resolve(ROOT, "public", name));
        response.writeHead(200, { "content-type": contentType, "cache-control": "no-store" });
        return response.end(content);
      }
      return sendJson(response, 404, { error: "页面不存在" });
    } catch (error) {
      if (requestController.signal.aborted || response.destroyed) return;
      if (response.headersSent) { response.destroy?.(); return; }
      if (error instanceof VmHostAuthError) {
        return sendJson(response, error.statusCode, { error: error.message, reason: error.reason });
      }
      const { status, payload } = safeFailure(error, config);
      return sendJson(response, status, payload);
    } finally {
      response.removeListener?.("close", requestDisconnected);
      requestController.signal.removeEventListener("abort", stopRequest);
      releaseRequest();
    }
  };
  const initialization = [hostAuth.ready, prototypeAgents.ready, prototypeAgents.storage?.ready,
    prototypeAgents.architecture?.ready, prototypeAgents.development?.store?.ready, prototypeAgents.applications?.ready,
    prototypeAgents.connections?.ready, prototypeAgents.runtimeReady, prototypeAgents.gateway?.ready,
    prototypeAgents.applications?.workflowReady, collaboration?.ready, mainAgent?.ready];
  // Project operations load their own catalog; an oversized legacy file must not block the workbench.
  if (initialization.slice(1).every((item) => item === undefined) && !hostAuth.enabled) state = "ready";
  handler.ready = Promise.all(initialization).then(async () => {
    if (state === "starting") await schedules?.start();
    if (state === "starting") state = "ready";
  });
  handler.ready.catch(() => { if (state === "starting") state = "failed"; });
  let disposal: Promise<void> | undefined;
  handler.dispose = () => {
    disposal ??= (async () => {
      state = "stopping";
      hosting?.close();
      for (const controller of activeRequests.keys()) controller.abort();
      await handler.ready.catch(() => {});
      const failures = [];
      const cancelled = [() => schedules?.close(), () => queues.stop(), () => mainAgent?.close!(), () => collaboration?.close!(), () => prototypeAgents.close?.(), () => projectAgent.dispose?.(), () => projects.dispose?.(), () => skillManager.dispose?.()]
        .map((close) => { try { return close(); } catch (error) { return Promise.reject(error); } });
      for (const result of await Promise.allSettled(cancelled)) if (result.status === "rejected") failures.push(result.reason);
      for (const close of [() => settingsQueue, () => requirementSessions?.close(), () => prototypeAgents.persistence,
        () => prototypeAgents.architecture?.persistence, () => prototypeAgents.development?.store?.persistence,
        () => Promise.allSettled([...activeRequests.values()])]) {
        try { await close(); } catch (error) { failures.push(error); }
      }
      state = "stopped";
      if (failures.length) throw new AggregateError(failures, "关闭 NEUMA 时未能完成全部清理");
    })();
    return disposal;
  };
  return handler;
}

export function createApp(options: RequestHandlerOptions = {}) {
  const handler = createRequestHandler(options);
  const server = createServer(handler);
  server.headersTimeout = 15_000;
  server.on("close", () => { void handler.dispose().catch(() => {}); });
  return Object.assign(server, { ready: handler.ready, dispose: handler.dispose });
}

if (process.argv[1] && await realpath(resolve(process.argv[1])).catch(() => null) === fileURLToPath(import.meta.url)) {
  const { runSourceApplication } = await import("./installation/installation-runtime.mjs");
  await runSourceApplication({ root: ROOT, createHandler: createRequestHandler });
}
