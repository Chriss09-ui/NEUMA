import type { DevelopmentPlan, DevelopmentReview } from "../contracts/development.mjs";
import type { DevelopmentController } from "./development.mjs";
import type { DevelopmentContext, VerificationFeedback, TaskProgress } from "./development-controller-types.mjs";
import type { DevelopmentSnapshot } from "./development-workspace.mjs";
import { ownsPageResources, withPageAcceptance } from "./development-context.mjs";
import { developmentProgress } from "./development-progress.mjs";
import { ACTION_CASE_GUIDE, DEVELOPMENT_SCOPE_RULE, PAGE_CHECK_GUIDE, pageImplementationGuide, PAGE_VISUAL_BASELINE } from "./development-prompts.mjs";
import { inspectDevelopmentCode, validateDevelopmentCodeFiles } from "./development-workspace.mjs";
import { createDevelopmentTaskCheckpoint, readDevelopmentTaskCheckpoint, reconcileDevelopmentTaskSchedule, sameRepairIssues,
  runDevelopmentTaskSchedule, repairHash, repairPointer } from "../runtime/repair-scheduler.mjs";
import { orderCyclicOwners } from "../runtime/repair-dependencies.mjs";
import type { RepairCheckpoint, RepairIssue } from "../runtime/repair-scheduler.mjs";
import { runRepairAgent } from "../runtime/repair-agent.mjs";
import { developmentModelOutputBudget } from "../runtime/model-limits.mjs";
import { InputError } from "../requirements/core.mjs";
import { nextReadyDevelopmentTask, validatePlan, validateWork, WORK_SCHEMA } from "./development-contract.mjs";
import { hasEnvironmentPolicy } from "../applications/page-build-contract.mjs";
import { checkDependencyRequest, pageImportGuide, pageResolverTools } from "./development-dependencies.mjs";
import { hostedPageGuide } from "../runtime/platform-boundaries.mjs";
import { checkDevelopmentPlatform, developmentPlatformFacts } from "./development-platform.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import { developmentExecutionConfig, developmentExecutionGuide } from "./development-execution-config.mjs";
import { repairableDevelopmentResult } from "./development-failures.mjs";
import { noteDevelopmentRejection, unresolvedDevelopmentIssues, developmentContentLimit } from "./development-policy.mjs";

export interface DevelopmentRepairBatch { checkpoint: RepairCheckpoint<null>; snapshot?: DevelopmentSnapshot; applied: boolean }

function repairFiles(ctx:DevelopmentContext,paths:string[]) {
  return ctx.record.plan!.tasks.flatMap(task=>task.files).filter(file=>paths.includes("/files/"+repairPointer(file)));
}

function repairDependency(ctx:DevelopmentContext,paths:string[],input:unknown) {
  const value=objectFields(input);
  if (!Object.hasOwn(value,"dependencyRequest")) return;
  const work=validateWork({summary:value.summary,changedFiles:[],knownIssues:[],nextAction:"等待依赖复评",continue:false,
    dependencyRequest:value.dependencyRequest});
  const files=repairFiles(ctx,paths);
  checkDependencyRequest(ctx.record,{files},work.dependencyRequest!);
  const app=ctx.record.plan!.application!;
  const owner=ctx.record.tasks.find(task=>!task.integration && task.files.some(file=>files.includes(file)
    && (work.dependencyRequest!.target==="service" ? file===app.service?.entrypoint : app.page?.resources.some(row=>row.path===file))));
  if (!owner) throw new InputError("无法确定提出申请的修复组负责的任务。");
  return {owner,work};
}
type Feedback = { review: DevelopmentReview; report?: VerificationFeedback["report"] };

function ownerDependencies(tasks: DevelopmentPlan["tasks"], assignments: { owner: string; tasks: DevelopmentPlan["tasks"] }[]) {
  const ownersByTask = new Map(tasks.map(task => [task.id, new Set<string>()]));
  const graph = new Map(assignments.map(({ owner }) => [owner, new Set<string>()]));
  for (const assignment of assignments) {
    for (const task of assignment.tasks) ownersByTask.get(task.id)!.add(assignment.owner);
  }
  const pending = tasks.map(({ id, dependsOn }) => ({ id, dependsOn, status: "pending" }));
  const ranks = new Map<string, { first: number; last: number }>();
  for (let rank = 0; rank < tasks.length; rank++) {
    const task = nextReadyDevelopmentTask(pending);
    if (!task) throw new InputError("无法按原计划的任务依赖排列修复顺序。");
    task.status = "verified";
    for (const owner of ownersByTask.get(task.id)!) {
      ranks.set(owner, { first: ranks.get(owner)?.first ?? rank, last: rank });
      for (const id of task.dependsOn) {
        for (const upstream of ownersByTask.get(id)!) if (upstream !== owner) graph.get(owner)!.add(upstream);
      }
    }
  }
  return orderCyclicOwners(graph, (a, b) =>
    ranks.get(a)!.first - ranks.get(b)!.first || ranks.get(a)!.last - ranks.get(b)!.last || (a < b ? -1 : a > b ? 1 : 0));
}

export function developmentRepairIssues(plan: DevelopmentPlan, feedback: Feedback, kind: "plan" | "code", allowedFiles: string[],
  combineFailures = false, appendPlanCases = true, savedIssues?: RepairIssue[]): RepairIssue[] {
  const rows: { id: string; description: string; remedy: string; taskIds?: string[]; files?: string[]; candidatePaths?: string[] }[] = feedback.review.issues
    .filter(issue => issue.blocking && !["architecture", "environment"].includes(issue.kind));
  const issues = rows.map(issue => ({ ...issue }));
  const failures = new Map<string, { ids: string[]; taskId?: string; reason: string }>();
  for (const result of feedback.report?.results ?? []) if (repairableDevelopmentResult(result)) {
    const test = plan.cases.find(test => test.id === result.caseId);
    if (combineFailures) {
      // Group only the same owner and exact adapter diagnosis. Original reports stay available in full.
      const reason = typeof result.reason === "string" && result.reason ? result.reason : `case:${result.caseId}`;
      const key = repairHash({ owner: test?.taskId ?? result.caseId, reason });
      const group = failures.get(key) ?? { ids: [], ...(test ? { taskId: test.taskId } : {}), reason };
      group.ids.push(result.caseId); failures.set(key, group); continue;
    }
    issues.push({ id: `case_${result.caseId}`, description: `冻结用例${result.caseId}未通过：${JSON.stringify(result).slice(0, 6000)}`,
      remedy: "修复实现，使原冻结输入和断言通过。", ...(test ? { taskIds: [test.taskId] } : {}) });
  }
  for (const [key, group] of failures) issues.push({ id: `cases_${key.slice(0, 24)}`,
    description: `同一责任任务的冻结用例出现相同诊断 ${group.reason.slice(0, 1500)}。用例编号：${group.ids.join("、")}。逐例原始结果保留在feedback.report.results，不能把合组当成已经证明同一根因。`,
    remedy: "核对本组全部失败用例的原输入、断言及实际结果，修复实现后完整回归。", ...(group.taskId ? { taskIds: [group.taskId] } : {}) });
  const owners = issues.map((issue, index) => {
    // A file-only finding must not inherit unrestricted access to the whole application.
    const byFile = kind === "plan" && plan.application?.page && !issue.candidatePaths?.length && !issue.taskIds?.length
      && issue.files?.length && !savedIssues?.[index]?.paths.includes("/application");
    const tasks = plan.tasks.filter(task => byFile ? task.files.some(file => issue.files!.includes(file)) : issue.taskIds?.includes(task.id));
    return { tasks, owner: tasks.length ? tasks.map(task => task.id).sort().join("+") : issue.files?.length ? [...issue.files].sort().join("+") : `unassigned_${index}` };
  });
  const dependencies = ownerDependencies(plan.tasks, owners);
  return issues.map((issue, index) => {
    const { owner, tasks } = owners[index]!;
    const hintedFiles = [...new Set([...(issue.files ?? []), ...tasks.flatMap(task => task.files)])];
    if (issue.taskIds?.some(id => !plan.tasks.some(task => task.id === id)) || issue.files?.some(file => !plan.tasks.some(task => task.files.includes(file))))
      throw new InputError("修复意见引用了不存在的任务或文件。");
    let paths: string[];
    if (kind === "code") {
      const files = hintedFiles.length ? hintedFiles.filter(file => allowedFiles.includes(file)) : allowedFiles;
      if (!files.length) throw new InputError("修复问题超出当前任务文件授权，需要重新规划任务归属。");
      paths = files.map(file => `/files/${repairPointer(file)}`);
    } else {
      paths = issue.candidatePaths?.length ? issue.candidatePaths : tasks.length
        ? tasks.map(task => `/tasks/${plan.tasks.indexOf(task)}`) : Object.keys(plan).map(key => `/${key}`);
      const page = plan.application?.page;
      if (page && !issue.candidatePaths?.length && (!savedIssues || savedIssues[index]?.paths.includes("/application/page"))) {
        const referencesPage = ownsPageResources({ files: hintedFiles }, page)
          || /browserChecks|assistantCheck|application[./]page|页面.{0,6}浏览器检查/iu.test(issue.description + " " + issue.remedy);
        if (referencesPage) paths = tasks.length ? [...paths, "/application/page"] : ["/application/page"];
      }
      if (appendPlanCases) {
        const appends: string[] = [];
        if (!paths.includes("/cases") && paths.some(path => path.startsWith("/cases/") || path.startsWith("/tasks/")))
          appends.push("/cases/-");
        if (Array.isArray(plan.activationCases) && !paths.includes("/activationCases")
          && paths.some(path => path.startsWith("/activationCases/") || path.startsWith("/activationChecks/")))
          appends.push("/activationCases/-");
        paths = paths.concat(appends.filter(path => !paths.includes(path)));
      }
    }
    return { id: `finding_${index + 1}_${issue.id}`, description: issue.description, remedy: issue.remedy, paths,
      owner, afterOwners: dependencies.get(owner)! };
  });
}

export function needsDevelopmentRepairDispatch(ctx: DevelopmentContext, feedback: Feedback): boolean {
  // A failed case and its reviewer explanation may describe the same single defect.
  if (ctx.record.repairDispatchVersion !== 1 && ctx.record.repairDispatchVersion !== 2) return false;
  const current = ctx.record.tasks.find(task => task.id === ctx.record.currentTaskId);
  const otherOwner = current && !current.integration && feedback.review.issues.some(issue => issue.blocking && (
    issue.taskIds?.some(id => id !== current.id) || issue.files?.some(file => !current.files.includes(file))));
  const regression = current && !current.integration && feedback.report?.results.some(result => repairableDevelopmentResult(result)
    && ctx.record.plan?.cases.some(test => test.id === result.caseId && test.taskId !== current.id));
  return Boolean(otherOwner || regression) || Math.max(feedback.review.issues.filter(issue => issue.blocking).length,
    feedback.report?.results.filter(repairableDevelopmentResult).length ?? 0) > 1;
}

async function dispatch(controller: DevelopmentController, ctx: DevelopmentContext, key: string, binding: unknown, base: unknown,
  issues: RepairIssue[], feedback: Feedback, snapshot?: DevelopmentSnapshot, validateCandidate?: (value: unknown, final: boolean) => unknown) {
  const batches = ctx.record.repairBatches ??= {};
  let batch = batches[key];
  if (!batch) {
    if (ctx.record.dispatchedRepairs?.includes(key)) throw new InputError("已分派修复的检查点缺失，不能重新领取额度。");
    batch = { checkpoint: createDevelopmentTaskCheckpoint(binding, base, issues), ...(snapshot ? { snapshot } : {}), applied: false };
    (ctx.record.dispatchedRepairs ??= []).push(key);
    batches[key] = batch; await controller.save(ctx);
  } else {
    const previous = readDevelopmentTaskCheckpoint(batch.checkpoint);
    if (sameRepairIssues(previous.issues, issues)) batch.checkpoint = previous;
    else {
      batch.checkpoint = reconcileDevelopmentTaskSchedule(previous, binding, base, issues);
      await controller.save(ctx);
    }
  }
  const result = await runDevelopmentTaskSchedule({ checkpoint: batch.checkpoint, binding, base, signal: ctx.signal, validateCandidate,
    retryInvalidMerge: Boolean(snapshot),
    onInvalidMerge: async (_ids, receiptHash) => {
      const task = ctx.record.tasks.find(task => task.id === ctx.record.currentTaskId);
      const owner = snapshot ? task && !task.integration ? `task:${task.id}` : "integration" : "plan";
      const count = noteDevelopmentRejection(ctx.record, owner, { repairBatch: key, receiptHash }, feedback.review);
      await controller.save(ctx);
      if (count >= developmentContentLimit(ctx.record, owner)) throw Object.assign(new InputError(`本责任任务已累计${count}次内容退回，修复与原计数已保存。`),
        { diagnostic: { stage: "development", phase: ctx.record.phase, reason: "content_rejection_limit", owner, attempts: count } });
    },
    save: async checkpoint => { controller.guard(ctx); batch!.checkpoint = checkpoint; await controller.save(ctx); },
    run: async worker => {
      await controller.current(ctx);
      checkDevelopmentPlatform(ctx.record.architecture);
      ctx.onProgress({ type: "status", phase: ctx.record.phase, label: `正在分组修复：${worker.group.id}，${worker.issues.length}个问题…` });
      const owners = new Set(worker.issues.flatMap(issue => issue.owner.split("+")));
      const assignedTasks = (ctx.record.plan?.tasks ?? []).filter(task => owners.has(task.id)
        || worker.group.paths.some(path => task.files.some(file => path === `/files/${repairPointer(file)}`)))
        .filter(task => task.id === ctx.record.currentTaskId || ctx.record.tasks.some(progress => progress.id === task.id && progress.status === "verified"));
      const plan = ctx.record.plan, architecture = ctx.record.architecture;
      const application = snapshot ? plan?.application : objectFields(worker.base).application;
      const page = objectFields(application).page;
      const files = plan?.application?.page?.resources.filter(resource => worker.group.paths.includes("/files/" + repairPointer(resource.path))).map(resource => resource.path);
      const pageWork = architecture.design.interaction?.page === true && (!snapshot || ownsPageResources({ files: files ?? [] }, page));
      const assistant = architecture.design.interaction?.assistant?.enabled === true;
      const projection = withPageAcceptance({ application }, "reviewer", pageWork);
      const facts = developmentPlatformFacts(architecture, pageWork), executionConfig = developmentExecutionConfig(architecture);
      const requirementIds = new Set(assignedTasks.flatMap(task => task.requirementIds));
      const changedSinceSnapshot = worker.baseHash !== repairHash(base);
      const ownersForProgress = assignedTasks.length ? assignedTasks.map(task => task.id) : [ctx.record.currentTaskId];
      const taskProgress = snapshot && { baseHash: worker.baseHash, changedSinceSnapshot,
        tasks: ownersForProgress.map(id => developmentProgress(ctx.record, [], changedSinceSnapshot ? null : snapshot.hash, id, "repair")).filter(Boolean) };
      const authorized = snapshot ? repairFiles(ctx,worker.group.paths) : [];
      const mayRequest = snapshot && plan?.schemaVersion===3 && hasEnvironmentPolicy(architecture) &&
        (pageWork || authorized.includes(plan.application?.service?.entrypoint ?? ""));
      return runRepairAgent({ worker: {...worker,submit:async value=>{
        if (Object.hasOwn(objectFields(value),"dependencyRequest")) {
          if (!mayRequest) throw new InputError("当前修复组无权申请依赖。");
          repairDependency(ctx,worker.group.paths,value);
        }
        return worker.submit(value);
      }}, binding, config: controller.config, sessionFactory: controller.sessionFactory,
        ...(mayRequest ? {dependencyRequestSchema:WORK_SCHEMA.properties.dependencyRequest,
          tools:pageWork ? pageResolverTools(controller,ctx,false) : []} : {}),
        cwd: await controller.workspace.workspacePath(ctx.record.agentId, ctx.record.id),
        dataDir: await controller.storage.directory(ctx.record.agentId, "", { create: true }),
        sessionDirectory: await controller.storage.directory(ctx.record.agentId, `development/repair-sessions/${ctx.record.id}/${key}`, { create: true }),
        signal: ctx.signal, maxOutputTokens: developmentModelOutputBudget(controller.config, "developer"),
        developmentTarget: snapshot ? "code" : "plan", checkSource: () => controller.current(ctx),
        taskInstructions: [facts.common, developmentExecutionGuide(executionConfig, false), DEVELOPMENT_SCOPE_RULE,
          "本组没有公开网页检索权限。只用 read_repair_context 补读，按 baseHash 和全部 issueIds 用 submit_repair_patch 交局部修改，不替换固定运行配置。",
          snapshot ? "只修改代码基底中本组授权文件，不改计划或测试。" : "只修正计划基底中本组获准的字段。" + (executionConfig.runtime === "node-json" ? "" : ACTION_CASE_GUIDE),
          ...(mayRequest ? ["确实缺库时在 submit_repair_patch 内独立给 dependencyRequest 和空 updates，保留基底与问题编号。只申请本组负责部分的全部直接包、入口及原因，交规划复评，不能同时交补丁。"] : []),
          ...(pageWork ? [hostedPageGuide(assistant), snapshot ? pageImplementationGuide(assistant) + PAGE_VISUAL_BASELINE : PAGE_CHECK_GUIDE] : [])
        ].join("\n"),
        context: { requirements: assignedTasks.length ? ctx.record.architecture.requirements.filter(item => requirementIds.has(item.id)) : ctx.record.architecture.requirements,
          fullRequirements: ctx.record.architecture.requirements, design: ctx.record.architecture.design,
          ...(taskProgress ? { taskProgress } : {}),
          executionConfig, roleAccess: { projectNetwork: facts.allowNetwork, publicWeb: false, resolveDependencies: false, resolveImage: false },
          runtimeCapabilities: ctx.record.architecture.runtimeCapabilities ?? null,
          platformRules: facts.guide,
          ...(architecture.platformSnapshot ? { platformSnapshot: architecture.platformSnapshot, platformHash: architecture.platformHash,
            platformContractVersion: architecture.platformContractVersion } : {}),
          unresolvedIssues: unresolvedDevelopmentIssues(ctx.record),
          ...(projection?.pageAcceptance ? { pageAcceptance: projection.pageAcceptance } : {}),
          ...await pageImportGuide(controller,ctx,authorized),
          plan: snapshot && plan ? { ...plan, application: projection.application } : worker.base, task: assignedTasks.length ? { tasks: assignedTasks, allowedPaths: worker.group.paths }
            : ctx.record.tasks.find(task => task.id === ctx.record.currentTaskId) ?? null, feedback } });
    } });
  controller.guard(ctx); return result;
}

export async function repairDevelopmentPlan(controller: DevelopmentController, ctx: DevelopmentContext, plan: DevelopmentPlan, feedback: Feedback) {
  const binding = { runId: ctx.record.id, architectureRef: ctx.record.architectureRef, kind: "plan", planHash: repairHash(plan), feedbackHash: repairHash(feedback) };
  const key = repairHash(binding), saved = ctx.record.repairBatches?.[key]?.checkpoint;
  // Recompute a sealed batch under its original grants so its issue, wave and session bindings still match.
  const appendPlanCases = !saved || saved.groups.some(group => group.paths.includes("/cases/-") || group.paths.includes("/activationCases/-"));
  const issues = developmentRepairIssues(plan, feedback, "plan", [], ctx.record.repairDispatchVersion === 2, appendPlanCases, saved?.issues);
  const validate = (value: unknown) => validatePlan(value, {
    architecture: ctx.record.architecture, previousPlan: ctx.record.plan ?? undefined, freshWorkspace: ctx.planningWorkspace?.empty === true });
  const candidate = validate(await dispatch(controller, ctx, key, binding, plan, issues, feedback, undefined, validate));
  await controller.freezeRepairPlan(ctx, candidate);
  ctx.record.repairBatches![key]!.applied = true;
  ctx.record.pendingPlan = { plan: candidate, planHash: repairHash(candidate) };
  delete ctx.record.pendingPlanRepair;
  await controller.save(ctx); return candidate;
}

export async function repairDevelopmentCode(controller: DevelopmentController, ctx: DevelopmentContext, task: TaskProgress, feedback: VerificationFeedback) {
  const plan = ctx.record.plan!, binding = { runId: ctx.record.id, architectureRef: ctx.record.architectureRef,
    planHash: ctx.record.planHash, kind: "code", taskId: task.id, feedbackHash: repairHash(feedback) };
  const key = repairHash(binding), saved = ctx.record.repairBatches?.[key];
  const snapshot = saved?.snapshot ?? await controller.workspace.snapshot(ctx.record.agentId, ctx.record.id);
  if (saved && !saved.snapshot) throw new InputError("修复代码基底缺失。");
  const inspected = await inspectDevelopmentCode((await controller.workspace.validateSnapshot(snapshot, ctx.record.agentId)).path);
  const eligible = plan.tasks.filter(entry => entry.id === task.id || ctx.record.tasks.some(progress => progress.id === entry.id && progress.status === "verified"));
  const related = feedback.review.issues.filter(issue => issue.blocking).flatMap(issue => [
    ...(issue.files ?? []), ...plan.tasks.filter(entry => issue.taskIds?.includes(entry.id)).flatMap(entry => entry.files)]);
  for (const result of feedback.report.results.filter(repairableDevelopmentResult)) {
    const owner = plan.tasks.find(entry => entry.id === plan.cases.find(test => test.id === result.caseId)?.taskId);
    if (owner) related.push(...owner.files);
  }
  const allowedFiles = [...new Set([...task.files, ...related.filter(file => eligible.some(entry => entry.files.includes(file)))])];
  const files = Object.fromEntries([...inspected.contents].map(([path, content]) => [path, content.toString("utf8")]));
  for (const path of allowedFiles) files[path] ??= "";
  const validateFiles = (value: unknown, final: boolean) => {
    const proposed = objectFields(objectFields(value).files);
    if (Object.keys(proposed).length !== Object.keys(files).length || Object.entries(proposed).some(([path, content]) => !Object.hasOwn(files, path) || typeof content !== "string"))
      throw new InputError("修复代码文件集合不合法。");
    try { validateDevelopmentCodeFiles(proposed, { checkTotal: final }); }
    catch (error) {
      if (final && error instanceof InputError) Object.assign(error, { repairGroupIds: ctx.record.repairBatches?.[key]?.checkpoint.groups
        .filter(group => group.result?.updates.length).map(group => group.id) });
      throw error;
    }
  };
  const candidate = objectFields(await dispatch(controller, ctx, key, binding, { files },
    developmentRepairIssues(plan, feedback, "code", allowedFiles, ctx.record.repairDispatchVersion === 2), feedback, snapshot, validateFiles));
  const updated = objectFields(candidate.files);
  if (Object.keys(updated).length !== Object.keys(files).length || Object.entries(updated).some(([path, content]) => !Object.hasOwn(files, path) || typeof content !== "string"))
    throw new InputError("修复代码文件集合不合法。");
  const groups = ctx.record.repairBatches![key]!.checkpoint.groups;
  const proposed = new Set(groups.flatMap(group => group.result?.updates.map(update => update.path) ?? []));
  const requests = groups.map(group=>repairDependency(ctx,group.paths,group.result)).filter(request=>request!==undefined);
  for (const path of allowedFiles) if (!inspected.contents.has(path) && !proposed.has(`/files/${repairPointer(path)}`)) delete updated[path];
  ctx.record.snapshot = await controller.workspace.applyRepair(ctx.record.agentId, ctx.record.id, snapshot, updated as Record<string, string>, allowedFiles, ctx.signal);
  ctx.record.repairBatches![key]!.applied = true;
  // One revision per frozen base. All other groups' patches and requests remain in the checkpoint for re-verification.
  if (requests.length) {
    const {owner,work}=requests[0]!, code=ctx.record.snapshot;
    ctx.record.handoffs.push({...work,taskId:owner.id,dependencyPlanHash:ctx.record.planHash!,codeHash:code.hash,files:code.files});
    ctx.record.needsReplan=true;
    ctx.record.currentTaskId=null;
    ctx.record.feedback={reason:work.dependencyRequest!.reason,codeHash:code.hash};
    owner.status="pending";
    owner.nextAction="implement";
    task.status="pending";
    await controller.save(ctx);
    return "replan";
  }
  task.nextAction = "verify";
  await controller.save(ctx);
}
