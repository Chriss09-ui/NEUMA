import { isDeepStrictEqual } from "node:util";
import type { DevelopmentPlan, DevelopmentTask } from "../contracts/development.mjs";
import type { DevelopmentRunRecord, TaskProgress } from "./development-controller-types.mjs";
import { developmentSnapshotHash, type DevelopmentSnapshot } from "./development-workspace.mjs";

type Manifest = Pick<DevelopmentSnapshot, "hash" | "files">;
type Sources = Pick<DevelopmentRunRecord, "plan" | "planHash" | "tasks" | "handoffs" | "reports" | "verifiedSnapshot">;

/** A later task can legitimately change the repository without changing this interface. */
function compareFiles(before: Manifest | undefined, current: Manifest, paths: string[]) {
  if (!before || developmentSnapshotHash(before.files) !== before.hash) return null;
  const old = new Map(before.files.map(file => [file.path, file.hash]));
  const now = new Map(current.files.map(file => [file.path, file.hash]));
  if (paths.some(path => !old.has(path) && !now.has(path))) return null;
  return paths.filter(path => old.get(path) !== now.get(path));
}

/** Author statements, current file differences and formal checks have separate sources. */
export function developmentHandoffs(record: Sources, task: Pick<TaskProgress, "id" | "dependsOn">, current: Manifest) {
  const latest = new Map(record.handoffs.map((row, index) => [row.taskId, { row, index }]));
  const verified = record.tasks.filter(item => item.status === "verified" && item.feedback?.passed
    && item.feedback.review.verdict === "pass" && item.feedback.report.codeHash === item.verifiedCodeHash);
  const accepted = new Map(verified.map(item => [item.feedback!.report.id, item.verifiedCodeHash]));
  const reports = record.reports.map((report, index) => ({ report, index })).filter(({ report }) =>
    report.codeHash && accepted.get(report.id) === report.codeHash && report.mode === "task" && report.status === "passed" && report.planHash === record.planHash);
  const rows = task.dependsOn.map(taskId => {
    const plan = record.plan?.tasks.find(item => item.id === taskId);
    const source = latest.get(taskId), author = source?.row;
    const changed = plan && author ? compareFiles({ hash: author.codeHash, files: author.files }, current, plan.files) : null;
    const caseIds = record.plan?.cases.filter(item => item.taskId === taskId).map(item => item.id) ?? [];
    const proof = plan && !author?.continue && caseIds.length && verified.some(item => item.id === taskId)
      ? reports.findLast(({ report }) => caseIds.every(id => report.results.some(row => row.caseId === id && row.status === "passed")))
      : undefined;
    const report = proof?.report;
    const base = record.verifiedSnapshot?.hash === report?.codeHash ? record.verifiedSnapshot
      : record.handoffs.findLast(row => row.codeHash === report?.codeHash);
    const files = base && ("codeHash" in base ? { hash: base.codeHash, files: base.files } : base);
    const sinceCheck = plan && files ? compareFiles(files, current, plan.files) : null;
    return { taskId, ...(plan ? { contract: { description: plan.description, files: plan.files, acceptanceIds: plan.acceptanceIds } } : {}),
      ...(source && author ? { summary: author.summary, changedFiles: author.changedFiles, knownIssues: author.knownIssues,
        nextAction: author.nextAction, continue: author.continue, codeHash: author.codeHash,
        history: { section: "handoffs", pointer: `/${source.index}` } } : {}),
      fileStatus: changed === null ? "unknown" : changed.length ? "changed" : "unchanged",
      changedSinceHandoff: changed, authorNeedsReview: !author || author.continue || !!author.caseObjection || !!author.dependencyRequest || changed?.length !== 0,
      verification: proof && report ? { reportId: report.id, codeHash: report.codeHash, planHash: report.planHash, caseIds,
        history: { section: "reports", pointer: `/${proof.index}` }, matchesCurrentFiles: sinceCheck === null ? null : !sinceCheck.length } : null };
  });
  const own = latest.get(task.id)?.row;
  return own ? [...rows, own] : rows;
}

/** Revalidate the owner and all consumers, even if the plan is not ordered by dependency. */
export function dependentTasks(tasks: DevelopmentTask[], owners: Iterable<string>) {
  const affected = new Set(owners);
  for (let size = -1; size !== affected.size;) {
    size = affected.size;
    for (const task of tasks) if (task.dependsOn.some(id => affected.has(id))) affected.add(task.id);
  }
  return affected;
}

export function changedPlanTasks(before: DevelopmentPlan | null, next: DevelopmentPlan) {
  if (!before) return new Set<string>();
  // Runtime and application contracts can be shared by any task, including those without their own entrypoint.
  if (before.runtime !== next.runtime || before.entrypoint !== next.entrypoint || !isDeepStrictEqual(before.application, next.application))
    return new Set(next.tasks.map(task => task.id));
  const prior = new Map(before.tasks.map(task => [task.id, task]));
  const changed = next.tasks.filter(task => !isDeepStrictEqual(prior.get(task.id), task)
    || !isDeepStrictEqual(before.cases.filter(item => item.taskId === task.id), next.cases.filter(item => item.taskId === task.id)));
  return dependentTasks(next.tasks, changed.map(task => task.id));
}

export function changedWorkspaceTasks(tasks: DevelopmentTask[], before: Manifest | null | undefined, current: Manifest) {
  if (!before || before.hash !== developmentSnapshotHash(before.files)) return new Set(tasks.map(task => task.id));
  const paths = new Set([...before.files, ...current.files].map(file => file.path));
  const changed = compareFiles(before, current, [...paths])!;
  if (changed.some(path => !tasks.some(task => task.files.includes(path)))) return new Set(tasks.map(task => task.id));
  return dependentTasks(tasks, tasks.filter(task => task.files.some(path => changed.includes(path))).map(task => task.id));
}
