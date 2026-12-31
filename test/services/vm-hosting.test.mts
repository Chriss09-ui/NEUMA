import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { PrototypeAgents } from "../../src/agents/agent-prototype.mjs";
import { exportDelivery, receiveDelivery } from "../../src/agents/agent-hosting.mjs";
import { createApp } from "../../src/server.mjs";
import { sshArguments, vmTarget, type OpenTunnel } from "../../src/services/vm-tunnel.mjs";
import { CAPABILITIES } from "../../src/architecture/architecture-contract.mjs";
import { receipt } from "../../src/runtime/conversation-controller.mjs";
import type { ExecutionOptions } from "../../src/runtime/execution-port.mjs";
import { fixtureTools } from "../helpers/m7-test-boundaries.mjs";
import { validDraft, validDesign, passingReview } from "../helpers/architecture.mjs";
import { passingBrowserVerifier } from "../helpers/activation-browser.mjs";
import { failureFields } from "../helpers/failure-fields.mjs";
import { startDashboardApplicationFixture, DASHBOARD_AGENT_ID, unseal } from "../helpers/dashboard-application-fixture.mjs";

test("SSH 只转发回环端口，拒绝选项、密码、路径和无效端口", () => {
  for (const host of ["-oProxyCommand=bad", "user:pass@vm", "a@-x", "x\nfoo", "vm/dir", "vm;exit", "a@b@c", ""])
    assert.throws(() => vmTarget({ host, port: 3000 }));
  for (const port of [0, -1, 1.2, 65536, "3000"]) assert.throws(() => vmTarget({ host: "vm", port }));
  const args = sshArguments({ host: "user@vm", port: 3010 }, 45454);
  assert.ok(args.includes("StrictHostKeyChecking=yes") && args.includes("BatchMode=yes"));
  assert.deepEqual(args.slice(-4), ["-L", "127.0.0.1:45454:127.0.0.1:3010", "--", "user@vm"]);
});

async function instance(t: test.TestContext, options: { dataDir?: string; open?: OpenTunnel; work?: () => Promise<void> } = {}) {
  const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), "neuma-vm-test-"));
  const config = { llmConfigured: true };
  const agents = new PrototypeAgents({ dataDir, cwd: dataDir, config,
    sessionFactory: async (input: ExecutionOptions) => ({
      messages: [], subscribe: () => () => {}, dispose() {}, abort() {}, getLastAssistantText: () => "已在虚拟机完成",
      async prompt(message: string) {
        const tools = fixtureTools(input.customTools!);
        if (tools.submit_architecture) await tools.submit_architecture.execute("design", validDesign(JSON.parse(message).requirements,
          { capabilities: CAPABILITIES.map(({ id, scope }) => ({ id, status: "available", reason: scope })) }));
        else if (tools.submit_architecture_review) await tools.submit_architecture_review.execute("review", passingReview(JSON.parse(message).candidateHash));
        else await options.work?.();
      }
    })
  });
  const server = createApp({ dataDir, cwd: dataDir, config, prototypeAgents: agents, vmReceive: !options.open,
    ...(options.open ? { openVmTunnel: options.open } : {}) });
  await server.ready;
  const close = async () => {
    await server.dispose();
    server.closeAllConnections();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  };
  t.after(async () => { await close(); if (!options.dataDir) { await unseal(dataDir); await rm(dataDir, { recursive: true, force: true }); } });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const post = (path: string, data: unknown, signal?: AbortSignal) => fetch(base + path, {
    method: "POST", headers: { origin: base, "content-type": "application/json" }, body: JSON.stringify(data), signal: signal ?? null });
  const control = async (action: string, data = {}) => {
    const response = await post("/api/vm", { action, ...data });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error);
    return result;
  };
  return { dataDir, server, agents, base, port: address.port, close, post, control };
}

test("部署只复制选中助手，远端队列在客户端离线后完成，重启和解绑均保留交付", { timeout: 30_000 }, async t => {
  const started = receipt<void>(), release = receipt<void>();
  const remote = await instance(t, { work: async () => { started.resolve(); await release.promise; } });
  let active = 0, port = remote.port;
  const open: OpenTunnel = async () => {
    active++;
    let live = true;
    return { port, alive: () => live, close() { if (live) active--; live = false; } };
  };
  const local = await instance(t, { open });
  const peer = { "x-neuma-hosting": "1" };
  assert.equal((await fetch(local.base + "/api/vm/peer", { headers: peer })).status, 403);
  assert.equal((await fetch(remote.base + "/api/vm/peer", { headers: { ...peer, origin: remote.base } })).status, 403);
  assert.equal((await fetch(local.base + "/api/vm", { method: "POST", headers: { origin: "https://foreign.test" } })).status, 403);
  assert.equal((await local.control("status")).binding, null);
  assert.equal(active, 0);
  const agentId = "weekly";
  for (const id of [agentId, "private"]) await local.agents.build({ id, name: "周报助手", draft: validDraft() });
  await local.agents.setMemory(agentId, "只留在本机");
  await writeFile(join(await local.agents.workspace(agentId), "local.txt"), "私人文件");
  const { binding } = await local.control("bind", { host: "my-linux", port: 3000 });
  const target = { id: agentId, revision: 1, bindingId: binding.bindingId };
  await assert.rejects(local.control("deploy", { ...target, revision: 2 }), /变化/);
  const deployed = await local.control("deploy", target);
  assert.equal(deployed.online.agents.length, 1);
  assert.equal(deployed.online.agents[0].id, agentId);
  assert.equal((await remote.agents.getMemory(agentId)).memory, "");
  assert.deepEqual(await readdir(await remote.agents.workspace(agentId)), []);
  assert.equal((await local.agents.getMemory(agentId)).memory, "只留在本机");
  await assert.rejects(local.control("deploy", target), /未覆盖/);
  await assert.rejects(local.control("unbind", { bindingId: "stale" }), /绑定已变化/);
  const controller = new AbortController(), conversationId = "history-weekly";
  const run = remote.post("/api/agents/turn", { agentId, message: "整理周报", sessionId: "vm-weekly-session-1",
    queue: { id: "turn1", conversationId, offset: 0 } }, controller.signal).catch(() => null);
  try {
    await Promise.race([started.promise, run.then(async value => { throw new Error("提前结束 " + value?.status); })]);
    assert.equal((await local.control("status")).online.agents[0].activity, "running");
    controller.abort();
    await local.close();
    assert.equal(active, 0);
  } finally { release.resolve(); }
  await run;
  for (let i = 0; i < 100 && (await remote.agents.activitySnapshot()).activities[0]?.status !== "complete"; i++) await delay(20);
  assert.equal((await remote.agents.activitySnapshot()).activities[0]?.status, "complete");
  const view = await remote.post("/api/conversation-queue", { action: "view", domain: "agent", agentId, conversationId });
  assert.match(JSON.stringify(await view.json()), /已在虚拟机完成/);
  await remote.close();
  const restored = await instance(t, { dataDir: remote.dataDir });
  assert.ok(await restored.agents.getActiveRuntime(agentId));
  assert.equal((await restored.agents.getRequirements()).requirements[0]!.id, agentId);
  const next = await instance(t, { open, dataDir: local.dataDir });
  assert.equal((await next.control("status")).binding.host, "my-linux");
  const wrong = await instance(t);
  port = wrong.port;
  await assert.rejects(next.control("reconnect", target), /工作区已改变/);
  assert.equal(active, 0);
  port = restored.port;
  assert.equal((await next.control("reconnect", target)).online.agents[0].activity, "complete");
  assert.equal((await next.control("unbind", target)).binding, null);
  assert.equal(active, 0);
  assert.ok(await restored.agents.getActiveRuntime(agentId));
});

test("应用部署复验代码快照，篡改不留半份助手，通过后从远端目录打开页面", async t => {
  const remote = await instance(t);
  let local;
  try { local = await startDashboardApplicationFixture({ browserVerifier: passingBrowserVerifier }); }
  catch (error) {
    if (failureFields(error).reason === "isolation_unavailable" && process.env.NEUMA_REQUIRE_ISOLATION !== "1") return t.skip("无原生动作隔离");
    throw error;
  }
  t.after(local.close);
  const id = DASHBOARD_AGENT_ID, signal = new AbortController().signal;
  const pkg = await exportDelivery(local.agents, id, local.result.agent!.revision);
  const broken = structuredClone(pkg);
  const path = Object.keys(broken.files)[0]!;
  broken.files[path] = Buffer.alloc(Buffer.from(broken.files[path]!, "base64").length).toString("base64");
  await assert.rejects(receiveDelivery(remote.agents, broken, signal), /快照|代码/);
  assert.deepEqual(await remote.agents.storage.agentIds(), []);
  await receiveDelivery(remote.agents, pkg, signal);
  const descriptor = await remote.agents.applications.descriptor(id);
  assert.equal(descriptor.snapshot.path, join(await realpath(remote.dataDir), "agents", id, "development", "snapshots", pkg.agent.execution!.codeHash));
  assert.ok((await remote.agents.getActiveRuntime(id))?.application?.pageReady);
  await assert.rejects(receiveDelivery(remote.agents, pkg, signal), /未覆盖/);
  await remote.close();
  const restored = await instance(t, { dataDir: remote.dataDir });
  const opened = await restored.post("/api/agents/" + id + "/application/open", {});
  assert.equal(opened.status, 200);
  assert.equal((await opened.json()).deliveryVersion, descriptor.deliveryVersion);
});
