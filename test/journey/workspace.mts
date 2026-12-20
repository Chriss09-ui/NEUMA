import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startLocalApplication, type LocalApplication } from "../../src/installation/installation-runtime.mjs";
import { acquireDataLock } from "../../src/installation/instance-lock.mjs";
import { windowsFixtureDirectory } from "../../scripts/windows-fixture.mjs";
import { createRequestHandler } from "../../src/server.mjs";
import { getProviderConfig } from "../../src/requirements/providers.mjs";
import { startJourneyModel } from "./model.mjs";
import { startCassetteServer, type CassetteMode } from "./cassette-server.mjs";
import { PrototypeAgents } from "../../src/agents/agent-prototype.mjs";
import { ArchitectureDesigner } from "../../src/architecture/architecture.mjs";
import { CollaborationService } from "../../src/collaboration/groups.mjs";
import { MainAgent } from "../../src/main/main-agent.mjs";
import { artifactParent, type JourneyScenario } from "./scenario.mjs";

export class QueryError extends Error {
  constructor(readonly status: number, path: string) { super("本机查询返回 HTTP " + status + "，路径为 " + path); }
}
export async function getJson(base: string, path: string, signal: AbortSignal) {
  const url = new URL(path, base);
  if (url.origin !== new URL(base).origin || !path.startsWith("/api/")) throw new Error("查询超出本机服务范围");
  const reply = await fetch(url, { method: "GET", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) });
  if (!reply.ok) throw new QueryError(reply.status, url.pathname);
  return await reply.json() as unknown;
}

async function removeWorkspace(root: string) {
  // Accepted snapshots contain sealed directories. Only walk directories in our own mkdtemp tree.
  async function unseal(dir: string) {
    await chmod(dir, 0o700);
    for (const entry of await readdir(dir, { withFileTypes: true })) if (entry.isDirectory()) await unseal(join(dir, entry.name));
  }
  await unseal(root);
  await rm(root, { recursive: true, force: true });
}

export async function withJourneyService<T>(scenario: JourneyScenario, signal: AbortSignal,
  visit: (app: LocalApplication, model: Awaited<ReturnType<typeof startJourneyModel | typeof startCassetteServer>> | undefined) => Promise<T>,
  mode?: CassetteMode) {
  const root = await mkdtemp(join(await artifactParent(tmpdir()), "neuma-journey-data-"));
  let app: LocalApplication | undefined, model: Awaited<ReturnType<typeof startJourneyModel | typeof startCassetteServer>> | undefined;
  try {
    signal.throwIfAborted();
    const initial = join(root, "data");
    const dataDir = process.platform === "win32" ? await windowsFixtureDirectory(initial, acquireDataLock) : initial;
    if (mode) model = await startCassetteServer(mode, dataDir, signal);
    else if (scenario.mode === "mock") model = await startJourneyModel(scenario);
    const config = model ? { ...getProviderConfig({}), ...model.config } : getProviderConfig();
    if (!config.llmConfigured) throw new Error("当前进程未提供真实模型运行配置，请在已配置 NEUMA 模型环境变量的终端运行。");
    const channel = model && "denyNetwork" in model && mode?.kind === "replay" ? model : undefined;
    app = await startLocalApplication({ dataDir, port: 0, config, envPath: join(root, "settings"), signal,
      createHandler: options => {
        if (!channel) return createRequestHandler({ ...options, cwd: root });
        const denied = async () => channel.denyNetwork(), web = { search: denied, fetch: denied };
        const scope = { config, cwd: root, dataDir: options.dataDir!, web };
        const architecture = new ArchitectureDesigner({ ...scope, research: { search: denied } });
        const prototypeAgents = new PrototypeAgents({ ...scope, architecture, enforceRequirementConfirmation: true });
        const collaboration = new CollaborationService({ dataDir: scope.dataDir, agents: prototypeAgents });
        const mainAgent = new MainAgent({ config, dataDir: scope.dataDir, agents: prototypeAgents, collaboration, web });
        return createRequestHandler({ ...options, cwd: root, prototypeAgents, collaboration, mainAgent });
      } });
    const health = await getJson(app.url, "/api/health", signal);
    if (!health || typeof health !== "object" || !("state" in health) || health.state !== "ready") throw new Error("隔离服务尚未就绪");
    return await visit(app, model);
  } finally {
    try { await app?.dispose(); }
    finally { try { await model?.close(); } finally { await removeWorkspace(root); } }
  }
}
