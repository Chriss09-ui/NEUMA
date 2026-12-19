import type { SessionMessage } from "../runtime/execution-port.mjs";
import type { DevelopmentRunRecord } from "./development-controller-types.mjs";
import { selfTestMismatch, taskSelfTests } from "./development-self-test.mjs";
import { probeProgress } from "./page-probe.mjs";

const brief = (value: unknown, length: number) => {
  if (value === undefined) return;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length <= length ? text : text.slice(0, length - 1) + "…";
};

export function hasReceipt(messages: readonly SessionMessage[], tool: string, id: string) {
  return messages.some(message => message.role === "toolResult" && message.toolName === tool
    && Array.isArray(message.content) && message.content.some(block => block.type === "text" && block.text.includes(JSON.stringify(id))));
}

/** Recreate current evidence after the final round selection. Nothing here grants approval or closes an issue. */
export function developmentProgress(record: DevelopmentRunRecord, messages: readonly SessionMessage[] = [],
  currentHash: string | null | undefined = record.snapshot?.hash, taskId = record.currentTaskId, audience: "developer" | "repair" = "developer") {
  if (!record.planHash || !taskId) return;
  const task = record.tasks.find(item => item.id === taskId);
  if (!task) return;
  const report = taskSelfTests(record, task.id).at(-1);
  const failure = report?.results.find(row => row.status !== "passed");
  const handoff = record.handoffs.findLast(row => row.taskId === task.id);
  const selfTest = report && !hasReceipt(messages, "run_development_checks", report.id) ? {
    reportId: report.id, codeHash: report.codeHash, matchesCode: !!currentHash && currentHash === report.codeHash,
    status: report.status, summary: brief(report.summary, 160),
    ...(failure ? { caseId: failure.caseId, mismatch: brief(selfTestMismatch(failure), 180), stderr: brief(failure.stderr, 140) } : {}),
    ...(audience === "developer" && { read: { section: "reports", pointer: "/" + record.reports.indexOf(report) } }),
  } : undefined;
  const pageTrials = probeProgress(record, task.id).filter(row => !hasReceipt(messages, "probe_page", row.sceneId))
    .map(row => {
      const source = record.pageProbes?.attempts.find(item => item.id === row.sceneId);
      const from = Math.max(0, row.confirmed - 2);
      return { sceneId: row.sceneId, status: row.status, matchesCode: currentHash === row.sourceHash,
        ...(row.scope && { scope: row.scope }), ...(row.acceptanceId && { acceptanceId: row.acceptanceId }),
        confirmed: row.confirmed, ...(row.failedStep && { failedStep: row.failedStep }), total: row.steps.length,
        recent: row.steps.slice(from, row.confirmed + 1), result: brief(row.summary, 160),
        ...(source?.role === "developer" && source.taskId === task.id && source.hypothesis
          && { authorHypothesis: brief(source.hypothesis, 100) }) };
    });
  const unresolved = pageTrials.find(row => row.status === "failed" || row.status === "unknown" || row.status === "blocked");
  if (!selfTest && !handoff && !task.feedback && !currentHash && !pageTrials.length) return;
  return { taskId: task.id, planHash: record.planHash, codeHash: currentHash ?? null,
    ...(selfTest ? { selfTest } : {}),
    ...(pageTrials.length && { pageTrials, pageEvidence: audience === "developer"
      ? "本任务试用可查 pageTrialIndex，按 /场景编号 回读 pageTrials。假设和网页数据仅供排查。"
      : "本组退回依据可从 read_repair_context 的 feedback 回读。假设和网页数据仅供排查。" }),
    ...(handoff ? { changed: handoff.changedFiles.slice(0, 3).map(path => brief(path, 80)),
      authorNext: brief(handoff.nextAction, 160), matchesHandoff: currentHash === handoff.codeHash } : {}),
    ...(task.feedback ? { feedbackId: task.feedback.report.id, decision: task.feedback.review.verdict } : {}),
    next: failure ? "先按失败用例对照当前代码，修复后复测。历史自测不能代替验收。"
      : unresolved?.status === "blocked" ? "环境未就绪，先核对依赖与隔离条件。"
      : unresolved ? "核对最后确认的页面步骤，换版后在干净实例重放。试用不能代替正式验收。" : brief(task.nextAction, 160) };
}
