import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import ssh2 from "ssh2";
import { VmLoginStore } from "../../src/services/vm-login.mjs";
import { ensureVmHostSecret } from "../../src/services/vm-host-auth.mjs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { PrototypeAgents } from "../../src/agents/agent-prototype.mjs";
import { exportDelivery, receiveDelivery } from "../../src/agents/agent-hosting.mjs";
import { createApp } from "../../src/server.mjs";
import { classifySystemSshError, sshArguments, vmTarget, type OpenTunnel } from "../../src/services/vm-tunnel.mjs";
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
  for (const sshPort of [0, -1, 65536, "22"]) assert.throws(() => vmTarget({ host: "vm", port: 3000, sshPort }));
  assert.throws(() => vmTarget({ host: "vm", port: 3000, auth: "key" }));
  assert.throws(() => vmTarget({ host: "user@vm", port: 3000, auth: "unknown" }));
  assert.ok(sshArguments({ host: "vm", port: 3000, sshPort: 2022 }, 45454).includes("2022"));
  const args = sshArguments({ host: "user@vm", port: 3010 }, 45454);
  assert.ok(args.includes("StrictHostKeyChecking=yes") && args.includes("BatchMode=yes"));
  assert.deepEqual(args.slice(-4), ["-L", "127.0.0.1:45454:127.0.0.1:3010", "--", "user@vm"]);
});

async function instance(t: test.TestContext, options: { dataDir?: string; open?: OpenTunnel; work?: () => Promise<void>; vmHostOnly?: boolean; vmHostSecret?: string; vmPairingKeySource?: () => Promise<Buffer>; gatewayPublicUrl?: string } = {}) {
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
    ...(options.vmHostOnly ? { vmHostOnly: true } : {}),
    ...(options.vmHostSecret ? { vmHostSecret: options.vmHostSecret } : {}),
    ...(options.vmPairingKeySource ? { vmPairingKeySource: options.vmPairingKeySource } : {}),
    ...(options.gatewayPublicUrl ? { gatewayPublicUrl: options.gatewayPublicUrl } : {}),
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
  await assert.rejects(local.control("deploy", target), /仅支持部署更高版本/);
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
  await assert.rejects(receiveDelivery(remote.agents, pkg, signal), /仅支持部署更高版本/);
  await remote.close();
  const restored = await instance(t, { dataDir: remote.dataDir });
  const opened = await restored.post("/api/agents/" + id + "/application/open", {});
  assert.equal(opened.status, 200);
  assert.equal((await opened.json()).deliveryVersion, descriptor.deliveryVersion);
});

test("制作与主工作空间固定保留在本机，云端纯托管节点拦截制作入口且支持平滑升级版本并保留记忆与文件", async t => {
  const remote = await instance(t, { vmHostOnly: true });
  const health = await (await fetch(remote.base + "/api/health")).json();
  assert.equal(health.hostOnly, true);
  // 云端纯托管节点拦截主聊制作、需求会话、研发与本机项目管理
  for (const [method, path, body] of [
    ["GET", "/api/main/conversations", undefined],
    ["POST", "/api/requirements/turn", { message: "新建助手" }],
    ["GET", "/api/projects", undefined],
    ["GET", "/api/skills", undefined],
    ["POST", "/api/skills/scan", {}],
    ["POST", "/api/agents/build", { id: "x", name: "x", draft: validDraft() }],
    ["POST", "/api/agents/weekly/operations", { kind: "build" }],
    ["POST", "/api/agents/weekly/requirements", { name: "x", draft: validDraft() }],
    ["POST", "/api/agents/weekly/development", { resume: false }],
  ] as const) {
    const res = await fetch(remote.base + path, {
      method,
      headers: { origin: remote.base, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(res.status, 403, `${method} ${path} 应被云端托管模式拦截`);
  }
  assert.equal((await fetch(remote.base + "/api/schedules")).status, 200);

  let port = remote.port;
  const open: OpenTunnel = async () => ({ port, alive: () => true, close() {} });
  const local = await instance(t, { open });
  const { binding, online } = await local.control("bind", { host: "my-linux", port: 3000 });
  assert.equal(online.hostOnly, true);
  assert.equal((await fetch(local.base + "/", { redirect: "manual" })).status, 200);
  await assert.rejects(local.control("primary", { bindingId: binding.bindingId, primary: true }), /固定保留在本机/);
  // 即使旧版 vm-binding.json 残留 primary: true，本机启动也不劫持跳转到云端，且仍可清理旧标记
  const bindingFile = join(local.dataDir, "vm-binding.json");
  const rawBinding = JSON.parse(await readFile(bindingFile, "utf8"));
  await writeFile(bindingFile, JSON.stringify({ ...rawBinding, primary: true }));
  await local.close();
  const next = await instance(t, { dataDir: local.dataDir, open });
  assert.equal((await fetch(next.base + "/", { redirect: "manual" })).status, 200);
  const cleared = await next.control("primary", { bindingId: binding.bindingId, primary: false });
  assert.equal(cleared.binding.primary, false);

  // 本机制作版本 1 → 部署到云端 → 在云端写入记忆与工作文件 → 本机迭代出版本 2 → 平滑升级云端
  const id = "upgradable";
  await next.agents.build({ id, name: "周报助手", draft: validDraft() });
  await next.control("reconnect", { bindingId: binding.bindingId });
  const v1 = await next.control("deploy", { bindingId: binding.bindingId, id, revision: 1 });
  assert.equal(v1.online.agents.find((a: { id: string }) => a.id === id)?.revision, 1);
  await remote.agents.setMemory(id, "云端专属记忆");
  await writeFile(join(await remote.agents.workspace(id), "cloud.txt"), "云端业务记录");
  // 同版本不允许重复覆盖
  await assert.rejects(next.control("deploy", { bindingId: binding.bindingId, id, revision: 1 }), /仅支持部署更高版本/);
  // 本机迭代出版本 2
  const updatedDraft = { ...validDraft(), objective: "把零散记录整理成更精炼的周报" };
  await next.agents.build({ id, name: "周报助手 v2", draft: updatedDraft });
  const v2 = await next.control("deploy", { bindingId: binding.bindingId, id, revision: 2 });
  assert.equal(v2.online.agents.find((a: { id: string }) => a.id === id)?.revision, 2);
  assert.equal((await remote.agents.getMemory(id)).memory, "云端专属记忆");
  assert.equal(await readFile(join(await remote.agents.workspace(id), "cloud.txt"), "utf8"), "云端业务记录");
  // 重启云端后，版本 2、云端记忆与工作文件全部保持
  await remote.close();
  const restored = await instance(t, { dataDir: remote.dataDir, vmHostOnly: true });
  assert.equal(restored.agents.agents.get(id)?.revision, 2);
  assert.equal((await restored.agents.getMemory(id)).memory, "云端专属记忆");
  assert.equal(await readFile(join(await restored.agents.workspace(id), "cloud.txt"), "utf8"), "云端业务记录");
});

test("虚拟机接收定时任务后独立执行，通知仅保存在远端工作区", async t => {
  let calls = 0;
  const local = await instance(t);
  const remote = await instance(t);
  await remote.agents.build({ id: "daily", name: "简报助手", draft: validDraft() });
  const api = "/api/schedules";
  const state = await (await fetch(remote.base + api)).json();
  const future = new Date(Date.now() + 3600000).toISOString();
  const response = await remote.post(api, { action: "create", ...state.agents[0], title: "简报", message: "生成简报",
    frequency: "once", zone: "UTC", date: future.slice(0, 10), time: future.slice(11, 16) });
  assert.equal(response.status, 200);
  const { schedules } = await response.json();
  await remote.close();
  const past = new Date(Date.now() - 60000).toISOString();
  Object.assign(schedules[0], { date: past.slice(0, 10), time: past.slice(11, 16), nextAt: Date.parse(past.slice(0, 16) + ":00Z") });
  await writeFile(join(remote.dataDir, "schedules.json"), JSON.stringify({ version: 1, schedules, runs: [] }));
  const next = await instance(t, { dataDir: remote.dataDir, work: async () => { calls++; } });
  for (let i = 0; i < 100 && !(await (await fetch(next.base + api + "?summary=1")).json()).unread; i++) await delay(20);
  const { runs, unread } = await (await fetch(next.base + api)).json();
  assert.equal(calls, 1);
  assert.equal(runs[0].result, "已在虚拟机完成");
  assert.equal(unread, 1);
  assert.equal((await (await fetch(local.base + api)).json()).runs.length, 0);
  assert.equal((await (await next.post(api, { action: "read", ids: [runs[0].id] })).json()).unread, 0);
});

test("回环 SSH 首次核对不发送登录信息，密码与加密私钥均能绑定、重连且不留明文", { timeout: 30000 }, async t => {
  const remote = await instance(t);
  const password = randomUUID(), passphrase = randomUUID();
  const hostKeys = [ssh2.utils.generateKeyPairSync("ed25519").private];
  const pair = ssh2.utils.generateKeyPairSync("ed25519", { passphrase, cipher: "aes256-ctr", rounds: 16 });
  const key = ssh2.utils.parseKey(pair.public);
  if (key instanceof Error) throw new Error("无法准备临时测试公钥");
  const attempts: string[] = [];
  const ssh = new ssh2.Server({ hostKeys }, client => {
    client.on("error", () => {});
    client.on("authentication", ctx => {
      attempts.push(ctx.method);
      if (ctx.username !== "tester") return ctx.reject();
      if (ctx.method === "password" && ctx.password === password) return ctx.accept();
      if (ctx.method === "publickey" && key.getPublicSSH().equals(ctx.key.data)
        && (!ctx.signature || ctx.blob && key.verify(ctx.blob, ctx.signature, ctx.hashAlgo))) return ctx.accept();
      ctx.reject();
    });
    client.on("tcpip", (accept, reject, info) => {
      if (info.destIP !== "127.0.0.1" || info.destPort !== remote.port) return reject();
      const channel = accept();
      const socket = connect(remote.port, "127.0.0.1");
      socket.on("error", () => channel.destroy());
      channel.on("error", () => socket.destroy());
      channel.on("close", () => socket.destroy());
      channel.pipe(socket).pipe(channel);
    });
  });
  await new Promise<void>((resolve, reject) => {
    ssh.once("error", reject);
    ssh.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => { ssh.close(); });
  const address = ssh.address();
  assert.ok(address && typeof address !== "string");
  const local = await instance(t);
  const target = { host: "tester@127.0.0.1", port: remote.port, auth: "password", sshPort: address.port };
  const { fingerprint } = await local.control("fingerprint", target);
  assert.match(fingerprint, /^SHA256:/);
  await assert.rejects(local.control("bind", { ...target, login: { password } }), /指纹/);
  await assert.rejects(local.control("bind", { ...target, fingerprint: "SHA256:" + "a".repeat(43), login: { password } }), /指纹已变化/);
  assert.equal(attempts.length, 0);
  await assert.rejects(local.control("bind", { ...target, fingerprint, login: { password: randomUUID() } }), /登录失败/);
  assert.deepEqual(attempts, ["password"]);
  const result = await local.control("bind", { ...target, fingerprint, login: { password } });
  assert.equal(result.binding.auth, "password");
  assert.equal(result.binding.remembered, false);
  assert.ok(result.online && !JSON.stringify(result).includes(password));
  assert.ok(!(await readFile(join(local.dataDir, "vm-binding.json"), "utf8")).includes(password));
  const bindingId = result.binding.bindingId;
  await local.close();
  const again = await instance(t, { dataDir: local.dataDir });
  await assert.rejects(again.control("reconnect", { bindingId }), /登录密码/);
  assert.ok((await again.control("reconnect", { bindingId, login: { password } })).online);
  await again.control("unbind", { bindingId });
  const keyed = { ...target, auth: "key", fingerprint };
  await assert.rejects(again.control("bind", { ...keyed, login: { privateKey: pair.public } }), /私钥/);
  await assert.rejects(again.control("bind", { ...keyed, login: { privateKey: pair.private, passphrase: randomUUID() } }), /口令/);
  const bound = await again.control("bind", { ...keyed, login: { privateKey: pair.private, passphrase } });
  assert.equal(attempts.at(-1), "publickey");
  assert.ok(bound.online && bound.binding.auth === "key");
  for (const data of [JSON.stringify(bound), await readFile(join(local.dataDir, "vm-binding.json"), "utf8")])
    assert.ok(!data.includes(passphrase) && !data.includes("PRIVATE KEY"));
  await again.control("unbind", { bindingId: bound.binding.bindingId });
});

test("记住登录信息使用隔离凭据仓库，不能换主机取用，解绑后无法再读取", async t => {
  const dir = await mkdtemp(join(tmpdir(), "neuma-vm-login-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secret = randomBytes(32), password = randomUUID();
  const store = new VmLoginStore(dir, async () => secret);
  const target = vmTarget({ host: "tester@vm", auth: "password", port: 3000, fingerprint: "SHA256:" + "b".repeat(43) });
  const bindingId = await store.save(target, { password });
  const binding = { ...target, bindingId, workspaceId: randomUUID(), localPort: 4000, primary: false, remembered: true };
  const loaded = await store.load(binding);
  assert.ok(loaded && "password" in loaded && loaded.password === password);
  assert.ok(!(await readFile(join(dir, "vm-login-" + bindingId + ".json"), "utf8")).includes(password));
  await assert.rejects(store.load({ ...binding, host: "tester@other" }), /加密登录/);
  await store.remove(bindingId);
  await assert.rejects(store.load(binding), /加密登录/);
});

test("系统 SSH 与直连 SSH 均能按层区分转发禁止、端口无监听、非 NEUMA 与未开启接收", { timeout: 30000 }, async t => {
  assert.match(classifySystemSshError("Host key verification failed.\n", { host: "vm", port: 3000 }) ?? "", /指纹/);
  assert.match(classifySystemSshError("Permission denied (publickey).\n", { host: "vm", port: 3000 }) ?? "", /免密登录失败/);
  assert.match(classifySystemSshError("channel 2: open failed: administratively prohibited: open failed\n", { host: "vm", port: 3000 }) ?? "", /administratively prohibited/);
  assert.match(classifySystemSshError("channel 2: open failed: connect failed: Connection refused\n", { host: "vm", port: 3000 }) ?? "", /没有服务监听/);
  assert.match(classifySystemSshError("ssh: connect to host 10.0.0.1 port 22: Connection refused\n", { host: "vm", port: 3000 }) ?? "", /未响应/);

  const password = randomUUID();
  const hostKeys = [ssh2.utils.generateKeyPairSync("ed25519").private];
  // 1) 远端 NEUMA 未开启接收部署（vmReceive=false）
  const noReceiveData = await mkdtemp(join(tmpdir(), "neuma-vm-noreceive-"));
  const noReceiveAgents = new PrototypeAgents({ dataDir: noReceiveData, cwd: noReceiveData, config: { llmConfigured: true } });
  const noReceiveServer = createApp({ dataDir: noReceiveData, cwd: noReceiveData, config: { llmConfigured: true }, prototypeAgents: noReceiveAgents, vmReceive: false });
  await noReceiveServer.ready;
  await new Promise<void>((resolve, reject) => { noReceiveServer.once("error", reject); noReceiveServer.listen(0, "127.0.0.1", resolve); });
  t.after(async () => {
    await noReceiveServer.dispose();
    noReceiveServer.closeAllConnections();
    if (noReceiveServer.listening) await new Promise<void>(resolve => noReceiveServer.close(() => resolve()));
    await rm(noReceiveData, { recursive: true, force: true });
  });
  const noReceivePort = (noReceiveServer.address() as { port: number }).port;

  // 2) 非 NEUMA 普通 HTTP 服务（返回 200 HTML）
  const foreignHttp = createHttpServer((_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>website</html>"); });
  await new Promise<void>((resolve, reject) => { foreignHttp.once("error", reject); foreignHttp.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise<void>(resolve => foreignHttp.close(() => resolve())));
  const foreignPort = (foreignHttp.address() as { port: number }).port;

  // 3) 确定未监听的空闲端口
  const unused = createNetServer();
  await new Promise<void>((resolve, reject) => { unused.once("error", reject); unused.listen(0, "127.0.0.1", resolve); });
  const unusedPort = (unused.address() as { port: number }).port;
  await new Promise<void>(resolve => unused.close(() => resolve()));

  // 4) 禁止端口转发的 SSH 服务（不注册 tcpip 监听，返回 SSH CHANNEL_OPEN_FAILURE.ADMINISTRATIVELY_PROHIBITED = 1）
  const prohibitedSsh = new ssh2.Server({ hostKeys }, client => {
    client.on("error", () => {});
    client.on("authentication", ctx => {
      if (ctx.username === "tester" && ctx.method === "password" && ctx.password === password) return ctx.accept();
      ctx.reject();
    });
  });
  await new Promise<void>((resolve, reject) => { prohibitedSsh.once("error", reject); prohibitedSsh.listen(0, "127.0.0.1", resolve); });
  t.after(() => prohibitedSsh.close());
  const prohibitedSshPort = (prohibitedSsh.address() as { port: number }).port;

  // 5) 允许端口转发的 SSH 服务（目标端口拒绝时 reject() 返回 CONNECT_FAILED = 2）
  const ssh = new ssh2.Server({ hostKeys }, client => {
    client.on("error", () => {});
    client.on("authentication", ctx => {
      if (ctx.username === "tester" && ctx.method === "password" && ctx.password === password) return ctx.accept();
      ctx.reject();
    });
    client.on("tcpip", (accept, reject, info) => {
      const socket = connect(info.destPort, "127.0.0.1");
      socket.once("connect", () => {
        const channel = accept();
        channel.on("error", () => socket.destroy());
        channel.once("close", () => socket.destroy());
        socket.once("close", () => channel.destroy());
        channel.pipe(socket).pipe(channel);
      });
      socket.once("error", () => reject());
    });
  });
  await new Promise<void>((resolve, reject) => { ssh.once("error", reject); ssh.listen(0, "127.0.0.1", resolve); });
  t.after(() => ssh.close());
  const sshPort = (ssh.address() as { port: number }).port;

  const local = await instance(t);
  const prohibitedTarget = { host: "tester@127.0.0.1", auth: "password", sshPort: prohibitedSshPort };
  const { fingerprint: prohibitedFp } = await local.control("fingerprint", { ...prohibitedTarget, port: 3000 });
  await assert.rejects(
    local.control("bind", { ...prohibitedTarget, port: 3000, fingerprint: prohibitedFp, login: { password } }),
    /禁止了端口转发.*administratively prohibited/,
  );

  const baseTarget = { host: "tester@127.0.0.1", auth: "password", sshPort };
  const { fingerprint } = await local.control("fingerprint", { ...baseTarget, port: unusedPort });
  await assert.rejects(
    local.control("bind", { ...baseTarget, port: unusedPort, fingerprint, login: { password } }),
    /没有服务监听.*neuma vm setup/,
  );
  await assert.rejects(
    local.control("bind", { ...baseTarget, port: noReceivePort, fingerprint, login: { password } }),
    /未开启接收部署.*neuma vm setup/,
  );
  await assert.rejects(
    local.control("bind", { ...baseTarget, port: foreignPort, fingerprint, login: { password } }),
    /不是 NEUMA 服务/,
  );
});

test("本机通过隧道统一代理云端定时任务与通知，离线保留上次同步快照，解绑清空缓存", { timeout: 30_000 }, async t => {
  const remote = await instance(t, { vmHostOnly: true });
  let tunnelAlive = true;
  const open: OpenTunnel = async () => ({
    port: remote.port,
    alive: () => tunnelAlive,
    close() { tunnelAlive = false; },
  });
  const local = await instance(t, { open });

  // 未绑定虚拟机时，/api/schedules 不附带 cloud 字段，保持完全向后兼容
  const unbound = await (await fetch(local.base + "/api/schedules")).json();
  assert.equal("cloud" in unbound, false);
  const unboundSummary = await (await fetch(local.base + "/api/schedules?summary=1")).json();
  assert.equal("cloud" in unboundSummary, false);

  // 制作并部署一个助手到云端
  const agentId = "daily-brief";
  await local.agents.build({ id: agentId, name: "早报助手", draft: validDraft() });
  const { binding } = await local.control("bind", { host: "cloud-node", port: 3000 });
  await local.control("deploy", { id: agentId, revision: 1, bindingId: binding.bindingId });

  // 本机 GET /api/schedules 聚合云端目标列表
  const initial = await (await fetch(local.base + "/api/schedules")).json();
  assert.equal(initial.cloud.bound, true);
  assert.equal(initial.cloud.connected, true);
  assert.equal(initial.cloud.supported, true);
  assert.equal(initial.cloud.configured, true);
  assert.equal(initial.cloud.agents.length, 1);
  assert.equal(initial.cloud.agents[0].agentId, agentId);
  const target = initial.cloud.agents[0];

  // 本机 POST /api/schedules { location: "cloud" } 创建云端计划
  const createdResp = await local.post("/api/schedules", {
    location: "cloud",
    bindingId: binding.bindingId,
    action: "create",
    title: "云端早报",
    message: "汇总今日要事",
    agentId: target.agentId,
    delivery: target.delivery,
    frequency: "daily",
    date: "2035-01-01",
    time: "08:30",
    zone: "Asia/Shanghai",
  });
  assert.equal(createdResp.status, 200);
  const created = await createdResp.json();
  assert.equal(created.schedules.length, 0);
  assert.equal(created.cloud.schedules.length, 1);
  assert.equal(created.cloud.schedules[0].title, "云端早报");

  // 核对云端确实落盘了该计划，而本机不受污染
  const remoteOnly = await (await fetch(remote.base + "/api/schedules")).json();
  assert.equal(remoteOnly.schedules.length, 1);
  assert.equal(remoteOnly.schedules[0].title, "云端早报");
  assert.equal("cloud" in remoteOnly, false);

  // 本机暂停并恢复云端计划
  const jobId = created.cloud.schedules[0].id;
  const paused = await (await local.post("/api/schedules", {
    location: "cloud", bindingId: binding.bindingId, action: "pause", id: jobId,
  })).json();
  assert.equal(paused.cloud.schedules[0].nextAt, null);
  const resumed = await (await local.post("/api/schedules", {
    location: "cloud", bindingId: binding.bindingId, action: "resume", id: jobId,
  })).json();
  assert.ok(typeof resumed.cloud.schedules[0].nextAt === "number");

  // 模拟隧道离线：本机 /api/schedules 与 /api/vm 仍返回上次同步快照，不丢视图
  tunnelAlive = false;
  const offlineSchedules = await (await fetch(local.base + "/api/schedules")).json();
  assert.equal(offlineSchedules.cloud.bound, true);
  assert.equal(offlineSchedules.cloud.connected, false);
  assert.equal(offlineSchedules.cloud.schedules.length, 1);
  assert.equal(offlineSchedules.cloud.schedules[0].title, "云端早报");
  const offlineVm = await local.control("status");
  assert.equal(offlineVm.online, null);
  assert.equal(offlineVm.cachedOnline.agents.length, 1);
  assert.equal(offlineVm.cachedOnline.agents[0].id, agentId);

  // 离线时尝试修改云端计划返回明确提示
  const offlineEdit = await local.post("/api/schedules", {
    location: "cloud", bindingId: binding.bindingId, action: "pause", id: jobId,
  });
  assert.equal(offlineEdit.status, 400);
  assert.match((await offlineEdit.json()).error, /未连接/);

  // 重连后可删除云端计划，解绑后清空 vm-cache.json 且 /api/schedules 不再包含 cloud
  tunnelAlive = true;
  await local.control("reconnect", { bindingId: binding.bindingId });
  const deleted = await (await local.post("/api/schedules", {
    location: "cloud", bindingId: binding.bindingId, action: "delete", id: jobId,
  })).json();
  assert.equal(deleted.cloud.schedules.length, 0);
  await local.control("unbind", { bindingId: binding.bindingId });
  const afterUnbind = await (await fetch(local.base + "/api/schedules")).json();
  assert.equal("cloud" in afterUnbind, false);
});

test("云端统一 API 与 MCP 网关：本机隧道免公网直连、跨机域名持 Key 调用、管理面严格隔离与防暴破限流", { timeout: 30_000 }, async t => {
  const remote = await instance(t, { vmHostOnly: true, gatewayPublicUrl: "https://agents.example.test" });
  let tunnelAlive = true;
  const open: OpenTunnel = async () => ({
    port: remote.port,
    alive: () => tunnelAlive,
    close() { tunnelAlive = false; },
  });
  const local = await instance(t, { open });

  const id = "code-helper";
  await local.agents.build({ id, name: "云端研发助手", draft: validDraft() });
  const { binding } = await local.control("bind", { host: "cloud-node", port: 3000 });
  const deployed = await local.control("deploy", { id, revision: 1, bindingId: binding.bindingId });
  assert.equal(deployed.online.publicUrl, "https://agents.example.test");
  assert.equal(deployed.online.agents[0].gateway.enabled, false);
  assert.ok(deployed.online.agents[0].gateway.availableConversationVersion);

  // 从本机远程为云端助手开启对外 API / MCP 接口并拿到一次性 Key
  const configured = await local.control("gateway_configure", {
    bindingId: binding.bindingId,
    id,
    actionIds: [],
    includeConversation: true,
  });
  const token: string = configured.gatewayToken;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(configured.online.agents[0].gateway.enabled, true);
  assert.equal(configured.online.agents[0].gateway.conversationEnabled, true);
  // 确认本机缓存中绝不落盘明文 Key
  const cacheText = await readFile(join(local.dataDir, "vm-cache.json"), "utf8");
  assert.equal(cacheText.includes(token), false);

  // 1) 本机 Coding Agent 通过 /cloud/gateway/* 免公网直连（REST + MCP）
  const localActions = await fetch(`${local.base}/cloud/gateway/v1/agents/${id}/actions`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(localActions.status, 200);
  const actionsBody = await localActions.json();
  assert.ok(actionsBody.conversationVersion);

  const mcpClient = new Client({ name: "coding-agent-test", version: "1.0.0" });
  await mcpClient.connect(new StreamableHTTPClientTransport(
    new URL(`${local.base}/cloud/gateway/mcp/${id}`),
    { requestInit: { headers: { authorization: `Bearer ${token}` } } },
  ));
  t.after(() => mcpClient.close());
  const tools = (await mcpClient.listTools()).tools.map(item => item.name).sort();
  assert.deepEqual(tools, ["ask_agent", "cancel_task", "get_task", "read_artifact"]);

  // 2) 模拟跨机器通过公网反代（Host: agents.example.test）访问云端 /gateway/*
  const rawGet = (port: number, path: string, headers: Record<string, string>) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, path, method: "GET", headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });

  const publicOk = await rawGet(remote.port, `/gateway/v1/agents/${id}/actions`, {
    host: "agents.example.test",
    authorization: `Bearer ${token}`,
  });
  assert.equal(publicOk.status, 200);

  // 未配置的公网域名被 403 拒绝
  const wrongHost = await rawGet(remote.port, `/gateway/v1/agents/${id}/actions`, {
    host: "evil.example.test",
    authorization: `Bearer ${token}`,
  });
  assert.equal(wrongHost.status, 403);

  // 即使反代错误转发了管理面路径（/ 或 /api/health 或 /api/schedules），也必须返回 403 绝不暴露
  for (const adminPath of ["/", "/api/health", "/api/schedules"]) {
    const blocked = await rawGet(remote.port, adminPath, { host: "agents.example.test" });
    assert.equal(blocked.status, 403, `公网域名访问 ${adminPath} 必须被 403 拦截`);
  }

  // 畸形或带 userinfo 的 Host 头在管理面和本机云端代理均返回 403（绝不 500 也不放行）
  for (const badHost of ["evil.com@127.0.0.1:3000", "127.0.0.1:3000/inject", "bad host"]) {
    assert.equal((await rawGet(remote.port, "/", { host: badHost })).status, 403, `畸形 Host ${badHost} 访问 / 应返回 403`);
    assert.equal((await rawGet(remote.port, "/api/health", { host: badHost })).status, 403, `畸形 Host ${badHost} 访问 /api/health 应返回 403`);
    assert.equal((await rawGet(local.port, `/cloud/gateway/v1/agents/${id}/actions`, { host: badHost, authorization: `Bearer ${token}` })).status, 403, `畸形 Host ${badHost} 访问 /cloud/gateway 应返回 403`);
  }

  // 本机 /cloud/gateway/* 代理在发送给隧道前本地拒绝超限请求体（413 request_too_large）
  const oversized = await fetch(`${local.base}/cloud/gateway/v1/agents/${id}/turns`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ message: "x".repeat(300 * 1024), mutationId: "oversized_req_1", deliveryVersion: actionsBody.conversationVersion }),
  });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).reason, "request_too_large");

  // 防暴破限流：即使客户端每轮伪造不同的前置 X-Forwarded-For，仍按末尾真实反代 IP 计数，连续 20 次 401 后第 21 次返回 429
  const wrongToken = "a".repeat(43);
  for (let i = 0; i < 20; i++) {
    const bad = await rawGet(remote.port, `/gateway/v1/agents/${id}/actions`, {
      host: "agents.example.test",
      "x-forwarded-for": `198.51.100.${i + 1}, 203.0.113.9`,
      authorization: `Bearer ${wrongToken}`,
    });
    assert.equal(bad.status, 401);
  }
  const limited = await rawGet(remote.port, `/gateway/v1/agents/${id}/actions`, {
    host: "agents.example.test",
    "x-forwarded-for": "192.0.2.77, 203.0.113.9",
    authorization: `Bearer ${wrongToken}`,
  });
  assert.equal(limited.status, 429);
  assert.match(limited.body, /gateway_rate_limited/);

  // 3) 隧道离线时本机 /cloud/gateway/* 返回 503 vm_offline
  tunnelAlive = false;
  const offlineCall = await fetch(`${local.base}/cloud/gateway/v1/agents/${id}/actions`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(offlineCall.status, 503);
  assert.equal((await offlineCall.json()).reason, "vm_offline");

  // 4) 重连后远程停用云端接口，原 API Key 立即失效（401）
  tunnelAlive = true;
  await local.control("reconnect", { bindingId: binding.bindingId });
  const revoked = await local.control("gateway_revoke", { bindingId: binding.bindingId, id });
  assert.equal(revoked.online.agents[0].gateway.enabled, false);
  const afterRevoke = await rawGet(remote.port, `/gateway/v1/agents/${id}/actions`, {
    host: "agents.example.test",
    authorization: `Bearer ${token}`,
  });
  assert.equal(afterRevoke.status, 401);
});

test("云端同机配对锁隔离 127.0.0.1 其他进程，通过本机一次性票据换 HttpOnly 会话访问远端并加密保存配对密钥", { timeout: 30_000 }, async t => {
  const remoteDir = await mkdtemp(join(tmpdir(), "neuma-vm-paired-remote-"));
  t.after(() => rm(remoteDir, { recursive: true, force: true }));
  const { secret: hostSecret } = await ensureVmHostSecret(remoteDir);
  const remote = await instance(t, { dataDir: remoteDir, vmHostOnly: true });

  // 1) 同机其他非授权进程（如共享服务器上的网站账号）访问远端 127.0.0.1 全部被 401 拦截
  const health = await (await fetch(remote.base + "/api/health")).json();
  assert.equal(health.ok, true);
  assert.equal(health.hostAuth, true);
  assert.equal((await fetch(remote.base + "/api/vm/peer", { headers: { "x-neuma-hosting": "1" } })).status, 401);
  assert.equal((await fetch(remote.base + "/api/vm/peer", { headers: { "x-neuma-hosting": "1", "x-neuma-host-secret": "z".repeat(43) } })).status, 401);
  assert.equal((await fetch(remote.base + "/api/settings")).status, 401);
  assert.equal((await fetch(remote.base + "/api/schedules")).status, 401);
  assert.equal((await fetch(remote.base + "/api/vm/session?ticket=" + "b".repeat(43), { redirect: "manual" })).status, 401);

  const open: OpenTunnel = async () => ({ port: remote.port, alive: () => true, close() {} });
  const key = randomBytes(32);
  const pairingKeySource = async () => key;
  const local = await instance(t, { open, vmPairingKeySource: pairingKeySource });
  const agentId = "secure-bot";
  await local.agents.build({ id: agentId, name: "隔离助手", draft: validDraft() });

  // 2) 未提供节点配对密钥时绑定给出明确指引，提供错误密钥时报错
  await assert.rejects(local.control("bind", { host: "cloud-node", port: 3000 }), /同机配对锁.*--show-secret/);
  await assert.rejects(local.control("bind", { host: "cloud-node", port: 3000, hostSecret: "w".repeat(43) }), /节点配对密钥无效/);

  // 3) 提供正确配对密钥完成绑定，磁盘不留明文密钥，部署与云端定时任务与网关全部正常工作
  const bound = await local.control("bind", { host: "cloud-node", port: 3000, hostSecret });
  assert.equal(bound.binding.paired, true);
  assert.equal(bound.online.hostAuth, true);
  for (const file of ["vm-binding.json", "vm-cache.json", `vm-pair-${bound.binding.bindingId}.json`]) {
    const content = await readFile(join(local.dataDir, file), "utf8");
    assert.equal(content.includes(hostSecret), false, `${file} 不应包含明文节点配对密钥`);
  }

  const deployed = await local.control("deploy", { bindingId: bound.binding.bindingId, id: agentId, revision: 1 });
  assert.equal(deployed.online.agents.length, 1);
  const configured = await local.control("gateway_configure", {
    bindingId: bound.binding.bindingId, id: agentId, actionIds: [], includeConversation: true,
  });
  // 云端助手对外 /gateway/* 凭助手 API Key 独立鉴权，不受同机配对锁阻断
  const gwRes = await fetch(`${local.base}/cloud/gateway/v1/agents/${agentId}/actions`, {
    headers: { authorization: `Bearer ${configured.gatewayToken}` },
  });
  assert.equal(gwRes.status, 200);

  // 4) 本机 GET /api/vm/open?target=settings 经隧道签发一次性票据 → 远端 /api/vm/session 换 HttpOnly Cookie
  const openResp = await fetch(`${local.base}/api/vm/open?target=settings`, { redirect: "manual" });
  assert.equal(openResp.status, 302);
  assert.equal(openResp.headers.get("referrer-policy"), "no-referrer");
  const sessionUrl = openResp.headers.get("location")!;
  assert.match(sessionUrl, new RegExp(`^http://127\\.0\\.0\\.1:${remote.port}/api/vm/session\\?ticket=[A-Za-z0-9_-]{43}&target=settings`));

  const redeemResp = await fetch(sessionUrl, { redirect: "manual" });
  assert.equal(redeemResp.status, 302);
  assert.match(redeemResp.headers.get("location") ?? "", /^\/\?vm=1&from=\d+#settings$/);
  const setCookie = redeemResp.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /^neuma_host_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/$/);
  const cookiePair = setCookie.split(";")[0]!;

  // 票据一次性使用：重放同一 URL 必须返回 401
  assert.equal((await fetch(sessionUrl, { redirect: "manual" })).status, 401);

  // 持浏览器 HttpOnly Cookie 可访问远端 /api/settings 与 /api/schedules，但不能访问 /api/vm/peer（必须 header）
  assert.equal((await fetch(remote.base + "/api/settings", { headers: { cookie: cookiePair } })).status, 200);
  assert.equal((await fetch(remote.base + "/api/schedules", { headers: { cookie: cookiePair } })).status, 200);
  assert.equal((await fetch(remote.base + "/api/vm/peer", { headers: { "x-neuma-hosting": "1", cookie: cookiePair } })).status, 401);

  // 5) 重启本机后免重新输入密钥自动重连；解绑彻底清理本机加密配对文件
  const localDir = local.dataDir;
  await local.close();
  const restarted = await instance(t, { dataDir: localDir, open, vmPairingKeySource: pairingKeySource });
  const reconnected = await restarted.control("reconnect", { bindingId: bound.binding.bindingId });
  assert.equal(reconnected.online.hostAuth, true);
  assert.equal(reconnected.online.agents.length, 1);

  await restarted.control("unbind", { bindingId: bound.binding.bindingId });
  const remaining = (await readdir(localDir)).filter(name => name.startsWith("vm-pair-"));
  assert.deepEqual(remaining, []);
});
