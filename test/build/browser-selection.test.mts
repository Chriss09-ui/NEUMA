import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { firefox } from "playwright-core";
import { BrowserSelectionError, createBrowserSelector } from "../../src/verification/browser-discovery.mjs";
import { testBrowser } from "../helpers/browser.mjs";

function setEnv(t: test.TestContext, key: string, value?: string) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
}

test("默认测试在探活前跳过外部浏览器", async () => {
  let skipped = false;
  assert.equal(await testBrowser({ skip: () => { skipped = true; } }, {}), null);
  assert.ok(skipped);
});

test("PATH 候选探活失败后继续，同条件并发与后续调用共享成功探活", async t => {
  const dir = await mkdtemp(join(tmpdir(), "neuma-browser-choice-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  setEnv(t, "PATH", dir);
  setEnv(t, "NEUMA_TEST_BROWSER");
  const paths = ["google-chrome", "google-chrome-stable"].map(name => join(dir, process.platform === "win32" ? name + ".exe" : name));
  for (const path of paths) await writeFile(path, "", { mode: 0o700 });
  const calls: string[] = [];
  const select = createBrowserSelector(async candidate => {
    calls.push(candidate.executablePath);
    if (candidate.executablePath === paths[0]) throw new Error("协议握手失败");
  });
  const options = { probeTimeoutMs: 40 };
  const [first, concurrent] = await Promise.all([select(options), select(options)]);
  assert.deepEqual(first, concurrent);
  assert.deepEqual(await select(options), first);
  assert.equal(first.executablePath, paths[1]); assert.equal(first.channel, "path");
  assert.deepEqual(first.skippedCandidates.map(c => [c.executablePath, c.status]), paths.slice(0, 1).map(path => [path, "skipped"]));
  assert.match(first.skippedCandidates[0]!.reason, /协议握手失败/);
  assert.deepEqual(calls, paths);
  const explicit = await select({ browserPath: paths[1]! });
  assert.equal(explicit.channel, "explicit");
  assert.deepEqual(calls, [...paths, paths[1]]);
});

test("显式环境路径失败时给出原路径与原因，修复后可重试，参数可覆盖环境", async t => {
  const dir = await mkdtemp(join(tmpdir(), "neuma-browser-explicit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const chosen = join(dir, "custom");
  setEnv(t, "NEUMA_TEST_BROWSER", chosen);
  const calls: string[] = [];
  const select = createBrowserSelector(async c => { calls.push(c.executablePath); });
  await assert.rejects(select(), (error: Error) => error instanceof BrowserSelectionError
    && error.skippedCandidates[0]?.executablePath === chosen && error.message.includes("ENOENT"));
  assert.deepEqual(calls, []);
  await writeFile(chosen, "", { mode: 0o700 });
  assert.equal((await select()).executablePath, chosen);
  assert.equal((await select({ browserPath: process.execPath })).executablePath, process.execPath);
  assert.deepEqual(calls, [chosen, process.execPath]);
});

test("桌面候选不可用时先用缓存 Chromium，移除后重新发现缓存 Firefox", async t => {
  const root = await mkdtemp(join(tmpdir(), "neuma-pw-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  setEnv(t, "NEUMA_TEST_BROWSER");
  setEnv(t, "PLAYWRIGHT_BROWSERS_PATH", root);
  const shell = join(root, "chromium_headless_shell-1", "chrome-headless-shell",
    process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell");
  const firefoxLayout = firefox.executablePath().split(/[/\\]firefox-\d+[/\\]/)[1]!;
  const cachedFirefox = join(root, "firefox-1", firefoxLayout);
  for (const path of [shell, cachedFirefox]) {
    await mkdir(dirname(path), { recursive: true }); await writeFile(path, "", { mode: 0o700 });
  }
  const select = createBrowserSelector(async candidate => {
    if (candidate.channel !== "playwright-cache") throw new Error("桌面候选不可用");
  });
  assert.equal((await select()).executablePath, shell);
  await rm(shell);
  const fallback = await select();
  assert.equal(fallback.executablePath, cachedFirefox); assert.equal(fallback.engine, "firefox");
});

test("本机和缓存候选均不可用时提示对应平台的浏览器安装方式", async t => {
  setEnv(t, "NEUMA_TEST_BROWSER");
  const select = createBrowserSelector(async () => { throw new Error("不支持此协议"); });
  await assert.rejects(select(), process.platform === "linux" ? /系统.*Chrome.*Chromium/ : /npx playwright-core install chromium/);
});

test("已取消的旅程停止探活，不改变之后调用的选择", async () => {
  const controller = new AbortController();
  let calls = 0;
  const select = createBrowserSelector(async () => { if (++calls === 1) controller.abort(new Error("旅程已停止")); });
  await assert.rejects(select({ browserPath: process.execPath, signal: controller.signal }), /旅程已停止/);
  assert.equal((await select({ browserPath: process.execPath })).channel, "explicit");
  assert.equal(calls, 2);
});
