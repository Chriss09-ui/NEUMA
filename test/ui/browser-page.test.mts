import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { runBrowserPage } from "../../src/verification/browser-page.mjs";
import { assertRenderedVisibility, isRenderedVisible } from "../../src/verification/browser-visibility.mjs";
import { testBrowser, browserPageResult } from "../helpers/browser.mjs";
import { listeningAddress } from "../helpers/m7-test-boundaries.mjs";

async function serve(t: test.TestContext, handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  t.after(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));
  return `http://127.0.0.1:${listeningAddress(server).port}`;
}
const head = '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">';

test("真实驱动回收 PATH 中握手失败的候选并继续运行页面", { timeout: 30_000 }, async t => {
  if (process.env.NEUMA_REQUIRE_BROWSER_TESTS !== "1" || process.env.NEUMA_TEST_BROWSER) {
    t.skip("只验证显式开启的自动探测"); return;
  }
  const root = await mkdtemp(join(tmpdir(), "neuma-incompatible-browser-"));
  const path = join(root, process.platform === "win32" ? "google-chrome.exe" : "google-chrome");
  t.after(() => rm(root, { recursive: true, force: true }));
  if (process.platform === "win32") await copyFile(process.execPath, path);
  else await writeFile(path, '#!/bin/sh\necho $$ > "$0.pid"\nexec /bin/sleep 60\n', { mode: 0o700 });
  const original = process.env.PATH;
  process.env.PATH = [root, original].filter(Boolean).join(delimiter);
  t.after(() => { if (original === undefined) delete process.env.PATH; else process.env.PATH = original; });
  const report = await runBrowserPage("about:blank", {}, page => page.evaluate(() => [innerWidth, innerHeight]));
  assert.ok(report.ok, report.runError); assert.deepEqual(report.result, [1440, 900]);
  assert.ok(report.browser.skippedCandidates.some(c => c.executablePath === path && c.status === "skipped" && c.reason));
  if (process.platform !== "win32") {
    const pid = Number(await readFile(path + ".pid", "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.match(report.browser.skippedCandidates.find(c => c.executablePath === path)!.reason, /超时/);
  }
  t.diagnostic(JSON.stringify(report.browser));
});

test("宿主与跨源沙箱 iframe 的异常、控制台、断网及 HTTP 状态均有证据，夹具遇错即失败", async t => {
  const browser = await testBrowser(t); if (!browser) return;
  const fixture = (name: string, embed = ""): RequestListener => (req, res) => {
    if (req.url === "/delayed") {
      setTimeout(() => res.writeHead(503).end(), 100);
      return;
    }
    if (req.url === "/reset") { res.destroy(); return; }
    if (req.url === "/missing") { res.writeHead(name === "host" ? 404 : 500).end(); return; }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`${head}
      <img width="16" height="16" src="/missing"><img width="16" height="16" src="/reset">
      ${embed || '<button onclick="this.textContent=&quot;clicked&quot;">click</button>'}
      <script>console.error("${name} console"); console.warn("${name} warning"); throw Error("${name} exception");</script>`);
  };
  const child = await serve(t, fixture("child"));
  const host = await serve(t, fixture("host", `<iframe sandbox="allow-scripts" src="${child}/"></iframe>`));
  const report = await runBrowserPage(host + "/", { browser }, async page => {
    const button = page.frameLocator("iframe").getByRole("button"); await button.press("Enter");
    const text = await page.frameLocator("iframe").getByRole("button", { name: "clicked" }).textContent();
    await Promise.all([page.waitForRequest(host + "/delayed"), page.evaluate(() => { void fetch("/delayed"); })]);
    return text;
  });
  assert.equal(report.result, "clicked", JSON.stringify(report));
  assert.equal(report.ok, false); assert.equal(report.runError, undefined);
  for (const [name, origin, status] of [["host", host, 404], ["child", child, 500]] as const) {
    assert.ok(report.pageErrors.some(e => e.message === name + " exception" && e.sourceUrl === origin + "/"), JSON.stringify(report.pageErrors));
    assert.ok(report.consoleErrors.some(e => e.message === name + " console" && e.sourceUrl === origin + "/"), JSON.stringify(report.consoleErrors));
    assert.ok(report.consoleWarnings.some(e => e.message === name + " warning"));
    assert.ok(report.requestFailures.some(e => e.frameUrl === origin + "/" && e.url === origin + "/reset" && e.reason));
    assert.ok(report.httpErrors.some(e => e.frameUrl === origin + "/" && e.url === origin + "/missing" && e.resourceType === "image" && e.status === status));
  }
  assert.ok(report.httpErrors.some(e => e.url === host + "/delayed" && e.status === 503 && e.resourceType === "fetch"));
  assert.deepEqual(report.screenshots, []);
  // 页面不写 test-result。夹具应直接报出页面故障，不能等到读取结果超时。
  await assert.rejects(browserPageResult(t, browser, host + "/"), (e: Error) =>
    /missing|reset|host console|host exception/.test(e.message) && !e.message.includes("操作超时"));
});

test("SVG 的 hidden 属性赋值与真实绘制可区分，含透明祖先、空图和隐藏的跨源宿主", async t => {
  const browser = await testBrowser(t); if (!browser) return;
  const child = await serve(t, (_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(`${head}
    <style>[hidden]{display:none} svg{width:80px;height:40px}</style>
    <svg id="shown"><circle cx="20" cy="20" r="10"/></svg><svg id="hidden" hidden><rect width="20" height="20"/></svg>
    <svg id="empty"><rect x="200" width="20" height="20"/><defs><circle r="10"/></defs><g opacity="0"><rect width="20" height="20"/></g></svg>
    <button onclick="shown.hidden=true; document.querySelector('#hidden').hidden=false">Toggle</button>
    <script>console.warn('visibility fixture');</script>`));
  const host = await serve(t, (_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(`${head}<iframe sandbox="allow-scripts" src="${child}/"></iframe>`));
  const root = await mkdtemp(join(tmpdir(), "neuma-browser-screenshot-")), path = join(root, "visibility.png");
  t.after(() => rm(root, { recursive: true, force: true }));
  const report = await runBrowserPage(host + "/", { browser, screenshotPath: path }, async page => {
    const frame = page.frameLocator("iframe"), shown = frame.locator("#shown"), hidden = frame.locator("#hidden");
    await frame.getByRole("button").press("Enter");
    assert.equal(await shown.evaluate(e => Reflect.get(e, "hidden")), true);
    assert.equal(await hidden.evaluate(e => Reflect.get(e, "hidden")), false);
    await assert.rejects(assertRenderedVisibility(shown, false), /实际仍可见/);
    await assert.rejects(assertRenderedVisibility(hidden), /实际不可见/);
    const circle = shown.locator("circle");
    await assertRenderedVisibility(circle);
    await assertRenderedVisibility(frame.locator("#empty"), false);
    const bounds = await circle.evaluate(e => (e as SVGGraphicsElement).getBBox().width);
    await hidden.evaluate(e => e.removeAttribute("hidden")); await assertRenderedVisibility(hidden);
    await page.locator("iframe").evaluate(e => { e.style.opacity = "0"; });
    assert.equal(await isRenderedVisible(circle), false);
    return bounds;
  });
  assert.ok(report.ok, JSON.stringify(report)); assert.equal(report.result, 20);
  assert.ok(report.consoleWarnings.some(w => w.message === "visibility fixture"));
  assert.deepEqual(report.screenshots, [path]);
  assert.equal((await readFile(path)).subarray(1, 4).toString(), "PNG");
  t.diagnostic("SVG 实测：hidden=true 仍显示 20px 圆形，hidden=false 仍被 [hidden] 隐藏；移除属性后可见。");
});
