import { isDeepStrictEqual } from "node:util";
import { hashValue } from "./development-contract.mjs";
import { repairableDevelopmentResult } from "./development-failures.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import type { DevelopmentEvidence, DevelopmentRunRecord, DevelopmentSummaryRecord } from "./development-controller-types.mjs";
import type { RepairUpdate } from "../runtime/repair-scheduler.mjs";

export const SELF_TEST_FAILURE_LIMIT = 3;
export const TASK_ARBITRATION_LIMIT = 2;
type SelfTestHistory = Pick<DevelopmentRunRecord, "plan" | "planHash" | "reports" | "handoffs" | "caseArbitrations">;
type CaseResult = DevelopmentEvidence["results"][number];
export interface CaseDecision { kind: "code" | "case"; reason: string; guidance: string; updates: RepairUpdate[] }
export interface CaseArbitration {
  taskId: string; planHash: string; caseId: string; reportId: string; signature: string;
  previousArtifactHash?: string; approvedArtifactHash?: string;
  objection?: string; decision?: CaseDecision; outcome?: "guided" | "revised" | "rejected" | "blocked"; reviewedHash?: string;
}
export interface SelfTestFailure { report: DevelopmentEvidence; result: CaseResult; signature: string; count: number; objection?: string }

function stableText(value: string) {
  return value.replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?\b/giu, "<time>")
    .replace(/\s+/gu, " ").trim();
}

function normalized(value: unknown): unknown {
  if (typeof value === "string") return stableText(value);
  if (Array.isArray(value)) return value.map(normalized);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, /^(timestamp|createdAt|updatedAt|elapsedMs|durationMs)$/iu.test(key) ? "<time>" : normalized(item)]));
  return value ?? null;
}

function actualAt(root: unknown, path: string) {
  let value = root;
  for (const part of path === "" ? [] : path.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

export function selfTestMismatch(result: CaseResult) {
  const reason = stableText(String(result.reason ?? result.status));
  if (reason.startsWith("assertion_mismatch") && Array.isArray(result.expected)) {
    const mismatches = result.expected.flatMap(raw => {
      const row = objectFields(raw);
      if (typeof row.path !== "string" || !Object.hasOwn(row, "value")) return [];
      const actual = actualAt(result.actual, row.path);
      return isDeepStrictEqual(actual, row.value) ? [] : [{ path: row.path, expected: normalized(row.value),
        ...(actual === undefined ? { missing: true } : { actual: normalized(actual) }) }];
    }).sort((a, b) => a.path.localeCompare(b.path));
    if (mismatches.length) return { reason: "assertion_mismatch", mismatches };
  }
  return { reason, exitCode: result.exitCode ?? null,
    ...(reason.startsWith("assertion_mismatch") || !result.reason
      ? { expected: normalized(result.expected), actual: normalized(result.actual) } : {}) };
}

export function selfTestSignature(result: CaseResult) {
  return hashValue({ caseId: result.caseId, ...selfTestMismatch(result) });
}

/** Old self-tests lack a submitting task. Their regression set contains the new task plus earlier completed tasks. */
export function taskSelfTests(record: SelfTestHistory, taskId: string) {
  const reports: DevelopmentEvidence[] = [], completed = new Set<string>();
  const owners = new Map(record.plan?.cases.map(row => [row.id, row.taskId]));
  for (const report of record.reports) {
    if (report.mode === "task" && report.taskId && report.status === "passed") completed.add(report.taskId);
    if (report.mode !== "self_test" || report.planHash !== record.planHash) continue;
    if (report.taskId) {
      if (report.taskId === taskId) reports.push(report);
    } else {
      const pending = new Set(report.results.map(row => row.taskId ?? owners.get(row.caseId)).filter(id => !completed.has(String(id))));
      if (pending.size === 1 && pending.has(taskId)) reports.push(report);
    }
  }
  return reports;
}

export function taskCaseGuidance(record: SelfTestHistory, taskId: string) {
  const guided = record.caseArbitrations?.findLast(row => row.taskId === taskId && row.planHash === record.planHash && row.outcome === "guided");
  if (!guided) return;
  const result = taskSelfTests(record, taskId).at(-1)?.results.find(row => row.caseId === guided.caseId);
  if (result && repairableDevelopmentResult(result) && selfTestSignature(result) === guided.signature) return guided;
}

export function selfTestFailure(record: SelfTestHistory, taskId: string): SelfTestFailure | undefined {
  const reports = taskSelfTests(record, taskId), report = reports.at(-1);
  if (!report) return;
  const handoff = record.handoffs.findLast(row => row.taskId === taskId && row.selfTestReportId === report.id);
  const previous = record.caseArbitrations?.filter(row => row.taskId === taskId) ?? [];
  for (const result of report.results.filter(repairableDevelopmentResult)) {
    if (!record.plan?.cases.some(test => test.id === result.caseId)) continue;
    const key = selfTestSignature(result);
    if (previous.some(row => row.reportId === report.id && row.signature === key && row.outcome === "guided")) continue;
    const objection = handoff?.caseObjection?.caseId === result.caseId ? handoff.caseObjection.reason : undefined;
    let count = 1;
    for (let i = reports.length - 2; i >= 0; i--) {
      const earlier = reports[i]!.results.find(row => row.caseId === result.caseId);
      if (!earlier || !repairableDevelopmentResult(earlier) || selfTestSignature(earlier) !== key) break;
      count++;
    }
    if (count >= SELF_TEST_FAILURE_LIMIT || objection && !previous.some(row => row.signature === key && row.outcome === "guided"))
      return { report, result, signature: key, count, ...(objection ? { objection } : {}) };
  }
}

/** The exhausted ordinary plan budget still gates ordinary replanning. Only a bound case can take this route. */
export function canResumeCaseWork(record: DevelopmentSummaryRecord) {
  if (!record.needsReplan && record.caseArbitrations?.some(row => row.outcome === "revised" && row.reviewedHash === record.planHash)) return true;
  const task = record.tasks?.find(row => row.id === record.currentTaskId && row.status !== "verified");
  if (!task || !record.plan || !record.reports || !record.handoffs) return false;
  const history = { ...record, plan: record.plan, reports: record.reports, handoffs: record.handoffs };
  return Boolean(selfTestFailure(history, task.id) || taskCaseGuidance(history, task.id));
}
