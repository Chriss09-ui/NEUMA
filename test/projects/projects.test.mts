import type {ProjectChild,ProjectRun,ProjectProcessSpawner} from "../../src/projects/project-port.mjs";
import type {SpawnOptions} from "node:child_process";
import { callFixture } from "../helpers/m7-test-boundaries.mjs";
import type { TestFailure } from "../helpers/m7-test-boundaries.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
class FixtureChild extends EventEmitter {declare pid:number;declare exitCode:number|null;declare signalCode:NodeJS.Signals|number|null;declare neumaClosed:boolean;declare kill:((signal?:NodeJS.Signals|number)=>boolean)|undefined;declare stdout:EventEmitter & {resume?:()=>unknown;write?:(chunk:string)=>unknown};declare stderr:{resume():unknown};declare stdin:import("node:stream").PassThrough;declare then?:undefined}
import { validateProjectPlan } from "../../src/projects/project-inspection.mjs";
import { ProjectManager, openProjectPage } from "../../src/projects/projects.mjs";

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "neuma-projects-test-"));
  const app = join(root, "app"); await mkdir(app);
  const opened: ((string))[] = [];
  const manager = new ProjectManager({ dataDir: join(root, "data"), openBrowser: async (url) => { opened.push(url); } });
  t.after(async () => { await manager.dispose(); await rm(root, { recursive: true, force: true }); });
  return { root, app, manager, opened };
}
async function waitFor(action:()=>unknown|Promise<unknown>) {
  for (let attempt = 0; attempt < 70; attempt++) { if (await action()) return; await new Promise((done) => setTimeout(done, 100)); }
  assert.fail("等待真实项目状态超时");
}

test("登记原项目、识别类型、规范化路径去重并在重启后恢复", async (t) => {
  const { root, app, manager } = await fixture(t);
  await writeFile(join(app, "package.json"), JSON.stringify({ scripts: { start: "node main.mjs" } }));
  // Path inspection is asynchronous, so either concurrent registration may arrive first.
  const registration = { path: app, description: "本地工具" };
  const [first, duplicate] = await Promise.all([manager.add(registration), manager.add(registration)]);
  assert.equal(first.id, duplicate.id); assert.equal(first.kind, "node"); assert.equal(first.allowLaunch, false);
  assert.deepEqual(first.launch!.args, ["run", "start"]);
  const alias = join(root, "alias"); await symlink(app, alias);
  assert.equal((await manager.add({ path: alias })).id, first.id);
  const restored = new ProjectManager({ dataDir: join(root, "data") });
  assert.equal((await restored.list()).length, 1);
  assert.equal((await restored.list())[0]!.description, "本地工具");
  assert.equal((await restored.list())[0]!.status, "stopped");
  await manager.remove(first.id);
  assert.ok(await readFile(join(app, "package.json"), "utf8"));
  assert.equal((await manager.list()).length, 0);
});

test("项目登记容量耗尽时保留原库，旧版超限记录仍可逐步移除", async t => {
  const { root, app, manager } = await fixture(t);
  const first = await manager.add({ path: app });
  const dataDir = join(root, "data"), file = join(dataDir, "projects.json");
  const catalog = JSON.parse(await readFile(file, "utf8"));
  const original = catalog.projects[0], other = join(root, "other");
  await mkdir(other);
  original.scripts = ["x".repeat(2_000_000 - Buffer.byteLength(JSON.stringify(catalog, null, 2)) - 96)];
  const nearLimit = JSON.stringify(catalog, null, 2);
  await writeFile(file, nearLimit);
  const reopened = new ProjectManager({ dataDir });
  await assert.rejects(reopened.add({ path: other }), /容量/);
  assert.equal(await readFile(file, "utf8"), nearLimit);
  assert.deepEqual((await reopened.list()).map(project => project.id), [first.id]);
  catalog.projects.push({ ...original, id: "legacy", path: other });
  await writeFile(file, JSON.stringify(catalog, null, 2));
  const legacy = new ProjectManager({ dataDir });
  assert.equal((await legacy.list()).length, 2);
  await legacy.remove("legacy");
  assert.deepEqual((await new ProjectManager({ dataDir }).list()).map(project => project.id), [first.id]);
});

test("静态网页需要启用启动方式，预览拒绝隐藏文件和越界符号链接", async (t) => {
  const { root, app, manager, opened } = await fixture(t);
  await writeFile(join(app, "index.html"), "<h1>可用页面</h1>");
  await writeFile(join(app, ".env"), "TEST_VALUE=fixture-only");
  await writeFile(join(root, "outside.js"), "outside-marker");
  await symlink(join(root, "outside.js"), join(app, "leak.js"));
  await mkdir(join(app, ".private")); await writeFile(join(app, ".private", "secret.js"), "private-marker");
  await symlink(join(app, ".private", "secret.js"), join(app, "alias.js"));
  const project = await manager.add({ path: app });
  await assert.rejects(manager.start(project.id), /自动识别启动方式/);
  await manager.configure(project.id, { allowLaunch: true });
  const [started, repeated] = await Promise.all([manager.start(project.id), manager.start(project.id)]);
  const running = (await manager.list())[0];
  assert.equal(started.status, "running"); assert.equal(repeated.id, started.id);
  assert.deepEqual(opened, [running!.url!]); assert.equal(running!.pageOpened!, true);
  assert.match(await (await fetch(running!.url!)).text(), /可用页面/);
  for (const path of [".env", "leak.js", "alias.js", "%2e%2e/outside.js"]) {
    assert.equal((await fetch(new URL(path, running!.url!))).status, 404);
  }
  await manager.stop(project.id);
  assert.equal((await manager.list())[0]!.status, "stopped");
});

test("高级配置保留已识别的虚拟环境解释器入口并可停用启动", { skip: process.platform === "win32" }, async t => {
  const { root, app, manager } = await fixture(t), bin = join(app, ".venv", "bin");
  await mkdir(bin, { recursive: true });
  const installed = join(root, "python3"); await writeFile(installed, ""); await chmod(installed, 0o700);
  await symlink(installed, join(bin, "python"));
  const script = join(app, "main.py"); await writeFile(script, "");
  const project = await manager.add({ path: script });
  assert.match(project.launch!.command, /\.venv\/bin\/python$/);
  const saved = await manager.configure(project.id, { ...project.launch!, allowLaunch: true });
  assert.equal(saved.launch!.command, project.launch!.command); assert.equal(saved.canLaunch, true);
  const disabled = await manager.configure(project.id, { ...saved.launch!, allowLaunch: false });
  assert.equal(disabled.canLaunch, false);
});

test("子目录静态网页按入口 URL 打开，相对资源在同一目录解析", async t => {
  const { app, manager, opened } = await fixture(t), entry = "报告 页/首页 #1.html";
  await mkdir(join(app, "报告 页")); await writeFile(join(app, entry), '<link rel="stylesheet" href="style.css">');
  await writeFile(join(app, "报告 页/style.css"), "body { color: green }");
  manager.analyzeProject = project => validateProjectPlan(project, { status: "ready", summary: "预览报告", kind: "web", entry });
  const project = await manager.add({ path: app }); await manager.start(project.id);
  const home = await fetch(opened[0]!);
  assert.equal(home.status, 200);
  assert.equal(await (await fetch(new URL("style.css", home.url))).text(), "body { color: green }");
});

test("Node 项目真实启动、验证页面并停止，子进程不继承 NEUMA 的密钥", async (t) => {
  const { app, manager, opened } = await fixture(t);
  await writeFile(join(app, "package.json"), JSON.stringify({ scripts: { start: "node server.mjs" } }));
  await writeFile(join(app, "server.mjs"), `import { createServer } from 'node:http';
const server=createServer((req,res)=>res.end(JSON.stringify({hasKey:Boolean(process.env.NEUMA_LLM_API_KEY)})));
server.listen(0,'127.0.0.1',()=>console.log('http://127.0.0.1:'+server.address().port+'/'));`);
  const previousKey = process.env.NEUMA_LLM_API_KEY;
  process.env.NEUMA_LLM_API_KEY = "fixture-only";
  try {
    const project = await manager.add({ path: app });
    await manager.configure(project.id, { ...project.launch!, allowLaunch: true });
    await manager.start(project.id);
    await waitFor(async () => (await manager.list())[0]!.pageOpened);
    const running = (await manager.list())[0];
    assert.deepEqual(opened, [running!.url!]);
    await manager.list(); await manager.list();
    assert.equal(opened.length, 1);
    await manager.start(project.id);
    assert.deepEqual(opened, [running!.url!, running!.url!]);
    assert.equal((await (await fetch(running!.url!)).json()).hasKey, false);
    await manager.stop(project.id);
    await waitFor(async () => { try { await fetch(running!.url!); return false; } catch { return true; } });
    assert.equal((await manager.list())[0]!.url, null);
  } finally {
    if (previousKey === undefined) Reflect.deleteProperty(process.env, "NEUMA_LLM_API_KEY"); else process.env.NEUMA_LLM_API_KEY = previousKey;
  }
});

async function exitedLauncher(t: test.TestContext, { keepGroup = false } = {}) {
  const { app, manager } = await fixture(t);
  await writeFile(join(app, "package.json"), JSON.stringify({ scripts: { start: "node launcher.mjs" } }));
  await writeFile(join(app, "launcher.mjs"), "// fixture launcher\n");
  const child = new FixtureChild(); child.pid = 123456789; child.exitCode = null;
  child.stdout = new EventEmitter(); child.stderr = { resume() {} };
  let alive = true, spawned = 0;
  const signals:(NodeJS.Signals|number)[] = [];
  manager.spawnImpl = () => {
    spawned++;
    queueMicrotask(() => { child.exitCode = 0; child.emit("close", 0); });
    return child;
  };
  t.mock.method(process,"kill",(pid:number,signal?:NodeJS.Signals|number) => {
    assert.equal(pid, -child.pid);
    if (!alive) throw Object.assign(new Error("fixture process group closed"), { code: "ESRCH" });
    if (signal !== 0) { signals.push(signal!); if (!keepGroup) alive = false; }
    return true;
  });
  t.after(() => { alive = false; });
  const project = await manager.add({ path: app });
  await manager.configure(project.id, { command: "node", args: ["launcher.mjs"], allowLaunch: true });
  const started = await manager.start(project.id);
  assert.equal(child.neumaClosed, true); assert.equal(child.exitCode, 0);
  assert.equal(started.status, "completed", "应通过正常关闭事件更新状态，不伪造运行状态");
  return { manager, project, signals, spawned: () => spawned, closeGroup() { alive = false; }, alive: () => alive };
}

test("父进程已经退出但后代仍在时，项目停止和删除仍清理残留进程组", { skip: process.platform === "win32" }, async (t) => {
  for (const action of ["stop", "remove"]) {
    await t.test(action, async (t) => {
      const { manager, project, signals, alive } = await exitedLauncher(t);
      assert.equal(manager.view(await manager.get(project.id)).canStop, true);
      if (action === "stop") {
        const stopped = await manager.stop(project.id);
        assert.equal(stopped.status, "stopped"); assert.equal(stopped.canStop, false);
        await manager.remove(project.id);
      } else assert.equal((await manager.remove(project.id)).removed, true);
      assert.deepEqual(signals, ["SIGTERM"]); assert.equal(alive(), false);
      assert.equal(manager.runs.size, 0); assert.equal((await manager.list()).length, 0);
    });
  }
});

test("父进程退出后的并发停止和删除共享清理，等待后代退出期间禁止重新启动", { skip: process.platform === "win32" }, async (t) => {
  const { manager, project, signals, spawned, closeGroup } = await exitedLauncher(t, { keepGroup: true });
  const stopping = manager.stop(project.id);
  await waitFor(() => signals.includes("SIGTERM"));
  await assert.rejects(manager.start(project.id), /停止|启动方式尚未就绪/);
  let removed = false;
  const removing = manager.remove(project.id).then((result) => { removed = true; return result; });
  await new Promise(setImmediate);
  assert.equal(removed, false); assert.equal(manager.runs.has(project.id), true);
  assert.equal((await manager.list()).length, 1);
  closeGroup();
  const [, result] = await Promise.all([stopping, removing]);
  assert.equal(result.removed, true); assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(spawned(), 1); assert.equal(manager.runs.size, 0);
});

test("系统浏览器打开已验证本机地址，不用 Shell、不继承模型密钥，失败返回安全提示", async () => {
  let invocation;
  await openProjectPage("http://127.0.0.1:8765/", { platform: "darwin", run: (command, args, options, done) => {
    invocation = { command, args, options }; done!(null);
  } });
  assert.equal(invocation!.command!, "/usr/bin/open");
  assert.deepEqual(invocation!.args!, ["http://127.0.0.1:8765/"]);
  assert.equal(invocation!.options!.shell, undefined);
  assert.equal("NEUMA_LLM_API_KEY" in invocation!.options!.env, false);
  assert.throws(() => openProjectPage("https://example.com"), /本机/);
  await assert.rejects(callFixture(openProjectPage, undefined, ["http://localhost:8765", { platform: "darwin", run: (_command:string,_args:readonly string[],_options:unknown,done:(error:Error)=>unknown) => done!(new Error("private failure")) }]),
    (error: TestFailure) => error.message.includes("未能打开") && !error.message.includes("private"));
});

test("弹窗失败不停止项目；再次打开重试浏览器操作，停止后不迟到弹窗", async (t) => {
  const { app, manager } = await fixture(t);
  await writeFile(join(app, "index.html"), "fixture");
  const project = await manager.add({ path: app }); await manager.configure(project.id, { allowLaunch: true });
  let calls = 0;
  manager.openBrowser = () => { calls++; if (calls === 1) throw new Error("unavailable"); };
  const failed = await manager.start(project.id);
  assert.equal(failed.status, "running"); assert.match(failed.openError!, /窗口未能打开/);
  assert.equal(failed.openingPage, false);
  const retried = await manager.start(project.id);
  assert.equal(calls, 2); assert.equal(retried.openError, null); assert.equal(retried.pageOpened, true);
  await manager.stop(project.id);
  await manager.verifyUrl(manager.runs.get(project.id)!, () => retried.url);
  assert.equal(calls, 2);
});

test("其他项目可以登记，启动配置拒绝远端地址和目录外可执行程序", async (t) => {
  const { app, manager } = await fixture(t);
  const project = await manager.add({ path: app });
  assert.equal(project.kind, "other");
  await assert.rejects(manager.configure(project.id, { command: "node", args: [], url: "https://example.com", allowLaunch: true }), /本机/);
  await assert.rejects(manager.configure(project.id, { command: process.execPath, args: [], allowLaunch: true }), /项目目录/);
  await assert.rejects(manager.add({ path: "relative/path" }), /完整路径/);
});

test("损坏的项目记录报错并保留原文件，不覆盖为一个空列表", async (t) => {
  const { root, manager } = await fixture(t);
  await mkdir(join(root, "data")); await writeFile(join(root, "data", "projects.json"), "broken-json");
  await assert.rejects(manager.list(), /无法读取/);
  assert.equal(await readFile(join(root, "data", "projects.json"), "utf8"), "broken-json");
});
