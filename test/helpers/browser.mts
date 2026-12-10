import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { TestContext } from "node:test";
import type { Page } from "playwright-core";
import { selectBrowser, type BrowserSelection } from "../../src/verification/browser-discovery.mjs";
import { runBrowserPage } from "../../src/verification/browser-page.mjs";

export async function testBrowser(t: Pick<TestContext, "skip">, env = process.env) {
  if (!env.NEUMA_TEST_BROWSER && env.NEUMA_REQUIRE_BROWSER_TESTS !== "1") {
    t.skip("外部浏览器测试默认关闭；可用 NEUMA_REQUIRE_BROWSER_TESTS=1 手动启用");
    return null;
  }
  return selectBrowser(env.NEUMA_TEST_BROWSER ? { browserPath: env.NEUMA_TEST_BROWSER } : {});
}

interface FixtureOptions {
  windowSize?: { width: number; height: number };
  reducedMotion?: "reduce" | "no-preference";
}

export async function browserResult(t: TestContext, browser: BrowserSelection, script: string, options: FixtureOptions = {}) {
  const url = "http://127.0.0.1/layout-fixture";
  const html = `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><pre id="test-result"></pre><script>
    const write = value => document.querySelector("#test-result").textContent = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))));
    try { write({ ok: true, result: (() => { ${script} })() }); }
    catch (error) { write({ ok: false, error: String(error.stack || error) }); }
  </script>`;
  return fixtureResult(t, browser, url, options, async page => {
    await page.route("http://127.0.0.1/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().url() === url) return route.fulfill({ contentType: "text/html", body: html });
      if (/^\/assets\/(?:brand|avatars)\/[\w-]+\.png$/.test(path)) {
        const body = await readFile(new URL("../../public" + path, import.meta.url)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (body) return route.fulfill({ contentType: "image/png", body });
      }
      await route.fulfill({ status: 404, body: "Fixture resource not found" });
    });
  });
}

export function browserPageResult(t: TestContext, browser: BrowserSelection, url: string, options: FixtureOptions = {}) {
  return fixtureResult(t, browser, url, options);
}

async function fixtureResult(t: TestContext, browser: BrowserSelection, url: string, options: FixtureOptions, prepare?: (page: Page) => Promise<void>) {
  const report = await runBrowserPage(url, {
    browser, viewport: options.windowSize ?? { width: 1440, height: 900 }, reducedMotion: options.reducedMotion ?? "no-preference", failFast: true,
    beforeNavigate: async page => {
      await page.route(/^https?:\/\//, route => {
        const host = new URL(route.request().url()).hostname;
        return ["localhost", "127.0.0.1", "[::1]"].includes(host) ? route.continue() : route.abort("blockedbyclient");
      });
      await prepare?.(page);
    },
  }, async page => {
    const result = page.locator("#test-result");
    await result.waitForFunction(element => Boolean(element.textContent));
    return JSON.parse(Buffer.from((await result.textContent())!, "base64").toString("utf8"));
  });
  const { result, ...evidence } = report;
  t.diagnostic(JSON.stringify(evidence));
  assert.ok(report.ok, JSON.stringify(evidence));
  assert.equal(result?.ok, true, result?.error);
  return result.result;
}
