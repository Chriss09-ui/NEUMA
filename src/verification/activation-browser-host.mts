import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { AgentStorage } from "../agents/agent-storage.mjs";
import { AgentConnectionStore } from "../agents/agent-connections.mjs";
import { AgentScheduler } from "../runtime/agent-scheduler.mjs";
import { MaterialStore } from "../materials/material-store.mjs";
import { ApplicationService, type ApplicationAgents, type ApplicationDescriptor } from "../applications/application-service.mjs";
import { ApplicationTaskStore } from "../applications/task-store.mjs";
import { routeApplication } from "../applications/application-api.mjs";
import { readJson, sendJson } from "../runtime/http-json.mjs";
import { InputError } from "../requirements/core.mjs";
import { verificationServiceManager } from "./activation-business-verification.mjs";
import type { ManagedServiceManager } from "../services/managed-service-manager.mjs";

export interface CandidateBrowserRuntime {
  candidate: ApplicationDescriptor; packageId: string; signal: AbortSignal;
  executor: ApplicationAgents["development"]["executor"];
  services: ManagedServiceManager;
  fileHost: (options: { workspaceRoot: string }) => (input: { capability: string; args: unknown; signal?: AbortSignal | undefined }) => Promise<unknown>;
}
export interface BrowserHost { url: string; frameUrl: string; instanceId: string }

const modules = new Set(["activation-browser-host", "application-api", "application-bridge", "application-context",
  "application-tasks", "artifact-download", "ui-types"].map(name => "/" + name + ".js"));
export const browserHostHtml = '<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><style>body{margin:0}iframe{width:100vw;height:100vh;border:0;display:block}</style></head><body><script type="module" src="/activation-browser-host.js"></script></body></html>';

export async function browserHostModule(path: string) {
  return modules.has(path) ? readFile(new URL("../../public" + path, import.meta.url)) : null;
}

export async function withCandidateBrowserHost<T>({ candidate, signal, executor, services, fileHost }: CandidateBrowserRuntime,
  visit: (host: BrowserHost) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const id = candidate.agent.id, directory = await mkdtemp(join(tmpdir(), "neuma-activation-page-"));
  const storage = new AgentStorage({ dataDir: directory }), store = new ApplicationTaskStore({ storage });
  const materials = new MaterialStore({ storage });
  const manager = candidate.manifest.runtime === "managed-service" ? verificationServiceManager(services, join(directory, "services")) : null;
  const application = new ApplicationService({ store, agents: { candidate, ready: storage.ready, storage,
    connections: new AgentConnectionStore({ storage }), scheduler: new AgentScheduler(), development: { executor },
    services: { run: options => {
      if (!manager) throw new InputError("候选服务运行环境不可用");
      return manager.run(options);
    } },
    applicationCapabilities: async ({ check, signal: taskSignal }) => {
      const files = fileHost({ workspaceRoot: await storage.directory(id, "workspace", { create: true }) });
      const state = { kind: "business", scope: "private", stateVersion: candidate.manifest.stateVersion };
      return async call => {
        await check();
        const args = call.args as { state?: unknown; expectedVersion?: unknown };
        if (call.capability === "state.get") return store.getState(id, state);
        if (call.capability === "state.set") return store.setState(id, { state: args.state, expectedVersion: args.expectedVersion }, state);
        return files({ ...call, signal: taskSignal });
      };
    },
  } });
  const session = randomUUID();
  let origin: string, instance: Awaited<ReturnType<ApplicationService["open"]>>;
  const server = createServer(async (request, response) => {
    try {
      const address = new URL(request.url ?? "/", origin);
      if (address.origin !== origin || request.headers.host !== address.host) throw new InputError("验证宿主来源无效");
      const path = address.pathname;
      if (request.method === "GET" && path === "/" + session) {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
          "content-security-policy": `default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-src ${instance.origin}; frame-ancestors 'none'` });
        response.end(browserHostHtml); return;
      }
      const source = request.method === "GET" && await browserHostModule(path);
      if (source) {
        response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" }); response.end(source); return;
      }
      if (request.method === "GET" && path === `/${session}/instance`) return sendJson(response, 200, { agentId: id, instance });
      if (request.headers["x-neuma-verification"] === session && (!request.headers.origin || request.headers.origin === origin)) {
        const base = "/api/agents/" + id;
        if (path === base + "/attachments" && request.method === "GET") return sendJson(response, 200, await materials.list(id));
        if ((path === base + "/application/state" || path === base + "/tasks" || path.startsWith(base + "/tasks/"))
          && await routeApplication({ request, response, address, agents: { applications: application, requireAgent: agentId => {
            if (agentId !== id) throw new InputError("候选应用身份不一致");
          } }, readBody: limit => readJson(request, limit), sendJson, signal })) return;
      }
      sendJson(response, 404, { error: "候选验证路径不存在" });
    } catch (error) { sendJson(response, error instanceof InputError ? 400 : 500, { error: error instanceof InputError ? error.message : "候选应用接口运行失败" }); }
  });
  try {
    if (candidate.manifest.runtime === "managed-service") {
      if (!manager) throw new InputError("候选服务运行环境不可用");
      await manager.prepare({ agentId: id, deliveryVersion: candidate.deliveryVersion, manifest: candidate.manifest.service, codeDir: candidate.snapshot.path, signal });
    }
    await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    instance = await application.open(id, origin, signal);
    return await visit({ url: origin + "/" + session, frameUrl: instance.url, instanceId: instance.instanceId });
  } finally {
    try {
      if (server.listening) await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
    } finally {
      try { await application.close(); }
      finally { try { await manager?.close(); } finally { await rm(directory, { recursive: true, force: true }); } }
    }
  }
}
