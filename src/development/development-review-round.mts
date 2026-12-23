import type { DevelopmentReview, SavedDevelopmentReview } from "../contracts/development.mjs";
import type { DevelopmentRunRecord, TaskProgress } from "./development-controller-types.mjs";
import { developmentSnapshotHash, type DevelopmentSnapshot } from "./development-workspace.mjs";
import { hashValue } from "./development-contract.mjs";

export function codeReviewOwner(mode: string, task?: TaskProgress | null) {
  if (mode === "integration" || mode === "task" && task?.integration) return "integration";
  return mode === "task" && task ? `task:${task.id}` : undefined;
}

export function blockingDevelopmentIssues(review: DevelopmentReview) {
  return [...new Map(review.issues.filter(issue => issue.blocking).map(issue => [hashValue(issue), issue])).values()];
}

/** Old task reviews did not store their owner. Only pair by order when every matching report was reviewed. */
function historicalTaskOwner(record: DevelopmentRunRecord, review: SavedDevelopmentReview) {
  const owner = (id: string) => record.tasks.some(task => task.id === id && task.integration) ? "integration" : `task:${id}`;
  const feedback = record.tasks.find(task => task.feedback?.review.subjectHash === review.subjectHash);
  if (feedback) return owner(feedback.id);
  const sameSnapshot = (row: { planHash?: string | null; codeHash: string | null; mode?: string }) =>
    row.mode === "task" && row.codeHash === review.codeHash && row.planHash === review.planHash;
  const pending = record.pendingReview;
  const unreviewedReport = pending && !record.reviews.some(saved => saved.subjectHash === pending.subjectHash) ? pending.reportId : null;
  const reports = record.reports.filter(row => sameSnapshot(row) && row.id !== unreviewedReport);
  const ids = new Set(reports.map(report => report.taskId));
  if (ids.size === 1 && reports[0]?.taskId) return owner(reports[0].taskId);
  const reviews = record.reviews.filter(sameSnapshot);
  if (reports.length === reviews.length) {
    const id = reports[reviews.indexOf(review)]?.taskId;
    if (id) return owner(id);
  }
  // Interrupted attempts can leave extra reports for the same code. A content receipt binds the exact review/report pair.
  const reviewIndex = record.reviews.indexOf(review) + 1;
  for (const report of reports) if (report.taskId) {
    const candidate = owner(report.taskId);
    const receipt = hashValue({ owner: candidate, reviewIndex, reportId: report.id, subjectHash: review.subjectHash });
    if (record.retryPolicy?.content[candidate]?.receipts.includes(receipt)) return candidate;
  }
  return undefined;
}

export function completedDevelopmentReviews(record: DevelopmentRunRecord, owner: string) {
  return record.reviews.filter(review => {
    if (owner === "plan") return review.mode === "plan" || review.issues.some(issue => issue.blocking && issue.kind === "plan")
      && !review.issues.some(issue => issue.blocking && ["architecture", "environment"].includes(issue.kind));
    return (review.owner ?? (review.mode === "task" ? historicalTaskOwner(record, review) : review.mode)) === owner;
  });
}

export interface DevelopmentReviewRound {
  round: number; isReReview: boolean;
  priorBlockingIssues: { id: string; kind: DevelopmentReview["issues"][number]["kind"]; taskIds: string[]; files: string[]; description: string; remedy: string }[];
  changedFiles: string[] | null;
}

export function isRuntimeActivationReview(record: DevelopmentRunRecord, review: SavedDevelopmentReview) {
  if (review.mode !== "integration" || !record.plan || !review.planHash || !review.codeHash) return false;
  return record.reports.some(report => report.mode === "runtime" && report.codeHash === review.codeHash
    && (report.planHash === undefined || report.planHash === review.planHash)
    && hashValue({ mode: "integration", architectureRef: record.architectureRef, plan: record.plan, planHash: review.planHash, report, codeHash: review.codeHash }) === review.subjectHash);
}

export function developmentReviewRound(record: DevelopmentRunRecord, owner: string, snapshot?: DevelopmentSnapshot, options?: { reportMode?: string | undefined }): DevelopmentReviewRound {
  const reviews = completedDevelopmentReviews(record, owner), previous = reviews.at(-1);
  let changedFiles: string[] | null = null;
  if (snapshot && previous?.codeHash) {
    const previousHash = previous.codeHash;
    const files = previousHash === snapshot.hash ? snapshot.files : record.handoffs.findLast(row => row.codeHash === previousHash)?.files
      ?? [record.verifiedSnapshot, record.snapshot, ...Object.values(record.repairBatches ?? {}).map(row => row.snapshot),
        ...record.deliveries.map(row => row.package.snapshot)].find(row => row?.hash === previousHash)?.files;
    if (files && developmentSnapshotHash(files) === previousHash) {
      const before = new Map(files.map(file => [file.path, file.hash]));
      const after = new Map(snapshot.files.map(file => [file.path, file.hash]));
      changedFiles = [...new Set([...before.keys(), ...after.keys()])].filter(path => before.get(path) !== after.get(path)).sort();
    }
  }
  // Stage A (verifying) cannot produce Stage B (runtime/host-browser) evidence. Never inject runtime environment blocks across stages.
  const runtimePrevious = owner === "integration" && options?.reportMode !== "runtime" && previous ? isRuntimeActivationReview(record, previous) : false;
  const priorBlockingIssues = previous ? blockingDevelopmentIssues(previous)
    .filter(issue => !(runtimePrevious && issue.kind === "environment"))
    .map(({ id, kind, taskIds, files, description, remedy }) =>
      ({ id, kind, taskIds: taskIds ?? [], files: files ?? [], description, remedy })) : [];
  return { round: reviews.length + 1, isReReview: Boolean(previous), changedFiles, priorBlockingIssues };
}
