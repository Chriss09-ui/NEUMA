import { constants } from "node:fs";
import { access, lstat, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox } from "playwright-core";
import { runBrowserSession } from "./browser-session.mjs";

export interface BrowserCandidate {
  browserName: string;
  executablePath: string;
  engine: "chromium" | "firefox";
  channel: "explicit" | "bundled" | "path" | "desktop" | "playwright-cache";
}
export interface SkippedBrowser {
  name: string;
  executablePath: string;
  status: "skipped";
  reason: string;
  probeMs: number;
}
export interface BrowserSelection extends BrowserCandidate {
  probeMs: number;
  skippedCandidates: SkippedBrowser[];
}
export class BrowserSelectionError extends Error {
  constructor(message: string, readonly skippedCandidates: SkippedBrowser[]) { super(message); }
}

export interface BrowserChoice { browserPath?: string; probeTimeoutMs?: number; signal?: AbortSignal }

const desktopBrowsers = [
  { name: "Google Chrome", commands: ["google-chrome", "google-chrome-stable", "chrome"], windows: "Google/Chrome/Application/chrome.exe" },
  { name: "Microsoft Edge", commands: ["microsoft-edge", "microsoft-edge-stable", "msedge"], windows: "Microsoft/Edge/Application/msedge.exe" },
  { name: "Dia", commands: ["dia"] },
  { name: "Brave Browser", commands: ["brave-browser", "brave-browser-stable", "brave"], windows: "BraveSoftware/Brave-Browser/Application/brave.exe" },
  { name: "Arc", commands: ["arc"] },
  { name: "Chromium", commands: ["chromium", "chromium-browser"], windows: "Chromium/Application/chrome.exe" },
];
const legacyChromiumPaths: Partial<Record<NodeJS.Platform, string>> = {
  darwin: "chrome-mac/Chromium.app/Contents/MacOS/Chromium", win32: "chrome-win/chrome.exe", linux: "chrome-linux/chrome",
};
const bundledDirectory = fileURLToPath(new URL("../../browser/", import.meta.url));

async function hasBundledBrowser() {
  try { await lstat(bundledDirectory); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new BrowserSelectionError("无法读取随包浏览器目录，请重新安装 NEUMA。", []);
  }
}

function* desktopCandidates(): Generator<BrowserCandidate> {
  const { platform, env } = process;
  const home = homedir();
  const pathDirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const { name: browserName, commands, windows } of desktopBrowsers) {
    for (const command of commands) {
      const file = platform === "win32" ? command + ".exe" : command;
      for (const dir of pathDirs)
        yield { browserName, executablePath: resolve(dir, file), engine: "chromium", channel: "path" };
    }
    let paths: string[] = [];
    if (platform === "darwin")
      paths = ["/Applications", join(home, "Applications")].map(dir => join(dir, browserName + ".app", "Contents/MacOS", browserName));
    else if (platform === "win32" && windows)
      paths = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].flatMap(dir => dir ? [join(dir, windows)] : []);
    else if (platform === "linux")
      paths = ["/usr/bin", "/usr/local/bin", "/snap/bin"].flatMap(dir => commands.map(name => join(dir, name)));
    for (const executablePath of paths) yield { browserName, executablePath, engine: "chromium", channel: "desktop" };
  }
}

async function cacheEntries(directory: string) {
  try { return await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
    throw error;
  }
}

async function* cachedCandidates(): AsyncGenerator<BrowserCandidate> {
  for (const engine of ["chromium", "firefox"] as const) {
    const executable = ({ chromium, firefox })[engine].executablePath();
    const browserName = `Playwright ${engine === "chromium" ? "Chromium" : "Firefox"}`;
    const cached = (executablePath: string): BrowserCandidate => ({ browserName, executablePath, engine, channel: "playwright-cache" });
    // 优先驱动配套版本，再探活同一缓存根内已有的其他版本与 headless shell。
    const parts = executable.split(sep);
    const versionDirectory = new RegExp(`^${engine}-\\d+$`);
    const revision = parts.findLastIndex(part => versionDirectory.test(part));
    if (revision < 0) { yield cached(executable); continue; }
    const override = process.env.PLAYWRIGHT_BROWSERS_PATH;
    const root = override && override !== "0" ? resolve(override) : parts.slice(0, revision).join(sep);
    yield cached(join(root, ...parts.slice(revision)));
    const revisions = (await cacheEntries(root)).filter(entry => entry.isDirectory() || entry.isSymbolicLink())
      .map(entry => entry.name).sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
    for (const entry of revisions) {
      const directory = join(root, entry);
      if (versionDirectory.test(entry)) {
        yield cached(join(directory, ...parts.slice(revision + 1)));
        const legacy = legacyChromiumPaths[process.platform];
        if (engine === "chromium" && legacy) yield cached(join(directory, legacy));
      }
      if (engine !== "chromium" || !/^chromium_headless_shell-\d+$/.test(entry)) continue;
      for (const build of await cacheEntries(directory)) {
        if (!build.isDirectory()) continue;
        for (const bin of ["chrome-headless-shell", "headless_shell"])
          yield cached(join(directory, build.name, process.platform === "win32" ? bin + ".exe" : bin));
      }
    }
  }
}

async function* candidates(explicit: string | undefined, bundled: boolean) {
  if (explicit !== undefined) {
    const executablePath = resolve(explicit);
    const browserName = basename(executablePath);
    yield { browserName, executablePath, engine: /firefox(?:\.exe)?$/i.test(browserName) ? "firefox" : "chromium", channel: "explicit" } as const;
    return;
  }
  if (bundled) {
    yield { browserName: "Chrome Headless Shell", executablePath: join(bundledDirectory, process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell"),
      engine: "chromium", channel: "bundled" } as const;
    return;
  }
  yield* desktopCandidates();
  yield* cachedCandidates();
}

async function probeBlank(candidate: BrowserCandidate, timeoutMs: number, signal?: AbortSignal) {
  await runBrowserSession(candidate, timeoutMs, async browser => {
    const page = await browser.newPage();
    await page.goto("about:blank");
    if (!await page.evaluate(() => 1 + 1 === 2)) throw new Error("空白页脚本求值失败");
  }, signal);
}

export function createBrowserSelector(probe = probeBlank) {
  const cache = new Map<string, Promise<BrowserSelection>>();
  return async function select(options: BrowserChoice = {}): Promise<BrowserSelection> {
    const { browserPath, probeTimeoutMs = 7000, signal } = options;
    signal?.throwIfAborted();
    if (!Number.isFinite(probeTimeoutMs) || probeTimeoutMs <= 0) throw new Error("探活超时必须是正毫秒数");
    const explicit = browserPath ?? process.env.NEUMA_TEST_BROWSER;
    const bundled = explicit === undefined && await hasBundledBrowser();
    const key = JSON.stringify([explicit === undefined ? null : resolve(explicit), bundled, probeTimeoutMs, process.env.PATH,
      process.env.PLAYWRIGHT_BROWSERS_PATH, homedir(), process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]);
    async function find(): Promise<BrowserSelection> {
      const seen = new Set<string>();
      const skippedCandidates: SkippedBrowser[] = [];
      for await (const candidate of candidates(explicit, bundled)) {
        signal?.throwIfAborted();
        const start = performance.now();
        try {
          const path = await realpath(candidate.executablePath);
          if (seen.has(path)) continue;
          seen.add(path);
          if (!(await stat(path)).isFile()) throw new Error("请指定浏览器可执行文件");
          await access(path, constants.X_OK);
          await probe(candidate, probeTimeoutMs, signal);
          signal?.throwIfAborted();
          return { ...candidate, probeMs: Math.round(performance.now() - start), skippedCandidates };
        } catch (error) {
          signal?.throwIfAborted();
          const code = (error as NodeJS.ErrnoException).code;
          if (!bundled && explicit === undefined && (code === "ENOENT" || code === "ENOTDIR")) continue;
          const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0]!;
          skippedCandidates.push({ name: candidate.browserName, executablePath: candidate.executablePath, status: "skipped",
            reason, probeMs: Math.round(performance.now() - start) });
        }
      }
      const details = skippedCandidates.map(c => `${c.name} (${c.executablePath}) — ${c.reason}`).join("\n");
      if (explicit !== undefined) throw new BrowserSelectionError(`指定浏览器不可用：${details}`, skippedCandidates);
      if (bundled) throw new BrowserSelectionError(`随包浏览器不可用，请重新安装 NEUMA：${details}`, skippedCandidates);
      const hint = process.platform === "linux"
        ? "请安装支持沙箱的系统版 Google Chrome 或 Chromium，再用普通用户启动。"
        : "可手动运行 npx playwright-core install chromium --only-shell";
      throw new BrowserSelectionError(`未找到通过空白页探活的浏览器。${hint}${details ? "\n" + details : ""}`, skippedCandidates);
    }
    // A cancelled journey owns its probe. Other callers can reuse its completed selection.
    if (signal) {
      const selected = await find();
      if (!cache.has(key)) cache.set(key, Promise.resolve(selected));
      return selected;
    }
    const previous = cache.get(key);
    if (previous) {
      const selection = await previous;
      try { await access(selection.executablePath, constants.X_OK); return selection; }
      catch {
        if (cache.get(key) === previous) cache.delete(key);
        return select(options);
      }
    }
    const pending = find().catch(error => { cache.delete(key); throw error; });
    cache.set(key, pending);
    return pending;
  };
}

export const selectBrowser = createBrowserSelector();
