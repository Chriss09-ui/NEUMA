import type { BrowserVerifier } from "../../src/verification/activation-browser-verification.mjs";
import { candidateChecks } from "../../src/verification/browser-page-checks.mjs";

import type { BrowserCheck } from "../../src/contracts/application.mjs";

export const disclosurePage = "<!doctype html><title>Tool</title><details><summary>查看结果</summary><p id='result'>处理结果</p></details>";
export const disclosureChecks = (): BrowserCheck[] => [{ kind: "click", selector: "summary" }, { kind: "assert-visible", selector: "#result" }];

// Only non-browser activation callers inject this observation. Real browser tests use the production default.
export const passingBrowserVerifier: BrowserVerifier = async ({ candidate }) => ({
  ok: true, browser: { browserName: "测试替身", executablePath: "fixture", engine: "chromium", channel: "explicit", probeMs: 0, skippedCandidates: [] },
  elapsedMs: 1, url: "", pageErrors: [], consoleErrors: [], consoleWarnings: [], httpErrors: [], requestFailures: [],
  checks: candidateChecks(candidate.manifest.page!.browserChecks ?? [], candidate.manifest.page!.assistantCheck)
    .map(row => ({ ...row, status: "passed" })), screenshots: [], skippedCandidates: [],
});
