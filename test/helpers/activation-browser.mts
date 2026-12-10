import type { BrowserVerifier } from "../../src/verification/activation-browser-verification.mjs";

// Only non-browser activation callers inject this observation. Real browser tests use the production default.
export const passingBrowserVerifier: BrowserVerifier = async () => ({
  ok: true, browser: { browserName: "测试替身", executablePath: "fixture", engine: "chromium", channel: "explicit", probeMs: 0, skippedCandidates: [] },
  elapsedMs: 1, url: "", pageErrors: [], consoleErrors: [], consoleWarnings: [], httpErrors: [], requestFailures: [],
  checks: [{ kind: "测试替身", status: "passed" }], screenshots: [], skippedCandidates: [],
});
