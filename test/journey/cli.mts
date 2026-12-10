import { mkdtemp, writeFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { JourneyReport, JourneyFault, renderReport } from "./report.mjs";
import { artifactParent, dashboardScenario, outputDirectory, parseJourneyArgs, readScenario } from "./scenario.mjs";
import { withJourneyService } from "./workspace.mjs";
import { runDesktop } from "./desktop.mjs";
import { observe } from "./observe.mjs";
import { developmentDiagnostic } from "../../scripts/development-observer.mjs";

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
    if (options.mode === "observe") await observe(options, artifacts, report, AbortSignal.any([signal, AbortSignal.timeout(90_000)]));
    else {
      const scenario = options.scenario ? await readScenario(options.scenario, options.mode) : dashboardScenario;
      report.scenario = scenario.name;
      const budget = AbortSignal.any([signal, AbortSignal.timeout(scenario.timeoutMs)]);
      await withJourneyService(scenario, budget, async (app, model) => {
        report.observed.isolation = { serviceUrl: app.url, ...(model ? { modelUrl: new URL(model.config.chatUrl).origin } : {}), dataDirectory: app.dataDir };
        try { await runDesktop(app.url, app.dataDir, artifacts, scenario, report, budget); }
        finally {
          if (model) report.observed.model = { requests: model.requests.map(call => call.name), protocolErrors: model.errors, transport: "loopback" };
        }
      });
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
