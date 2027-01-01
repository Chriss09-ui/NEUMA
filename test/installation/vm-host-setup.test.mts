import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs } from "../../src/installation/installation-cli.mjs";
import {
  inspectVmHost,
  quoteSystemdArg,
  recommendVmMemory,
  renderVmServiceUnit,
  setupVmHost,
  type CommandOutcome,
} from "../../src/installation/vm-host-setup.mjs";

function captureOutput() {
  let text = "";
  return {
    output: { write(chunk: string) { text += chunk; return true; } },
    read: () => text,
  };
}

test("CLI 校验 vm setup 与 vm status 参数组合", () => {
  const setup = parseCliArgs(["vm", "setup", "--port", "3100", "--memory", "768", "--dry-run"], { home: "/h" });
  assert.equal(setup.command, "vm");
  assert.equal(setup.subcommand, "setup");
  assert.equal(setup.port, 3100);
  assert.equal(setup.memory, 768);
  assert.equal(setup.dryRun, true);
  assert.equal(setup.dataDir, "/h/.neuma");

  const status = parseCliArgs(["vm", "status", "--port", "3005"], { home: "/h" });
  assert.equal(status.command, "vm");
  assert.equal(status.subcommand, "status");
  assert.equal(status.port, 3005);

  assert.equal(parseCliArgs(["vm", "--help"]).help, true);
  assert.throws(() => parseCliArgs(["vm"]), /vm setup/);
  assert.throws(() => parseCliArgs(["vm", "invalid"]), /vm setup/);
  assert.throws(() => parseCliArgs(["vm", "status", "--dry-run"]), /--dry-run/);
  assert.throws(() => parseCliArgs(["vm", "status", "--memory", "512"]), /--memory/);
  assert.throws(() => parseCliArgs(["vm", "setup", "--memory", "128"]), /256/);
  assert.throws(() => parseCliArgs(["vm", "setup", "--memory", "-512"]), /--memory/);
  assert.throws(() => parseCliArgs(["vm", "setup", "--port", "-1", "--memory", "512"]), /端口/);
  assert.throws(() => parseCliArgs(["doctor", "--port", "3000"]), /--port/);
});

test("按宿主机内存自动计算安全的 MemoryMax 与 Node 堆上限", () => {
  const small = recommendVmMemory(1638 * 1024 * 1024);
  assert.equal(small.lowMemory, true);
  assert.equal(small.profile, "lightweight");
  assert.equal(small.memoryMaxMiB, 704);
  assert.ok(small.nodeHeapMiB >= 192 && small.nodeHeapMiB <= small.memoryMaxMiB - 128);

  const medium = recommendVmMemory(4096 * 1024 * 1024);
  assert.equal(medium.lowMemory, false);
  assert.equal(medium.profile, "standard");
  assert.equal(medium.memoryMaxMiB, 2048);

  const large = recommendVmMemory(16384 * 1024 * 1024);
  assert.equal(large.memoryMaxMiB, 4096);

  const custom = recommendVmMemory(1638 * 1024 * 1024, 1500);
  assert.equal(custom.memoryMaxMiB, 1500);
  assert.equal(custom.exceedsRecommended, true);
});

test("systemd 单元文件安全转义特殊字符并拒绝注入", () => {
  assert.equal(quoteSystemdArg('/opt/neuma 100%/"bin"'), '"/opt/neuma 100%%/\\"bin\\""');
  assert.throws(() => quoteSystemdArg("/tmp/bad\nExecStart=/bin/sh"), /换行/);
  assert.throws(() => quoteSystemdArg("/tmp/bad\0path"), /空字符/);

  const unit = renderVmServiceUnit({
    nodePath: "/usr/bin/node",
    cliPath: "/home/neuma/app 100%/bin/neuma.cjs",
    port: 3000,
    dataDir: "/home/neuma/.neuma",
    memoryMaxMiB: 704,
    nodeHeapMiB: 492,
  });
  assert.match(unit, /Environment=NEUMA_VM_RECEIVE=1/);
  assert.match(unit, /Environment=NEUMA_VM_HOST_ONLY=1/);
  assert.match(unit, /Environment=NODE_OPTIONS=--max-old-space-size=492/);
  assert.match(unit, /MemoryMax=704M/);
  assert.match(unit, /UMask=0077/);
  assert.match(unit, /ExecStart="\/usr\/bin\/node" "\/home\/neuma\/app 100%%\/bin\/neuma\.cjs" --no-open --port 3000 --data-dir "\/home\/neuma\/\.neuma"/);
});

test("setupVmHost 拒绝非 Linux、root 账号与隔离不可用，不写入服务文件", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "neuma-vm-setup-"));
  t.after(() => rm(home, { recursive: true, force: true }));

  const mac = captureOutput();
  const macRes = await setupVmHost({
    dataDir: join(home, ".neuma"),
    output: mac.output,
    deps: { platform: "darwin", home, uid: 1000, username: "alice" },
  });
  assert.equal(macRes.ok, false);
  assert.match(mac.read(), /仅用于在 Linux/);

  const root = captureOutput();
  const rootRes = await setupVmHost({
    dataDir: join(home, ".neuma"),
    output: root.output,
    deps: { platform: "linux", home, uid: 0, username: "root" },
  });
  assert.equal(rootRes.ok, false);
  assert.match(root.read(), /请勿使用 root/);

  const noIso = captureOutput();
  const noIsoRes = await setupVmHost({
    dataDir: join(home, ".neuma"),
    output: noIso.output,
    deps: {
      platform: "linux", home, uid: 1001, username: "neuma",
      totalMemoryBytes: 1638 * 1024 * 1024,
      probeIsolation: async () => ({ available: false, reason: "Landlock 不可用" }),
    },
  });
  assert.equal(noIsoRes.ok, false);
  assert.match(noIso.read(), /Landlock 不可用/);
  await assert.rejects(stat(noIsoRes.serviceFile));
});

test("setupVmHost 支持预览模式与完整常驻配置，正确提示低内存与 Linger 授权", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "neuma-vm-setup-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dataDir = join(home, ".neuma");

  const dry = captureOutput();
  let invokedCommands: string[] = [];
  const dryRes = await setupVmHost({
    dataDir,
    dryRun: true,
    output: dry.output,
    deps: {
      platform: "linux", arch: "x64", home, uid: 1001, username: "neuma",
      totalMemoryBytes: 1638 * 1024 * 1024,
      nodePath: "/usr/bin/node", cliPath: "/usr/lib/neuma/bin/neuma.cjs",
      probeIsolation: async () => ({ available: true }),
      runCommand(cmd, args): CommandOutcome {
        invokedCommands.push([cmd, ...args].join(" "));
        if (cmd === "loginctl") return { status: 0, stdout: "Linger=no\n", stderr: "" };
        return { status: 0, stdout: "", stderr: "" };
      },
    },
  });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.linger, "no");
  assert.match(dry.read(), /预览模式/);
  assert.match(dry.read(), /MemoryMax=704M/);
  assert.match(dry.read(), /sudo loginctl enable-linger neuma/);
  assert.deepEqual(invokedCommands, ["loginctl show-user neuma -p Linger"]);
  await assert.rejects(stat(dryRes.serviceFile));

  invokedCommands = [];
  const live = captureOutput();
  const liveRes = await setupVmHost({
    dataDir,
    port: 3010,
    output: live.output,
    deps: {
      platform: "linux", arch: "arm64", home, uid: 1001, username: "neuma",
      totalMemoryBytes: 1638 * 1024 * 1024,
      nodePath: "/usr/bin/node", cliPath: "/usr/lib/neuma/bin/neuma.cjs",
      probeIsolation: async () => ({ available: true }),
      sleep: async () => {},
      runCommand(cmd, args): CommandOutcome {
        invokedCommands.push([cmd, ...args].join(" "));
        if (cmd === "systemctl" && args[1] === "is-active") return { status: 0, stdout: "active\n", stderr: "" };
        if (cmd === "loginctl") return { status: 0, stdout: "Linger=no\n", stderr: "" };
        return { status: 0, stdout: "", stderr: "" };
      },
      probeLocalHttp: async (_port, path) => path === "/api/health"
        ? { ok: true, statusCode: 200, body: { state: "ready", runtime: { engine: "neuma" } } }
        : { ok: true, statusCode: 200, body: { protocol: 1, workspaceId: "11111111-1111-1111-1111-111111111111" } },
    },
  });
  assert.equal(liveRes.ok, true);
  assert.equal(liveRes.serviceActive, true);
  assert.equal(liveRes.healthReady, true);
  assert.equal(liveRes.peerReady, true);
  assert.equal(liveRes.linger, "no");
  const written = await readFile(liveRes.serviceFile, "utf8");
  assert.match(written, /--port 3010/);
  assert.match(written, /MemoryMax=704M/);
  assert.deepEqual(invokedCommands, [
    "systemctl --user daemon-reload",
    "systemctl --user enable neuma.service",
    "systemctl --user restart neuma.service",
    "systemctl --user is-active neuma.service",
    "loginctl show-user neuma -p Linger",
  ]);
  assert.match(live.read(), /sudo loginctl enable-linger neuma/);
  assert.match(live.read(), /neuma@<服务器地址>/);

  const statusOk = captureOutput();
  const inspected = await inspectVmHost({
    dataDir,
    port: 3010,
    output: statusOk.output,
    deps: {
      platform: "linux", arch: "arm64", home, uid: 1001, username: "neuma",
      totalMemoryBytes: 1638 * 1024 * 1024,
      runCommand: (cmd, args) => cmd === "loginctl"
        ? { status: 0, stdout: "Linger=yes\n", stderr: "" }
        : { status: 0, stdout: args[1] === "is-active" ? "active\n" : "", stderr: "" },
      probeLocalHttp: async (_port, path) => path === "/api/health"
        ? { ok: true, statusCode: 200, body: { state: "ready", runtime: { engine: "neuma" } } }
        : { ok: true, statusCode: 200, body: { protocol: 1, workspaceId: "11111111-1111-1111-1111-111111111111" } },
    },
  });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.serviceInstalled, true);
  assert.equal(inspected.linger, "yes");

  const statusNoReceive = captureOutput();
  const noReceive = await inspectVmHost({
    dataDir,
    port: 3010,
    output: statusNoReceive.output,
    deps: {
      platform: "linux", arch: "arm64", home, uid: 1001, username: "neuma",
      totalMemoryBytes: 1638 * 1024 * 1024,
      runCommand: () => ({ status: 0, stdout: "active\n", stderr: "" }),
      probeLocalHttp: async (_port, path) => path === "/api/health"
        ? { ok: true, statusCode: 200, body: { state: "ready", runtime: { engine: "neuma" } } }
        : { ok: false, statusCode: 403, body: { error: "未开放虚拟机部署。" } },
    },
  });
  assert.equal(noReceive.ok, false);
  assert.equal(noReceive.healthReady, true);
  assert.equal(noReceive.peerReady, false);
  assert.match(statusNoReceive.read(), /缺少 NEUMA_VM_RECEIVE=1/);
});

test("neuma vm setup --public-url 校验 https 地址并生成跨机网关环境变量与最小反代提示", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "neuma-vm-public-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dataDir = join(home, ".neuma");

  assert.equal(parseCliArgs(["vm", "setup", "--public-url", "https://agents.example.com"]).publicUrl, "https://agents.example.com");
  assert.throws(() => parseCliArgs(["vm", "status", "--public-url", "https://agents.example.com"]), /只用于 neuma vm setup/);
  assert.throws(() => renderVmServiceUnit({
    nodePath: "/usr/bin/node", cliPath: "/usr/lib/neuma/bin/neuma.cjs", port: 3000, dataDir,
    memoryMaxMiB: 704, nodeHeapMiB: 492, publicUrl: "http://agents.example.com",
  }), /必须使用 https/);
  assert.throws(() => renderVmServiceUnit({
    nodePath: "/usr/bin/node", cliPath: "/usr/lib/neuma/bin/neuma.cjs", port: 3000, dataDir,
    memoryMaxMiB: 704, nodeHeapMiB: 492, publicUrl: "https://agents.example.com/subpath",
  }), /不能包含路径/);

  const unit = renderVmServiceUnit({
    nodePath: "/usr/bin/node", cliPath: "/usr/lib/neuma/bin/neuma.cjs", port: 3000, dataDir,
    memoryMaxMiB: 704, nodeHeapMiB: 492, publicUrl: "https://agents.example.com/",
  });
  assert.match(unit, /Environment=NEUMA_GATEWAY_PUBLIC_URL=https:\/\/agents\.example\.com/);

  const out = captureOutput();
  const res = await setupVmHost({
    dataDir,
    port: 3000,
    publicUrl: "https://agents.example.com",
    output: out.output,
    deps: {
      platform: "linux",
      arch: "x64",
      uid: 1002,
      username: "neuma",
      home,
      totalMemoryBytes: 2 * 1024 * 1024 * 1024,
      nodePath: "/usr/bin/node",
      cliPath: "/usr/lib/neuma/bin/neuma.cjs",
      probeIsolation: async () => ({ available: true }),
      runCommand: (_cmd, args) => {
        if (args.includes("is-active")) return { status: 0, stdout: "active\n", stderr: "" };
        if (args.includes("show-user")) return { status: 0, stdout: "Linger=yes\n", stderr: "" };
        return { status: 0, stdout: "", stderr: "" };
      },
      probeLocalHttp: async (_port, path) => path === "/api/health"
        ? { ok: true, statusCode: 200, body: { state: "ready", runtime: { engine: "neuma" } } }
        : { ok: true, statusCode: 200, body: { protocol: 1, workspaceId: "ws-1" } },
      sleep: async () => {},
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.hostAuthEnabled, true);
  assert.match(out.read(), /proxy_set_header X-Forwarded-For \$remote_addr;/);
  assert.doesNotMatch(out.read(), /\$proxy_add_x_forwarded_for/);
});

test("neuma vm setup 自动生成 0600 配对锁、支持 --rotate-secret 轮换与 --show-secret 查看并默认对非交互隐藏密钥", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "neuma-vm-auth-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dataDir = join(home, ".neuma");

  assert.equal(parseCliArgs(["vm", "setup", "--rotate-secret"]).rotateSecret, true);
  assert.equal(parseCliArgs(["vm", "status", "--show-secret"]).showSecret, true);
  assert.throws(() => parseCliArgs(["vm", "status", "--rotate-secret"]), /只用于 neuma vm setup/);
  assert.throws(() => parseCliArgs(["doctor", "--show-secret"]), /只用于 neuma vm setup 或 neuma vm status/);

  const baseDeps = {
    platform: "linux" as const,
    arch: "x64",
    uid: 1002,
    username: "neuma",
    home,
    totalMemoryBytes: 2 * 1024 * 1024 * 1024,
    nodePath: "/usr/bin/node",
    cliPath: "/usr/lib/neuma/bin/neuma.cjs",
    probeIsolation: async () => ({ available: true }),
    runCommand: (_cmd: string, args: string[]): CommandOutcome => {
      if (args.includes("is-active")) return { status: 0, stdout: "active\n", stderr: "" };
      if (args.includes("show-user")) return { status: 0, stdout: "Linger=yes\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
    sleep: async () => {},
  };

  let activeSecret = "";
  const makeProbe = () => async (_port: number, path: string, headers?: Record<string, string>) => {
    if (path === "/api/health") return { ok: true, statusCode: 200, body: { state: "ready", runtime: { engine: "neuma" } } };
    if (headers?.["x-neuma-host-secret"] === activeSecret && activeSecret) {
      return { ok: true, statusCode: 200, body: { protocol: 1, workspaceId: "ws-auth", hostAuth: true } };
    }
    return { ok: false, statusCode: 401, body: { error: "缺少或无效的节点配对密钥。" } };
  };

  // 1) 首次在非 TTY 下安装：生成 0600 vm-host-auth.json，不把明文密钥打印到非交互输出，并核实未授权探针返回 401
  const out1 = captureOutput();
  const setup1 = await setupVmHost({
    dataDir,
    port: 3000,
    output: out1.output,
    deps: {
      ...baseDeps,
      probeLocalHttp: async (port, path, headers) => {
        if (!activeSecret) {
          const saved = JSON.parse(await readFile(join(dataDir, "vm-host-auth.json"), "utf8"));
          activeSecret = saved.secret;
        }
        return makeProbe()(port, path, headers);
      },
    },
  });
  assert.equal(setup1.ok, true);
  assert.equal(setup1.hostAuthEnabled, true);
  assert.equal(setup1.hostAuthVerified, true);
  const authStat = await stat(join(dataDir, "vm-host-auth.json"));
  assert.equal(authStat.mode & 0o777, 0o600);
  assert.match(activeSecret, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(out1.read().includes(activeSecret), false);
  assert.match(out1.read(), /neuma vm status --show-secret/);

  // 2) vm status 默认不打印密钥；传 --show-secret 时展示密钥并核实 401 锁生效
  const outStatusHidden = captureOutput();
  const statusHidden = await inspectVmHost({ dataDir, port: 3000, output: outStatusHidden.output, deps: { ...baseDeps, probeLocalHttp: makeProbe() } });
  assert.equal(statusHidden.ok, true);
  assert.equal(statusHidden.hostAuthEnabled, true);
  assert.equal(statusHidden.hostAuthVerified, true);
  assert.equal(outStatusHidden.read().includes(activeSecret), false);

  const outStatusShown = captureOutput();
  await inspectVmHost({ dataDir, port: 3000, showSecret: true, output: outStatusShown.output, deps: { ...baseDeps, probeLocalHttp: makeProbe() } });
  assert.equal(outStatusShown.read().includes(activeSecret), true);

  // 3) 再次运行 vm setup（不带 --rotate-secret）沿用原密钥；带 --rotate-secret 生成新密钥
  const firstSecret = activeSecret;
  const outKeep = captureOutput();
  await setupVmHost({ dataDir, port: 3000, output: outKeep.output, deps: { ...baseDeps, probeLocalHttp: makeProbe() } });
  assert.equal(JSON.parse(await readFile(join(dataDir, "vm-host-auth.json"), "utf8")).secret, firstSecret);

  const outRotate = captureOutput();
  await setupVmHost({
    dataDir,
    port: 3000,
    rotateSecret: true,
    showSecret: true,
    output: outRotate.output,
    deps: {
      ...baseDeps,
      probeLocalHttp: async (port, path, headers) => {
        const saved = JSON.parse(await readFile(join(dataDir, "vm-host-auth.json"), "utf8"));
        activeSecret = saved.secret;
        return makeProbe()(port, path, headers);
      },
    },
  });
  assert.notEqual(activeSecret, firstSecret);
  assert.equal(outRotate.read().includes(activeSecret), true);
});
