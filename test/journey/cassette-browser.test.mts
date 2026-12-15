import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { testBrowser } from "../helpers/browser.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import { runJourney } from "./cli.mjs";
import { startJourneyModel } from "./model.mjs";
import { dashboardScenario } from "./scenario.mjs";
import { dashboardApplicationDraft } from "../helpers/dashboard-application-fixture.mjs";
import { createPlatformSnapshot } from "../../src/architecture/platform-contract.mjs";
import { HOSTED_PAGE_GUIDE, HOSTED_PAGE_ROUTE, HOSTED_PAGE_VERIFICATION, platformTaskBrief } from "../../src/runtime/platform-boundaries.mjs";

test("录制真桌面后关闭上游，用场景引用在另一数据目录回放；标准样本分别放行和拦截", { timeout: 300_000 }, async t => {
  if (!await testBrowser(t)) return;
  const root = await mkdtemp(join(tmpdir(), "journey-roundtrip-")); t.after(() => rm(root, { recursive: true, force: true }));
  const recordTemp = join(root, "separate-recording-temp"), scenario = join(root, "live.json"), sample = join(root, "roundtrip.json");
  await mkdir(recordTemp);
  await writeFile(scenario, JSON.stringify({ ...dashboardScenario, mode: "live" }));
  const prompts: { system: string; names: readonly string[] }[] = [];
  const upstream = await startJourneyModel(dashboardScenario, (system, names) => prompts.push({ system, names }));
  try {
    await promisify(execFile)(process.execPath, [fileURLToPath(new URL("./cli.mjs", import.meta.url)), "--live", "--scenario", scenario,
      "--record-sample", sample, "--out", join(root, "record")], { timeout: 100_000, env: { ...process.env, TMPDIR: recordTemp, TEMP: recordTemp, TMP: recordTemp,
      NEUMA_LLM_MODEL: upstream.config.model, NEUMA_LLM_CHAT_URL: upstream.config.chatUrl, NEUMA_LLM_API_KEY: upstream.config.apiKey,
      TYPESAFE_API_KEY: "", NEUMA_LLM_PROVIDER: "", OPENAI_API_KEY: "", NEUMA_LLM_AUTH_TYPE: "", NEUMA_LLM_MODEL_PROFILE: "" } });
    assert.ok(upstream.requests.length > 0);
  } finally { await upstream.close(); }
  const common = platformTaskBrief(createPlatformSnapshot(), dashboardApplicationDraft().interaction);
  const preflight = prompts.find(row => row.system.includes("需求实现审查者"));
  assert.ok(preflight);
  assert.ok(preflight.system.includes(HOSTED_PAGE_ROUTE));
  assert.ok(preflight.system.includes(HOSTED_PAGE_VERIFICATION));
  for (const tool of ["submit_architecture_blueprint", "submit_architecture_module", "submit_architecture_integration",
    "submit_architecture_review", "submit_requirement_fidelity", "submit_development_plan", "submit_development_work", "submit_development_review"]) {
    const requests = prompts.filter(row => row.names.includes(tool));
    assert.ok(requests.length, tool);
    for (const { system } of requests) {
      assert.equal(system.split(common).length, 2, tool + " 应逐字带同一份交付选择与能力边界");
      assert.equal(system.split(HOSTED_PAGE_ROUTE).length, 2, tool);
      assert.doesNotMatch(system, /托管页面(?:必须|只能)使用 node-action|交互留给 runtime\/conversation/);
      if (tool === "submit_requirement_fidelity") assert.ok(system.includes(HOSTED_PAGE_VERIFICATION));
      else if (tool !== "submit_development_work" && tool !== "submit_development_review") assert.ok(system.includes(HOSTED_PAGE_GUIDE), tool);
    }
  }
  await assert.rejects(fetch(upstream.config.chatUrl));
  const recorded = JSON.parse(await readFile(join(root, "record/journey-report.json"), "utf8"));
  assert.equal(recorded.observed.cassette.upstreamRequests, upstream.requests.length);
  await writeFile(scenario, JSON.stringify({ ...dashboardScenario, replaySample: "roundtrip.json" }));
  const external: string[] = [];
  function inspect(info: unknown) {
    const request = objectFields(objectFields(info).request);
    const host = request.origin ? new URL(String(request.origin)).hostname : request.host;
    if (typeof host === "string" && !["127.0.0.1", "localhost", "[::1]"].includes(host)) external.push(host);
  }
  for (const name of ["undici:request:create", "http.client.request.start"]) {
    const events = channel(name); events.subscribe(inspect); t.after(() => { events.unsubscribe(inspect); });
  }
  for (const name of ["roundtrip", "pass", "blocked"]) {
    const args = name === "roundtrip" ? ["--scenario", scenario] : ["--replay", fileURLToPath(new URL("./samples/hosted-page-" + name + ".sample.json", import.meta.url))];
    const { report, summary } = await runJourney([...args, "--out", join(root, name)], AbortSignal.timeout(90_000));
    const blocked = name === "blocked";
    assert.equal(report.ok, !blocked, summary);
    const counts = objectFields(report.observed.cassette);
    assert.equal(counts.upstreamRequests, 0); assert.equal(counts.consumed, counts.total); assert.ok(Number(counts.total) > 0);
    assert.notEqual(objectFields(report.observed.isolation).dataDirectory, recorded.observed.isolation.dataDirectory);
    assert.deepEqual(report.observed.browserNetwork, { blockedExternalRequests: 0 });
    const activation = JSON.parse(await readFile(report.evidence.activationReport!, "utf8"));
    assert.equal(activation.browserVerified, !blocked); assert.equal(activation.evidenceId, report.ids.evidenceId);
    if (blocked) {
      assert.equal(report.diagnostic?.node, "上线前浏览器验收", summary); assert.match(report.diagnostic.problem, /#plot.*仍可见/);
      assert.equal(activation.candidateFailure.selector, "#plot");
      assert.match(String(objectFields(report.observed.progress).summary), /代码仍未改变/);
      assert.deepEqual(summary.split("\n").slice(0, 4).map(line => line.slice(0, 2)), ["1.", "2.", "3.", "4."]);
      assert.equal((await readFile(report.evidence.activationScreenshot!)).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    } else {
      assert.deepEqual(report.errors, { pageErrors: [], consoleErrors: [], requestFailures: [], httpErrors: [] });
      assert.equal(activation.deliveryVersion, report.ids.deliveryVersion);
      const drawing = report.checks.find(row => row.kind === "assert-changed" && row.selector === "#plot")?.observed;
      assert.ok(drawing?.beforeSha256 && drawing?.afterSha256 && drawing.beforeSha256 !== drawing.afterSha256);
    }
  }
  assert.deepEqual(external, []);
});
