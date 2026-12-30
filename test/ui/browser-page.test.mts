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
import { startUnifiedWorkspaceFixture } from "../helpers/unified-workspace-fixture.mjs";

async function serve(t: test.TestContext, handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  t.after(() => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }));
  return `http://127.0.0.1:${listeningAddress(server).port}`;
}
const head = '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">';

test("桌面三个聊天入口共用引导和排队，刷新后可以继续观察，旧轮结束后再执行", { timeout: 70000 }, async t => {
  const browser = await testBrowser(t);
  if (!browser) return;
  for (const [domain, route] of [["main", "chat"], ["agent", "agent/researcher"], ["project", "projects/assistant"]] as const) {
    const seen: string[] = [];
    let ready!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fixture = await startUnifiedWorkspaceFixture({ port: 0, async beforeReply(message) {
      if (!message.includes("排队样本")) return;
      seen.push(message);
      if (seen.length === 1) { ready(); await gate; }
    } });
    t.after(() => { release(); return fixture.close(); });
    const report = await runBrowserPage(fixture.url + "/#" + route, { browser, timeoutMs: 19000 }, async page => {
      page.setDefaultTimeout(6000);
      const form = page.locator("#" + domain + "-chat-form"), input = page.locator("#" + domain + "-message");
      await input.fill("排队样本首轮");
      await page.locator("#" + domain + "-send").click();
      await form.locator(".queue-actions button:enabled").first().waitFor();
      await started;
      await input.fill("排队样本追加"); await input.press("Enter");
      await form.getByText("排队中 · 排队样本追加").waitFor();
      await form.getByRole("button", { name: "编辑", exact: true }).click();
      await form.getByLabel("编辑排队消息").fill("排队样本修改");
      await form.getByRole("button", { name: "保存", exact: true }).click();
      await form.getByText("排队中 · 排队样本修改").waitFor();
      await input.fill("排队样本引导"); await input.press("Control+Enter");
      await form.getByText("等待引导 · 排队样本引导").waitFor();
      if (domain === "main") {
        await page.reload();
        await form.getByText("排队中 · 排队样本修改").waitFor();
      }
      assert.equal(seen.length, 1); release();
      const log = page.locator("#" + domain + "-messages");
      await log.getByText("排队样本修改", { exact: false }).first().waitFor();
      await form.locator(".conversation-queue").waitFor({ state: "hidden" });
      assert.match(await log.innerText(), /排队样本引导/);
      assert.match(seen[1]!, /排队样本引导/); assert.match(seen[2]!, /排队样本修改/);
    });
    release(); await fixture.close();
    assert.ok(report.ok, domain + JSON.stringify(report));
  }
});

test("主对话发送过渡将文字与附件移到消息区，减少动态效果时直接就位", { timeout: 40_000 }, async t => {
  const browser = await testBrowser(t);
  if (!browser) return;
  const fixture = await startUnifiedWorkspaceFixture({ port: 0 });
  t.after(() => fixture.close());
  const report = await runBrowserPage(fixture.url + "/#chat", { browser, timeoutMs: 25_000 }, async page => {
    page.setDefaultTimeout(6000);
    const input = page.locator("#main-message"), log = page.locator("#main-messages");
    await page.getByRole("button", { name: "添加材料", exact: true }).click();
    await page.keyboard.press("Escape");
    const name = "研究生企业访谈执行手册_逐题话术回答框架与追访_20261106_v7.txt";
    await page.locator("#main-file-input").setInputFiles([
      { name, mimeType: "text/plain", buffer: Buffer.from("访谈提纲") },
      { name: "界面截图.png", mimeType: "image/png", buffer: await readFile(new URL("../../public/assets/brand/neuma-mark.png", import.meta.url)) },
    ]);
    await page.locator("#main-pending-materials img").waitFor();
    await input.fill("请整理访谈内容。\n保留原话和截图。");
    const motion = await input.evaluate((field: HTMLTextAreaElement) => {
      field.form!.requestSubmit();
      const user = document.querySelector("#main-messages .user")!;
      return [...user.querySelectorAll("a[download], .bubble")].map(element => {
        const start = element.getBoundingClientRect().bottom;
        for (const animation of element.getAnimations()) animation.finish();
        return start > element.getBoundingClientRect().bottom;
      });
    });
    assert.deepEqual(motion, [true, true, true]);
    await page.locator("#main-send:enabled").waitFor();
    assert.equal(await input.inputValue(), "");
    assert.equal(await page.locator("#main-pending-materials").isVisible(), false);
    assert.ok(await log.getByRole("link", { name: `下载 ${name}` }).isVisible());
    await log.locator("img").evaluate((image: HTMLImageElement) => image.decode());
    assert.ok(await log.evaluate(element => element.scrollWidth <= element.clientWidth));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await input.fill("再整理成表格");
    assert.equal(await input.evaluate((field: HTMLTextAreaElement) => {
      field.form!.requestSubmit();
      return [...document.querySelectorAll("#main-messages .user")].at(-1)!.getAnimations({ subtree: true }).length;
    }), 0);
    await page.locator("#main-send:enabled").waitFor();
    assert.equal(await log.locator("a[download]").count(), 2);
  });
  assert.ok(report.ok, JSON.stringify(report));
});

test("工作台删除确认默认取消，完整显示标题，仅在明确选择删除时提交一次", { timeout: 40_000 }, async t => {
  const browser = await testBrowser(t);
  if (!browser) return;
  const fixture = await startUnifiedWorkspaceFixture({ port: 0 });
  t.after(() => fixture.close());
  const title = "微积分 <em>练习</em> " + "A".repeat(140);
  const { conversation } = await fixture.main.createConversation({ title });
  const removals: string[] = [];
  const report = await runBrowserPage(fixture.url + "/#chat", { browser, timeoutMs: 25_000 }, async page => {
    page.setDefaultTimeout(4500);
    page.on("request", request => {
      if (request.method() === "POST" && request.url().endsWith("/remove")) removals.push(new URL(request.url()).pathname);
    });
    const remove = page.getByRole("button", { name: `删除对话：${title}`, exact: true });
    const dialog = page.getByRole("alertdialog", { name: "删除对话？" });
    const cancel = dialog.getByRole("button", { name: "取消" });
    const approve = dialog.getByRole("button", { name: "删除对话" });
    await remove.click();
    await dialog.waitFor();
    assert.ok((await dialog.innerText()).includes(title));
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await cancel.evaluate(el => el === document.activeElement));
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    assert.ok(await remove.evaluate(el => el === document.activeElement));
    await remove.press("Enter");
    await dialog.waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await remove.click();
    await cancel.click();
    await remove.click();
    await dialog.waitFor();
    assert.deepEqual(removals, []);
    await page.keyboard.press("Tab");
    assert.ok(await approve.evaluate(el => el === document.activeElement));
    await page.keyboard.press("Enter");
    await remove.waitFor({ state: "detached" });
    assert.deepEqual(removals, [`/api/main/conversations/${conversation.id}/remove`]);
  });
  assert.ok(report.ok, JSON.stringify(report));
  assert.equal((await fixture.main.listConversations()).conversations.length, 0);
});

test("工作助手私聊可查看流程、切换讲解、保存图和继续追问", { timeout: 55_000 }, async t => {
  const browser = await testBrowser(t);
  if (!browser) return;
  const fixture = await startUnifiedWorkspaceFixture({ port: 0 });
  t.after(() => fixture.close());
  const report = await runBrowserPage(fixture.url + "/#agent/researcher", {
    browser, viewport: { width: 1280, height: 720 }, timeoutMs: 30_000,
  }, async page => {
    page.setDefaultTimeout(6000);
    const input = page.locator("#agent-message");
    await input.fill("帮我画实验流程图");
    await page.locator("#agent-send").click();
    const figure = page.locator("#agent-messages figure");
    const control = (name: string) => figure.getByRole("button", { name, exact: true });
    await control("逐步讲解").waitFor();
    t.diagnostic("已取得真实私聊绘图回执");
    const fits = () => figure.locator("svg").evaluate(svg => svg.parentElement!.scrollHeight <= svg.parentElement!.clientHeight + 1);
    assert.ok(await fits(), "短桌面应能直接看到整张示例图");
    await control("逐步讲解").click();
    await control("下一步").click();
    await control("标准图").click();
    assert.equal(await figure.getByText("只提供问题").count(), 0);
    assert.ok(await figure.getByText("模型根据已有知识作答。").isVisible());
    await control("讲解图").click();
    await figure.getByRole("button", { name: /先查原文再答/ }).press("Enter");
    await figure.locator("summary").click();
    assert.ok(await figure.getByText("提取关键词").isVisible());
    assert.ok(await page.locator("#agent-messages").evaluate(el => el.scrollWidth <= el.clientWidth));
    await control("放大").click();
    assert.ok(await figure.getByText("提取关键词").isVisible());
    assert.ok(await fits(), "放大时应先适配可见高度");
    const graph = figure.locator("svg");
    const bounds = () => graph.evaluate(svg => {
      const { x, y, width, height } = svg.getBoundingClientRect();
      return { x, y, width, height };
    });
    const original = await bounds();
    const x = Math.round(original.x + original.width / 2), y = Math.round(original.y + original.height * .35);
    const wheel = async (delta: number) => {
      const before = await bounds();
      await page.mouse.move(x, y);
      await page.mouse.wheel(0, delta);
      await page.waitForFunction(({ width, delta }) => {
        const now = document.querySelector("dialog[open] svg")!.getBoundingClientRect().width;
        return delta < 0 ? now > width : now < width;
      }, { width: before.width, delta });
      return bounds();
    };
    const enlarged = await wheel(-120);
    const focus = (y - original.y) / original.height;
    assert.ok(Math.abs(enlarged.y + enlarged.height * focus - y) < 2, "滚轮缩放时应保持指针下的图形位置");
    await page.mouse.down();
    await page.mouse.move(x, y - 18, { steps: 4 });
    await page.mouse.up();
    assert.ok((await bounds()).y < enlarged.y - 12, "放大后可以拖动画布");
    await wheel(120);
    assert.ok(await figure.getByText("提取关键词").isVisible(), "缩放和拖动应保留当前步骤及已展开的讲解");
    await control("放大流程图").click();
    assert.ok((await bounds()).width > original.width);
    await figure.getByRole("button", { name: /直接回答/ }).click();
    assert.ok(await figure.getByText("模型根据已有知识作答。").isVisible(), "可拖动时仍能单击节点");
    await figure.getByRole("button", { name: /先查原文再答/ }).click();
    const zoomLimit = (deltaY: number) => graph.evaluate((svg: SVGSVGElement, point) => {
      for (let i = 0; i < 16; i++) svg.dispatchEvent(new WheelEvent("wheel", {
        bubbles: true, cancelable: true, deltaMode: WheelEvent.DOM_DELTA_LINE, ...point,
      }));
      return svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
    }, { clientX: x, clientY: y, deltaY });
    assert.equal(await zoomLimit(-5), 3);
    assert.ok(await control("放大流程图").isDisabled());
    assert.equal(await zoomLimit(5), .25);
    assert.ok(await control("缩小流程图").isDisabled());
    await figure.getByTitle("适应窗口").click();
    assert.ok(await fits());
    assert.ok(await figure.getByRole("dialog").isVisible());
    await page.keyboard.press("Escape");
    await figure.getByRole("dialog").waitFor({ state: "hidden" });
    assert.ok(await graph.evaluate(svg => svg.dispatchEvent(new WheelEvent("wheel", {
      bubbles: true, cancelable: true, deltaY: 120,
    }))), "关闭放大视图后不应拦截聊天区滚轮");
    t.diagnostic("图示、节点和放大交互已验证");
    for (const type of ["PNG", "SVG"]) {
      const [file] = await Promise.all([page.waitForEvent("download"), control(type).click()]);
      t.diagnostic(type + " 已开始下载");
      const path = join(fixture.root, "export." + type.toLowerCase());
      await file.saveAs(path);
      const bytes = await readFile(path);
      if (type === "PNG") assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      else { assert.match(bytes.toString(), /先查原文再答/); assert.doesNotMatch(bytes.toString(), /<script|aria-pressed/); }
    }
    await control("改图").click();
    assert.match(await input.inputValue(), /重绘流程图/);
    await input.fill("已有草稿");
    const messages = page.locator("#agent-messages");
    await messages.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await control("追问这一步").click();
    assert.equal(await input.inputValue(), "已有草稿", "追问节点不应改写用户输入");
    assert.ok(await messages.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight < 2), "增加引用条后仍应看得到底部讲解");
    assert.ok(await input.evaluate(el => document.activeElement === el));
    const pending = page.locator("#agent-chat-form").getByRole("group", { name: "待发送引用" });
    assert.match(await pending.innerText(), /已引用 1 条/);
    assert.match(await pending.innerText(), /先查原文再答/);
    const users = page.locator("#agent-messages .user");
    assert.equal(await users.count(), 1, "点击追问不能自动发送");
    const fragment = page.locator("#agent-messages .assistant .bubble").getByText("唯一的区别", { exact: true });
    const quote = page.getByRole("button", { name: "引用", exact: true });
    const selectText = async (acrossMessages = false) => {
      await fragment.scrollIntoViewIfNeeded();
      await fragment.evaluate((end, across) => {
        const start = across ? document.querySelector("#agent-messages .user .bubble")! : end;
        window.getSelection()!.setBaseAndExtent(start, 0, end, end.childNodes.length);
      }, acrossMessages);
      await quote.waitFor({ state: acrossMessages ? "hidden" : "visible" });
    };
    await selectText();
    await input.selectText();
    await quote.waitFor({ state: "hidden" });
    await selectText();
    await selectText(true);
    await selectText();
    const readingPosition = await messages.evaluate(el => el.scrollTop);
    await quote.click();
    assert.ok(Math.abs(await messages.evaluate(el => el.scrollTop) - readingPosition) < 2, "引用前文时保留阅读位置");
    assert.match(await pending.innerText(), /已引用 2 条/);
    await pending.getByRole("button", { name: "移除第 1 条引用" }).click();
    assert.match(await pending.innerText(), /唯一的区别/);
    assert.doesNotMatch(await pending.innerText(), /先查原文再答/);
    await control("追问这一步").click();
    assert.equal(await input.inputValue(), "已有草稿");
    t.diagnostic("导出、节点追问和框选引用已验证");
    await page.reload();
    await control("逐步讲解").waitFor();
    assert.equal(await figure.getByRole("button", { name: /先查原文再答/ }).count(), 1);
    assert.equal(fixture.records.filter(row => row.tool === "draw_flowchart").length, 1);
    assert.equal(await users.count(), 1);
    assert.equal(await input.inputValue(), "已有草稿");
    assert.match(await pending.innerText(), /已引用 2 条/);
    await page.locator("#agent-send").click();
    await page.locator("#agent-messages .assistant .bubble").nth(1).waitFor();
    await page.locator("#agent-send").waitFor();
    assert.equal(await input.inputValue(), "");
    assert.equal(await pending.isVisible(), false);
    const followUp = users.nth(1);
    const checkSent = async () => {
      assert.equal(await followUp.locator(".bubble").innerText(), "已有草稿");
      const sent = followUp.getByRole("group", { name: "已发送引用" });
      assert.match(await sent.innerText(), /唯一的区别/);
      assert.match(await sent.innerText(), /先查原文再答/);
    };
    await checkSent();
    await page.reload();
    await checkSent();
    const ownMessage = users.first().locator(".bubble");
    await ownMessage.scrollIntoViewIfNeeded();
    await ownMessage.evaluate(el => window.getSelection()!.selectAllChildren(el));
    await quote.click();
    assert.match(await pending.innerText(), /帮我画实验流程图/);
    assert.equal(await input.inputValue(), "");
    await pending.getByRole("button", { name: "移除第 1 条引用" }).click();
    assert.equal(await pending.isVisible(), false);
    t.diagnostic("引用草稿与已发送引用均随原对话恢复");
  });
  assert.ok(report.ok, JSON.stringify(report));
});

test("真实驱动回收握手失败的候选，后台选择按平台处理 PATH 并继续运行页面", { timeout: 30_000 }, async t => {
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
  if (process.platform !== "linux") {
    await assert.rejects(runBrowserPage("about:blank", { browserPath: path, probeTimeoutMs: 1500 }),
      process.platform === "win32" ? /指定浏览器不可用/ : /超时/);
  }
  const report = await runBrowserPage("about:blank", {}, page => page.evaluate(() => [innerWidth, innerHeight]));
  assert.ok(report.ok, report.runError); assert.deepEqual(report.result, [1440, 900]);
  assert.equal(report.browser.skippedCandidates.some(c => c.executablePath === path && c.status === "skipped" && c.reason), process.platform === "linux");
  if (process.platform !== "win32") {
    const pid = Number(await readFile(path + ".pid", "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    if (process.platform === "linux") assert.match(report.browser.skippedCandidates.find(c => c.executablePath === path)!.reason, /超时/);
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
