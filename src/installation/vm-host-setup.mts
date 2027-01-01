import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { homedir, totalmem, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { APP_VERSION } from "../app-metadata.mjs";
import { errorField, objectFields } from "../runtime/type-boundary.mjs";
import { normalizeGatewayPublicUrl } from "../services/service-gateway.mjs";
import { ensureVmHostSecret, readVmHostSecret, VM_HOST_AUTH_FILE, VM_HOST_SECRET_HEADER } from "../services/vm-host-auth.mjs";
import { readInstallationSettings } from "./installation-runtime.mjs";

export const VM_SERVICE_NAME = "neuma.service";
export const DEFAULT_VM_PORT = 3000;

export interface VmMemoryPlan {
  totalMiB: number;
  memoryMaxMiB: number;
  nodeHeapMiB: number;
  lowMemory: boolean;
  exceedsRecommended: boolean;
  profile: "lightweight" | "standard";
}

export interface CommandOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  errorCode?: string;
}

export interface LocalHttpOutcome {
  ok: boolean;
  statusCode: number;
  body: Record<string, unknown> | null;
}

export interface VmHostDeps {
  platform?: NodeJS.Platform;
  arch?: string;
  uid?: number;
  username?: string;
  home?: string;
  totalMemoryBytes?: number;
  nodePath?: string;
  cliPath?: string;
  probeIsolation?: () => Promise<{ available: boolean; reason?: string }>;
  runCommand?: (command: string, args: string[]) => CommandOutcome;
  probeLocalHttp?: (port: number, path: string, headers?: Record<string, string>) => Promise<LocalHttpOutcome>;
  sleep?: (ms: number) => Promise<void>;
}

export interface VmSetupOptions {
  port?: number | undefined;
  dataDir: string;
  memoryMaxMiB?: number | undefined;
  publicUrl?: string | undefined;
  dryRun?: boolean | undefined;
  rotateSecret?: boolean | undefined;
  showSecret?: boolean | undefined;
  output: Pick<NodeJS.WriteStream, "write"> & { isTTY?: boolean };
  deps?: VmHostDeps | undefined;
}

export interface VmStatusOptions {
  port?: number | undefined;
  dataDir: string;
  showSecret?: boolean | undefined;
  output: Pick<NodeJS.WriteStream, "write"> & { isTTY?: boolean };
  deps?: VmHostDeps | undefined;
}

export interface VmSetupResult {
  ok: boolean;
  dryRun: boolean;
  serviceFile: string;
  port: number;
  dataDir: string;
  memory: VmMemoryPlan;
  publicUrl?: string;
  hostAuthEnabled: boolean;
  hostAuthVerified: boolean;
  serviceActive: boolean;
  healthReady: boolean;
  peerReady: boolean;
  linger: "yes" | "no" | "unknown";
}

export interface VmStatusResult {
  ok: boolean;
  serviceFile: string;
  serviceInstalled: boolean;
  serviceState: string;
  port: number;
  dataDir: string;
  memory: VmMemoryPlan;
  hostAuthEnabled: boolean;
  hostAuthVerified: boolean;
  healthReady: boolean;
  peerReady: boolean;
  linger: "yes" | "no" | "unknown";
}

const DEFAULT_CLI_PATH = fileURLToPath(new URL("../../bin/neuma.cjs", import.meta.url));
const MiB = 1024 * 1024;
const roundDown64 = (value: number) => Math.floor(value / 64) * 64;

export function recommendVmMemory(totalMemoryBytes: number, requestedMiB?: number): VmMemoryPlan {
  const totalMiB = Math.max(0, Math.floor(totalMemoryBytes / MiB));
  const lowMemory = totalMiB > 0 && totalMiB <= 2200;
  let memoryMaxMiB: number;
  if (requestedMiB !== undefined) {
    if (!Number.isInteger(requestedMiB) || requestedMiB < 256 || requestedMiB > 65536)
      throw new Error("--memory 必须是 256 到 65536 之间的整数（单位 MiB）。");
    memoryMaxMiB = requestedMiB;
  } else if (totalMiB === 0) {
    memoryMaxMiB = 1024;
  } else if (lowMemory) {
    memoryMaxMiB = Math.max(384, roundDown64(totalMiB * 0.45));
  } else if (totalMiB <= 4500) {
    memoryMaxMiB = Math.max(768, roundDown64(totalMiB * 0.5));
  } else {
    memoryMaxMiB = Math.min(4096, Math.max(1024, roundDown64(totalMiB * 0.5)));
  }
  const nodeHeapMiB = Math.max(192, Math.min(memoryMaxMiB - 128, Math.floor(memoryMaxMiB * 0.7)));
  const exceedsRecommended = requestedMiB !== undefined && totalMiB > 0 && requestedMiB > Math.floor(totalMiB * 0.8);
  return { totalMiB, memoryMaxMiB, nodeHeapMiB, lowMemory, exceedsRecommended, profile: lowMemory ? "lightweight" : "standard" };
}

export function quoteSystemdArg(value: string): string {
  if (!value || /[\0\r\n]/.test(value)) throw new Error("服务路径不能包含空字符或换行符。");
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `"${escaped}"`;
}

export function renderVmServiceUnit(options: {
  nodePath: string;
  cliPath: string;
  port: number;
  dataDir: string;
  memoryMaxMiB: number;
  nodeHeapMiB: number;
  publicUrl?: string | undefined;
}): string {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535)
    throw new Error("端口必须是 1 到 65535 的整数。");
  const normalizedPublicUrl = options.publicUrl ? normalizeGatewayPublicUrl(options.publicUrl) : undefined;
  const execStart = [
    quoteSystemdArg(options.nodePath),
    quoteSystemdArg(options.cliPath),
    "--no-open",
    "--port",
    String(options.port),
    "--data-dir",
    quoteSystemdArg(options.dataDir),
  ].join(" ");
  return [
    "[Unit]",
    "Description=NEUMA VM workspace",
    "After=network.target",
    "",
    "[Service]",
    "Type=simple",
    "Environment=NEUMA_VM_RECEIVE=1",
    "Environment=NEUMA_VM_HOST_ONLY=1",
    ...(normalizedPublicUrl ? [`Environment=NEUMA_GATEWAY_PUBLIC_URL=${normalizedPublicUrl}`] : []),
    `Environment=NODE_OPTIONS=--max-old-space-size=${options.nodeHeapMiB}`,
    `ExecStart=${execStart}`,
    "Restart=on-failure",
    "RestartSec=5",
    "UMask=0077",
    `MemoryMax=${options.memoryMaxMiB}M`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

function defaultRunCommand(command: string, args: string[]): CommandOutcome {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 10_000, windowsHide: true });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    ...(result.error ? { errorCode: String(errorField(result.error, "code") ?? "") } : {}),
  };
}

function defaultProbeLocalHttp(port: number, path: string, headers: Record<string, string> = {}): Promise<LocalHttpOutcome> {
  return new Promise((done) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, path, method: "GET", headers, agent: false, timeout: 1500 }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 65536) res.destroy();
        else chunks.push(chunk);
      });
      res.on("error", () => done({ ok: false, statusCode: 0, body: null }));
      res.on("end", () => {
        let body: Record<string, unknown> | null = null;
        try { body = objectFields(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { body = null; }
        const statusCode = res.statusCode ?? 0;
        done({ ok: statusCode >= 200 && statusCode < 300, statusCode, body });
      });
    });
    const timer = setTimeout(() => req.destroy(), 1500);
    req.once("close", () => clearTimeout(timer));
    req.on("timeout", () => req.destroy());
    req.on("error", () => done({ ok: false, statusCode: 0, body: null }));
    req.end();
  });
}

async function defaultProbeIsolation(): Promise<{ available: boolean; reason?: string }> {
  const { DevelopmentExecutor } = await import("../development/development-executor.mjs");
  return new DevelopmentExecutor().probe();
}

function detectLinger(runCommand: (command: string, args: string[]) => CommandOutcome, username: string): "yes" | "no" | "unknown" {
  const result = runCommand("loginctl", ["show-user", username, "-p", "Linger"]);
  if (result.status !== 0) return "unknown";
  const match = result.stdout.match(/Linger=(yes|no)/i);
  if (!match) return "unknown";
  return match[1]!.toLowerCase() === "yes" ? "yes" : "no";
}

function formatHostInfo(platform: string, arch: string, memory: VmMemoryPlan) {
  const ram = memory.totalMiB > 0 ? `${(memory.totalMiB / 1024).toFixed(1)} GiB` : "未知";
  const mode = memory.profile === "lightweight" ? "轻量托管（建议在本机制作助手后部署到此机运行）" : "标准工作空间";
  return `NEUMA ${APP_VERSION}；Node.js ${process.versions.node}；${platform}/${arch}；总内存 ${ram}；推荐档位：${mode}`;
}

async function resolvePort(dataDir: string, explicitPort?: number) {
  if (explicitPort !== undefined) return explicitPort;
  try {
    const saved = await readInstallationSettings(dataDir);
    if (saved.port !== undefined) return saved.port;
  } catch { /* fall back to default port when installation.json is absent or unreadable */ }
  return DEFAULT_VM_PORT;
}

async function fileExists(path: string) {
  try {
    const info = await lstat(path);
    return info.isFile() && !info.isSymbolicLink();
  } catch { return false; }
}

async function writeServiceFileAtomic(serviceFile: string, content: string) {
  const dir = dirname(serviceFile);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const existing = await lstat(serviceFile).catch(() => null);
  if (existing && (!existing.isFile() || existing.isSymbolicLink()))
    throw new Error(`服务文件位置异常（非普通文件）：${serviceFile}`);
  const temp = `${serviceFile}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temp, "wx", 0o600);
    try { await handle.writeFile(content, "utf8"); }
    finally { await handle.close(); }
    await rename(temp, serviceFile);
  } finally {
    await rm(temp, { force: true });
  }
}

async function waitForVmService(
  probeLocalHttp: (port: number, path: string, headers?: Record<string, string>) => Promise<LocalHttpOutcome>,
  port: number,
  sleep: (ms: number) => Promise<void>,
  hostSecret?: string,
) {
  let healthReady = false;
  let peerReady = false;
  let hostAuthVerified = false;
  for (let attempt = 0; attempt < 25; attempt++) {
    const health = await probeLocalHttp(port, "/api/health");
    healthReady = health.ok && health.body?.state === "ready"
      && objectFields(health.body?.runtime).engine === "neuma";
    if (healthReady) {
      const headers: Record<string, string> = { "x-neuma-hosting": "1", ...(hostSecret ? { [VM_HOST_SECRET_HEADER]: hostSecret } : {}) };
      const peer = await probeLocalHttp(port, "/api/vm/peer", headers);
      peerReady = peer.ok && peer.body?.protocol === 1 && typeof peer.body?.workspaceId === "string";
      if (peerReady) {
        if (hostSecret) {
          const unauth = await probeLocalHttp(port, "/api/vm/peer", { "x-neuma-hosting": "1" });
          hostAuthVerified = unauth.statusCode === 401;
        }
        break;
      }
    }
    await sleep(200);
  }
  return { healthReady, peerReady, hostAuthVerified };
}

function resolveUser(deps: VmHostDeps) {
  const home = deps.home ?? homedir();
  const uid = deps.uid ?? (typeof process.getuid === "function" ? process.getuid() : 1000);
  let username = deps.username;
  if (!username) {
    try { username = userInfo().username; }
    catch { username = process.env.USER || "neuma"; }
  }
  return { home, uid, username };
}

export async function setupVmHost(options: VmSetupOptions): Promise<VmSetupResult> {
  const deps = options.deps ?? {};
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const { home, uid, username } = resolveUser(deps);
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const probeLocalHttp = deps.probeLocalHttp ?? defaultProbeLocalHttp;
  const probeIsolation = deps.probeIsolation ?? defaultProbeIsolation;
  const sleep = deps.sleep ?? ((ms: number) => delay(ms));
  const dataDir = resolve(options.dataDir);
  const port = await resolvePort(dataDir, options.port);
  const memory = recommendVmMemory(deps.totalMemoryBytes ?? totalmem(), options.memoryMaxMiB);
  const publicUrl = options.publicUrl ? normalizeGatewayPublicUrl(options.publicUrl) : undefined;
  const serviceFile = join(home, ".config", "systemd", "user", VM_SERVICE_NAME);
  const nodePath = deps.nodePath ?? process.execPath;
  const cliPath = deps.cliPath ?? DEFAULT_CLI_PATH;
  const out = options.output;

  const fail = (message: string, partial: Partial<VmSetupResult> = {}): VmSetupResult => {
    out.write(`${message}\n`);
    return {
      ok: false, dryRun: !!options.dryRun, serviceFile, port, dataDir, memory,
      ...(publicUrl ? { publicUrl } : {}),
      hostAuthEnabled: false, hostAuthVerified: false,
      serviceActive: false, healthReady: false, peerReady: false, linger: "unknown", ...partial,
    };
  };

  if (platform !== "linux")
    return fail("neuma vm setup 仅用于在 Linux 虚拟机或云服务器上配置常驻托管服务。");
  if (uid === 0)
    return fail("请勿使用 root 运行 neuma vm setup。请先创建并切换到专用普通用户（例如 neuma）后再执行，以隔离同机上的其他业务。");

  out.write(`${formatHostInfo(platform, arch, memory)}\n`);
  out.write(`运行账号：${username}；数据目录：${dataDir}；回环端口：127.0.0.1:${port}\n`);
  out.write(`内存护栏：MemoryMax=${memory.memoryMaxMiB}M，Node 堆上限=${memory.nodeHeapMiB}M\n`);
  if (publicUrl) {
    out.write(`跨机网关域名：${publicUrl}（仅对 /gateway/ 路径生效，需在反代中只转发 /gateway/ 并保留原始 Host 头）\n`);
  }
  if (memory.lowMemory) {
    out.write("提示：当前服务器内存不超过 2 GiB，已启用轻量内存上限。建议在本机桌面端制作并验收助手后再部署到此机；如需同时运行其他网站，建议确认系统已配置 Swap。\n");
  }
  if (memory.exceedsRecommended) {
    out.write(`警告：自定义 --memory ${memory.memoryMaxMiB}M 超过主机总内存的 80%，可能影响同机其他服务。\n`);
  }

  const isolation = await probeIsolation();
  out.write(`安全执行：${isolation.available ? "探测通过" : "不可用，已停止配置"}\n`);
  if (!isolation.available) {
    if (isolation.reason) out.write(`${isolation.reason}\n`);
    return fail("请先解决宿主机的隔离运行条件（Landlock / seccomp），再重新执行 neuma vm setup。");
  }

  const unitContent = renderVmServiceUnit({
    nodePath, cliPath, port, dataDir,
    memoryMaxMiB: memory.memoryMaxMiB,
    nodeHeapMiB: memory.nodeHeapMiB,
    publicUrl,
  });

  if (options.dryRun) {
    const linger = detectLinger(runCommand, username);
    const hasSecret = await fileExists(join(dataDir, VM_HOST_AUTH_FILE));
    out.write(`\n[预览模式] 将写入 ${serviceFile}（未修改系统文件）：\n---\n${unitContent}---\n`);
    out.write(`同机配对锁：${hasSecret ? (options.rotateSecret ? "将轮换现有节点配对密钥" : "将沿用现有节点配对密钥") : `将在 ${join(dataDir, VM_HOST_AUTH_FILE)} 自动生成 0600 节点配对密钥`}\n`);
    out.write(`后台常驻（Linger）：${linger === "yes" ? "已开启" : linger === "no" ? `未开启（需管理员执行：sudo loginctl enable-linger ${username}）` : "未能自动检测"}\n`);
    return {
      ok: true, dryRun: true, serviceFile, port, dataDir, memory,
      ...(publicUrl ? { publicUrl } : {}),
      hostAuthEnabled: true, hostAuthVerified: false,
      serviceActive: false, healthReady: false, peerReady: false, linger,
    };
  }

  const secretInfo = await ensureVmHostSecret(dataDir, { rotate: options.rotateSecret });
  out.write(`同机配对锁：${secretInfo.rotated ? "已轮换节点配对密钥" : secretInfo.created ? "已生成节点配对密钥" : "已沿用现有节点配对密钥"}（${secretInfo.file}，权限 0600）\n`);
  await writeServiceFileAtomic(serviceFile, unitContent);
  out.write(`已写入用户服务配置：${serviceFile}\n`);

  const reload = runCommand("systemctl", ["--user", "daemon-reload"]);
  if (reload.status !== 0) {
    const detail = (reload.stderr || reload.stdout).trim();
    return fail(
      `无法连接当前用户的 systemd 会话（systemctl --user daemon-reload 失败）${detail ? `：${detail}` : ""}。\n`
      + `若通过 su 切换用户，请改用独立 SSH 登录 ${username}，或先由管理员执行：sudo loginctl enable-linger ${username}`,
    );
  }

  const enable = runCommand("systemctl", ["--user", "enable", VM_SERVICE_NAME]);
  if (enable.status !== 0) {
    const detail = (enable.stderr || enable.stdout).trim();
    return fail(`启用 ${VM_SERVICE_NAME} 开机自启失败${detail ? `：${detail}` : ""}。可用 journalctl --user -u ${VM_SERVICE_NAME} -n 50 查看日志。`);
  }

  const start = runCommand("systemctl", ["--user", "restart", VM_SERVICE_NAME]);
  if (start.status !== 0) {
    const detail = (start.stderr || start.stdout).trim();
    return fail(`启动 ${VM_SERVICE_NAME} 失败${detail ? `：${detail}` : ""}。可用 journalctl --user -u ${VM_SERVICE_NAME} -n 50 查看日志。`);
  }

  const activeCheck = runCommand("systemctl", ["--user", "is-active", VM_SERVICE_NAME]);
  const serviceActive = activeCheck.status === 0 && activeCheck.stdout.trim() === "active";
  const { healthReady, peerReady, hostAuthVerified } = await waitForVmService(probeLocalHttp, port, sleep, secretInfo.secret);
  const linger = detectLinger(runCommand, username);

  out.write(`服务状态：${serviceActive ? "active（运行中）" : (activeCheck.stdout.trim() || "未就绪")}\n`);
  out.write(`健康检查（127.0.0.1:${port}/api/health）：${healthReady ? "就绪" : "未就绪"}\n`);
  out.write("托管模式：纯运行节点（仅运行已部署助手，制作与迭代保留在本机）\n");
  out.write(`托管接收（/api/vm/peer）：${peerReady ? "已开启（协议 v1）" : "未通过"}\n`);
  out.write(`同机配对隔离：${hostAuthVerified ? "已验证（未持密钥的同机回环请求被 401 拦截）" : "待核实"}\n`);
  out.write(`后台常驻（Linger）：${linger === "yes" ? "已开启（退出 SSH 后继续运行）" : linger === "no" ? "未开启（退出 SSH 后可能停止服务）" : "未能自动检测"}\n`);
  if (options.showSecret || ((secretInfo.created || secretInfo.rotated) && out.isTTY === true)) {
    out.write(`\n节点配对密钥（绑定时粘贴到本机 NEUMA，勿泄露）：\n  ${secretInfo.secret}\n`);
  } else {
    out.write("\n节点配对密钥已安全保存（未在当前输出显示）。请在自己的服务器终端执行以下命令查看：\n  neuma vm status --show-secret\n");
  }

  if (linger === "no") {
    out.write(`\n需要一次管理员授权以允许退出 SSH 后继续运行，请在云控制台执行：\n  sudo loginctl enable-linger ${username}\n`);
  }
  out.write(`\n安全提醒：请勿对外开放 ${port} 端口；仅允许该账号通过 SSH 本地转发到 127.0.0.1:${port}。\n`);
  if (publicUrl) {
    out.write(`\n如需其他机器凭 API Key 跨网调用（仅放行 /gateway/，严禁暴露 / 或 /api/），可在 Nginx / Caddy 或 Cloudflare Tunnel 中配置：\n`
      + `  Nginx 片段：\n`
      + `    location /gateway/ {\n`
      + `      proxy_pass http://127.0.0.1:${port};\n`
      + `      proxy_set_header Host $host;\n`
      + `      proxy_set_header X-Forwarded-For $remote_addr;\n`
      + `      proxy_buffering off;\n`
      + `    }\n`);
  }

  const ok = serviceActive && healthReady && peerReady;
  if (ok) {
    out.write(`下一步：打开本机 NEUMA「设置 → 虚拟机托管」，填入 ${username}@<服务器地址>、远端 NEUMA 端口 ${port} 与节点配对密钥完成绑定。\n`);
  } else {
    out.write(`服务尚未完全就绪，请运行 journalctl --user -u ${VM_SERVICE_NAME} -n 50 排查原因。\n`);
  }
  return {
    ok, dryRun: false, serviceFile, port, dataDir, memory,
    ...(publicUrl ? { publicUrl } : {}),
    hostAuthEnabled: true, hostAuthVerified,
    serviceActive, healthReady, peerReady, linger,
  };
}

export async function inspectVmHost(options: VmStatusOptions): Promise<VmStatusResult> {
  const deps = options.deps ?? {};
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const { home, username } = resolveUser(deps);
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const probeLocalHttp = deps.probeLocalHttp ?? defaultProbeLocalHttp;
  const dataDir = resolve(options.dataDir);
  const port = await resolvePort(dataDir, options.port);
  const memory = recommendVmMemory(deps.totalMemoryBytes ?? totalmem());
  const serviceFile = join(home, ".config", "systemd", "user", VM_SERVICE_NAME);
  const out = options.output;

  if (platform !== "linux") {
    out.write("neuma vm status 仅用于检查 Linux 虚拟机或服务器上的托管服务状态。\n");
    return {
      ok: false, serviceFile, serviceInstalled: false, serviceState: "unsupported",
      port, dataDir, memory, hostAuthEnabled: false, hostAuthVerified: false, healthReady: false, peerReady: false, linger: "unknown",
    };
  }

  const serviceInstalled = await fileExists(serviceFile);
  const activeCheck = runCommand("systemctl", ["--user", "is-active", VM_SERVICE_NAME]);
  const serviceState = activeCheck.errorCode === "ENOENT"
    ? "no-systemd"
    : (activeCheck.stdout.trim() || (activeCheck.status === 0 ? "active" : "inactive"));
  const linger = detectLinger(runCommand, username);
  const hostSecretRecord = await readVmHostSecret(dataDir).catch(() => null);
  const hostAuthEnabled = Boolean(hostSecretRecord);
  const health = await probeLocalHttp(port, "/api/health");
  const healthReady = health.ok && health.body?.state === "ready"
    && objectFields(health.body?.runtime).engine === "neuma";
  const peerHeaders: Record<string, string> = {
    "x-neuma-hosting": "1",
    ...(hostSecretRecord ? { [VM_HOST_SECRET_HEADER]: hostSecretRecord.secret } : {}),
  };
  const peer = healthReady ? await probeLocalHttp(port, "/api/vm/peer", peerHeaders) : { ok: false, statusCode: 0, body: null };
  const peerReady = peer.ok && peer.body?.protocol === 1 && typeof peer.body?.workspaceId === "string";
  const unauthPeer = healthReady && hostSecretRecord
    ? await probeLocalHttp(port, "/api/vm/peer", { "x-neuma-hosting": "1" })
    : null;
  const hostAuthVerified = Boolean(unauthPeer && unauthPeer.statusCode === 401);

  out.write(`${formatHostInfo(platform, arch, memory)}\n`);
  out.write(`服务配置：${serviceInstalled ? serviceFile : `未安装（运行 neuma vm setup 创建）`}\n`);
  out.write(`服务状态：${serviceState}\n`);
  out.write(`后台常驻（Linger）：${linger === "yes" ? "已开启" : linger === "no" ? `未开启（请由管理员执行：sudo loginctl enable-linger ${username}）` : "未知"}\n`);
  out.write(`健康检查（127.0.0.1:${port}/api/health）：${healthReady ? "就绪" : "未监听或未就绪"}\n`);
  if (healthReady) out.write(`托管模式：${health.body?.hostOnly === true ? "纯运行节点（仅运行已部署助手）" : "完整工作台"}\n`);
  out.write(`托管接收（/api/vm/peer）：${peerReady ? "已开启（协议 v1）" : healthReady ? "未开启（缺少 NEUMA_VM_RECEIVE=1 或配对密钥不匹配）" : "不可用"}\n`);
  out.write(`同机配对锁：${hostAuthEnabled ? (hostAuthVerified ? "已开启（未授权回环请求返回 401）" : "已配置（建议重启服务生效）") : "未开启（运行 neuma vm setup 生成配对密钥）"}\n`);
  if (options.showSecret) {
    if (hostSecretRecord) out.write(`节点配对密钥：${hostSecretRecord.secret}\n`);
    else out.write("尚未生成节点配对密钥，请先运行 neuma vm setup。\n");
  }
  if (peerReady && typeof peer.body?.publicUrl === "string" && peer.body.publicUrl) {
    out.write(`跨机网关域名：${peer.body.publicUrl}（/gateway/）\n`);
  }

  const ok = serviceState === "active" && healthReady && peerReady;
  return { ok, serviceFile, serviceInstalled, serviceState, port, dataDir, memory, hostAuthEnabled, hostAuthVerified, healthReady, peerReady, linger };
}
