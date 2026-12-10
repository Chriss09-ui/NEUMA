import { objectFields as fields } from "../../src/runtime/type-boundary.mjs";
import { diagnosis, buildFault, JourneyReport, JourneyFault } from "./report.mjs";
import { latestAgentDraft } from "../../src/main/main-store.mjs";
import { legacyDataDirectory, legacyDevelopment } from "./legacy-store.mjs";
import { observePage } from "./observe-page.mjs";
import { getJson, QueryError } from "./workspace.mjs";
import { validId, type JourneyOptions } from "./scenario.mjs";

export async function observe(options: Extract<JourneyOptions, { mode: "observe" }>, directory: string, report: JourneyReport, signal: AbortSignal) {
  report.begin("observe"); report.ids.agentId = options.agent;
  const query = async (path: string) => fields(await getJson(options.url, path, signal));
  const route = "/api/agents/" + options.agent;
  const health = await query("/api/health");
  if (health.state !== "ready") throw new Error("本机服务尚未就绪。");
  const view = await query(route);
  let draft, legacyDirectory: string | undefined;
  try { draft = fields((await query(route + "/requirements")).draft); }
  catch (error) {
    if (!(error instanceof QueryError) || error.status !== 404) throw error;
    legacyDirectory = await legacyDataDirectory(health.instanceId);
    draft = fields(await latestAgentDraft(legacyDirectory, options.agent));
  }
  if (validId(draft.conversationId)) report.ids.conversationId = draft.conversationId;
  const ref = options.operation ?? fields(view.operationReference).operationId;
  let a = fields(view.architecture), d = fields(view.development), op: Record<string, unknown> = {};
  if (validId(ref)) {
    const receipt = await query(route + "/operations/" + ref);
    if (fields(receipt.operation).ownerId !== options.agent || fields(receipt.operation).operationId !== ref) throw new Error("任务回执身份不一致。");
    report.ids.operationId = ref; op = fields(receipt.snapshot);
    const result = fields(op.result);
    if (options.operation) { a = fields(result.architecture); d = fields(result.development); }
  }
  if (options.dev && d.id !== options.dev) {
    if (options.operation) throw new Error("研发编号与所选制作任务不一致。");
    const active = fields(fields(view.activeRuntime).development);
    d = active.id === options.dev ? active : legacyDirectory ? fields(await legacyDevelopment(legacyDirectory, options.agent, options.dev))
      : fields((await query(route + "/development?runId=" + options.dev)).development);
    if (d.id !== options.dev || d.agentId !== options.agent) throw new Error("服务没有返回所选智能体的这次研发记录。");
    const ref = fields(d.architectureRef), activeArchitecture = fields(fields(view.activeRuntime).architecture);
    if (a.version !== ref.version || a.candidateHash !== ref.candidateHash)
      a = activeArchitecture.version === ref.version && activeArchitecture.candidateHash === ref.candidateHash ? activeArchitecture : ref;
    delete report.ids.operationId; op = {};
  }
  if (validId(d.id)) report.ids.developmentId = d.id;
  const check = fields(d.runtimeCheck), app = fields(view.application);
  if (typeof app.deliveryVersion === "string") report.ids.deliveryVersion = app.deliveryVersion;
  if (validId(check.evidenceId)) report.ids.evidenceId = check.evidenceId;
  report.observed = { serviceUrl: options.url, draft: { status: draft.status, confirmed: draft.confirmed, name: draft.name, lastQuestion: draft.lastQuestion },
    architecture: { status: a.status, summary: a.summary, version: a.version },
    development: { status: d.status, phase: d.phase, summary: d.summary, diagnostic: fields(d.diagnostic).reason },
    operation: { running: op.running, interrupted: op.interrupted, phase: op.phase, label: op.label },
    activation: { pageReady: app.pageReady === true, deliveryVersion: app.deliveryVersion ?? null, runtimeCheck: fields(fields(fields(view.activeRuntime).development).runtimeCheck) },
    pageCheck: options.pageCheck ? (app.pageReady ? "待检查" : "没有已激活页面") : "已关闭" };
  if (app.pageReady) report.observed.summary = "当前有已激活页面。" + (options.pageCheck ? "" : "本次已关闭页面检查。");
  if (app.pageReady && options.pageCheck) {
    try { await observePage(options, app, directory, report, signal, health.instanceId); }
    catch (error) { report.observed.pageCheck = "未通过"; throw error; }
  }
  if (!Object.keys(draft).length && !view.agent && !a.agentId && !d.id) throw new JourneyFault("observe", "服务中找不到这个智能体的需求或制作记录。");
  if (app.pageReady && options.pageCheck) report.observed.summary = "已上线的页面通过只读加载、桥接和可见性检查。";
  if (!op.running && (op.error || op.interrupted || ["failed", "blocked", "interrupted", "cancelled"].includes(String(d.status))
    || ["failed", "infeasible", "needs_changes", "needs_input", "needs_evidence", "cancelled"].includes(String(a.status))))
    throw buildFault(a, d, "任务中断，请核对原制作记录。");
  const node = op.running ? (d.phase === "planning" ? "planning" : d.id ? "development" : "architecture")
    : app.pageReady ? "page" : d.id ? "development" : a.agentId ? "architecture" : "requirements";
  const state = op.running ? "后台仍在执行，" + String(op.label || d.summary || a.summary || "正在制作。")
    : app.pageReady ? "已激活的页面可以打开。" : String(d.summary || a.summary || draft.lastQuestion || "需求已保存。");
  report.observation = diagnosis(node, state, op.running ? "稍后用同一编号重新观察。" : app.pageReady ? "可以打开已上线的页面。" : "从原对话或制作记录继续。");
}
