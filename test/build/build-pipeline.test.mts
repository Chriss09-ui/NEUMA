import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { assertFreshBuild, buildProject, checkTypes, REQUIRED_ENTRIES } from "../../scripts/build.mjs";
import { parse } from "yaml";
import semver from "semver";

test("原生 CI 从同一编译目录运行原生与安装测试、doctor、故障诊断和桌面旅程", async () => {
  const compiled = await realpath(fileURLToPath(new URL("../../", import.meta.url)));
  const { sourceRoot } = JSON.parse(await readFile(join(compiled, ".neuma-build.json"), "utf8"));
  const workflow = parse(await readFile(join(sourceRoot, ".github/workflows/native-check.yml"), "utf8"));
  const steps: { run?: string; uses?: string; with?: { "node-version"?: string }; "working-directory"?: string }[] = workflow.jobs.native.steps;
  const entries = new Set<string>();
  const build = steps.findIndex(step => step.run === "npm run build");
  for (const [index, step] of steps.entries()) {
    for (const line of step.run?.split("\n") ?? []) {
      const [command, ...args] = line.trim().split(/\s+/);
      if (command !== "node") continue;
      for (const entry of args.filter(arg => /\.(?:mjs|cjs)$/.test(arg))) {
        const actual = await realpath(resolve(sourceRoot, step["working-directory"] ?? ".", entry));
        entries.add(relative(compiled, actual).split(sep).join("/"));
        assert.ok(build >= 0 && build < index, `先构建再执行 ${entry}`);
      }
    }
  }
  for (const entry of ["test/development-executor.test.mjs", "test/isolation-native.test.mjs", "test/project-platform.test.mjs",
    "test/project-runtime.test.mjs", "bin/neuma.cjs", ".github/scripts/diagnose-isolation.mjs", ".github/scripts/diagnose-journey.mjs", "test/journey/cli.mjs",
    "test/build/preview-release.test.mjs", "test/build/prepare-package.test.mjs", "test/build/browser-selection.test.mjs",
    "test/installation/installation.test.mjs", "test/agents/agent-storage.test.mjs"])
    assert.ok(entries.has(entry), `原生检查缺少编译入口 ${entry}`);
  const version = steps.find(step => step.uses?.startsWith("actions/setup-node@"))?.with?.["node-version"];
  const manifest = JSON.parse(await readFile(join(compiled, "package.json"), "utf8"));
  assert.ok(version && semver.satisfies(version, manifest.engines.node), "原生检查使用 CLI 支持的 Node 版本");
});

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "neuma-ts-build-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = { name: "@fixture/neuma", version: "0.1.0-preview.1", type: "module", dependencies: {} };
  const lock = { name: manifest.name, version: manifest.version, packages: { "": manifest } };
  for (const [name, value] of [["package.json", manifest], ["package-lock.json", lock], ["npm-shrinkwrap.json", lock]] as const)
    await writeFile(join(root, name), JSON.stringify(value));
  await writeFile(join(root, "README.md"), "Synthetic fixture\n");
  for (const name of ["base", "node", "browser", "frame", "test", "contracts"])
    await copyFile(new URL(`../../tsconfig.${name}.json`, import.meta.url), join(root, `tsconfig.${name}.json`));
  await symlink(dirname(dirname(fileURLToPath(import.meta.resolve("typescript/package.json")))), join(root, "node_modules"),
    process.platform === "win32" ? "junction" : "dir");
  for (const path of REQUIRED_ENTRIES) {
    const sourcePath = path.replace(/\.mjs$/, ".mts").replace(/\.cjs$/, ".cts").replace(/\.js$/, ".ts");
    await mkdir(dirname(join(root, sourcePath)), { recursive: true });
    const source = path === "public/application-frame-bridge.js" ? "(() => { 'use strict'; })();\n"
      : path.endsWith(".mjs") ? "export {};\n" : path.endsWith(".cjs") ? "void 0;\n" : "synthetic fixture\n";
    await writeFile(join(root, sourcePath), source);
  }
  await writeFile(join(root, "src/probe.mts"), "export const value: number = 42;\n");
  await mkdir(join(root, "scripts"), { recursive: true });
  await writeFile(join(root, "scripts/build.mjs"), "export const fixture = 1;\n");
  return root;
}

test("严格类型检查拒绝真实类型错误，不能由noCheck发射掩盖", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "src/probe.mts"), "export const value: number = 'invalid';\n");
  await assert.rejects(checkTypes(root), /TS2322/);
});

test("遗漏类型检查的TS文件、同名JS/TS源及普通桥模块化均拒绝构建", async (t) => {
  const root = await fixture(t);
  const config = JSON.parse(await readFile(join(root, "tsconfig.node.json"), "utf8"));
  const originalInclude = config.include;
  config.include = ["src/other.mts"];
  await writeFile(join(root, "src/other.mts"), "export {};\n");
  await writeFile(join(root, "tsconfig.node.json"), JSON.stringify(config));
  await assert.rejects(buildProject({ root }), /未进入类型检查/);
  config.include = originalInclude;
  await writeFile(join(root, "tsconfig.node.json"), JSON.stringify(config));
  await writeFile(join(root, "src/probe.mjs"), "export const value = 1;\n");
  await assert.rejects(buildProject({ root }), /同名源码/);
  await rm(join(root, "src/probe.mjs"));
  await writeFile(join(root, "public/application-frame-bridge.ts"), "export {};\n");
  await assert.rejects(buildProject({ root }), /普通脚本/);
});

test("产物保留薄引导器字节与相对布局，旧文件移除，源码变化和篡改均使产物失效", async (t) => {
  const root = await fixture(t), output = await buildProject({ root });
  const text = await readFile(join(root, "scripts/build.mjs"), "utf8");
  assert.equal(await readFile(join(output, "scripts/build.mjs"), "utf8"), text);
  assert.match(await readFile(join(output, "src/probe.mjs"), "utf8"), /42/);
  await assertFreshBuild(output);
  await writeFile(join(output, "public/obsolete.js"), "stale");
  await buildProject({ root });
  await assert.rejects(lstat(join(output, "public/obsolete.js")), { code: "ENOENT" });
  await writeFile(join(output, "src/probe.mjs"), "changed");
  await assert.rejects(assertFreshBuild(output), /产物缺失或已改变/);
  await buildProject({ root });
  await writeFile(join(root, "src/probe.mts"), "export const value: number = 'invalid';\n");
  await assert.rejects(assertFreshBuild(output), /已过期/);
  await assert.rejects(buildProject({ root }), /TS2322/);
  await assert.rejects(lstat(join(output, ".neuma-build.json")), { code: "ENOENT" });
});

test("缺少worker使新构建失败且不能继续使用旧代次，历史归档不受清理影响", async (t) => {
  const root = await fixture(t), output = await buildProject({ root });
  await writeFile(join(root, "dist/retained.tgz"), "keep");
  await rm(join(root, "src/services/node-service-worker.mts"));
  await assert.rejects(buildProject({ root }), /node-service-worker/);
  await assert.rejects(assertFreshBuild(output), /ENOENT/);
  assert.equal(await readFile(join(root, "dist/retained.tgz"), "utf8"), "keep");
});

test("中断构建留下的锁和工作目录自动回收，存活构建持有的锁仍拒绝并发构建", async (t) => {
  const root = await fixture(t), parent = join(root, "dist/ts-build"), lock = join(parent, ".lock");
  const holdLock = async (owner: { pid: number; startedAt: number }) => {
    await mkdir(lock);
    await writeFile(join(lock, "owner.json"), JSON.stringify(owner));
  };
  const exited = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const deadPid = exited.pid!;
  await once(exited, "close");
  await mkdir(join(parent, ".lock"), { recursive: true });
  await mkdir(join(parent, ".work-interrupted"));
  await buildProject({ root });
  assert.deepEqual((await readdir(parent)).sort(), ["package"], "旧版空锁与遗留工作目录均已回收");
  await holdLock({ pid: deadPid, startedAt: Date.now() });
  await buildProject({ root });
  await holdLock({ pid: process.pid, startedAt: 0 });
  await buildProject({ root });
  await assert.rejects(lstat(lock), { code: "ENOENT" }, "持有者已退出或锁早于本次开机时回收");
  const live = { pid: process.pid, startedAt: Date.now() };
  await holdLock(live);
  await assert.rejects(buildProject({ root }), new RegExp(`已有构建运行（进程 ${process.pid}`));
  assert.deepEqual(JSON.parse(await readFile(join(lock, "owner.json"), "utf8")), live);
});

test("构建被信号中断时结束编译并释放锁，下次构建清理残留", { skip: process.platform === "win32" }, async (t) => {
  const root = await fixture(t), parent = join(root, "dist/ts-build"), lock = join(parent, ".lock");
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    "const { buildProject } = await import(process.argv[1]); await buildProject({ root: process.argv[2] });",
    new URL("../../scripts/build.mjs", import.meta.url).href, root], { stdio: "ignore" });
  const closed = once(child, "close");
  let compiling = false;
  for (let attempt = 0; attempt < 1500 && !compiling && child.exitCode === null; attempt++) {
    const entries = await readdir(parent).catch(() => [] as string[]);
    const owner = await readFile(join(lock, "owner.json"), "utf8").then(text => JSON.parse(text).pid, () => undefined);
    compiling = owner === child.pid && entries.some(entry => entry.startsWith(".work-"));
    if (!compiling) await delay(20);
  }
  assert.ok(compiling, "子进程持锁并进入编译阶段");
  child.kill("SIGINT");
  const [code, signal] = await closed;
  assert.deepEqual([code, signal], [null, "SIGINT"], "清理后按原信号退出");
  await assert.rejects(lstat(lock), { code: "ENOENT" });
  await buildProject({ root });
  assert.deepEqual((await readdir(parent)).sort(), ["package"]);
});

test("自有共享声明严格检查并拒绝未知类型", async (t) => {
  const root = await fixture(t);
  await mkdir(join(root, "src/contracts"), { recursive: true });
  await writeFile(join(root, "src/contracts/invalid.d.mts"), "export type Invalid = MissingOwnType;\n");
  await assert.rejects(checkTypes(root), /TS2304.*MissingOwnType/s);
});

test("完成迁移后拒绝自有JS回流及放松编译配置", async (t) => {
  const root = await fixture(t);
  await writeFile(join(root, "src/untyped.mjs"), "export {};\n");
  await assert.rejects(checkTypes(root), /自有 JavaScript 源码未迁移/);
  await rm(join(root, "src/untyped.mjs"));
  const path = join(root, "tsconfig.node.json"), config = JSON.parse(await readFile(path, "utf8"));
  for (const option of ["allowJs", "noCheck", "skipLibCheck"]) {
    const changed = { ...config, compilerOptions: { ...config.compilerOptions, [option]: true } };
    await writeFile(path, JSON.stringify(changed));
    await assert.rejects(checkTypes(root), /禁止 allowJs\/noCheck/);
  }
});
