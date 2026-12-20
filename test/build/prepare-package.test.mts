import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkSourceLocks } from "../../scripts/build.mjs";
import { runSmokeChecks } from "../../scripts/package-artifact.mjs";
import { windowsFixtureDirectory } from "../../scripts/windows-fixture.mjs";

test("试装失败仍停止服务、清理目录并保留原始错误，单独清理失败也会阻止发布", async () => {
  const original = new Error("verify"), busy = Object.assign(new Error("cleanup"), { code: "EBUSY" });
  const calls: string[] = [];
  const stop = async () => { calls.push("stop"); };
  const cleanup = async () => { calls.push("cleanup"); throw busy; };
  await assert.rejects(runSmokeChecks(async () => { throw original; }, stop, cleanup),
    (error: unknown) => error instanceof AggregateError && error.errors[0] === original && error.errors[1] === busy);
  assert.deepEqual(calls, ["stop", "cleanup"]);
  await assert.rejects(runSmokeChecks(async () => {}, stop, cleanup), busy);
});

test("Windows 试装与旅程仅在本机锁端口拒绝监听时更换空目录，选定后释放预检锁", async t => {
  const { root } = await fixture(t, {});
  const initial = join(root, "data");
  const blocked = Object.assign(new Error("listen"), { code: "EACCES", syscall: "listen", address: "127.0.0.1" });
  const attempts = new Set<string>();
  let released = false;
  const selected = await windowsFixtureDirectory(initial, async directory => {
    attempts.add(directory);
    if (attempts.size < 2) throw blocked;
    return { async release() { released = true; } };
  });
  assert.deepEqual([...attempts], [initial, initial + " 1"]);
  assert.ok(attempts.has(selected) && released);
  let calls = 0;
  await assert.rejects(windowsFixtureDirectory(initial, async () => { calls++; throw blocked; }), blocked);
  assert.equal(calls, 5);
  const unrelated = Object.assign(new Error("open"), { code: "EACCES", syscall: "open" });
  await assert.rejects(windowsFixtureDirectory(initial, async () => { calls++; throw unrelated; }), unrelated);
  assert.equal(calls, 6);
});

async function fixture(t: test.TestContext, dependencies: { parser?: string; }) {
  const root = await mkdtemp(join(tmpdir(), "neuma-prepare-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifest = { name: "fixture-package", version: "1.0.0", dependencies: { parser: "4.10.2" } };
  const lock = { name: manifest.name, version: manifest.version, packages: { "": { version: manifest.version, dependencies } } };
  await writeFile(join(root, "package.json"), JSON.stringify(manifest));
  await writeFile(join(root, "package-lock.json"), JSON.stringify(lock));
  await writeFile(join(root, "npm-shrinkwrap.json"), "original published lock\n");
  return { root, lock, run: () => checkSourceLocks(root, { synchronize: true }) };
}

test("准备安装包复制一致的锁文件，不修改依赖", async (t) => {
  const { root, lock, run } = await fixture(t, { parser: "4.10.2" });
  await run();
  assert.deepEqual(JSON.parse(String(await readFile(join(root, "npm-shrinkwrap.json")))), lock);
});

test("开发编译依赖与锁文件不一致时不能覆盖发布锁", async (t) => {
  const { root, run } = await fixture(t, { parser: "4.10.2" });
  const manifest = JSON.parse(String(await readFile(join(root, "package.json"))));
  manifest.devDependencies = { typescript: "7.0.2" };
  await writeFile(join(root, "package.json"), JSON.stringify(manifest));
  await assert.rejects(run(), /版本或依赖不一致/);
  assert.equal(await readFile(join(root, "npm-shrinkwrap.json"), "utf8"), "original published lock\n");
});

test("旧依赖锁不能覆盖已保存的发布锁文件", async (t) => {
  const { root, run } = await fixture(t, {});
  await assert.rejects(run(), /版本或依赖不一致/);
  assert.equal(await readFile(join(root, "npm-shrinkwrap.json"), "utf8"), "original published lock\n");
});

test("间接运行依赖不得带回 Pi，拒绝后保留原发布锁", async t => {
  const { root, lock, run } = await fixture(t, { parser: "4.10.2" });
  const path = "node_modules/parser/node_modules/@earendil-works/pi-ai";
  await writeFile(join(root, "package-lock.json"), JSON.stringify({
    ...lock, packages: { ...lock.packages, [path]: { version: "1.0.0" } },
  }));
  await assert.rejects(run(), /不能包含 Pi/);
  assert.equal(await readFile(join(root, "npm-shrinkwrap.json"), "utf8"), "original published lock\n");
});
