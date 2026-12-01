import type { DevelopmentPlan, DevelopmentReview } from "../contracts/development.mjs";
import type { DevelopmentContext, DevelopmentEvidence, TaskProgress } from "./development-controller-types.mjs";
import type { inspectDevelopmentCode } from "./development-workspace.mjs";
import { judgmentMaterials, relatedJudgmentDesign, type JudgmentReference } from "../architecture/architecture-judgment-materials.mjs";
import { judgmentTerms, judgmentTextScore, recordRows } from "../runtime/jev-material.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import { FAILURE_ACCEPTANCE_GUIDE } from "../verification/acceptance-contract.mjs";
import { developmentTestCapabilities } from "./development-test-capabilities.mjs";
import { hashValue } from "./development-contract.mjs";

export interface JudgmentPayload { plan: DevelopmentPlan; planHash: string; report?: DevelopmentEvidence; task?: TaskProgress | null;
  admissionFacts?: unknown; caseFacts?: unknown }
export type JudgmentScope = { kind: string; ids: string[] };
type Issue = DevelopmentReview["issues"][number];
export type JudgmentCode = Awaited<ReturnType<typeof inspectDevelopmentCode>> | null;

function codeEvidence(path: string, code: NonNullable<JudgmentCode>, description: string) {
  const file = code.files.find(row => row.path === path), buffer = code.contents.get(path);
  if (!file || !buffer) return { path, exists: false, notice: "当前快照缺少此文件，须结合任务阶段判断。" };
  const text = buffer.toString("utf8");
  if (file.size <= 4096) return { ...file, exists: true, content: text };
  const positions = [0, text.length];
  const filePosition = description.indexOf(path + ":");
  const line = filePosition >= 0 && /^:(\d+)/.exec(description.slice(filePosition + path.length));
  if (line) {
    let start = 0;
    for (let n = 1; n < Number(line[1]) && start >= 0; n++) {
      const end = text.indexOf("\n", start);
      start = end < 0 ? -1 : end + 1;
    }
    if (start >= 0) positions.push(start);
  }
  // Include the disputed symbol/quoted text even when it sits in the middle of a large source file.
  const terms = [...description.matchAll(/[`"“]([^`"”\n]{2,100})[`"”]/gu)].map(match => match[1]!);
  terms.push(...(description.match(/[A-Za-z_$][\w$]{2,}/g) ?? []).sort((a, b) => b.length - a.length));
  for (const term of new Set(terms)) {
    if (positions.length >= 5) break;
    const offset = text.indexOf(term);
    if (offset >= 0 && !positions.some(pos => Math.abs(pos - offset) <= 220)) positions.push(offset);
  }
  const ranges: { start: number; end: number }[] = [];
  for (const position of positions.sort((a, b) => a - b)) {
    let start = Math.max(0, position - 320), end = Math.min(text.length, position + 480);
    if (start && /[\uDC00-\uDFFF]/u.test(text[start]!)) start--;
    if (end < text.length && /[\uDC00-\uDFFF]/u.test(text[end]!)) end++;
    const prior = ranges.at(-1);
    if (prior && prior.end >= start) prior.end = Math.max(prior.end, end);
    else ranges.push({ start, end });
  }
  return { ...file, exists: true, excerpted: true, excerpts: ranges.map(range => ({ ...range, content: text.slice(range.start, range.end) })) };
}

export function developmentJudgmentState(ctx: DevelopmentContext, groupId: string, mode: string, issue: Issue, payload: JudgmentPayload,
  code: JudgmentCode, scope?: JudgmentScope) {
  const { plan, report } = payload, { architecture } = ctx.record, { design } = architecture;
  const text = [issue.description, issue.remedy].join(" "), terms = judgmentTerms(text);
  const named = (id: string) => terms.has(id.toLowerCase());
  const files = new Set(issue.files), taskIds = new Set(issue.taskIds), caseIds = new Set<string>();
  const acceptanceIds = new Set(design.acceptance.filter(row => named(row.id)).map(row => row.id));
  const requirementIds = new Set(architecture.requirements.filter(row => named(row.id)).map(row => row.id));
  const cases = [...plan.cases, ...plan.activationCases ?? []];
  const direct: JudgmentReference[] = [], broad: { path: string; count: number }[] = [];
  for (const path of issue.candidatePaths ?? []) {
    const [, field = "", index] = path.split("/");
    const source = issue.kind === "architecture" && Object.hasOwn(design, field) ? "design" : "plan";
    const list = objectFields(source === "design" ? design : plan)[field];
    if (Array.isArray(list) && index === undefined) { broad.push({ path: source + path, count: list.length }); continue; }
    if (source === "plan" && issue.kind !== "plan" && !Object.hasOwn(plan, field)) continue;
    direct.push({ source, path });
    if (source !== "plan" || index === undefined || !Array.isArray(list)) continue;
    const row = objectFields(list[Number(index)]);
    if (field === "tasks" && typeof row.id === "string") taskIds.add(row.id);
    if (["cases", "activationCases"].includes(field) && typeof row.id === "string") caseIds.add(row.id);
    if (field === "activationChecks" && typeof row.acceptanceId === "string") acceptanceIds.add(row.acceptanceId);
  }
  for (const row of plan.tasks) {
    if (named(row.id)) taskIds.add(row.id);
    for (const path of row.files) if (text.includes(path)) files.add(path);
  }
  for (const row of cases) if (named(row.id)) caseIds.add(row.id);
  if (!(files.size || taskIds.size || caseIds.size || requirementIds.size || acceptanceIds.size)) {
    if (payload.task && !payload.task.integration) taskIds.add(payload.task.id);
    else if (scope?.kind === "cases") scope.ids.forEach(id => caseIds.add(id));
    else if (scope?.kind === "requirements") scope.ids.forEach(id => requirementIds.add(id));
    else if (scope?.kind === "files") scope.ids.forEach(path => files.add(path));
    else {
      for (const result of report?.results ?? []) if (result.status === "failed") caseIds.add(result.caseId);
      const matches = plan.tasks.map(task => ({ task, score: judgmentTextScore(task.title + " " + task.description, terms) }))
        .filter(row => row.score >= 2).sort((a, b) => b.score - a.score);
      for (const { task } of matches.slice(0, 3)) taskIds.add(task.id);
      if (plan.tasks.length === 1) taskIds.add(plan.tasks[0]!.id);
    }
  }
  for (const row of cases) if (caseIds.has(row.id) || acceptanceIds.has(row.acceptanceId)) {
    if (row.taskId) taskIds.add(row.taskId);
    acceptanceIds.add(row.acceptanceId);
  }
  const tasks = plan.tasks.filter(row => taskIds.has(row.id) || row.files.some(path => files.has(path))
    || row.requirementIds.some(id => requirementIds.has(id)) || row.acceptanceIds.some(id => acceptanceIds.has(id)));
  const selectedCases = cases.filter(row => caseIds.size ? caseIds.has(row.id) : acceptanceIds.size ? acceptanceIds.has(row.acceptanceId)
    : tasks.some(task => row.taskId === task.id || task.acceptanceIds.includes(row.acceptanceId)));
  const selectedFiles = files.size ? files : new Set(tasks.flatMap(task => task.files));
  if (!selectedFiles.size && issue.kind === "code") selectedFiles.add(plan.entrypoint);
  if (!requirementIds.size && !acceptanceIds.size) for (const task of tasks) task.requirementIds.forEach(id => requirementIds.add(id));
  for (const row of selectedCases) {
    caseIds.add(row.id); acceptanceIds.add(row.acceptanceId);
    if (row.entrypoint) selectedFiles.add(row.entrypoint);
  }
  const architectureSlice = relatedJudgmentDesign(objectFields(design), architecture.requirements, {
    paths: direct.filter(row => row.source === "design").map(row => row.path), text, requirementIds, acceptanceIds });
  const supplement = architectureSlice.relatedPaths.map(path => ({ source: "design", path }));
  function addRows<T>(field: string, entries: T[] | undefined, selected: (row: T) => boolean) {
    entries?.forEach((row, i) => { if (selected(row)) supplement.push({ source: "plan", path: `/${field}/${i}` }); });
  }
  addRows("tasks", plan.tasks, row => tasks.includes(row));
  addRows("cases", plan.cases, row => caseIds.has(row.id));
  addRows("activationCases", plan.activationCases, row => caseIds.has(row.id));
  addRows("activationChecks", plan.activationChecks, row => acceptanceIds.has(row.acceptanceId) || row.caseIds.some(id => caseIds.has(id)));
  const actions = new Set(selectedCases.map(row => row.actionId));
  addRows("application/actions", plan.application?.actions, row => actions.has(row.id) || named(row.id));
  const facts = objectFields(payload.caseFacts), capabilities = objectFields(architecture.runtimeCapabilities);
  const runtimeFacts = Object.fromEntries(Object.entries(capabilities).flatMap(([field, value]) => {
    if (Array.isArray(value)) {
      const rows = value.filter(entry => typeof objectFields(entry).id === "string" && named(String(objectFields(entry).id)));
      return rows.length ? [[field, rows]] : [];
    }
    return named(field) && (typeof value !== "object" || value === null) ? [[field, value]] : [];
  }));
  const scopeIds = scope?.kind === "cases" ? caseIds : scope?.kind === "requirements" ? requirementIds : selectedFiles;
  return { stage: `研发独立评审：${mode}`, groupId, scope: { kind: scope?.kind ?? "whole-object", ids: scope?.ids.filter(id => scopeIds.has(id)) ?? [] }, objection: issue,
    requirements: architectureSlice.requirements, design: { profile: design.profile, state: design.state?.mode ?? null,
      language: design.execution?.language ?? null, hosting: design.execution?.hosting ?? null, page: design.interaction?.page ?? null, operations: design.interaction?.operations ?? null },
    plan: { planHash: payload.planHash, runtime: plan.runtime, entrypoint: plan.entrypoint, summary: plan.summary },
    materials: judgmentMaterials({ plan, design }, direct, supplement), broadReferences: broad,
    acceptanceIndex: architectureSlice.acceptanceIndex, omittedRelatedRows: architectureSlice.omitted,
    code: code ? [...selectedFiles].map(path => codeEvidence(path, code, text)) : [], currentTaskId: payload.task?.id ?? null,
    completedTaskIds: ctx.record.tasks.filter(task => task.status === "verified" && tasks.some(row => row.id === task.id)).map(task => task.id),
    report: report ? { id: report.id, status: report.status, codeHash: report.codeHash, reportHash: hashValue(report),
      totalResults: report.results.length, results: report.results.filter(row => caseIds.has(row.caseId)) } : null,
    runtimeCapabilities: runtimeFacts, failureAcceptanceGuide: FAILURE_ACCEPTANCE_GUIDE, testCapabilities: developmentTestCapabilities(),
    programFacts: { admissionFacts: recordRows(payload.admissionFacts).filter(row => caseIds.has(String(row.caseId))),
      caseFacts: payload.caseFacts ? { planHash: facts.planHash ?? null, scope: facts.scope ?? null, notice: facts.notice ?? null,
        cases: recordRows(facts.cases).filter(row => caseIds.has(String(row.caseId))) } : null },
    routing: { necessityAtLeast: 75, strictnessBelow: 50, otherwise: "pass" },
    instruction: "只判本条争议。按当前任务阶段核对相关要求、代码和实测。未列行和大文件摘录以外的代码不能作为缺失或通过的证据。" };
}
