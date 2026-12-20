import { cp, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve, basename, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { errorField, objectFields } from "../src/runtime/type-boundary.mjs";
import { bundledBrowserFiles, WINDOWS_HELPERS, LINUX_HELPERS, checkPreviewRelease } from "./check-preview-release.mjs";
import { assertFreshBuild, execute, SOURCE_ROOT, BUILD_PATH } from "./build.mjs";

interface PackResult { filename: string; files: { path: string }[]; [key: string]: unknown }

export async function runSmokeChecks(verify: () => Promise<void>, stop: () => Promise<void>, cleanup: () => Promise<void>) {
  const errors: unknown[] = [];
  for (const action of [verify, stop, cleanup]) {
    try { await action(); }
    catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, "试装或清理遇到多项错误");
}

// Windows can reserve a range that includes a fixture's path-derived lock port.
// Only choose a new empty fixture before the first startup. Never retry the application itself.
export async function windowsSmokeDirectory(temporary: string, acquire: (path: string) => Promise<{ release(): Promise<void> }>) {
  for (let attempt = 0; ; attempt++) {
    const directory = join(temporary, attempt ? `用户 数据 ${attempt}` : "用户 数据");
    let lock;
    try { lock = await acquire(directory); }
    catch (error) {
      if (attempt >= 4 || errorField(error, "code") !== "EACCES" || errorField(error, "syscall") !== "listen"
        || errorField(error, "address") !== "127.0.0.1") throw error;
      continue;
    }
    await lock.release();
    return directory;
  }
}

async function preparedBrowserDirectory(root: string) {
  const manifest = objectFields(JSON.parse(await readFile(join(root, "package.json"), "utf8")));
  const driverManifestPath = createRequire(join(root, "package.json")).resolve("playwright-core/package.json");
  const driver = objectFields(JSON.parse(await readFile(driverManifestPath, "utf8")));
  if (driver.version !== objectFields(manifest.dependencies)["playwright-core"])
    throw new Error("已安装的 Playwright 驱动版本与包清单不符，请先按锁文件安装依赖。");
  const registry = objectFields(JSON.parse(await readFile(join(dirname(driverManifestPath), "browsers.json"), "utf8")));
  const browsers = Array.isArray(registry.browsers) ? registry.browsers : [];
  const revision = objectFields(browsers.find((browser) => objectFields(browser).name === "chromium-headless-shell")).revision;
  if (typeof revision !== "string" || !/^\d+$/.test(revision)) throw new Error("Playwright 缺少有效的 Chrome Headless Shell 修订号。");
  const revisionDirectory = join(root, "dist/playwright", `chromium_headless_shell-${revision}`);
  const windows = process.platform === "win32" && process.arch === "x64";
  const linux = process.platform === "linux" && process.arch === "x64";
  if (!windows && !linux && !(process.platform === "darwin" && process.arch === "arm64"))
    throw new Error("当前仅支持在 Windows x64、Linux x64 或 Apple 芯片 Mac 上生成对应平台安装包。");
  if (linux) return null;
  const directory = join(revisionDirectory, windows ? "chrome-headless-shell-win64" : "chrome-headless-shell-mac-arm64");
  const prepared = await Promise.all([lstat(directory), lstat(join(revisionDirectory, "INSTALLATION_COMPLETE"))])
    .then(([browserDirectory, marker]) => browserDirectory.isDirectory() && marker.isFile(), (error: unknown) => {
      if (["ENOENT", "ENOTDIR"].includes(String(errorField(error, "code")))) return false;
      throw error;
    });
  if (!prepared) {
    throw new Error(`缺少配套的 Chrome Headless Shell（修订号 ${revision}）。请在项目根目录准备发行资源：\n`
      + (windows ? "$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $PWD 'dist/playwright'; " : 'PLAYWRIGHT_BROWSERS_PATH="$PWD/dist/playwright" ')
      + "node node_modules/playwright-core/cli.js install --only-shell chromium");
  }
  return directory;
}

export async function runPackageCommand({ root = SOURCE_ROOT, command = "pack", requested }: { root?: string; command?: string; requested?: string | undefined } = {}) {
  root = resolve(root);
  const stage = join(root, BUILD_PATH);
  const output = join(root, "dist/npm");
  const receipt = join(output, "pack-result.json");
  const windows = process.platform === "win32";
  const helpers = windows ? WINDOWS_HELPERS : process.platform === "linux" ? LINUX_HELPERS : [];
  if (command === "pack") {
    const source = await checkPreviewRelease(root, { artifact: false });
    if (!source.ok) throw new Error(source.failures.join("\n"));
    const browser = await preparedBrowserDirectory(root);
    const build = await assertFreshBuild(stage);
    await mkdir(output, { recursive: true });
    const temporary = await mkdtemp(join(output, ".pack-"));
    try {
      const payload = join(temporary, "package");
      await cp(stage, payload, { recursive: true });
      if (browser) await cp(browser, join(payload, "browser"), { recursive: true, force: false, errorOnExist: true,
        filter: path => !windows || dirname(path) !== join(browser, "locales")
          || /^(?:en-US|en-GB|zh-CN|zh-TW)(?:_[A-Z]+)?\.pak$/.test(basename(path)),
      });
      const checked = await checkPreviewRelease(payload, { artifact: true, bundledBrowser: Boolean(browser) });
      if (!checked.ok) throw new Error(checked.failures.join("\n"));
      const copiedBuild = await assertFreshBuild(payload);
      if (copiedBuild.sourceHash !== build.sourceHash) throw new Error("复制打包内容时构建产物发生变化，请重新打包。");
      const results: PackResult[] = JSON.parse(await execute("npm", ["pack", payload, "--json", "--ignore-scripts", "--offline",
        "--pack-destination", temporary], { capture: true }));
      const result = results[0];
      if (!result) throw new Error("npm pack 未返回实际安装包");
      for (const { path } of result.files) {
        if (helpers.includes(path)) continue;
        if (!browser && path.startsWith("browser/")) throw new Error("Linux 安装包混入验收浏览器");
        if (!/^(?:src\/|public\/|bin\/|browser\/|scripts\/check-(?:preview-)?release\.mjs$|docs\/images\/readme-(?:workspace|projects)\.jpg$|package\.json$|npm-shrinkwrap\.json$|README\.md$)/.test(path)
          || /\.(?:ts|mts|cts)$/.test(path) || path.includes("..") || path.includes("node_modules") || /(?:^|\/)\.env(?:\.|$)/.test(path))
          throw new Error(`安装包文件不在允许范围：${path}`);
      }
      for (const path of [...(browser ? bundledBrowserFiles(windows) : []), ...helpers]) {
        if (!result.files.some((entry) => entry.path === path)) throw new Error("安装包遗漏运行文件：" + path);
      }
      if (basename(result.filename) !== result.filename) throw new Error("npm pack 返回了无效路径");
      const temporaryReceipt = join(temporary, "pack-result.json");
      await writeFile(temporaryReceipt, JSON.stringify(result, null, 2) + "\n");
      const archive = join(output, result.filename);
      await rename(join(temporary, result.filename), archive);
      await rename(temporaryReceipt, receipt);
      process.stdout.write(`已生成编译安装包：${archive}（${result.files.length} 个文件）\n`);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  } else if (["smoke", "install"].includes(command)) {
    const archive = requested ? resolve(requested) : join(output, JSON.parse(await readFile(receipt, "utf8")).filename);
    await execute(process.execPath, [join(stage, "scripts/smoke-package.mjs"), archive, command === "install" ? "--install" : "--reuse", root]);
  } else throw new Error("命令必须为 pack、smoke 或 install");
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  await runPackageCommand({ command: process.argv[2] ?? "pack", requested: process.argv[3] }).catch((error: unknown) => {
    process.stderr.write(`${String(errorField(error, "message"))}\n`); process.exitCode = 1;
  });
