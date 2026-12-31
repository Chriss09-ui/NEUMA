import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { checkPreviewRelease, WINDOWS_HELPERS, LINUX_HELPERS, LINUX_ARM64_HELPERS, bundledBrowserFiles } from "../../scripts/check-preview-release.mjs";
import { REQUIRED_ENTRIES } from "../../scripts/build.mjs";

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "neuma-preview-release-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const baseManifest = { name: "@fixture/neuma", version: "0.1.0-preview.1", private: false,
    os: ["darwin"], cpu: ["arm64"], bin: { neuma: "bin/neuma.cjs" },
    files: ["src/", "bin/", "public/"],
    publishConfig: { access: "public", tag: "preview", registry: "https://registry.npmjs.org/" },
    dependencies: { fixture: "1.0.0" } };
  const manifest: typeof baseManifest & Record<string, unknown> = baseManifest;
  const lock = { name: manifest.name, version: manifest.version, lockfileVersion: 3, packages: {
    "": { name: manifest.name, version: manifest.version, dependencies: manifest.dependencies,
      os: manifest.os, cpu: manifest.cpu, bin: manifest.bin },
  } };
  async function save({ syncManifest = false } = {}) {
    if (syncManifest) {
      lock.name = manifest.name; lock.version = manifest.version;
      for (const key of ["name", "version", "dependencies", "os", "cpu", "libc", "bin", "engines"])
        Reflect.set(lock.packages[""], key, manifest[key]);
    }
    for (const [path, value] of [["package.json", manifest], ["package-lock.json", lock], ["npm-shrinkwrap.json", lock]] as const)
      await writeFile(join(root, path!), JSON.stringify(value));
  }
  await save();
  for (const path of ["bin/neuma.cjs", "src/installation/installation-cli.mjs", "src/installation/installation-runtime.mjs",
    "src/app-metadata.mjs", "src/server.mjs", "public/index.html"]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), "synthetic test entry; not a running application");
  }
  return { root, manifest, lock, save };
}

test("明确的 Apple 芯片 Mac 试用包通过，不需要三平台验收记录", async (t) => {
  const { root } = await fixture(t);
  assert.deepEqual(await checkPreviewRelease(root), { ok: true, failures: [] });
});

test("源码检查接受已迁移的TypeScript入口，产物检查仍要求真实JavaScript入口", async (t) => {
  const { root } = await fixture(t);
  for (const path of ["src/app-metadata", "src/server"])
    await rename(join(root, `${path}.mjs`), join(root, `${path}.mts`));
  assert.deepEqual(await checkPreviewRelease(root), { ok: true, failures: [] });
  const artifact = await checkPreviewRelease(root, { artifact: true });
  assert.equal(artifact.ok, false);
  for (const path of ["src/app-metadata.mjs", "src/server.mjs"])
    assert.ok(artifact.failures.includes(`缺少可读的入口文件：${path}`));
  assert.ok(artifact.failures.some(value => value.includes("src/server.mts")));
});

test("发布清单允许已批准的文档与资源路径", async (t) => {
  const { root, manifest, save } = await fixture(t);
  manifest.files.push("npm-shrinkwrap.json", "browser/", "scripts/check-release.mjs", "scripts/check-preview-release.mjs",
    "README.md", "docs/images/readme-workspace.jpg", "docs/images/readme-projects.jpg");
  await save();
  assert.deepEqual(await checkPreviewRelease(root), { ok: true, failures: [] });
});

test("发布清单拒绝扩大打包范围和加入用户数据或本机目录", async (t) => {
  const { root, manifest, save } = await fixture(t);
  for (const path of [".", "**", ".neuma/", ".env", "node_modules/", "test/", "src/../.neuma/"]) {
    manifest.files = ["src/", "bin/", "public/", path];
    await save();
    const result = await checkPreviewRelease(root);
    assert.equal(result.ok, false, path);
    assert.ok(result.failures.some((value) => value.includes("禁止扩大范围")), path);
  }
});

test("两种依赖捆绑配置均拒绝启用，允许空清单或显式禁用", async (t) => {
  const { root, manifest, save } = await fixture(t);
  for (const key of ["bundleDependencies", "bundledDependencies"]) {
    for (const value of [true, ["fixture"]]) {
      manifest[key] = value; await save();
      const result = await checkPreviewRelease(root);
      assert.equal(result.ok, false, key);
      assert.ok(result.failures.some((failure) => failure.includes("禁止捆绑本机依赖")), key);
    }
    for (const value of [false, []]) {
      manifest[key] = value; await save();
      assert.deepEqual(await checkPreviewRelease(root), { ok: true, failures: [] });
    }
    delete manifest[key];
  }
});

test("源码可安装到三种系统，未收窄的清单禁止直接作为发布产物", async t => {
  const { root, manifest, save } = await fixture(t);
  manifest.os = ["darwin", "win32", "linux"]; manifest.cpu = ["arm64", "x64"];
  await save({ syncManifest: true });
  assert.equal((await checkPreviewRelease(root)).ok, true);
  assert.ok((await checkPreviewRelease(root, { artifact: true })).failures.some(message => message.includes("分别打包")));
});

test("试用检查拒绝稳定版本号和扩大安装平台", async (t) => {
  for (const change of [{ version: "0.1.0" }, { os: ["darwin", "win32", "linux"] }, { cpu: ["x64", "arm64"] }]) {
    const { root, manifest, save } = await fixture(t);
    Object.assign(manifest, change); await save({ syncManifest: true });
    const result = await checkPreviewRelease(root);
    assert.equal(result.ok, false);
    assert.ok(result.failures.some((value) => value.includes("版本号") || value.includes("只支持 Apple 芯片 Mac")));
  }
});

test("公开试用配置拒绝缺少 private false、latest 标签和错误 registry", async (t) => {
  for (const change of [{ private: true }, { private: undefined },
    { publishConfig: { access: "public", tag: "latest", registry: "https://registry.npmjs.org/" } },
    { publishConfig: { access: "restricted", tag: "preview", registry: "https://registry.npmjs.org/" } },
    { publishConfig: { access: "public", tag: "preview", registry: "https://example.invalid/" } }]) {
    const { root, manifest, save } = await fixture(t);
    Object.assign(manifest, change); await save({ syncManifest: true });
    assert.equal((await checkPreviewRelease(root)).ok, false);
  }
});

test("过时的包信息、依赖锁与 shrinkwrap 会阻止发布", async (t) => {
  const { root, lock, save } = await fixture(t);
  lock.packages[""].name = "@old/neuma"; await save();
  assert.ok((await checkPreviewRelease(root)).failures.some((value) => value.includes("与 package-lock.json 不一致")));
  lock.packages[""].name = "@fixture/neuma";
  lock.packages[""].dependencies = { fixture: "2.0.0" }; await save();
  assert.equal((await checkPreviewRelease(root)).ok, false);
  await writeFile(join(root, "npm-shrinkwrap.json"), JSON.stringify({ ...lock, version: "0.0.1-preview.1" }));
  assert.ok((await checkPreviewRelease(root)).failures.some((value) => value.includes("npm-shrinkwrap.json 与")));
});

test("错误命令入口、缺入口文件或损坏锁文件会阻止发布", async (t) => {
  const { root, manifest, save } = await fixture(t);
  manifest.bin.neuma = "missing.cjs"; await save();
  assert.ok((await checkPreviewRelease(root)).failures.some((value) => value.includes("命令入口")));
  manifest.bin.neuma = "bin/neuma.cjs"; await save();
  await rm(join(root, "src/installation/installation-cli.mjs"));
  await writeFile(join(root, "package-lock.json"), "invalid json");
  const result = await checkPreviewRelease(root);
  assert.ok(result.failures.some((value) => value.includes("installation-cli.mjs")));
  assert.ok(result.failures.some((value) => value.includes("无法读取有效的 package-lock.json")));
});

test("入口文件存在但发布清单遗漏完整源码目录时必须失败", async (t) => {
  const { root, manifest, save } = await fixture(t);
  manifest.files = ["bin/", "public/"];
  await save();
  const result = await checkPreviewRelease(root);
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures, ["发布文件清单必须包含完整源码目录 src/"]);
});

async function compiledFixture(t: test.TestContext, windows = false) {
  const { root, manifest, save } = await fixture(t);
  manifest.neumaBuild = { format: 1, sourceHash: "a".repeat(64) };
  manifest.scripts = { start: "node bin/neuma.cjs" };
  manifest.files.push("browser/");
  if (windows) {
    manifest.version += ".windows";
    manifest.os = ["win32"]; manifest.cpu = ["x64"];
    manifest.engines = { node: ">=26.0.0" }; manifest.publishConfig.tag = "windows";
    manifest.files.push(...WINDOWS_HELPERS);
  }
  await save({ syncManifest: true });
  for (const path of [...REQUIRED_ENTRIES, ...(windows ? [...WINDOWS_HELPERS, ...bundledBrowserFiles(true)] : [])]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), "synthetic artifact");
  }
  await rm(join(root, "package-lock.json"));
  return root;
}

test("Windows x64 包要求独立标签、浏览器、许可和两份原生程序", async t => {
  const root = await compiledFixture(t, true);
  const check = () => checkPreviewRelease(root, { bundledBrowser: true });
  assert.deepEqual(await check(), { ok: true, failures: [] });
  for (const path of ["browser/chrome-headless-shell.exe", "browser/LICENSE.headless_shell", "browser/locales/zh-CN.pak", ...WINDOWS_HELPERS]) {
    await rm(join(root, path));
    assert.ok((await check()).failures.some(message => message.includes(path)));
    await writeFile(join(root, path), "fixture");
  }
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  for (const patch of [{ publishConfig: { ...manifest.publishConfig, tag: "preview" } }, { files: [...manifest.files, "native/"] },
    { cpu: ["arm64"] }, { engines: { node: ">=22" } }]) {
    await writeFile(join(root, "package.json"), JSON.stringify({ ...manifest, ...patch }));
    assert.equal((await check()).ok, false);
  }
});

test("Linux 试装限定 glibc x64，校验独立版本、标签、两份可执行程序及发布锁", async t => {
  const { root, manifest, save } = await fixture(t);
  const helpers = ["native/isolation/bin/linux-x64/neuma-isolation", "native/projects/bin/linux-x64/neuma-projects"];
  manifest.neumaBuild = { format: 1, sourceHash: "b".repeat(64) };
  manifest.os = ["linux"]; manifest.cpu = ["x64"]; manifest.libc = ["glibc"];
  manifest.version += ".linux"; manifest.publishConfig.tag = "linux";
  manifest.engines = { node: "^22.22.2 || ^24.15.0 || >=26.0.0" };
  manifest.files.push(...helpers);
  for (const path of [...REQUIRED_ENTRIES, ...helpers]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), "synthetic artifact", { mode: 0o755 });
  }
  const check = () => checkPreviewRelease(root, { artifact: true });
  await save({ syncManifest: true });
  assert.deepEqual(await check(), { ok: true, failures: [] });
  await mkdir(join(root, "browser"));
  assert.equal((await check()).ok, false, "Linux 包中意外留下的浏览器目录会截断系统浏览器选择");
  await rm(join(root, "browser"), { recursive: true });
  for (const file of helpers) {
    await rm(join(root, file));
    assert.ok((await check()).failures.some(message => message.includes(file)));
    await writeFile(join(root, file), "helper", { mode: 0o644 });
    if (process.platform !== "win32") assert.equal((await check()).ok, false);
    await chmod(join(root, file), 0o755);
  }
  const original = structuredClone(manifest);
  for (const patch of [{ libc: ["musl"] }, { cpu: ["arm64"] }, { version: "0.1.0-preview.1.windows" },
    { files: [...manifest.files, "browser/"] },
    { publishConfig: { ...manifest.publishConfig, tag: "preview" } }, { files: [...manifest.files, ...WINDOWS_HELPERS] }]) {
    Object.assign(manifest, original, patch); await save({ syncManifest: true });
    assert.equal((await check()).ok, false);
  }
  Object.assign(manifest, original); await save({ syncManifest: true });
  const lockPath = join(root, "npm-shrinkwrap.json");
  const lock = JSON.parse(await readFile(lockPath, "utf8")); delete lock.packages[""].libc;
  await writeFile(lockPath, JSON.stringify(lock));
  assert.ok((await check()).failures.some(message => message.includes("发布锁")));
});

test("Linux ARM64 试装限定 glibc arm64，校验独立版本、标签、两份 ARM64 可执行程序且拒绝混用 x64", async t => {
  const { root, manifest, save } = await fixture(t);
  manifest.neumaBuild = { format: 1, sourceHash: "c".repeat(64) };
  manifest.os = ["linux"]; manifest.cpu = ["arm64"]; manifest.libc = ["glibc"];
  manifest.version += ".linux-arm64"; manifest.publishConfig.tag = "linux-arm64";
  manifest.engines = { node: "^22.22.2 || ^24.15.0 || >=26.0.0" };
  manifest.files.push(...LINUX_ARM64_HELPERS);
  for (const path of [...REQUIRED_ENTRIES, ...LINUX_ARM64_HELPERS]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), "synthetic artifact", { mode: 0o755 });
  }
  const check = () => checkPreviewRelease(root, { artifact: true });
  await save({ syncManifest: true });
  assert.deepEqual(await check(), { ok: true, failures: [] });
  const original = structuredClone(manifest);
  for (const patch of [{ libc: ["musl"] }, { cpu: ["x64"] }, { version: "0.1.0-preview.1.linux" },
    { publishConfig: { ...manifest.publishConfig, tag: "linux" } },
    { files: ["src/", "bin/", "public/", ...LINUX_HELPERS] }]) {
    Object.assign(manifest, original, patch); await save({ syncManifest: true });
    assert.equal((await check()).ok, false);
  }
});

test("编译检查允许尚未装入浏览器的产物，发行包必须包含可执行浏览器和许可", async (t) => {
  const root = await compiledFixture(t);
  assert.deepEqual(await checkPreviewRelease(root), { ok: true, failures: [] });
  assert.equal((await checkPreviewRelease(root, { bundledBrowser: true })).ok, false);
  await mkdir(join(root, "browser"));
  const executable = join(root, "browser/chrome-headless-shell");
  await writeFile(executable, "synthetic browser entry", { mode: 0o644 });
  await writeFile(join(root, "browser/LICENSE.headless_shell"), "synthetic distribution license");
  if (process.platform !== "win32")
    assert.ok((await checkPreviewRelease(root, { bundledBrowser: true })).failures.some((value) => value.includes("chrome-headless-shell")));
  await chmod(executable, 0o755);
  assert.deepEqual(await checkPreviewRelease(root, { bundledBrowser: true }), { ok: true, failures: [] });
  await rm(join(root, "browser/LICENSE.headless_shell"));
  assert.ok((await checkPreviewRelease(root, { bundledBrowser: true })).failures.some((value) => value.includes("LICENSE.headless_shell")));
});

test("编译安装包不要求源码package-lock，仍检查发布锁、worker和TS源码泄漏", async (t) => {
  const root = await compiledFixture(t);
  assert.deepEqual(await checkPreviewRelease(root), { ok: true, failures: [] });
  await writeFile(join(root, "src/accidental.mts"), "export {};\n");
  assert.ok((await checkPreviewRelease(root)).failures.some((value) => value.includes("包含源码")));
  await rm(join(root, "src/accidental.mts"));
  await rm(join(root, "src/services/node-service-worker.mjs"));
  assert.ok((await checkPreviewRelease(root)).failures.some((value) => value.includes("node-service-worker")));
});

test("编译安装包不能继承开发编译生命周期", async (t) => {
  const { root, manifest, save } = await fixture(t);
  manifest.neumaBuild = { format: 1, sourceHash: "a".repeat(64) };
  manifest.scripts = { prepare: "tsc" };
  await save();
  assert.ok((await checkPreviewRelease(root)).failures.some((value) => value.includes("安装生命周期")));
});
