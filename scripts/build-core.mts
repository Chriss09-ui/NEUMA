import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { uptime } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

export const SOURCE_ROOT = fileURLToPath(new URL(import.meta.url).searchParams.get("sourceRoot") ?? new URL("../", import.meta.url));
const require = createRequire(join(SOURCE_ROOT, "package.json"));
interface Inputs { hashes: Record<string, { hash: string; mode: number }>; hash: string }
interface BuildReceipt { sourceRoot: string; sourceHash: string; outputs: Record<string, string> }
interface PackageManifest { name: string; version: string; [key: string]: unknown }
interface BuildLockOwner { pid: number; startedAt: number }
const activeChildren = new Set<ChildProcess>();
const BUILD_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const errorCode = (error: unknown) => error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
export const BUILD_PATH = "dist/ts-build/package";
const PROJECTS = ["node", "browser", "frame", "test", "contracts"];
const TREES = ["src", "public", "test", "scripts", "bin", "native", ".github/scripts", "docs/images"];
const ROOT_FILES = ["package.json", "package-lock.json", "npm-shrinkwrap.json", "README.md"];
export const REQUIRED_ENTRIES = ["bin/neuma.cjs", "src/server.mjs", "src/app-metadata.mjs",
  "src/installation/installation-cli.mjs", "src/installation/installation-runtime.mjs",
  "src/materials/material-parser-child.mjs", "src/services/node-service-worker.mjs",
  "src/services/python-service-worker.py", "src/services/mcp-bridge.mjs",
  "public/application-frame-bridge.js", "public/index.html", "public/style.css"];
const json = async <T,>(path: string): Promise<T> => JSON.parse(await readFile(path, "utf8")) as T;
const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const portable = (path: string) => path.split(sep).join("/");
const declaration = (path: string) => /\.d\.(?:ts|mts|cts)$/.test(path);
const typed = (path: string) => /\.(?:ts|mts|cts)$/.test(path);
const emittedName = (path: string) => path.replace(/\.mts$/, ".mjs").replace(/\.cts$/, ".cjs").replace(/\.ts$/, ".js");

async function walk(root: string, path: string): Promise<string[]> {
  const info = await lstat(join(root, path));
  if (info.isSymbolicLink()) throw new Error(`构建输入不能是符号链接：${path}`);
  if (info.isFile()) return [portable(path)];
  if (!info.isDirectory()) throw new Error(`构建输入必须为普通文件或目录：${path}`);
  const result: string[] = [];
  for (const entry of (await readdir(join(root, path))).sort()) {
    if (entry.startsWith(".") || entry === "node_modules") continue;
    result.push(...await walk(root, join(path, entry)));
  }
  return result;
}

export async function sourceInputs(root: string): Promise<Inputs> {
  const files = [...ROOT_FILES];
  for (const tree of TREES) {
    try { files.push(...await walk(root, tree)); }
    catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
  }
  files.push(...(await readdir(root)).filter((name) => /^tsconfig(?:\.[\w-]+)?\.json$/.test(name)));
  const hashes: Inputs["hashes"] = {};
  for (const path of [...new Set(files)].sort()) {
    const info = await lstat(join(root, path));
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`构建输入无效：${path}`);
    hashes[path] = { hash: digest(await readFile(join(root, path))), mode: info.mode & 0o777 };
  }
  return { hashes, hash: digest(JSON.stringify(hashes)) };
}

function projectFor(path: string) {
  if (path.startsWith("src/contracts/") && declaration(path)) return "contracts";
  if (["public/application-frame-bridge.ts", "public/frame-globals.d.ts"].includes(path)) return "frame";
  if (path.startsWith("public/")) return "browser";
  if (path.startsWith("test/")) return "test";
  return "node";
}

export function execute(command: string, args: readonly string[], options: SpawnOptions & { capture?: boolean } = {}): Promise<string> {
  return new Promise((done, reject) => {
    // npm.cmd cannot be spawned without a shell. Use the CLI that started this build.
    if (process.platform === "win32" && command === "npm") {
      const cli = process.env.npm_execpath || join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
      args = [cli, ...args];
      command = process.execPath;
    }
    const child = spawn(command, args, { stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
      windowsHide: true, ...options });
    activeChildren.add(child);
    const forget = () => activeChildren.delete(child);
    child.once("error", forget);
    child.once("close", forget);
    let output = "", errors = "";
    if (options.capture) {
      child.stdout!.on("data", (chunk) => { output += chunk; });
      child.stderr!.on("data", (chunk) => { errors += chunk; });
    }
    child.once("error", reject);
    child.once("close", (code, signal) => code === 0 ? done(output)
      : reject(new Error(`命令失败（${signal ?? code}）：${command}\n${(errors + output).slice(0, 16000)}`)));
  });
}

function compiler() {
  return join(dirname(require.resolve("typescript/package.json")), "bin/tsc");
}

function checkOwnedSources(inputs: Inputs) {
  const paths = new Set(Object.keys(inputs.hashes));
  for (const path of paths) {
    if (!/\.(?:js|mjs|cjs)$/.test(path) || path === "scripts/build.mjs") continue;
    const base = path.replace(/\.(?:js|mjs|cjs)$/, "");
    if ([".ts", ".mts", ".cts"].some(extension => paths.has(base + extension))) throw new Error(`同名源码会覆盖产物：${path}`);
    throw new Error(`自有 JavaScript 源码未迁移为 TypeScript：${path}`);
  }
}

export async function checkTypes(root = SOURCE_ROOT, inputs?: Inputs) {
  inputs ??= await sourceInputs(root);
  checkOwnedSources(inputs);
  const files = Object.keys(inputs.hashes).filter(typed);
  for (const project of PROJECTS) {
    const owned = files.filter((path) => projectFor(path) === project);
    if (!owned.length) continue;
    const config = join(root, `tsconfig.${project}.json`);
    const shown: { files?: string[]; compilerOptions: { strict?: boolean; skipLibCheck?: boolean; noCheck?: boolean; noEmit?: boolean; allowJs?: boolean } } = JSON.parse(await execute(process.execPath, [compiler(), "--showConfig", "-p", config], { capture: true }));
    const included = new Set((shown.files ?? []).map((path) => resolve(root, path)));
    if (shown.compilerOptions.strict !== true || shown.compilerOptions.skipLibCheck || shown.compilerOptions.noCheck === true || shown.compilerOptions.allowJs === true || shown.compilerOptions.noEmit !== true)
      throw new Error(`类型配置必须严格检查且不发射，禁止 allowJs/noCheck/skipLibCheck：${project}`);
    for (const path of owned) if (!included.has(resolve(root, path))) throw new Error(`TS 文件未进入类型检查：${path}`);
    await execute(process.execPath, [compiler(), "-p", config, "--pretty", "false"], { capture: true });
  }
  if (!files.length) throw new Error("类型检查没有 TypeScript 输入");
  return files.length;
}

export async function checkSourceLocks(root: string, { synchronize = false } = {}) {
  const manifest = await json<PackageManifest>(join(root, "package.json"));
  const lock = await json<PackageManifest & { packages?: Record<string, PackageManifest> }>(join(root, "package-lock.json"));
  if (lock.name !== manifest.name || lock.version !== manifest.version || lock.packages?.[""]?.version !== manifest.version
    || ["dependencies", "devDependencies", "os", "cpu", "libc", "bin"].some((key) => !isDeepStrictEqual(lock.packages?.[""]?.[key], manifest[key])))
    throw new Error("package.json 与锁文件版本或依赖不一致，请先同步锁文件后打包。");
  if (Object.keys(lock.packages).some(entry => /(?:^|\/)node_modules\/@(?:earendil-works|mariozechner)\/pi-/.test(entry)))
    throw new Error("安装依赖中不能包含 Pi SDK 或其运行模块");
  if (synchronize) await writeFile(join(root, "npm-shrinkwrap.json"), JSON.stringify(lock, null, 2) + "\n");
  else if (!isDeepStrictEqual(await json(join(root, "npm-shrinkwrap.json")), lock))
    throw new Error("npm-shrinkwrap.json 与 package-lock.json 不一致");
  return manifest;
}

export async function validateArtifact(root: string) {
  for (const path of REQUIRED_ENTRIES) {
    const info = await lstat(join(root, path));
    if (!info.isFile() || info.isSymbolicLink() || !info.size) throw new Error(`缺少构建入口：${path}`);
  }
  const bridge = await readFile(join(root, "public/application-frame-bridge.js"), "utf8");
  if (/^\s*(?:import\s|export\s)|\brequire\s*\(/m.test(bridge)) throw new Error("iframe bridge 必须保持普通脚本");
  const html = await readFile(join(root, "public/index.html"), "utf8");
  for (const [, path] of html.matchAll(/<script[^>]+src="\/([^"?#]+)"/g)) await lstat(join(root, "public", path!));
  for (const path of await walk(root, "public")) {
    if (!path.endsWith(".js")) continue;
    const text = await readFile(join(root, path), "utf8");
    for (const [, dependency] of text.matchAll(/(?:from\s*|import\s*)["'](\.\.?\/[^"']+)["']/g))
      await lstat(resolve(root, dirname(path), dependency!));
  }
}

async function copy(root: string, path: string, destination: string) {
  await mkdir(dirname(destination), { recursive: true });
  await copyFile(join(root, path), destination);
  await chmod(destination, (await lstat(join(root, path))).mode & 0o777);
}

export async function assertFreshBuild(root: string) {
  const marker = await json<BuildReceipt>(join(root, ".neuma-build.json"));
  if ((await sourceInputs(marker.sourceRoot)).hash !== marker.sourceHash) throw new Error("构建产物已过期，请重新构建");
  for (const [path, hash] of Object.entries(marker.outputs))
    if (digest(await readFile(join(root, path))) !== hash) throw new Error(`构建产物缺失或已改变：${path}`);
  for (const tree of ["src", "public", "test", "scripts", "bin", "native", "docs/images", ".github/scripts"]) {
    let files;
    try { files = await walk(root, tree); } catch (error) { if (errorCode(error) === "ENOENT") continue; throw error; }
    for (const path of files) if (!Object.hasOwn(marker.outputs, path)) throw new Error(`构建产物包含未登记文件：${path}`);
  }
  await validateArtifact(root);
  return marker;
}

// npm treats os and cpu as independent filters. Each installable archive must pin one pair.
async function stageTarget(root: string, manifest: PackageManifest): Promise<PackageManifest> {
  if (!isDeepStrictEqual(manifest.os, ["darwin", "win32", "linux"]) || !isDeepStrictEqual(manifest.cpu, ["arm64", "x64"])) return manifest;
  const windows = process.platform === "win32" && process.arch === "x64";
  const linuxX64 = process.platform === "linux" && process.arch === "x64";
  const linuxArm64 = process.platform === "linux" && process.arch === "arm64";
  const linux = linuxX64 || linuxArm64;
  if (!windows && !linux && !(process.platform === "darwin" && process.arch === "arm64")) return manifest;
  const tag = windows ? "windows" : linuxX64 ? "linux" : linuxArm64 ? "linux-arm64" : "preview";
  const target = { os: [process.platform], cpu: [process.arch], ...(linux ? { libc: ["glibc"] } : {}),
    version: tag === "preview" ? manifest.version : `${manifest.version}.${tag}`,
    engines: windows ? { node: ">=26.0.0" } : manifest.engines };
  const lock = await json<{ version: string; packages: Record<string, PackageManifest> }>(join(root, "package-lock.json"));
  lock.version = target.version;
  Object.assign(lock.packages[""]!, target);
  for (const file of ["npm-shrinkwrap.json", "package-lock.json"])
    await writeFile(join(root, file), JSON.stringify(lock, null, 2) + "\n");
  if (tag === "preview") return { ...manifest, ...target };
  const helpers = ["isolation", "projects"].map(name => `native/${name}/bin/${process.platform}-${process.arch}/neuma-${name}${windows ? ".exe" : ""}`);
  const platformLabel = windows ? "Windows x64" : linuxArm64 ? "Linux ARM64" : "Linux x64";
  return { ...manifest, ...target, description: `NEUMA 本机智能体与项目工作台（${platformLabel} 试用版）`,
    files: [...(manifest.files as string[]).filter(path => !linux || path !== "browser/"), ...helpers],
    publishConfig: { ...manifest.publishConfig as object, tag } };
}

async function moveStage(from: string, to: string) {
  for (let attempt = 0; ; attempt++) {
    try { await rename(from, to); return; }
    catch (error) {
      if (process.platform !== "win32" || attempt >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(String(errorCode(error)))) throw error;
      await delay(100 * (attempt + 1));
    }
  }
}

function processAlive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return errorCode(error) === "EPERM"; }
}

function parseLockOwner(text: string): BuildLockOwner | undefined {
  try {
    const value = JSON.parse(text) as { pid?: unknown; startedAt?: unknown } | null;
    if (typeof value?.pid === "number" && Number.isSafeInteger(value.pid) && value.pid > 0
      && typeof value.startedAt === "number" && Number.isFinite(value.startedAt)) return { pid: value.pid, startedAt: value.startedAt };
  } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  return undefined;
}

async function readLockOwner(lockPath: string) {
  try { return parseLockOwner(await readFile(join(lockPath, "owner.json"), "utf8")); }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes(String(errorCode(error)))) return undefined; throw error; }
}

const sameOwner = (left?: BuildLockOwner, right?: BuildLockOwner) => left?.pid === right?.pid && left?.startedAt === right?.startedAt;
const runningMessage = (owner: BuildLockOwner) => `已有构建运行（进程 ${owner.pid}，${new Date(owner.startedAt).toLocaleString()} 开始），`
  + "请等待其完成；确认该进程已不是 NEUMA 构建后再删除 dist/ts-build/.lock";

// 锁目录带持有者进程号。持有者已退出或锁早于本次开机时视为中断遗留，自动回收；无持有者记录的旧版空锁同样回收。
async function acquireBuildLock(parent: string, lockPath: string): Promise<BuildLockOwner> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const owner: BuildLockOwner = { pid: process.pid, startedAt: Date.now() };
    const staged = await mkdtemp(join(parent, ".lock-acquire-"));
    try {
      await writeFile(join(staged, "owner.json"), JSON.stringify(owner) + "\n");
      await rename(staged, lockPath);
      return owner;
    } catch (error) {
      await rm(staged, { recursive: true, force: true });
      if (!["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR", "EPERM", "EACCES"].includes(String(errorCode(error)))) throw error;
    }
    const existing = await readLockOwner(lockPath);
    if (existing && processAlive(existing.pid) && existing.startedAt > Date.now() - uptime() * 1000 - 60_000)
      throw new Error(runningMessage(existing));
    const tombstone = join(parent, `.lock-stale-${randomUUID()}`);
    try { await rename(lockPath, tombstone); }
    catch (error) { if (errorCode(error) === "ENOENT") continue; throw error; }
    const moved = await readLockOwner(tombstone);
    if (!sameOwner(moved, existing)) {
      // 判断与移走之间锁已被其他构建接手，原样放回。
      await rename(tombstone, lockPath).catch(() => undefined);
      throw new Error(moved ? runningMessage(moved) : "构建锁刚被其他构建接手，请稍后重试");
    }
    await rm(tombstone, { recursive: true, force: true });
    process.stderr.write(existing ? `已清理上次中断构建留下的锁（原进程 ${existing.pid}）\n` : "已清理上次中断构建留下的旧锁\n");
  }
  throw new Error("构建锁反复被其他构建占用，请稍后重试");
}

// 只释放自己持有的锁；先整体改名再删除，避免删除过程中被新构建接手的同名目录。
function releaseBuildLock(parent: string, lockPath: string, owner: BuildLockOwner) {
  let current: BuildLockOwner | undefined;
  try { current = parseLockOwner(readFileSync(join(lockPath, "owner.json"), "utf8")); }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes(String(errorCode(error)))) return; throw error; }
  if (!sameOwner(current, owner)) return;
  const tombstone = join(parent, `.lock-stale-${randomUUID()}`);
  renameSync(lockPath, tombstone);
  rmSync(tombstone, { recursive: true, force: true });
}

// 持锁后才会生成工作目录，因此此前遗留的工作目录和锁残骸都属于已中断的构建。
async function removeInterruptedLeftovers(parent: string) {
  for (const entry of await readdir(parent))
    if (entry.startsWith(".work-") || entry.startsWith(".lock-stale-")) await rm(join(parent, entry), { recursive: true, force: true });
}

export async function buildProject({ root = SOURCE_ROOT } = {}) {
  root = resolve(root);
  const parent = join(root, "dist/ts-build"), destination = join(root, BUILD_PATH), lockPath = join(parent, ".lock");
  await mkdir(parent, { recursive: true });
  const owner = await acquireBuildLock(parent, lockPath);
  let work: string | undefined;
  // Ctrl+C、关闭终端或 kill 时先结束编译子进程并释放锁，再按原信号退出。
  const interrupt = (signal: NodeJS.Signals) => {
    detach();
    for (const child of activeChildren) child.kill();
    try {
      if (work) rmSync(work, { recursive: true, force: true });
      releaseBuildLock(parent, lockPath, owner);
    } finally { process.kill(process.pid, signal); }
  };
  const detach = () => { for (const signal of BUILD_SIGNALS) process.off(signal, interrupt); };
  for (const signal of BUILD_SIGNALS) process.on(signal, interrupt);
  try {
    await removeInterruptedLeftovers(parent);
    await rm(join(destination, ".neuma-build.json"), { force: true });
    const manifest = await checkSourceLocks(root);
    const inputs = await sourceInputs(root);
    await checkTypes(root, inputs);
    work = await mkdtemp(join(parent, ".work-"));
    const assembled = join(work, "package");
    await mkdir(assembled);
    const owners = new Map();
    for (const path of Object.keys(inputs.hashes)) {
      if (declaration(path)) continue;
      const output = emittedName(path);
      if (owners.has(output)) throw new Error(`同名源码会覆盖产物：${owners.get(output)}、${path}`);
      owners.set(output, path);
    }
    const typedFiles = Object.keys(inputs.hashes).filter((path) => typed(path) && !declaration(path));
    for (const project of PROJECTS) {
      if (!typedFiles.some((path) => projectFor(path) === project)) continue;
      await execute(process.execPath, [compiler(), "-p", join(root, `tsconfig.${project}.json`), "--noEmit", "false",
        "--outDir", join(work, project)], { capture: true });
    }
    for (const [output, path] of owners) {
      if (typed(path)) await copy(join(work, projectFor(path)), output, join(assembled, output));
      else await copy(root, path, join(assembled, output));
    }
    const tool = await json<{ version: string }>(require.resolve("typescript/package.json"));
    const stagedManifest = { ...await stageTarget(assembled, manifest), scripts: { start: "node bin/neuma.cjs" },
      neumaBuild: { format: 1, sourceHash: inputs.hash, typescript: tool.version } };
    await writeFile(join(assembled, "package.json"), JSON.stringify(stagedManifest, null, 2) + "\n");
    await validateArtifact(assembled);
    if ((await sourceInputs(root)).hash !== inputs.hash) throw new Error("构建期间源码已改变，请重新构建");
    const outputs: Record<string, string> = {};
    for (const path of owners.keys()) outputs[path] = digest(await readFile(join(assembled, path)));
    await writeFile(join(assembled, ".neuma-build.json"), JSON.stringify({ version: 1, id: randomUUID(),
      sourceRoot: root, sourceHash: inputs.hash, outputs }, null, 2) + "\n");
    const previous = join(work, "previous");
    const restore = await moveStage(destination, previous).then(() => true, error => {
      if (errorCode(error) !== "ENOENT") throw error;
      return false;
    });
    try { await moveStage(assembled, destination); }
    catch (error) {
      if (restore) await moveStage(previous, destination);
      throw error;
    }
    process.stdout.write(`构建完成：${destination}（${typedFiles.length} 个 TypeScript 实现）\n`);
    return destination;
  } finally {
    detach();
    if (work) await rm(work, { recursive: true, force: true });
    releaseBuildLock(parent, lockPath, owner);
  }
}

export async function runBuildCommand() {
  const [command = "build", ...args] = process.argv.slice(2);
  if (command === "typecheck") {
    process.stdout.write(`严格类型检查通过：${await checkTypes()} 个 TypeScript 文件\n`); return;
  }
  if (command === "guard") throw new Error("源码目录不能直接打包或发布；请使用 npm run package:pack 生成经过编译与检查的安装包。");
  if (!["build", "start", "test", "package", "prepare", "check"].includes(command)) throw new Error("构建命令必须为 build、typecheck、start、test、package 或 check");
  if (["package", "prepare"].includes(command)) await checkSourceLocks(SOURCE_ROOT, { synchronize: true });
  const root = await buildProject();
  if (command === "package") {
    const artifact = await import(pathToFileURL(join(root, "scripts/package-artifact.mjs")).href);
    await artifact.runPackageCommand({ root: SOURCE_ROOT, command: args[0] ?? "pack", requested: args[1] });
  }
  if (command === "check") {
    const preview = args[0] === "preview";
    const checker = await import(pathToFileURL(join(root, preview ? "scripts/check-preview-release.mjs" : "scripts/check-release.mjs")).href);
    const result = preview ? await checker.checkPreviewRelease(root, { artifact: true }) : await checker.checkRelease(root);
    if (preview) { const source = await checker.checkPreviewRelease(SOURCE_ROOT); result.failures.unshift(...source.failures); result.ok &&= source.ok; }
    if (!result.ok) throw new Error(result.failures.join("\n"));
    process.stdout.write(preview ? `${process.platform}/${process.arch} 试用版源配置与编译产物检查通过。\n` : "发布检查通过。\n");
  }
  if (command === "test") await execute(process.execPath, [join(root, "scripts/run-tests.mjs"), ...args], { cwd: root });
  if (command === "start") await execute(process.execPath, ["--env-file-if-exists=" + join(SOURCE_ROOT, ".env"),
    join(root, "scripts/start-source.mjs"), SOURCE_ROOT, ...args], { cwd: SOURCE_ROOT });
}
