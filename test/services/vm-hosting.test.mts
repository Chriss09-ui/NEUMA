import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import ssh2 from "ssh2";
import { VmLoginStore } from "../../src/services/vm-login.mjs";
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

async function instance(t: test.TestContext, options: { dataDir?: string; open?: OpenTunnel; work?: () => Promise<void>; vmHostOnly?: boolean } = {}) {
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
