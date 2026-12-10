import { mkdtemp, writeFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { JourneyReport, JourneyFault, renderReport } from "./report.mjs";
import { artifactParent, dashboardScenario, outputDirectory, parseJourneyArgs, readScenario, safePath } from "./scenario.mjs";
import { withJourneyService } from "./workspace.mjs";
import { runDesktop } from "./desktop.mjs";
import { observe } from "./observe.mjs";
import { developmentDiagnostic } from "../../scripts/development-observer.mjs";
import { getProviderConfig } from "../../src/requirements/providers.mjs";
import { readCassette, sampleTarget } from "./cassette.mjs";
import { isDeepStrictEqual } from "node:util";

export async function runJourney(args: string[], signal: AbortSignal) {
  let report = new JourneyReport("参数检查"), out: string | undefined;
  try {
    const options = parseJourneyArgs(args);
    report = new JourneyReport(options.mode);
    report.begin("setup");
    const requested = await outputDirectory(options.out);
    await artifactParent(tmpdir());
    const artifacts = await mkdtemp(join(requested, "run-"));
    out = requested;
    async function protectInput(path?: string) {
      if (path && await safePath(path) === join(requested, "journey-report.json")) {
        out = undefined;
        throw new JourneyFault("output", "场景或样本与报告同名，请选择另一个报告目录。");
      }
    }
    if (options.mode === "observe") await observe(options, artifacts, report, AbortSignal.any([signal, AbortSignal.timeout(90_000)]));
    else {
      if (options.mode !== "replay") await protectInput(options.scenario);
      if (options.mode === "live") await protectInput(options.recordSample);
      const supplied = options.mode !== "replay" && options.scenario ? await readScenario(options.scenario, options.mode) : undefined;
      const samplePath = options.mode === "replay" ? options.replay : supplied?.replaySample ? resolve(dirname(options.scenario!), supplied.replaySample) : undefined;
      await protectInput(samplePath);
      const sample = samplePath ? await readCassette(samplePath) : undefined;
      if (sample && supplied && (!isDeepStrictEqual(supplied.userTurns, sample.scenario.userTurns) || !isDeepStrictEqual(supplied.browserChecks, sample.scenario.browserChecks)))
        throw new JourneyFault("replay", "场景话术或页面检查与引用样本不一致。");
      const scenario = sample ? { ...sample.scenario, timeoutMs: supplied?.timeoutMs ?? sample.scenario.timeoutMs } : supplied ?? dashboardScenario;
      const mode = sample ? { kind: "replay" as const, sample } : options.mode === "live" && options.recordSample
        ? { kind: "record" as const, target: await sampleTarget(options.recordSample), config: getProviderConfig() } : undefined;
      if (mode) { report = new JourneyReport(mode.kind); report.begin("setup"); }
      report.scenario = scenario.name;
      const budget = AbortSignal.any([signal, AbortSignal.timeout(scenario.timeoutMs)]);
      await withJourneyService(scenario, budget, async (app, model) => {
        const channel = model && "finish" in model ? model : undefined;
        report.observed.isolation = { serviceUrl: app.url, ...(model ? { modelUrl: channel?.url ?? new URL(model.config.chatUrl).origin } : {}), dataDirectory: app.dataDir };
        try { await runDesktop(app.url, app.dataDir, artifacts, scenario, report, channel ? AbortSignal.any([budget, channel.signal]) : budget); }
        catch (error) { report.fail(error); }
        finally {
          if (model) report.observed.model = { requests: model.requests.map(call => call.name), protocolErrors: model.errors, transport: "loopback" };
        }
        if (channel) { await app.dispose(); await channel.finish(scenario, report); }
      }, mode);
    }
  } catch (error) { report.fail(error); }
  report.finish();
  async function save(directory: string) {
    const file = join(directory, "journey-report.json"), temp = join(directory, ".journey-" + randomUUID());
    const summary = renderReport(report, file);
    try {
      await writeFile(temp, JSON.stringify(developmentDiagnostic({ ...report, summary }), null, 2) + "\n", { flag: "wx", mode: 0o600 });
      await rename(temp, file);
    } finally { await rm(temp, { force: true }); }
    return { report, file, summary: String(developmentDiagnostic(summary)) };
  }
  if (out) try { return await save(out); }
  catch {
    report.outputWarning = "指定目录未能保存总报告，已改用系统临时目录。";
    if (!report.diagnostic) report.fail(new JourneyFault("output", "指定目录无法写入总报告。"));
    report.finish();
  }
  return save(await outputDirectory());
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const controller = new AbortController();
  const stop = () => controller.abort(new Error("操作已中断，正在关闭临时服务。"));
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  try {
    const result = await runJourney(process.argv.slice(2), controller.signal);
    process.stdout.write(result.summary + "\n");
    if (!result.report.ok) process.exitCode = 1;
  } catch {
    const report = new JourneyReport("报告输出"); report.fail(new JourneyFault("output", "系统临时目录也无法保存报告。")); report.finish();
    process.stderr.write(renderReport(report, "未写入") + "\n"); process.exitCode = 1;
  } finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
}
