import type { DevelopmentPlan, DevelopmentReview } from "../contracts/development.mjs";
import type { DevelopmentContext, DevelopmentEvidence, TaskProgress } from "./development-controller-types.mjs";
import type { inspectDevelopmentCode } from "./development-workspace.mjs";
import { judgmentMaterials, judgmentRequirementContext, relatedJudgmentDesign, type JudgmentReference } from "../architecture/architecture-judgment-materials.mjs";
import { containsPath, jevMaterialOverflow, judgmentTerms, judgmentTextScore, recordRows, stringIds } from "../runtime/jev-material.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import { FAILURE_ACCEPTANCE_GUIDE } from "../verification/acceptance-contract.mjs";
import { historicalDevelopmentTestCapabilities as developmentTestCapabilities, developmentTestCapabilities as currentTestCapabilities } from "./development-test-capabilities.mjs";
import { hashValue } from "./development-contract.mjs";
import { probeExcerpt, type ReviewProbeReceipt } from "./development-review-probe.mjs";
import { ownsPageResources } from "./development-context.mjs";
import { pageReviewGuide } from "./development-prompts.mjs";
import type { DevelopmentReviewRound } from "./development-review-round.mjs";

export interface JudgmentPayload { plan: DevelopmentPlan; planHash: string; report?: DevelopmentEvidence; task?: TaskProgress | null;
  admissionFacts?: unknown; caseFacts?: unknown; caseRevision?: { caseId: string; [key: string]: unknown } }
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
      ...(report.pageFindings && { pageFindings: report.pageFindings }),
      totalResults: report.results.length, results: report.results.filter(row => caseIds.has(row.caseId)) } : null,
    runtimeCapabilities: runtimeFacts, failureAcceptanceGuide: FAILURE_ACCEPTANCE_GUIDE, testCapabilities: developmentTestCapabilities(),
    programFacts: { admissionFacts: recordRows(payload.admissionFacts).filter(row => caseIds.has(String(row.caseId))),
      caseFacts: payload.caseFacts ? { planHash: facts.planHash ?? null, scope: facts.scope ?? null, notice: facts.notice ?? null,
        cases: recordRows(facts.cases).filter(row => caseIds.has(String(row.caseId))) } : null },
    routing: { necessityAtLeast: 75, strictnessBelow: 50, otherwise: "pass" },
    instruction: "只判本条争议。按当前任务阶段核对相关要求、代码和实测。未列行和大文件摘录以外的代码不能作为缺失或通过的证据。" };
}

type Design = DevelopmentContext["record"]["architecture"]["design"];
type Named = (id: unknown) => boolean;

function developmentCitations(issue: Issue, plan: DevelopmentPlan, design: Design) {
  const direct: JudgmentReference[] = [], broad: { path: string; count: number }[] = [];
  for (const path of issue.candidatePaths ?? []) {
    const [, field = "", index] = path.split("/");
    const source = Object.hasOwn(design, field) && (issue.kind === "architecture" || !Object.hasOwn(plan, field)) ? "design" : "plan";
    const table = objectFields(source === "design" ? design : plan);
    if (!Object.hasOwn(table, field)) continue;
    const list = table[field];
    if (Array.isArray(list) && index === undefined) broad.push({ path: source + path, count: list.length });
    else if (source === "plan" && plan.application && (path === "/application" || path === "/application/actions")) {
      broad.push({ path: "plan/application/actions", count: plan.application.actions.length });
      if (path === "/application") for (const key of Object.keys(plan.application))
        if (key !== "actions") direct.push({ source, path: "/application/" + key });
    } else direct.push({ source, path });
  }
  return { direct, broad };
}

function confirmedJudgmentContext(context: unknown, named: Named) {
  const source = objectFields(context), belongs = (row: Record<string, unknown>) =>
    named(row.requirementId) || named(row.id) || stringIds(row.requirementIds).some(named) || stringIds(row.quoteIds).some(named);
  const tasks = recordRows(source.taskSources).filter(belongs), choices = recordRows(source.resolvedChoices).filter(belongs);
  const quoteIds = new Set([...tasks, ...choices].flatMap(row => stringIds(row.quoteIds)));
  const quotes = recordRows(source.sourceQuotes).filter(row => named(row.id) || quoteIds.has(String(row.id)));
  let remaining = 4096, omittedRows = 0;
  function compact(rows: Record<string, unknown>[], fields: string[]) {
    const result = [];
    for (const row of rows) {
      if (result.length >= 3 || remaining <= 0) { omittedRows++; continue; }
      const entry: Record<string, unknown> = {};
      for (const key of fields) {
        const value = row[key];
        if (typeof value === "string") {
          entry[key] = value.slice(0, 384).replace(/[\uD800-\uDBFF]$/u, "");
          if (entry[key] !== value) entry.excerpted = true;
        } else if (Array.isArray(value)) {
          entry[key] = stringIds(value).slice(0, 8);
          if (value.length > 8) entry.excerpted = true;
        }
      }
      const bytes = Buffer.byteLength(JSON.stringify(entry));
      if (bytes > remaining) { omittedRows++; continue; }
      result.push(entry); remaining -= bytes;
    }
    return result;
  }
  return { taskSources: compact(tasks, ["requirementId", "kind", "quoteIds", "reason"]),
    resolvedChoices: compact(choices, ["id", "requirementIds", "question", "reason", "quoteIds"]),
    sourceQuotes: compact(quotes, ["id", "messageId", "role", "quote"]), omittedRows };
}

function developmentDesignEvidence(design: Design, requirements: { id: string; text: string }[], issue: Issue, text: string,
  named: Named, direct: JudgmentReference[], requirementIds: Set<string>, acceptanceIds: Set<string>, version: 4 | 5 = 4) {
  const paths = direct.filter(ref => ref.source === "design").map(ref => ref.path);
  for (const [field, list] of Object.entries(design)) for (const [i, row] of recordRows(list).entries()) {
    const path = `/${field}/${i}`;
    if (named(row.id) || paths.some(ref => containsPath(path, ref))
      || field === "failureHandling" && typeof row.scenario === "string" && row.scenario && text.includes(row.scenario)) paths.push(path);
  }
  const cited = (path: string) => paths.some(ref => containsPath(path, ref) || containsPath(ref, path));
  const supplement: JudgmentReference[] = [];
  const add = (path: string) => supplement.push({ source: "design", path });
  const architectureIssue = version === 4 && issue.kind === "architecture";
  const related = relatedJudgmentDesign(objectFields(design), requirements, { text, paths,
    requirementIds: architectureIssue ? requirementIds : new Set(requirementIds), acceptanceIds: new Set(acceptanceIds) });
  paths.forEach(add);
  if (architectureIssue) {
    related.relatedPaths.forEach(add);
    return { supplement, acceptanceIndex: related.acceptanceIndex, summaries: [], omitted: related.omitted };
  }
  const acceptancePaths = design.acceptance.map((_, i) => `/acceptance/${i}`);
  const fullAcceptance = new Set(acceptancePaths.filter(cited));
  if (version === 5) design.acceptance.forEach((row, index) => { if (acceptanceIds.has(row.id)) fullAcceptance.add(acceptancePaths[index]!); });
  if (!fullAcceptance.size) {
    const best = related.relatedPaths.find(path => {
      if (!path.startsWith("/acceptance/")) return false;
      const row = design.acceptance[Number(path.split("/")[2])]!;
      return acceptanceIds.size ? acceptanceIds.has(row.id) : row.requirementIds.some(id => requirementIds.has(id));
    });
    if (best) fullAcceptance.add(best);
  }
  const acceptanceIndex = [];
  for (const [i, row] of design.acceptance.entries()) {
    const path = acceptancePaths[i]!;
    if (fullAcceptance.has(path)) {
      add(path); row.requirementIds.forEach(id => requirementIds.add(id));
    } else if (acceptanceIds.has(row.id) || row.requirementIds.some(id => requirementIds.has(id))) acceptanceIndex.push({ path, id: row.id, kind: row.kind });
  }
  // Only directly named/cited design rows need their complete contracts in a development dispute.
  const summaries = [];
  for (const section of ["components", "steps"] as const) {
    const path = related.relatedPaths.find(path => path.startsWith("/" + section + "/") && !cited(path));
    if (path) {
      const row = design[section][Number(path.split("/")[2])]!;
      const body = "purpose" in row ? row.purpose : row.completion;
      summaries.push({ path, id: row.id, ...("componentId" in row ? { componentId: row.componentId } : {}),
        [section === "components" ? "purpose" : "completion"]: body.slice(0, 160).replace(/[\uD800-\uDBFF]$/u, ""),
        ...(body.length > 160 ? { excerpted: true } : {}) });
    }
  }
  return { supplement, acceptanceIndex, summaries, omitted: {} };
}

export function developmentJudgmentStateV4(ctx: DevelopmentContext, groupId: string, mode: string, issue: Issue, payload: JudgmentPayload,
  code: JudgmentCode, scope?: JudgmentScope) {
  const { plan, report } = payload, { architecture } = ctx.record, { design } = architecture;
  const text = [issue.description, issue.remedy].join(" "), terms = judgmentTerms(text);
  const names = new Set(text.toLowerCase().match(/[a-z0-9_-]+/g));
  names.add(issue.id.toLowerCase());
  const named: Named = id => typeof id === "string" && (names.has(id.toLowerCase()) || terms.has(id.toLowerCase()));
  const { direct, broad } = developmentCitations(issue, plan, design);
  const cited = (source: string, path: string) => direct.some(ref => ref.source === source && containsPath(path, ref.path));
  const files = new Set(issue.files), taskIds = new Set(issue.taskIds);
  const requirementIds = new Set(architecture.requirements.filter(row => named(row.id)).map(row => row.id));
  const acceptanceIds = new Set(design.acceptance.filter((row, i) => named(row.id) || cited("design", `/acceptance/${i}`)).map(row => row.id));
  const obligations = recordRows(architecture.deferredVerifications?.issues);
  for (const row of obligations) if (named(row.id) && typeof row.requirementId === "string") requirementIds.add(row.requirementId);
  for (const [i, row] of design.coverage.entries()) if (cited("design", `/coverage/${i}`)) requirementIds.add(row.requirementId);

  const caseIndex = (["cases", "activationCases"] as const).flatMap(section => (plan[section] ?? []).map((row, index) =>
    ({ section, index, id: row.id, taskId: row.taskId ?? null, acceptanceId: row.acceptanceId,
      kind: row.kind ?? (plan.runtime === "node-json" ? "node-json" : "action"), actionId: row.actionId ?? null, entrypoint: row.entrypoint ?? null })));
  const actionIndex = (plan.application?.actions ?? []).map((row, index) => ({ index, id: row.id, entrypoint: plan.application!.entrypoint }));
  const actionIds = new Set(actionIndex.filter(row => named(row.id) || cited("plan", `/application/actions/${row.index}`)).map(row => row.id));
  const caseIds = new Set(caseIndex.filter(row => named(row.id) || cited("plan", `/${row.section}/${row.index}`)).map(row => row.id));
  const checks = plan.activationChecks ?? [];
  for (const [i, row] of checks.entries()) if (cited("plan", `/activationChecks/${i}`)) {
    acceptanceIds.add(row.acceptanceId); row.caseIds.forEach(id => caseIds.add(id));
  }
  for (const row of caseIndex) if (caseIds.has(row.id)) {
    if (row.taskId) taskIds.add(row.taskId);
    acceptanceIds.add(row.acceptanceId);
  }

  const owners = new Map<string, Set<string>>();
  for (const [i, task] of plan.tasks.entries()) {
    if (named(task.id) || cited("plan", `/tasks/${i}`)) taskIds.add(task.id);
    for (const path of task.files) {
      const ids = owners.get(path) ?? new Set<string>();
      owners.set(path, ids.add(task.id));
      if (text.includes(path)) files.add(path);
    }
  }
  if (!(files.size || taskIds.size || caseIds.size || actionIds.size || requirementIds.size || acceptanceIds.size)) {
    if (payload.task && !payload.task.integration) taskIds.add(payload.task.id);
    else if (scope?.kind === "requirements") scope.ids.forEach(id => requirementIds.add(id));
    else if (scope?.kind === "files") scope.ids.forEach(path => files.add(path));
    else if (scope?.kind !== "cases") {
      const ranked = plan.tasks.map(task => ({ task, score: judgmentTextScore(task.title + " " + task.description, terms) }))
        .filter(row => row.score >= 2).sort((a, b) => b.score - a.score);
      ranked.slice(0, 3).forEach(({ task }) => taskIds.add(task.id));
    }
  }
  for (const path of files) {
    const ids = owners.get(path);
    if (path !== plan.entrypoint && ids?.size === 1) ids.forEach(id => taskIds.add(id));
  }
  const entrypointOwners = owners.get(plan.entrypoint);
  if (!taskIds.size && files.has(plan.entrypoint) && entrypointOwners?.size === 1) entrypointOwners.forEach(id => taskIds.add(id));
  if (!taskIds.size) {
    for (const task of plan.tasks) if (task.requirementIds.some(id => requirementIds.has(id)) || task.acceptanceIds.some(id => acceptanceIds.has(id)))
      taskIds.add(task.id);
    if (!taskIds.size && payload.task && !payload.task.integration) taskIds.add(payload.task.id);
    if (!taskIds.size && plan.tasks.length === 1) taskIds.add(plan.tasks[0]!.id);
  }
  if (!caseIds.size && scope?.kind === "cases") {
    const taskAcceptances = new Set(plan.tasks.filter(row => taskIds.has(row.id)).flatMap(row => row.acceptanceIds));
    for (const row of caseIndex) if (scope.ids.includes(row.id) && (acceptanceIds.size ? acceptanceIds.has(row.acceptanceId)
      : !taskIds.size || (row.taskId ? taskIds.has(row.taskId) : taskAcceptances.has(row.acceptanceId)))) caseIds.add(row.id);
  }
  for (const row of report?.results ?? []) if (row.status === "failed") caseIds.add(row.caseId);
  const selectedCases = caseIndex.filter(row => caseIds.has(row.id));
  for (const row of selectedCases) {
    acceptanceIds.add(row.acceptanceId);
    if (row.taskId) taskIds.add(row.taskId);
    if (row.actionId) actionIds.add(row.actionId);
  }
  const tasks = plan.tasks.filter(row => taskIds.has(row.id));
  if (!requirementIds.size && !acceptanceIds.size) for (const row of tasks) row.requirementIds.forEach(id => requirementIds.add(id));
  for (const row of design.acceptance) if (acceptanceIds.has(row.id)) row.requirementIds.forEach(id => requirementIds.add(id));
  const designEvidence = developmentDesignEvidence(design, architecture.requirements, issue, text, named, direct, requirementIds, acceptanceIds);
  const matchedObligations = obligations.filter(row => named(row.id) || requirementIds.has(String(row.requirementId))
    || stringIds(row.requirementIds).some(id => requirementIds.has(id)));
  for (const row of matchedObligations) if (typeof row.requirementId === "string") requirementIds.add(row.requirementId);
  const projected = judgmentRequirementContext(null, { issues: matchedObligations }, requirementIds, [], []).deferredVerifications;
  const deferredVerifications = projected.map(row => {
    const fields = objectFields(row), decision = row.stageDecision;
    if (named(fields.id) || named(fields.requirementId) || typeof decision?.reason !== "string" || decision.reason.length <= 160) return row;
    return { ...row, stageDecision: { stage: decision.stage, reason: decision.reason.slice(0, 160).replace(/[\uD800-\uDBFF]$/u, ""), excerpted: true } };
  });
  const supplement = designEvidence.supplement;
  const add = (path: string) => supplement.push({ source: "plan", path });
  plan.tasks.forEach((row, i) => { if (taskIds.has(row.id)) add(`/tasks/${i}`); });
  selectedCases.forEach(row => add(`/${row.section}/${row.index}`));
  checks.forEach((row, i) => { if (cited("plan", `/activationChecks/${i}`) || row.caseIds.some(id => caseIds.has(id))) add(`/activationChecks/${i}`); });
  for (const row of actionIndex) if (actionIds.has(row.id)) add(`/application/actions/${row.index}`);

  const selectedFiles = files.size ? files : new Set(tasks.flatMap(task => task.files));
  for (const row of selectedCases) if (row.entrypoint) selectedFiles.add(row.entrypoint);
  if (!selectedFiles.size && issue.kind === "code") selectedFiles.add(plan.entrypoint);
  const scopeIds = scope?.kind === "cases" ? caseIds : scope?.kind === "requirements" ? requirementIds : selectedFiles;
  const runtimeFacts = Object.fromEntries(Object.entries(objectFields(architecture.runtimeCapabilities)).flatMap(([field, value]) => {
    if (!Array.isArray(value)) return named(field) && (typeof value !== "object" || value === null) ? [[field, value]] : [];
    const rows = value.filter(row => named(objectFields(row).id));
    return rows.length ? [[field, rows]] : [];
  }));
  const facts = objectFields(payload.caseFacts);
  return { stage: `研发独立评审：${mode}`, groupId, scope: { kind: scope?.kind ?? "whole-object", ids: scope?.ids.filter(id => scopeIds.has(id)) ?? [] },
    objection: issue, requirements: architecture.requirements.filter(row => requirementIds.has(row.id)), deferredVerifications,
    confirmedRequirementContext: confirmedJudgmentContext(architecture.confirmedRequirementContext, named),
    design: { profile: design.profile, state: design.state?.mode ?? null, language: design.execution?.language ?? null,
      hosting: design.execution?.hosting ?? null, page: design.interaction?.page ?? null, operations: design.interaction?.operations ?? null,
      related: designEvidence.summaries },
    plan: { planHash: payload.planHash, runtime: plan.runtime, entrypoint: plan.entrypoint,
      ...(!tasks.length && !caseIds.size && !direct.length ? { summary: plan.summary } : {}) }, caseIndex, actionIndex,
    materials: judgmentMaterials({ plan, design }, direct, supplement), broadReferences: broad,
    acceptanceIndex: designEvidence.acceptanceIndex, omittedRelatedRows: designEvidence.omitted,
    code: code ? [...selectedFiles].map(path => codeEvidence(path, code, text)) : [], currentTaskId: payload.task?.id ?? null,
    completedTaskIds: ctx.record.tasks.filter(row => row.status === "verified" && taskIds.has(row.id)).map(row => row.id),
    report: report ? { id: report.id, status: report.status, codeHash: report.codeHash, reportHash: hashValue(report),
      ...(report.pageFindings && { pageFindings: report.pageFindings }),
      totalResults: report.results.length, results: report.results.filter(row => caseIds.has(row.caseId)) } : null,
    runtimeCapabilities: runtimeFacts, failureAcceptanceGuide: FAILURE_ACCEPTANCE_GUIDE, testCapabilities: developmentTestCapabilities(),
    programFacts: { admissionFacts: recordRows(payload.admissionFacts).filter(row => caseIds.has(String(row.caseId))),
      caseFacts: payload.caseFacts ? { planHash: facts.planHash ?? null, scope: facts.scope ?? null,
        generatedCodeExecuted: facts.generatedCodeExecuted ?? null, hostCallsExecuted: facts.hostCallsExecuted ?? null,
        cases: recordRows(facts.cases).filter(row => caseIds.has(String(row.caseId))) } : null },
    routing: { necessityAtLeast: 75, strictnessBelow: 50, otherwise: "pass" },
    instruction: "只判本条争议。用例和动作索引列出全计划。程序测量区分输入、替身和真实执行报告，未附正文不能作为缺失或通过的证据。" };
}

function compactCaseMeasurements(row: Record<string, unknown>) {
  const original = objectFields(row.input);
  if (original.status !== "measured") return row;
  const input = { ...original };
  for (const field of ["sourceText", "canonicalJson"]) {
    const measured = objectFields(input[field]);
    if (typeof measured.sha256 === "string" && measured.sha256 === input.sha256 && measured.utf8Bytes === input.utf8Bytes) {
      input.utf16Units = measured.utf16Units;
      delete input[field];
    }
  }
  if (objectFields(input.arrayLengths).total === 0) delete input.arrayLengths;
  const embedded = objectFields(input.embeddedTexts);
  if (Array.isArray(embedded.entries)) input.embeddedTexts = { ...embedded, entries: recordRows(embedded.entries).map(entry => {
    const parsed = objectFields(entry.parsedJson);
    if (objectFields(parsed.arrayLengths).total !== 0) return entry;
    const { arrayLengths, ...measurements } = parsed;
    return { ...entry, parsedJson: measurements };
  }) };
  if (objectFields(input.taskEnvelope).status === "not_measured") delete input.taskEnvelope;
  return { ...row, input };
}

// Keep literal case values addressable even when several frozen mocks contain the same large fixture.
// Null is a reference only at a path explicitly listed in repeatedValues; ordinary null inputs stay literal.
function caseValueProjection() {
  const retained = new Map<string, string>();
  const repeatedValues: Record<string, string> = {};
  function project(value: unknown, path: string): unknown {
    if (value === null || typeof value !== "object" && typeof value !== "string") return value;
    const json = JSON.stringify(value);
    if (json.length < 120) return value;
    const previous = retained.get(json);
    if (previous && json.length > path.length + previous.length + 16) {
      repeatedValues[path] = previous;
      return null;
    }
    if (!previous) retained.set(json, path);
    if (Array.isArray(value)) return value.map((child, i) => project(child, path + "/" + i));
    if (typeof value === "string") return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
      project(child, path + "/" + key.replace(/~/g, "~0").replace(/\//g, "~1"))]));
  }
  return { project, repeatedValues };
}

export function developmentJudgmentStateV5(ctx: DevelopmentContext, groupId: string, mode: string, issue: Issue, payload: JudgmentPayload,
  code: JudgmentCode, scope?: JudgmentScope) {
  // The v4 selector resolves plan pointers, failed cases and file ownership. Its material values are references,
  // so refining that selection here neither copies nor serializes indirect design rows.
  const base = developmentJudgmentStateV4(ctx, groupId, mode, issue, payload, code, scope);
  const { architecture } = ctx.record, { design } = architecture, { plan } = payload;
  const text = [issue.description, issue.remedy].join(" ");
  const names = new Set([...judgmentTerms(text), ...(text.toLowerCase().match(/[a-z0-9_-]+/g) ?? []), issue.id.toLowerCase()]);
  const named: Named = id => typeof id === "string" && names.has(id.toLowerCase());
  const planMaterials = base.materials.filter(ref => ref.source === "plan");
  const acceptanceIds = new Set<string>();
  for (const { path } of planMaterials) {
    const [, section, index] = path.split("/");
    if (section !== "cases" && section !== "activationCases" && section !== "activationChecks") continue;
    const id = plan[section]?.[Number(index)]?.acceptanceId;
    if (id) acceptanceIds.add(id);
  }
  const { direct } = developmentCitations(issue, plan, design);
  const designEvidence = developmentDesignEvidence(design, architecture.requirements, issue, text, named, direct,
    new Set(base.requirements.map(row => row.id)), acceptanceIds, 5);
  const { project, repeatedValues } = caseValueProjection();
  const projectedPlan = planMaterials.map(ref => /^\/(cases|activationCases)\/\d+(?:\/|$)/u.test(ref.path)
    ? { ...ref, value: project(ref.value, "plan" + ref.path) } : ref);
  const materials = [...projectedPlan, ...judgmentMaterials({ design }, direct.filter(ref => ref.source === "design"), designEvidence.supplement)];
  const architectureDispute = issue.kind === "architecture";
  const requirements = architectureDispute ? architecture.requirements : base.requirements;
  const deferredVerifications = architectureDispute ? judgmentRequirementContext(null, architecture.deferredVerifications,
    new Set(requirements.map(row => row.id)), [], []).deferredVerifications : base.deferredVerifications;
  const facts = base.programFacts.caseFacts;
  const caseFacts = facts && { ...facts, cases: facts.cases.map((row, index) => {
    const compact = compactCaseMeasurements(row);
    return project(compact, "caseFacts/cases/" + index);
  }) };
  return { ...base, requirements, deferredVerifications, design: { ...base.design, related: designEvidence.summaries },
    materials, acceptanceIndex: design.acceptance.map(({ id, kind }, index) => ({ path: "/acceptance/" + index, id, kind })),
    omittedRelatedRows: designEvidence.omitted,
    caseIndex: { cases: plan.cases.map(row => row.id), activationCases: (plan.activationCases ?? []).map(row => row.id) },
    testCapabilities: currentTestCapabilities({ frozenJudgmentV5: true }),
    programFacts: { ...base.programFacts, caseFacts }, ...(Object.keys(repeatedValues).length ? { repeatedValues } : {}),
    instruction: "只判本条争议。用例索引按原组原下标列出编号。repeatedValues 将 plan 或 caseFacts 中标记位置的 null 指回本包内完全相同的值，按路径还原。用例输入省略的同摘要来源或规范文本与 input 字节相同，省略的数组计数为零、信封未测量。原文和实测按争议选取，未附正文不能作为缺失或通过的证据。" };
}

function judgmentReviewRound(round: DevelopmentReviewRound | undefined, issue: Issue) {
  if (!round) return null;
  if (Buffer.byteLength(JSON.stringify(round)) <= 4096) return round;
  const files = new Set(issue.files), tasks = new Set(issue.taskIds);
  const relevance = (row: DevelopmentReviewRound["priorBlockingIssues"][number]) =>
    Number(row.id === issue.id) * 4 + Number(row.files.some(path => files.has(path))) * 2 + Number(row.taskIds.some(id => tasks.has(id)));
  const prior = [...round.priorBlockingIssues].sort((a, b) => relevance(b) - relevance(a)).slice(0, 4);
  const within = <T,>(rows: T[], bytes: number) => rows.filter(row => {
    const size = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (size > bytes) return false;
    bytes -= size; return true;
  });
  return { round: round.round, isReReview: round.isReReview, excerpted: true,
    priorIssueCount: round.priorBlockingIssues.length, changedFileCount: round.changedFiles?.length ?? null,
    changedFiles: round.changedFiles && within(round.changedFiles.filter(path => files.has(path)), 768),
    priorBlockingIssues: within(prior.map(row => ({ id: row.id, kind: row.kind, taskIds: within(row.taskIds.filter(id => tasks.has(id)), 160),
      files: within(row.files.filter(path => files.has(path)), 256), description: probeExcerpt(row.description, 256), remedy: probeExcerpt(row.remedy, 192) })), 3000) };
}

export function pageJudgmentMaterials(state: ReturnType<typeof developmentJudgmentStateV6>, mode: string, payload: JudgmentPayload) {
  const page = payload.plan.application!.page!;
  if (mode === "task" && payload.task && !ownsPageResources(payload.task, page))
    return { ...state, testCapabilities: currentTestCapabilities({ hostedPage: false }) };
  const checks = { browserChecks: page.browserChecks, assistantCheck: page.assistantCheck,
    ...(page.requiredVisual && { requiredVisual: page.requiredVisual }) };
  const pageAcceptance = Buffer.byteLength(JSON.stringify(checks)) <= 4096 ? checks : {
    stepCount: page.browserChecks?.length, assistant: page.assistantCheck?.expectAction ?? Boolean(page.assistantCheck),
    notice: "此处仅列规模和助手职责，具体争议以 materials 中引用的冻结计划字段为准。" };
  return { ...state, testCapabilities: currentTestCapabilities(), pageReview: pageReviewGuide(mode), pageAcceptance };
}

export function developmentJudgmentStateV6(ctx: DevelopmentContext, groupId: string, mode: string, issue: Issue, payload: JudgmentPayload,
  code: JudgmentCode, scope: JudgmentScope | undefined, probes: ReviewProbeReceipt[], round?: DevelopmentReviewRound) {
  const base = developmentJudgmentStateV5(ctx, groupId, mode, issue, payload, code, scope);
  return { ...base, reviewerProbes: probes.map(row => ({ ...row, codeHash: code?.hash ?? null,
    outputExcerpt: row.outputExcerpt === null ? null : probeExcerpt(row.outputExcerpt, 768) })), reviewRound: judgmentReviewRound(round, issue) };
}

export interface DevelopmentJudgmentAnchors {
  directFiles: ReadonlySet<string>;
  directTaskIds: ReadonlySet<string>;
  citedCaseIds: ReadonlySet<string>;
  failedCaseIds: ReadonlySet<string>;
  citedActionIds: ReadonlySet<string>;
  directPaths: ReadonlySet<string>;
  namedIds: ReadonlySet<string>;
}

function compactReportResult(row: DevelopmentEvidence["results"][number], directCited: boolean) {
  const fields = objectFields(row);
  const passed = row.status === "passed";
  if (directCited && !passed) return row;
  const limit = passed && !directCited ? 256 : 2048;
  const next: Record<string, unknown> = { ...row };
  let excerpted = false;
  for (const field of ["input", "stdout", "stderr"] as const) {
    const value = fields[field];
    if (typeof value !== "string") continue;
    const bytes = Buffer.byteLength(value);
    if (bytes > limit) {
      next[field] = probeExcerpt(value, limit);
      next[`${field}Bytes`] = bytes;
      excerpted = true;
    }
  }
  if (excerpted) next.excerpted = true;
  return next as DevelopmentEvidence["results"][number];
}

export function developmentJudgmentStateV7(ctx: DevelopmentContext, groupId: string, mode: string, issue: Issue, payload: JudgmentPayload,
  code: JudgmentCode, scope: JudgmentScope | undefined, probes: ReviewProbeReceipt[], round?: DevelopmentReviewRound) {
  const base = developmentJudgmentStateV6(ctx, groupId, mode, issue, payload, code, scope, probes, round);
  const { plan, report } = payload, { design } = ctx.record.architecture;
  const text = [issue.description, issue.remedy].join(" "), terms = judgmentTerms(text);
  const names = new Set([...terms, ...(text.toLowerCase().match(/[a-z0-9_-]+/g) ?? []), issue.id.toLowerCase()]);
  const named: Named = id => typeof id === "string" && names.has(id.toLowerCase());
  const { direct } = developmentCitations(issue, plan, design);
  const directPaths = new Set(direct.filter(ref => ref.source === "plan").map(ref => ref.path));
  const cited = (path: string) => direct.some(ref => ref.source === "plan" && containsPath(path, ref.path));

  const caseRows = (["cases", "activationCases"] as const).flatMap(section => (plan[section] ?? []).map((row, index) => ({
    section, index, path: `/${section}/${index}`, id: row.id, taskId: row.taskId ?? null, actionId: row.actionId ?? null, entrypoint: row.entrypoint ?? null,
  })));
  const citedCaseIds = new Set<string>();
  for (const row of caseRows) if (cited(row.path)) citedCaseIds.add(row.id);
  for (const [i, check] of (plan.activationChecks ?? []).entries()) if (cited(`/activationChecks/${i}`)) check.caseIds.forEach(id => citedCaseIds.add(id));
  const failedCaseIds = new Set((report?.results ?? []).filter(row => row.status !== "passed").map(row => row.caseId));
  const passedCaseIds = new Set((report?.results ?? []).filter(row => row.status === "passed").map(row => row.caseId));

  const directFiles = new Set(issue.files);
  const owners = new Map<string, Set<string>>();
  const directTaskIds = new Set(issue.taskIds);
  for (const [i, task] of plan.tasks.entries()) {
    if (named(task.id) || cited(`/tasks/${i}`)) directTaskIds.add(task.id);
    for (const path of task.files) {
      const ids = owners.get(path) ?? new Set<string>();
      owners.set(path, ids.add(task.id));
      if (text.includes(path)) directFiles.add(path);
    }
  }
  for (const path of directFiles) {
    const ids = owners.get(path);
    if (path !== plan.entrypoint && ids?.size === 1) ids.forEach(id => directTaskIds.add(id));
  }
  for (const row of caseRows) {
    if (!row.taskId) continue;
    // Passed cases only mentioned in prose must not pull unrelated tasks or their source files into the review packet.
    if (citedCaseIds.has(row.id) || failedCaseIds.has(row.id) || named(row.id) && !passedCaseIds.has(row.id)) directTaskIds.add(row.taskId);
  }
  if (!directTaskIds.size && payload.task && !payload.task.integration) directTaskIds.add(payload.task.id);

  const actionRows = (plan.application?.actions ?? []).map((row, index) => ({ index, path: `/application/actions/${index}`, id: row.id }));
  const citedActionIds = new Set(actionRows.filter(row => named(row.id) || cited(row.path)).map(row => row.id));
  for (const row of caseRows) if (row.actionId && (citedCaseIds.has(row.id) || failedCaseIds.has(row.id))) citedActionIds.add(row.actionId);

  const selectedFiles = new Set<string>();
  if (issue.kind === "environment" && !directFiles.size) {
    // Environment issues without explicit file references do not fan out task source files.
  } else if (directFiles.size) {
    directFiles.forEach(path => selectedFiles.add(path));
    for (const row of caseRows) if (row.entrypoint && (citedCaseIds.has(row.id) || failedCaseIds.has(row.id))) selectedFiles.add(row.entrypoint);
  } else {
    for (const task of plan.tasks) if (directTaskIds.has(task.id)) task.files.forEach(path => selectedFiles.add(path));
    for (const row of caseRows) if (row.entrypoint && (citedCaseIds.has(row.id) || failedCaseIds.has(row.id))) selectedFiles.add(row.entrypoint);
    if (!selectedFiles.size && issue.kind === "code") selectedFiles.add(plan.entrypoint);
  }

  const trimmedMaterials = base.materials.filter(ref => {
    if (ref.source !== "plan" || directPaths.has(ref.path)) return true;
    const [, section, indexText] = ref.path.split("/"), index = Number(indexText);
    if (section === "tasks" && directTaskIds.size && Number.isInteger(index)) {
      const task = plan.tasks[index];
      return !task || directTaskIds.has(task.id);
    }
    if (section === "application" && ref.path.startsWith("/application/actions/")) {
      const actionIndex = Number(ref.path.split("/")[3]);
      const action = plan.application?.actions[actionIndex];
      return !action || citedActionIds.has(action.id);
    }
    return true;
  });

  const compactedReport = base.report ? {
    ...base.report,
    results: base.report.results.map(row => compactReportResult(row, citedCaseIds.has(row.caseId))),
  } : null;

  const state = {
    ...base,
    materials: trimmedMaterials,
    code: code ? [...selectedFiles].map(path => codeEvidence(path, code, text)) : [],
    report: compactedReport,
    instruction: base.instruction + " 未指明源码的环境类阻断不附无关代码文件；已通过用例的输出仅保留短摘录，完整列表见索引。",
  };
  const anchors: DevelopmentJudgmentAnchors = { directFiles, directTaskIds, citedCaseIds, failedCaseIds, citedActionIds, directPaths, namedIds: names };
  return { state, anchors };
}

function resolveRepeatedValues(state: Record<string, unknown>) {
  const repeated = objectFields(state.repeatedValues);
  const entries = Object.entries(repeated).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  if (!entries.length) return;
  const materials = recordRows(state.materials);
  const caseMap = new Map<string, unknown>();
  for (const ref of materials) {
    if (ref.source === "plan" && typeof ref.path === "string" && /^\/(?:cases|activationCases)\/\d+(?:\/|$)/u.test(ref.path)) {
      caseMap.set("plan" + ref.path, ref.value);
    }
  }
  const caseFactsCases = objectFields(objectFields(state.programFacts).caseFacts).cases;
  const readPointer = (fullPath: string): unknown => {
    const parts = fullPath.split("/").map(part => part.replace(/~1/g, "/").replace(/~0/g, "~"));
    if (parts[0] === "caseFacts" && parts[1] === "cases" && Array.isArray(caseFactsCases)) {
      let cur: unknown = caseFactsCases;
      for (const key of parts.slice(2)) {
        if (cur === null || typeof cur !== "object") return undefined;
        cur = Array.isArray(cur) ? cur[Number(key)] : objectFields(cur)[key];
      }
      return cur;
    }
    for (const [rootPath, rootValue] of caseMap.entries()) {
      if (fullPath === rootPath) return rootValue;
      if (fullPath.startsWith(rootPath + "/")) {
        let cur: unknown = rootValue;
        for (const key of fullPath.slice(rootPath.length + 1).split("/").map(part => part.replace(/~1/g, "/").replace(/~0/g, "~"))) {
          if (cur === null || typeof cur !== "object") return undefined;
          cur = Array.isArray(cur) ? cur[Number(key)] : objectFields(cur)[key];
        }
        return cur;
      }
    }
    return undefined;
  };
  const writePointer = (fullPath: string, value: unknown) => {
    const rawParts = fullPath.split("/");
    const lastKey = rawParts.pop()!.replace(/~1/g, "/").replace(/~0/g, "~");
    const parent = readPointer(rawParts.join("/"));
    if (parent && typeof parent === "object") {
      if (Array.isArray(parent)) parent[Number(lastKey)] = structuredClone(value);
      else (parent as Record<string, unknown>)[lastKey] = structuredClone(value);
    }
  };
  for (const [targetPath, sourcePath] of entries) {
    const sourceValue = readPointer(sourcePath);
    if (sourceValue !== undefined) writePointer(targetPath, sourceValue);
  }
  delete state.repeatedValues;
}

function summarizeCaseForBudget(value: unknown) {
  const row = objectFields(value);
  return {
    id: row.id ?? null,
    ...(row.taskId !== undefined ? { taskId: row.taskId } : {}),
    acceptanceId: row.acceptanceId ?? null,
    ...(row.kind !== undefined ? { kind: row.kind } : {}),
    ...(row.actionId !== undefined ? { actionId: row.actionId } : {}),
    ...(row.entrypoint !== undefined ? { entrypoint: row.entrypoint } : {}),
    ...(Array.isArray(row.mocks) ? { mocksCount: row.mocks.length } : {}),
    ...(Array.isArray(row.assertions) ? { assertionCount: row.assertions.length } : {}),
    detailsOmittedForBudget: true,
  };
}

function rebuildBudgetedCaseMaterials(state: Record<string, unknown>, dropCaseIds: ReadonlySet<string>,
  summarizeCaseIds: ReadonlySet<string>, directPaths: ReadonlySet<string>, omitted: string[], plan?: DevelopmentPlan) {
  resolveRepeatedValues(state);
  const { project, repeatedValues } = caseValueProjection();
  if (Array.isArray(state.materials)) {
    const nextMaterials: unknown[] = [];
    for (const item of state.materials) {
      const ref = objectFields(item);
      const path = String(ref.path ?? "");
      const match = ref.source === "plan" ? /^\/(cases|activationCases)\/(\d+)(?:\/|$)/u.exec(path) : null;
      if (!match) { nextMaterials.push(item); continue; }
      const section = match[1] as "cases" | "activationCases", index = Number(match[2]);
      const planRow = plan?.[section]?.[index];
      const caseId = typeof planRow?.id === "string" ? planRow.id : typeof objectFields(ref.value).id === "string" ? String(objectFields(ref.value).id) : "";
      const exactRow = path === `/${section}/${index}`;
      if (caseId && dropCaseIds.has(caseId) && !directPaths.has(path)) {
        omitted.push(`plan${path}`);
        continue;
      }
      if (caseId && summarizeCaseIds.has(caseId) && exactRow && !directPaths.has(path)) {
        omitted.push(`plan${path}:details`);
        nextMaterials.push({ ...ref, value: summarizeCaseForBudget(ref.value) });
        continue;
      }
      nextMaterials.push({ ...ref, value: project(ref.value, "plan" + path) });
    }
    state.materials = nextMaterials;
  }
  const programFacts = objectFields(state.programFacts);
  const caseFacts = objectFields(programFacts.caseFacts);
  if (Array.isArray(caseFacts.cases)) {
    const kept = caseFacts.cases.filter(row => {
      const id = String(objectFields(row).caseId ?? "");
      return !(dropCaseIds.has(id) || summarizeCaseIds.has(id));
    });
    caseFacts.cases = kept.map((row, index) => project(row, "caseFacts/cases/" + index));
  }
  if (Object.keys(repeatedValues).length) state.repeatedValues = repeatedValues;
  else delete state.repeatedValues;
}

function stripReportResultDetails(row: Record<string, unknown>, stdoutLimit?: number) {
  const { input: _input, expected: _expected, fixtures: _fixtures, mockCalls, ...rest } = row;
  const next: Record<string, unknown> = {
    ...rest,
    ...(Array.isArray(mockCalls) ? { mockCallCount: mockCalls.length } : {}),
    detailsOmittedForBudget: true,
  };
  if (stdoutLimit !== undefined) {
    for (const field of ["stdout", "stderr"] as const) {
      const val = next[field];
      if (typeof val === "string" && Buffer.byteLength(val) > stdoutLimit) {
        next[field] = probeExcerpt(val, stdoutLimit);
        next[`${field}Bytes`] ??= Buffer.byteLength(val);
        next.excerpted = true;
      }
    }
  }
  return next;
}

export function fitDevelopmentJudgmentV7<T extends Record<string, unknown>>(input: T, questions: unknown, anchors: DevelopmentJudgmentAnchors,
  plan?: DevelopmentPlan, scope?: JudgmentScope): T {
  if (!jevMaterialOverflow(input, questions)) return input;
  const state = structuredClone(input) as Record<string, unknown>;
  const omitted: string[] = [];
  const fits = () => !jevMaterialOverflow(omitted.length ? { ...state, omittedIndirectEvidence: omitted } : state, questions);

  // 1. Shed indirect code files not explicitly named in issue.files or description.
  if (Array.isArray(state.code) && !fits()) {
    const kept: unknown[] = [];
    for (const item of state.code) {
      const path = String(objectFields(item).path ?? "");
      if (anchors.directFiles.has(path)) kept.push(item);
      else omitted.push(`code:${path}`);
    }
    state.code = kept;
  }

  // 2. Strip stdout/input excerpts from passed report results not directly cited.
  if (state.report && typeof state.report === "object" && !fits()) {
    const rep = objectFields(state.report);
    if (Array.isArray(rep.results)) {
      rep.results = rep.results.map(item => {
        const row = objectFields(item);
        const caseId = String(row.caseId ?? "");
        if (row.status !== "passed" || anchors.citedCaseIds.has(caseId)) return item;
        omitted.push(`report:${caseId}`);
        return { caseId, taskId: row.taskId ?? null, acceptanceId: row.acceptanceId ?? null,
          status: row.status, exitCode: row.exitCode ?? null, reason: row.reason ?? "", outputOmittedForBudget: true };
      });
    }
  }

  // 3. Shed prose-only passed case definitions (keep directly cited & failed cases; all IDs remain in caseIndex).
  if (Array.isArray(state.materials) && !fits()) {
    const kept: unknown[] = [];
    for (const item of state.materials) {
      const ref = objectFields(item);
      const path = String(ref.path ?? "");
      const value = objectFields(ref.value);
      const caseId = typeof value.id === "string" ? value.id : "";
      if (ref.source === "plan" && /^\/(?:cases|activationCases)\/\d+$/u.test(path)
        && !anchors.directPaths.has(path) && !anchors.citedCaseIds.has(caseId) && !anchors.failedCaseIds.has(caseId)) {
        omitted.push(`plan${path}`);
      } else kept.push(item);
    }
    state.materials = kept;
  }

  // 4. Shed non-directly-cited action schemas (actionIndex still lists all actions).
  if (Array.isArray(state.materials) && !fits()) {
    const kept: unknown[] = [];
    for (const item of state.materials) {
      const ref = objectFields(item);
      const path = String(ref.path ?? "");
      if (ref.source === "plan" && path.startsWith("/application/actions/") && !anchors.directPaths.has(path)) {
        omitted.push(`plan${path}`);
      } else kept.push(item);
    }
    state.materials = kept;
  }

  // 5. Shed indirect task definitions not explicitly named in issue.taskIds or candidatePaths.
  if (Array.isArray(state.materials) && !fits()) {
    const kept: unknown[] = [];
    for (const item of state.materials) {
      const ref = objectFields(item);
      const path = String(ref.path ?? "");
      const taskId = typeof objectFields(ref.value).id === "string" ? String(objectFields(ref.value).id) : "";
      if (ref.source === "plan" && /^\/tasks\/\d+$/u.test(path) && !anchors.directPaths.has(path) && !anchors.directTaskIds.has(taskId)) {
        omitted.push(`plan${path}`);
      } else kept.push(item);
    }
    state.materials = kept;
  }

  // 6. Shed indirect design summaries and un-named deferred verifications.
  if (!fits()) {
    const design = objectFields(state.design);
    if (Array.isArray(design.related) && design.related.length) {
      design.related = [];
      omitted.push("design:related");
    }
    if (Array.isArray(state.deferredVerifications) && state.deferredVerifications.length) {
      const kept = state.deferredVerifications.filter(item => {
        const id = String(objectFields(item).id ?? "").toLowerCase();
        return id && anchors.namedIds.has(id);
      });
      if (kept.length !== state.deferredVerifications.length) {
        state.deferredVerifications = kept;
        omitted.push("deferredVerifications:indirect");
      }
    }
  }

  // 7. Only packets previously rejected before the first request reach this fallback, keeping issued v10 receipts reproducible.
  if (anchors.failedCaseIds.size && !fits()) {
    const indirectFailed = new Set([...anchors.failedCaseIds].filter(id => !anchors.citedCaseIds.has(id)
      && !anchors.namedIds.has(id.toLowerCase()) && !(scope?.kind === "cases" && scope.ids.includes(id))));
    if (indirectFailed.size) {
      rebuildBudgetedCaseMaterials(state, indirectFailed, new Set(), anchors.directPaths, omitted, plan);
      const rep = objectFields(state.report);
      if (Array.isArray(rep.results)) {
        rep.results = rep.results.map(item => {
          const row = objectFields(item);
          return indirectFailed.has(String(row.caseId ?? "")) ? stripReportResultDetails(row) : item;
        });
      }
      if (typeof state.instruction === "string") {
        state.instruction += " 跨组未引用的失败保留结果及报告指纹，未附输入、断言和替身细节。相同报错不能证明同一原因。";
      }
    }
  }

  // 8. Secondary fallback when batch failures within the current group or prose still exceed budget (never truncates candidatePaths).
  if (!fits()) {
    const summarizeCases = new Set<string>();
    if (Array.isArray(state.materials)) {
      for (const item of state.materials) {
        const ref = objectFields(item);
        const path = String(ref.path ?? "");
        const match = ref.source === "plan" ? /^\/(cases|activationCases)\/(\d+)$/u.exec(path) : null;
        if (!match || anchors.directPaths.has(path)) continue;
        const section = match[1] as "cases" | "activationCases", index = Number(match[2]);
        const planRow = plan?.[section]?.[index];
        const caseId = typeof planRow?.id === "string" ? planRow.id : typeof objectFields(ref.value).id === "string" ? String(objectFields(ref.value).id) : "";
        if (caseId) summarizeCases.add(caseId);
      }
    }
    if (summarizeCases.size) {
      rebuildBudgetedCaseMaterials(state, new Set(), summarizeCases, anchors.directPaths, omitted, plan);
      const rep = objectFields(state.report);
      if (Array.isArray(rep.results)) {
        rep.results = rep.results.map(item => {
          const row = objectFields(item);
          return summarizeCases.has(String(row.caseId ?? "")) ? stripReportResultDetails(row, 256) : item;
        });
      }
      if (typeof state.instruction === "string") {
        state.instruction += " 批量失败用例已按预算保留索引、动作与失败摘要，省略重复输入与替身夹具；未附细节不作为通过或缺失证据。";
      }
    }
  }

  if (!fits() && state.confirmedRequirementContext && typeof state.confirmedRequirementContext === "object") {
    const confirmed = objectFields(state.confirmedRequirementContext);
    const total = (Array.isArray(confirmed.taskSources) ? confirmed.taskSources.length : 0)
      + (Array.isArray(confirmed.resolvedChoices) ? confirmed.resolvedChoices.length : 0)
      + (Array.isArray(confirmed.sourceQuotes) ? confirmed.sourceQuotes.length : 0);
    if (total > 0) {
      state.confirmedRequirementContext = { taskSources: [], resolvedChoices: [], sourceQuotes: [],
        omittedRows: Number(confirmed.omittedRows ?? 0) + total };
      omitted.push("confirmedRequirementContext:budget");
    }
  }

  if (omitted.length) state.omittedIndirectEvidence = omitted;
  return state as T;
}
