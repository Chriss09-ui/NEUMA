import type { ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import type { AddressInfo } from "node:net";
import { objectFields } from "../src/runtime/type-boundary.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkPreviewRelease } from "./check-preview-release.mjs";
import { runSmokeChecks } from "./package-artifact.mjs";
import { windowsFixtureDirectory } from "./windows-fixture.mjs";
import { execute } from "./build.mjs";

const windows = process.platform === "win32";
const linux = process.platform === "linux";
if (!process.argv[2]) throw new Error("请提供 npm pack 实际生成的 tgz 路径");
const archive = resolve(process.argv[2]);
const cleanInstall = process.argv[3] === "--install";
if ((await lstat(archive)).size > 128 * 1024 * 1024) throw new Error("安装包超过 128 MiB 测试预算。");
// npm compares file: paths literally. Use the same root for install and ls even when /var aliases /private/var.
const temporary = await realpath(await mkdtemp(join(tmpdir(), "neuma-packed-test-")));
let root = join(temporary, "package");
let dataDir = join(temporary, "用户 数据");
let child: ChildProcessByStdio<null, Readable, Readable> | null = null;

function packagedModule(name: "runtime/execution-runtime"): Promise<typeof import("../src/runtime/execution-runtime.mjs")>;
function packagedModule(name: "runtime/skill-parser"): Promise<typeof import("../src/runtime/skill-parser.mjs")>;
function packagedModule(name: "installation/instance-lock"): Promise<typeof import("../src/installation/instance-lock.mjs")>;
function packagedModule(name: "verification/browser-page"): Promise<typeof import("../src/verification/browser-page.mjs")>;
function packagedModule(name: "applications/page-bundle"): Promise<typeof import("../src/applications/page-bundle.mjs")>;
function packagedModule(name: "services/page-catalog"): Promise<typeof import("../src/services/page-catalog.mjs")>;
function packagedModule(name: string): Promise<unknown> {
  return import(pathToFileURL(join(root, "src", name + ".mjs")).href);
}

async function verifyInstalledCompiler(): Promise<void> {
  const {shippedCatalog}=await packagedModule("services/page-catalog");
  const {bundlePage}=await packagedModule("applications/page-bundle");
  const catalog=await shippedCatalog();
  assert.ok(catalog.candidates.length && Object.keys(catalog.pins).length);
  // Exercise the actual native binary from the read-only package without downloading business libraries.
  const files=new Map([["index.html",Buffer.from("<!doctype html><body></body>")],
    ["view.js",Buffer.from("import './style.css'; document.body.textContent='compiled';")],
    ["style.css",Buffer.from("body{color:#234}") ]]);
  const page={entrypoint:"index.html",resources:[...files.keys()].map(path=>({path,sha256:""})),
    build:{module:"view.js",packages:[],lockRef:"0".repeat(64)}};
  const {outputs}=await bundlePage(page,files,new Map());
  assert.match(outputs.get("app.js")!.toString(),/compiled/);
  assert.match(outputs.get("index.html")!.toString(),/app\.css/);
  assert.ok(outputs.get("app.css")!.length);
}
async function verifyInstalledRuntime(prefix: string): Promise<void> {
  const locked = objectFields(JSON.parse(await readFile(join(root, "npm-shrinkwrap.json"), "utf8")));
  const tree = await execute("npm", ["ls", "--prefix", prefix, "--all", "--omit=dev", "--json", "--offline"], { cwd: prefix, capture: true });
  for (const source of [Object.keys(objectFields(locked.packages)).join("\n"), tree])
    assert.doesNotMatch(source, /@(?:earendil-works|mariozechner)\/pi-/, "安装包依赖中仍包含 Pi");

  const { parseRuntimeSkill } = await packagedModule("runtime/skill-parser");
  const file = join(temporary, "packed", "SKILL.md");
  const parsed = parseRuntimeSkill(Buffer.from("---\nname: packed\ndescription: 读取材料\n---\n"), file);
  assert.equal(parsed.skill?.filePath, file);
  assert.equal(parsed.skill?.name, "packed");
  assert.equal(parsed.skill?.description, "读取材料");

  const { createExecutionSession } = await packagedModule("runtime/execution-runtime");
  const requests: unknown[] = [];
  let calls = 0, executions = 0;
  const session = await createExecutionSession({ cwd: temporary, dataDir, systemPrompt: "使用提供的本机测试工具。",
    onModelCall: () => { if (++calls > 2) throw new Error("安装包模拟模型超出两次请求"); },
    config: { model: "fixture-package-model", modelAuthType: "none", chatUrl: "http://127.0.0.1:65535/v1/chat/completions",
      async modelFetch(input, init) {
        requests.push(await new Request(input, init).json());
        const tool = requests.length === 1;
        const delta = tool ? { tool_calls: [{ index: 0, id: "packed-1", type: "function",
          function: { name: "read_fixture", arguments: '{"index":1}' } }] } : { content: "测试完成" };
        const chunk = { id: "packed-response", object: "chat.completion.chunk", created: 1, model: "fixture-package-model",
          choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: tool ? "tool_calls" : "stop" }] };
        return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      } },
    customTools: [{ name: "read_fixture", label: "读取样例", description: "按序号读取样例",
      parameters: { type: "object", required: ["index"], properties: { index: { type: "integer" } }, additionalProperties: false },
      async execute(_id, input) {
        executions++;
        assert.deepEqual(input, { index: 1 });
        return { content: [{ type: "text", text: "packed-tool-receipt" }], details: {} };
      } }],
  });
  try {
    await session.prompt("读取样例 1");
    assert.equal(calls, 2);
    assert.equal(requests.length, 2);
    assert.equal(executions, 1);
    assert.match(JSON.stringify(objectFields(requests[0]).tools), /read_fixture/);
    const messages = objectFields(requests[1]).messages;
    assert.ok(Array.isArray(messages) && messages.some(message => {
      const fields = objectFields(message);
      return fields.role === "tool" && fields.tool_call_id === "packed-1" && JSON.stringify(fields.content)?.includes("packed-tool-receipt");
    }));
    assert.equal(session.getLastAssistantText?.(), "测试完成");
  } finally { await session.dispose(); }
}

async function permissions(path: string, readonly: boolean): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink()) throw new Error("安装包包含非预期链接。");
  if (info.isDirectory()) {
    if (!windows && !readonly) await chmod(path, 0o700);
    for (const entry of await readdir(path)) await permissions(join(path, entry), readonly);
    if (!windows && readonly) await chmod(path, 0o555);
  } else await chmod(path, readonly ? 0o444 | (info.mode & 0o111) : 0o600 | (info.mode & 0o111));
}

async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  const timeout = setTimeout(() => child?.kill("SIGKILL"), 5000);
  try {
    // On Windows child.kill cannot send a console Ctrl+C. Exercise recovery after termination instead.
    assert.ok(child.kill(windows ? "SIGKILL" : "SIGINT"));
    const [code, signal] = await exited;
    if (windows) assert.equal(signal, "SIGKILL");
    else assert.equal(code, 0);
  } finally { clearTimeout(timeout); child = null; }
}

async function start(port?: number): Promise<string> {
  let text = "", errors = "";
  const currentChild = child = spawn(process.execPath, [join(root, "bin", "neuma.cjs"), "--no-open", "--data-dir", dataDir,
    ...(port === undefined ? [] : ["--port", String(port)])], {
    cwd: temporary, env: { PATH: process.env.PATH, NODE_OPTIONS: "--max-old-space-size=128",
      ...(windows ? { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir(), USERPROFILE: temporary } : {}) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  currentChild.stdout.on("data", (chunk) => { text += chunk; });
  currentChild.stderr.on("data", (chunk) => { errors += chunk; });
  return new Promise((done, reject) => {
    const timeout = setTimeout(() => reject(new Error(`安装包启动未就绪：${errors.slice(0, 1000)}`)), 8000);
    const received = () => {
      const match = text.match(/http:\/\/127\.0\.0\.1:\d+\//);
      if (match && text.includes("Ctrl+C")) { clearTimeout(timeout); currentChild.stdout.removeListener("data", received); done(match[0]); }
    };
    currentChild.stdout.on("data", received);
    currentChild.once("exit", (code) => { clearTimeout(timeout); if (!text.includes("Ctrl+C")) reject(new Error(`安装包提前退出${code}：${errors.slice(0, 1000)}`)); });
    currentChild.once("error", reject);
  });
}

await runSmokeChecks(async () => {
  const extraction = spawn("tar", ["-xzf", archive, "-C", temporary], { stdio: "ignore" });
  assert.equal((await once(extraction, "exit"))[0], 0);
  const checked = await checkPreviewRelease(root, { artifact: true, bundledBrowser: !linux });
  assert.equal(checked.ok, true, checked.failures.join("\n"));
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (cleanInstall) {
    // Keep npm's file: dependency relative to its own prefix, including on machines with a localized checkout path.
    const prefix = join(temporary, "installed");
    await mkdir(prefix);
    await copyFile(archive, join(prefix, "neuma.tgz"));
    await execute("npm", ["install", "--prefix", prefix,
      "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--fetch-retries=2", "--fetch-timeout=30000", "./neuma.tgz"], { cwd: prefix, capture: true });
    root = join(prefix, "node_modules", manifest.name);
    const installed = await checkPreviewRelease(root, { artifact: true, bundledBrowser: !linux });
    assert.equal(installed.ok, true, installed.failures.join("\n"));
  } else {
    // Resolve dependencies outside the readonly package; this is explicitly not a clean install.
    await symlink(process.argv[4] ? join(resolve(process.argv[4]), "node_modules") : fileURLToPath(new URL("../node_modules", import.meta.url)),
      join(temporary, "node_modules"), windows ? "junction" : "dir");
  }
  if (windows) {
    const { acquireDataLock } = await packagedModule("installation/instance-lock");
    dataDir = await windowsFixtureDirectory(dataDir, acquireDataLock);
  }
  if (windows || linux) {
    await execute(process.execPath, [join(root, "bin/neuma.cjs"), "doctor", "--data-dir", dataDir],
      { cwd: temporary, capture: true });
  }
  await permissions(root, true);
  await verifyInstalledCompiler();
  if (cleanInstall) await verifyInstalledRuntime(join(temporary, "installed"));
  const reservation = createServer(); reservation.listen(0, "127.0.0.1"); await once(reservation, "listening");
  const port = (reservation.address() as AddressInfo).port; await new Promise((done) => reservation.close(done));
  const url = await start(port);
  const request = (path: string, options: RequestInit = {}) => fetch(new URL(path!, url), { signal: AbortSignal.timeout(5000), ...options });
  const health = objectFields(await (await request("api/health")).json());
  assert.equal(health.ok, true); assert.equal(health.llmConfigured, false);
  delete process.env.NEUMA_TEST_BROWSER;
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(temporary, "empty-browser-cache");
  const { runBrowserPage } = await packagedModule("verification/browser-page");
  const browserPage = await runBrowserPage(url, { timeoutMs: 15_000 }, async page => {
    await page.locator("#agents-list").waitFor({ state: "attached" });
  });
  if (linux) {
    assert.ok(["path", "desktop"].includes(browserPage.browser.channel), "Linux 试装需要可用的系统浏览器");
  } else {
    assert.equal(browserPage.browser.channel, "bundled");
    assert.equal(await realpath(browserPage.browser.executablePath), await realpath(join(root, "browser", windows ? "chrome-headless-shell.exe" : "chrome-headless-shell")));
  }
  assert.ok(browserPage.ok, JSON.stringify(browserPage));
  const html = await (await request("")).text();
  assert.match(html, /agents-list/);
  const pending = [...html.matchAll(/<script[^>]+src="(\/[^"?#]+)"/g)].map((match) => match[1]!);
  const loaded = new Set();
  while (pending.length) {
    const path = pending.pop()!;
    if (loaded.has(path)) continue;
    loaded.add(path);
    const response = await request(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type") ?? "", /javascript/, path);
    const source = await response.text();
    for (const [, dependency] of source.matchAll(/(?:from\s*|import\s*)["'](\.\.?\/[^"']+)["']/g))
      pending.push(new URL(dependency!, new URL(path!, url)).pathname);
  }
  for (const path of ["vendor/marked.mjs", "vendor/katex/katex.mjs", "vendor/katex/katex.min.css"])
    assert.equal((await request(path)).status, 200, path);
  assert.equal((await request("api/settings", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fixture-package-model" }) })).status, 200);
  await stop();
  assert.equal(await start(), url);
  assert.equal(objectFields(await (await request("api/settings")).json()).model, "fixture-package-model");
  await stop();
  process.stdout.write(`实际 tgz 从独立目录启动，${linux ? "系统" : "随包"}浏览器加载工作台，${loaded.size} 个前端模块、vendor、设置和重启均通过。\n`
    + (windows ? "Windows doctor、只读程序文件与强制结束后重启通过。控制台 Ctrl+C 需另行实测。\n" : "只读程序目录和 Ctrl+C 退出通过。\n")
    + (cleanInstall ? "独立安装的生产依赖无 Pi，模拟模型工具往返与 Skill 解析均通过。\n" : "本次解包测试复用了仓库 node_modules。\n"));
}, stop, async () => {
  await permissions(root, false).catch(() => {});
  // Windows may still hold the terminated process's working directory briefly.
  await rm(temporary, { recursive: true, force: true, maxRetries: windows ? 5 : 0, retryDelay: 100 });
});
