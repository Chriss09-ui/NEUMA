import type { ArchitectureEvidenceContext, ArchitectureIssue } from "../contracts/architecture.mjs";
import type { UnknownRecord } from "../contracts/json.mjs";
import { containsPath, judgmentTerms, judgmentTextScore, recordRows, stringIds } from "../runtime/jev-material.mjs";
import { modelContextValue } from "../runtime/model-context.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";

export interface JudgmentReference { source: string; path: string }

/** A real pointer alone does not establish that a component implements the cited requirement. */
export function linkedJudgmentRequirement({ candidate, requirements }: Pick<ArchitectureEvidenceContext, "candidate" | "requirements">,
  issue: ArchitectureIssue) {
  const paths = issue.candidatePaths, refs = issue.references;
  if (paths?.length !== 1 || refs?.length !== 2) return null;
  const componentRef = refs.find(ref => ref.source === "candidate" && ref.path === paths[0]);
  const requirementRef = refs.find(ref => ref.source === "requirements");
  const pointer = componentRef?.path.match(/^\/components\/(0|[1-9]\d*)\/(purpose|necessity)$/u);
  const index = requirementRef?.path.match(/^\/(0|[1-9]\d*)(?:\/text)?$/u);
  if (!pointer || !index) return null;
  const component = candidate.components[Number(pointer[1])], requirement = requirements[Number(index[1])];
  if (!component || !requirement || !candidate.coverage.some(row => row.requirementId === requirement.id && row.componentIds.includes(component.id))
    || !candidate.acceptance.some(row => row.requirementIds.includes(requirement.id))) return null;
  const text = pointer[2] === "purpose" ? component.purpose : component.necessity;
  if (componentRef?.quote && !text.includes(componentRef.quote)
    || requirementRef?.quote && !requirement.text.includes(requirementRef.quote)) return null;
  return requirement;
}

export function judgmentMaterials(source: UnknownRecord, direct: JudgmentReference[], supplement: JudgmentReference[]) {
  const refs: JudgmentReference[] = [];
  const add = (ref: JudgmentReference) => {
    if (!refs.some(other => other.source === ref.source && containsPath(other.path, ref.path))) refs.push(ref);
  };
  // An explicitly cited parent already contains its children. Keep precise citations when completing a row.
  const byDepth = (a: JudgmentReference, b: JudgmentReference) => a.path.length - b.path.length;
  direct.slice().sort(byDepth).forEach(add);
  const complete = (ref: JudgmentReference) => {
    if (refs.some(other => other.source === ref.source && containsPath(other.path, ref.path))) return;
    if (refs.some(other => other.source === ref.source && containsPath(ref.path, other.path))) {
      const value = modelContextValue(source, ref.source, ref.path);
      for (const key of Object.keys(objectFields(value)).sort()) complete({ source: ref.source, path: ref.path + "/" + key.replace(/~/g, "~0").replace(/\//g, "~1") });
    } else add(ref);
  };
  supplement.forEach(complete);
  return refs.map(ref => ({ ...ref, value: modelContextValue(source, ref.source, ref.path) }));
}

interface DesignSelection { text: string; paths: string[]; requirementIds: Set<string>; acceptanceIds: Set<string>; theme?: string }
export function relatedJudgmentDesign(candidate: UnknownRecord, requirements: unknown, selection: DesignSelection) {
  const { paths, requirementIds, acceptanceIds, theme } = selection;
  const query = judgmentTerms(selection.text);
  const citedText = new Set<string>();
  for (const path of paths) {
    const [, section, index] = path.split("/");
    const table = section && candidate[section];
    if (!Array.isArray(table) || !index || !/^\d+$/.test(index)) continue;
    for (const value of Object.values(objectFields(table[Number(index)]))) if (typeof value === "string") citedText.add(value);
  }
  const anchorTerms = judgmentTerms([...citedText].join(" "));
  const named = (id: unknown) => typeof id === "string" && (query.has(id.toLowerCase()) || anchorTerms.has(id.toLowerCase()));
  const cited = (field: string, i: number) => paths.some(path => containsPath(`/${field}/${i}`, path));
  const components = recordRows(candidate.components), steps = recordRows(candidate.steps);
  const coverage = recordRows(candidate.coverage), acceptance = recordRows(candidate.acceptance);
  const componentIds = new Set<string>(), stepIds = new Set<string>();
  const requirementRows = recordRows(requirements);
  for (const row of requirementRows) if (named(row.id)) requirementIds.add(String(row.id));
  acceptance.forEach((row, i) => {
    if (cited("acceptance", i) || named(row.id) || acceptanceIds.has(String(row.id))) {
      acceptanceIds.add(String(row.id));
      stringIds(row.requirementIds).forEach(id => requirementIds.add(id));
    }
  });
  components.forEach((row, i) => { if (cited("components", i) || named(row.id)) componentIds.add(String(row.id)); });
  steps.forEach((row, i) => {
    if (cited("steps", i) || named(row.id)) { stepIds.add(String(row.id)); componentIds.add(String(row.componentId)); }
  });
  // Unstructured theme flags may identify the requirement only by its original wording.
  if (!requirementIds.size && !componentIds.size) {
    const matches = requirementRows.map(row => ({ row, score: judgmentTextScore(String(row.text), query) }))
      .filter(({ score }) => score >= 2).sort((a, b) => b.score - a.score).slice(0, 3);
    for (const { row } of matches) requirementIds.add(String(row.id));
    if (requirementRows.length === 1) requirementIds.add(String(requirementRows[0]!.id));
  }
  coverage.forEach((row, i) => {
    if (cited("coverage", i) || requirementIds.has(String(row.requirementId))) {
      requirementIds.add(String(row.requirementId));
      stringIds(row.componentIds).forEach(id => componentIds.add(id));
    }
  });
  const primarySteps = steps.filter(row => stepIds.has(String(row.id)) || componentIds.has(String(row.componentId)));
  const neighbors = new Set(primarySteps.flatMap(row => stringIds(row.dependsOn)));
  const adjacentComponents = new Set(steps.filter(row => neighbors.has(String(row.id)) || stringIds(row.dependsOn).some(id => stepIds.has(id))).map(row => String(row.componentId)));
  const linkedRequirements = new Set(coverage.filter(row => !requirementIds.size && stringIds(row.componentIds).some(id => componentIds.has(id))).map(row => String(row.requirementId)));
  const anchors = [...components.filter(row => componentIds.has(String(row.id))), ...primarySteps];
  const contextTerms = judgmentTerms(anchors.flatMap(row => [row.id, row.inputs, row.outputs, row.input, row.output]).filter(Boolean).join(" "));
  for (const term of anchorTerms) contextTerms.add(term);
  const relatedPaths: string[] = [], acceptancePositions = new Set<number>();
  const omitted: Record<string, number> = {};
  // Direct citations are always delivered separately. Rank additional rows within each relation to avoid transitive fan-out.
  function select(field: string, list: UnknownRecord[], relation: (row: UnknownRecord) => number, limit = 3) {
    const ranked = list.map((row, i) => {
      const text = Object.values(row).filter(value => typeof value === "string").join(" ");
      const words = judgmentTextScore(text, query), nearby = judgmentTextScore(text, contextTerms);
      const link = relation(row);
      return { i, weight: cited(field, i) || named(row.id) ? 100 : link || (words >= 2 || nearby >= 3 ? 1 : 0), words: words * 2 + nearby };
    }).filter(item => item.weight).sort((a, b) => b.weight - a.weight || b.words - a.words || a.i - b.i);
    const explicit = ranked.filter(item => item.weight === 100);
    const retained = [...explicit, ...ranked.filter(item => item.weight !== 100).slice(0, limit)];
    if (retained.length < ranked.length) omitted[field] = ranked.length - retained.length;
    for (const { i } of retained) relatedPaths.push(`/${field}/${i}`);
    return { retained, ranked };
  }
  select("components", components, row => componentIds.has(String(row.id)) ? 5 : adjacentComponents.has(String(row.id)) ? 4 : 0);
  select("steps", steps, row => neighbors.has(String(row.id)) || stringIds(row.dependsOn).some(id => stepIds.has(id)) ? 5
    : componentIds.has(String(row.componentId)) ? 4 : 0);
  const selectedCoverage = select("coverage", coverage, row => requirementIds.has(String(row.requirementId)) ? 5
    : linkedRequirements.has(String(row.requirementId)) ? 4 : 0);
  selectedCoverage.retained.forEach(({ i }) => requirementIds.add(String(coverage[i]!.requirementId)));
  select("failureHandling", recordRows(candidate.failureHandling), row => {
    const mentions = judgmentTerms(String(row.scenario) + " " + String(row.response));
    return [...componentIds, ...stepIds].some(id => mentions.has(id.toLowerCase())) ? 5 : 0;
  });
  const selectedAcceptance = select("acceptance", acceptance, row => acceptanceIds.has(String(row.id)) ? 6
    : stringIds(row.requirementIds).some(id => requirementIds.has(id)) ? 4 : 0);
  selectedAcceptance.retained.forEach(({ i }) => {
    acceptancePositions.add(i);
    stringIds(acceptance[i]!.requirementIds).forEach(id => requirementIds.add(id));
  });
  const acceptanceIndex = selectedAcceptance.ranked.filter(({ i }) => !acceptancePositions.has(i) && !paths.some(path => containsPath(path, `/acceptance/${i}`)))
    .slice(0, 8).map(({ i }) => ({ path: `/acceptance/${i}`, id: acceptance[i]!.id, kind: acceptance[i]!.kind }));
  if (theme === "feasibility") {
    select("capabilities", recordRows(candidate.capabilities), () => 0);
    select("decisions", recordRows(candidate.decisions), () => 0);
  }
  const interaction = objectFields(candidate.interaction);
  if (theme === "interfaces") {
    for (const [key, value] of Object.entries(interaction)) {
      const pageChoice = /页面|入口|托管|page|defaultEntry/i.test(selection.text) && ["page", "defaultEntry"].includes(key);
      if (pageChoice || named(key) || typeof value === "string" && judgmentTextScore(value, query) >= 2) relatedPaths.push("/interaction/" + key);
    }
  }
  if (theme === "feasibility" && candidate.execution && (!paths.length || /执行|语言|运行|托管|hosting|language|python|javascript/i.test(selection.text)))
    relatedPaths.push("/execution");
  if (!paths.length && !relatedPaths.length && candidate.rationale) relatedPaths.push("/rationale");
  return { relatedPaths, requirements: requirementRows.filter(row => requirementIds.has(String(row.id))), acceptanceIndex, acceptancePositions, omitted };
}

export function judgmentRequirementContext(context: unknown, deferred: unknown, ids: Set<string>,
  direct: JudgmentReference[], supplement: JudgmentReference[]) {
  const source = objectFields(context);
  const related = (row: UnknownRecord) => ids.has(String(row.requirementId)) || stringIds(row.requirementIds).some(id => ids.has(id));
  const quotes = new Set([...recordRows(source.taskSources), ...recordRows(source.resolvedChoices)].filter(related).flatMap(row => stringIds(row.quoteIds)));
  // If a citation already supplies part of a projected row, put its remaining fields beside that citation once.
  function project(section: string, field: string, list: unknown, include: (row: UnknownRecord) => boolean, fields?: string[]) {
    return recordRows(list).flatMap((row, i) => {
      if (!include(row)) return [];
      const path = `/${field}/${i}`;
      if (direct.some(ref => ref.source === section && containsPath(ref.path, path))) return [];
      const keys = (fields ?? Object.keys(row).sort()).filter(key => row[key] !== undefined);
      if (direct.some(ref => ref.source === section && containsPath(path, ref.path))) {
        supplement.push(...keys.map(key => ({ source: section, path: path + "/" + key })));
        if (fields) for (const key of ["stage", "reason"]) if (objectFields(row.stageDecision)[key] !== undefined)
          supplement.push({ source: section, path: path + "/stageDecision/" + key });
        return [];
      }
      return [{ ...Object.fromEntries(keys.map(key => [key, row[key]])), ...(fields ? { stageDecision: {
        stage: objectFields(row.stageDecision).stage ?? null, reason: objectFields(row.stageDecision).reason ?? null } } : {}) }];
    });
  }
  const confirmed = "confirmedRequirementContext";
  return { confirmedRequirementContext: { taskSources: project(confirmed, "taskSources", source.taskSources, related),
    resolvedChoices: project(confirmed, "resolvedChoices", source.resolvedChoices, related),
    sourceQuotes: project(confirmed, "sourceQuotes", source.sourceQuotes, row => quotes.has(String(row.id))) },
    deferredVerifications: project("deferredVerifications", "issues", objectFields(deferred).issues, related,
      ["id", "requirementId", "requirementIds", "owner", "stage", "status", "blocking", "question", "impact"]) };
}
