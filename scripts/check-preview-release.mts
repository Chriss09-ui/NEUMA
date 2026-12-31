import { objectFields, errorField } from "../src/runtime/type-boundary.mjs";
import { constants } from "node:fs";
import { access, lstat, readFile, readdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

const ENTRY_FILES = ["bin/neuma.cjs", "src/installation/installation-cli.mjs", "src/installation/installation-runtime.mjs",
  "src/app-metadata.mjs", "src/server.mjs", "public/index.html"];
const ALLOWED_FILES = new Set(["src/", "npm-shrinkwrap.json", "bin/", "public/", "browser/", "scripts/check-release.mjs",
  "scripts/check-preview-release.mjs", "README.md", "docs/images/readme-workspace.jpg", "docs/images/readme-projects.jpg"]);
export const WINDOWS_HELPERS = ["native/isolation/bin/win32-x64/neuma-isolation.exe", "native/projects/bin/win32-x64/neuma-projects.exe"];
export const LINUX_HELPERS = ["native/isolation/bin/linux-x64/neuma-isolation", "native/projects/bin/linux-x64/neuma-projects"];
export const LINUX_ARM64_HELPERS = ["native/isolation/bin/linux-arm64/neuma-isolation", "native/projects/bin/linux-arm64/neuma-projects"];
export const bundledBrowserFiles = (windows: boolean) => [
  windows ? "browser/chrome-headless-shell.exe" : "browser/chrome-headless-shell", "browser/LICENSE.headless_shell",
  ...(windows ? ["browser/icudtl.dat", "browser/v8_context_snapshot.bin", "browser/headless_lib_data.pak",
    "browser/locales/en-US.pak", "browser/locales/zh-CN.pak", "browser/locales/zh-TW.pak"] : []),
];
const PREVIEW_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-preview\.(0|[1-9]\d*)$/;
const SCOPED_NAME = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;

async function readJson(root: string, path: string, failures: string[]): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = JSON.parse(await readFile(join(root, path), "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch { failures.push(`无法读取有效的 ${path}`); return null; }
}

export async function checkPreviewRelease(root: string, options: { artifact?: boolean; bundledBrowser?: boolean } = {}) {
  const failures: string[] = [];
  const manifest = await readJson(root, "package.json", failures);
  const artifact = options.artifact ?? Boolean(manifest?.neumaBuild);
  const windows = artifact && isDeepStrictEqual(manifest?.os, ["win32"]) && isDeepStrictEqual(manifest?.cpu, ["x64"]);
  const linuxX64 = artifact && isDeepStrictEqual(manifest?.os, ["linux"]) && isDeepStrictEqual(manifest?.cpu, ["x64"]);
  const linuxArm64 = artifact && isDeepStrictEqual(manifest?.os, ["linux"]) && isDeepStrictEqual(manifest?.cpu, ["arm64"]);
  const linux = linuxX64 || linuxArm64;
  const sharedSource = !artifact && isDeepStrictEqual(manifest?.os, ["darwin", "win32", "linux"]) && isDeepStrictEqual(manifest?.cpu, ["arm64", "x64"]);
  const tag = windows ? "windows" : linuxX64 ? "linux" : linuxArm64 ? "linux-arm64" : "preview";
  const suffix = tag === "preview" ? "" : `.${tag}`;
  const helpers = windows ? WINDOWS_HELPERS : linuxX64 ? LINUX_HELPERS : linuxArm64 ? LINUX_ARM64_HELPERS : [];
  const lock = artifact ? null : await readJson(root, "package-lock.json", failures);
  const shrinkwrap = await readJson(root, "npm-shrinkwrap.json", failures);
  if (manifest) {
    if (!Array.isArray(manifest.files) || !manifest.files.includes("src/"))
      failures.push("发布文件清单必须包含完整源码目录 src/");
    if (Array.isArray(manifest.files) && manifest.files.some((path) => !ALLOWED_FILES.has(path as string) && !helpers.includes(path)))
      failures.push("发布文件清单只能包含已批准的程序、文档和资源路径，禁止扩大范围或加入用户数据与依赖目录");
    const files = manifest.files;
    if (helpers.length && (!Array.isArray(files) || helpers.some(path => !files.includes(path))))
      failures.push(`发布文件清单缺少 ${windows ? "Windows x64" : linuxArm64 ? "Linux ARM64" : "Linux x64"} 原生程序`);
    if (windows && !isDeepStrictEqual(manifest.engines, { node: ">=26.0.0" })) failures.push("Windows 版需要 Node.js 26+");
    if (!isDeepStrictEqual(manifest.libc, linux ? ["glibc"] : undefined)) failures.push("仅 Linux 包须限定 glibc");
    if (linux) {
      // Even an empty browser/ would prevent discovery of the system browser.
      const bundled = await lstat(join(root, "browser")).then(() => true, (error: unknown) => errorField(error, "code") !== "ENOENT");
      if (bundled || (Array.isArray(files) && files.includes("browser/"))) failures.push("Linux 使用系统浏览器，安装包须排除 browser/");
    }
    if (options.bundledBrowser && (!Array.isArray(manifest.files) || !manifest.files.includes("browser/")))
      failures.push("发布文件清单缺少验收浏览器目录 browser/");
    if (["bundleDependencies", "bundledDependencies"].some((key) => manifest[key] !== undefined
      && manifest[key] !== false && !(Array.isArray(manifest[key]) && (manifest[key] as unknown[]).length === 0)))
      failures.push("试用包禁止捆绑本机依赖，请移除 bundleDependencies 和 bundledDependencies 或保持禁用");
    if (typeof manifest.name !== "string" || manifest.name.length > 214 || !SCOPED_NAME.test(manifest.name))
      failures.push("试用包需要有效的 scoped npm 包名，例如 @账号/neuma");
    if (typeof manifest.version !== "string" || !manifest.version.endsWith(suffix)
      || !PREVIEW_VERSION.test(manifest.version.slice(0, manifest.version.length - suffix.length)))
      failures.push("试用版版本号必须使用 preview.N，不能发布稳定版版本号");
    if (manifest.private !== false) failures.push("公开试用包必须明确设置 private: false");
    if (!windows && !linux && !sharedSource && (!isDeepStrictEqual(manifest.os, ["darwin"]) || !isDeepStrictEqual(manifest.cpu, ["arm64"])))
      failures.push("试用安装包只支持 Apple 芯片 Mac、Windows x64、Linux x64 和 Linux ARM64，必须分别打包");
    if (!isDeepStrictEqual(manifest.bin, { neuma: "bin/neuma.cjs" }))
      failures.push("命令入口必须为 neuma: bin/neuma.cjs");
    if (objectFields(manifest.publishConfig).access !== "public" || objectFields(manifest.publishConfig).tag !== tag
      || objectFields(manifest.publishConfig).registry !== "https://registry.npmjs.org/")
      failures.push("发布配置必须使用 public、" + tag + " 标签和官方 npm registry");
    if (!manifest.dependencies || typeof manifest.dependencies !== "object" || Array.isArray(manifest.dependencies))
      failures.push("包的 dependencies 必须明确声明");
    if (lock && (lock.name !== manifest.name || lock.version !== manifest.version
      || objectFields(objectFields(lock.packages)[""]).name !== manifest.name || objectFields(objectFields(lock.packages)[""]).version !== manifest.version
      || ["dependencies", "devDependencies", "os", "cpu", "libc", "bin", "engines"].some((key) => !isDeepStrictEqual(objectFields(objectFields(lock.packages)[""])[key], manifest[key]))))
      failures.push("包名、版本、依赖或安装范围与 package-lock.json 不一致");
  }
  if (lock && shrinkwrap && !isDeepStrictEqual(shrinkwrap, lock))
    failures.push("npm-shrinkwrap.json 与 package-lock.json 不一致");
  if (artifact) {
    if (objectFields(manifest?.neumaBuild).format !== 1 || !/^[a-f0-9]{64}$/.test(String(objectFields(manifest?.neumaBuild).sourceHash ?? "")))
      failures.push("缺少有效的编译产物标识");
    if (!shrinkwrap || shrinkwrap.name !== manifest?.name || shrinkwrap.version !== manifest?.version
      || ["name", "version", "dependencies", "devDependencies", "os", "cpu", "libc", "bin", "engines"].some((key) => !isDeepStrictEqual(objectFields(objectFields(shrinkwrap.packages)[""])[key], manifest?.[key])))
      failures.push("编译产物包信息与发布锁不一致");
    if (Object.keys(manifest?.scripts ?? {}).some((key) => key !== "start")) failures.push("编译产物不能包含开发构建或安装生命周期脚本");
    async function inspect(path: string): Promise<void> {
      const info = await lstat(join(root, path));
      if (info.isSymbolicLink()) { failures.push(`发布产物不允许链接：${path}`); return; }
      if (info.isDirectory()) {
        for (const name of await readdir(join(root, path))) await inspect(`${path}/${name}`);
      } else if (/\.(?:ts|mts|cts)$/.test(path) || /(?:^|\/)\.env(?:\.|$)/.test(path)) failures.push(`发布产物包含源码或配置：${path}`);
    }
    for (const path of ["src", "public", "bin", ...(options.bundledBrowser ? ["browser"] : [])]) {
      try { await inspect(path); } catch { failures.push(`无法检查编译产物目录：${path}`); }
    }
  }
  if (options.bundledBrowser) {
    for (const path of bundledBrowserFiles(windows)) {
      try {
        const entry = await lstat(join(root, path));
        if (!entry.isFile() || !entry.size) throw new Error();
        await access(join(root, path), path.endsWith("/chrome-headless-shell") ? constants.X_OK : constants.R_OK);
      } catch { failures.push(`验收浏览器缺少可用的文件：${path}`); }
    }
  }
  const entries = artifact ? [...ENTRY_FILES, "src/materials/material-parser-child.mjs", "src/services/node-service-worker.mjs",
    "src/services/python-service-worker.py", "src/services/mcp-bridge.mjs", "public/application-frame-bridge.js", "public/style.css",
    ...helpers] : ENTRY_FILES;
  for (const path of entries) {
    const candidates = artifact ? [path] : [...new Set([path,
      path.replace(/\.mjs$/, ".mts").replace(/\.cjs$/, ".cts").replace(/\.js$/, ".ts")])];
    let readable = false;
    for (const candidate of candidates) try {
      const info = await lstat(join(root, candidate));
      if (!info.isFile() || info.size < 1) continue;
      await access(join(root, candidate), linux && helpers.includes(path) ? constants.R_OK | constants.X_OK : constants.R_OK);
      readable = true; break;
    } catch { /* Mixed source trees may use the corresponding TypeScript entry. */ }
    if (!readable) failures.push(`缺少可读的入口文件：${path}`);
  }
  return { ok: failures.length === 0, failures };
}

if (process.argv[1] && await realpath(resolve(process.argv[1])).catch(() => null) === fileURLToPath(import.meta.url)) {
  const sourceRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const manifest = JSON.parse(await readFile(join(sourceRoot, "package.json"), "utf8"));
  const source = await checkPreviewRelease(sourceRoot);
  let result = source;
  if (!manifest.neumaBuild) {
    try {
      const root = join(sourceRoot, "dist/ts-build/package");
      await (await import("./build.mjs")).assertFreshBuild(root);
      const artifact = await checkPreviewRelease(root, { artifact: true });
      result = { ok: source.ok && artifact.ok, failures: [...source.failures, ...artifact.failures] };
    } catch (error) { result = { ok: false, failures: [...source.failures, `编译产物不可用：${String(errorField(error, "message"))}`] }; }
  }
  if (!result.ok) {
    process.stderr.write("尚不能发布桌面试用版：\n" + result.failures.map((value) => `- ${value}`).join("\n") + "\n");
    process.exitCode = 1;
  } else process.stdout.write("桌面试用版配置检查通过，三平台完整验收另行执行。\n");
}
