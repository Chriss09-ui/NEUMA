import { fork } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { chromium, firefox, type Browser } from "playwright-core";

interface Executable { executablePath: string; engine: "chromium" | "firefox" }

export async function runBrowserSession<T>(candidate: Executable, timeoutMs: number, work: (browser: Browser) => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("浏览器超时必须是正毫秒数");
  // 握手卡住时 launchServer 尚未返回进程句柄。独立驱动的 IPC 断开会触发退出并回收它自己的浏览器进程树。
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "SystemRoot", "WINDIR", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "XDG_RUNTIME_DIR"])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  const child = fork(fileURLToPath(import.meta.url), [candidate.engine, candidate.executablePath, String(timeoutMs)], {
    execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, env,
  });
  const exited = new Promise<number | null>(done => {
    child.once("exit", done);
    child.once("error", () => { if (!child.pid) done(null); });
  });
  const endpoint = new Promise<string>((done, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => reject(new Error(`驱动在就绪前退出（${signal ?? code}）`)));
    child.once("message", message => {
      if (typeof message === "string" && message.startsWith("ws://127.0.0.1:")) done(message);
      else reject(new Error(String(message)));
    });
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`浏览器操作超时（${timeoutMs} ms）`)), timeoutMs);
  });
  async function use() {
    const browser = await ({ chromium, firefox })[candidate.engine].connect(await endpoint, { timeout: timeoutMs });
    try { return await work(browser); }
    finally {
      if (child.connected) child.send("close", () => {});
      if (await exited !== 0) throw new Error("浏览器驱动未正常关闭");
    }
  }
  const abort = () => { if (child.connected) child.disconnect(); };
  signal?.addEventListener("abort", abort, { once: true });
  try { return await Promise.race([timeout, use()]); }
  finally {
    signal?.removeEventListener("abort", abort);
    clearTimeout(timer);
    if (child.connected) child.disconnect();
    await exited;
  }
}

async function serve() {
  process.once("disconnect", () => process.exit(1));
  if (!process.connected) process.exit(1);
  const [engine, executablePath, ms] = process.argv.slice(2);
  if ((engine !== "chromium" && engine !== "firefox") || !executablePath) throw new Error("无效的浏览器驱动参数");
  // launchServer 会先启动浏览器再监听。受限环境中先验证驱动所需的回环端口，避免无效启动。
  const host = "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    const check = createServer(socket => socket.destroy());
    check.once("error", reject);
    check.listen(0, host, () => check.close(error => error ? reject(error) : resolve()));
  });
  const server = await ({ chromium, firefox })[engine].launchServer({ executablePath, headless: true, chromiumSandbox: true,
    host, timeout: Number(ms) });
  process.once("message", async command => {
    if (command !== "close") process.exit(1);
    await server.close();
    process.exit(0);
  });
  process.send!(server.wsEndpoint());
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url))
  serve().catch((error: Error) => process.send!(error.message.split("\n")[0]!, () => process.exit(1)));
