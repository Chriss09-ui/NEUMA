import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { sendJson } from "../../src/runtime/http-json.mjs";
import { legacyDataDirectory } from "./legacy-store.mjs";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { ApplicationResources } from "../../src/applications/application-resources.mjs";
import { validateApplicationManifest } from "../../src/applications/application-contract.mjs";
import { validateCodePath } from "../../src/development/development-workspace.mjs";
import { browserHostHtml, browserHostModule } from "../../src/verification/activation-browser-host.mjs";
import { candidateChecks, inspectCandidatePage } from "../../src/verification/browser-page-checks.mjs";
import { selectBrowser } from "../../src/verification/browser-discovery.mjs";
import { runBrowserPage } from "../../src/verification/browser-page.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import { getJson, QueryError } from "./workspace.mjs";
import type { JourneyReport } from "./report.mjs";
import type { JourneyOptions } from "./scenario.mjs";

export async function observePage(options: Extract<JourneyOptions, { mode: "observe" }>, app: Record<string, unknown>, dir: string, report: JourneyReport, signal: AbortSignal, instanceId: unknown) {
  report.begin("browser"); const browser = await selectBrowser({ signal }); report.browser = browser;
  report.begin("page", "只读打开已上线页面");
  const version = app.deliveryVersion, manifest = validateApplicationManifest(app.manifest);
  if (typeof version !== "string" || !manifest.page) throw new Error("活动版本的页面清单不完整。");
  const source = "/api/agents/" + options.agent, session = "/" + randomUUID();
  const root = await realpath(await mkdtemp(join(tmpdir(), "neuma-observed-page-")));
  const resources = new ApplicationResources();
  let origin: string, instance: Awaited<ReturnType<ApplicationResources["open"]>>;
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "GET") return sendJson(res, 405, { error: "观察窗口只读" });
      if (!origin || req.headers.host !== new URL(origin).host) return sendJson(res, 403, {});
      const address = new URL(req.url ?? "/", origin), path = address.pathname;
      if (address.origin !== origin) return sendJson(res, 403, {});
      if (path === session) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-src " + instance.origin + "; frame-ancestors 'none'" });
        res.end(browserHostHtml); return;
      }
      if (path === session + "/instance") return sendJson(res, 200, { agentId: options.agent, instance });
      const module = await browserHostModule(path);
      if (module) { res.writeHead(200, { "content-type": "text/javascript" }); res.end(module); return; }
      if (req.headers["x-neuma-verification"] !== session.slice(1)) return sendJson(res, 403, {});
      if (path === source + "/application/state" && address.searchParams.get("deliveryVersion") === version
        || path === source + "/tasks" || path === source + "/attachments")
        return sendJson(res, 200, await getJson(options.url, path + address.search, signal));
      sendJson(res, 404, {});
    } catch { sendJson(res, 502, { error: "读取活动版本失败" }); }
  });
  try {
    let codeDir = root;
    for (const item of manifest.page.resources) {
      const path = validateCodePath(item.path);
      const params = new URLSearchParams({ deliveryVersion: version, path });
      let file;
      try { file = objectFields(await getJson(options.url, source + "/application/page-resource?" + params, signal)); }
      catch (error) {
        if (!(error instanceof QueryError) || error.status !== 404) throw error;
        const hash = version.split(":")[1], data = await legacyDataDirectory(instanceId);
        if (!hash || !/^[a-f0-9]{64}$/.test(hash)) throw new Error("活动页面快照标识无效。");
        codeDir = join(data, "agents", options.agent, "development/snapshots", hash);
        report.observed.pageResourceSource = "本机已激活快照（逐项校验正式接口公布的 SHA-256）";
        break;
      }
      if (file.path !== path || file.sha256 !== item.sha256 || file.deliveryVersion !== version || typeof file.data !== "string")
        throw new Error("读取的页面资源与活动清单不一致。");
      const dest = join(root, path);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, Buffer.from(file.data, "base64"), { flag: "wx" });
    }
    await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
    origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    instance = await resources.open({ agentId: options.agent, deliveryVersion: version, manifest, codeDir, parentOrigin: origin, signal });
    const host = { url: origin + session, frameUrl: instance.url, instanceId: instance.instanceId };
    report.checks = candidateChecks([]);
    const result = await runBrowserPage(host.url, { browser, timeoutMs: 20_000, signal, screenshotPath: join(dir, "observed.png"),
      beforeNavigate: async page => {
        await page.context().route("**/*", route => {
          const request = route.request(), target = new URL(request.url()).origin;
          return request.method() === "GET" && (target === origin || target === instance.origin) ? route.continue() : route.abort("blockedbyclient");
        });
      } }, page => inspectCandidatePage(page, host, manifest.stateVersion, [], report.checks));
    report.collect(result);
    if (objectFields(await getJson(options.url, source + "/application", signal)).deliveryVersion !== version) throw new Error("观察期间活动版本已切换。");
    report.observed.pageCheck = "活动版本资源、只读页面桥和可见性检查通过";
  } finally {
    try {
      if (server.listening) await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
    } finally { try { await resources.closeAll(); } finally { await rm(root, { recursive: true, force: true }); } }
  }
}
