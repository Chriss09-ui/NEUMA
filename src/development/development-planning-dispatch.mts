import type { DevelopmentCase, DevelopmentPlan, FixtureBudget } from "../contracts/development.mjs";
import type { ToolSchema } from "../contracts/tools.mjs";
import type { NeumaTool } from "../runtime/execution-port.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import { toolInputValidation } from "../runtime/tool-input-diagnostics.mjs";
import { developmentNetworkAllowed } from "./development-platform.mjs";
import { pageResolverTools, resolveImageLock, resolveServiceLock, verifyDependencyLocks } from "./development-dependencies.mjs";
import { hasEnvironmentPolicy } from "../applications/page-build-contract.mjs";
import { ownsPageResources } from "./development-context.mjs";
import { InputError } from "../requirements/core.mjs";
import { activationBusinessAcceptanceItems } from "../verification/acceptance-contract.mjs";
import { PLAN_V2_SCHEMA, PLAN_V3_SCHEMA, hashValue, nextReadyDevelopmentTask, validatePlan, validatePlanningFragment } from "./development-contract.mjs";
import { pageAcceptanceIssues } from "../applications/browser-check-contract.mjs";
import { FIXTURE_LIMITS } from "./development-fixtures.mjs";
import { CASE_MATERIAL_BYTES, planningCaseAllowances } from "./development-planning-capacity.mjs";
import { PLAN_ARTIFACT_LIMITS } from "./development-artifacts.mjs";
import type { DevelopmentController } from "./development.mjs";
import type { DevelopmentContext, DevelopmentRunRecord } from "./development-controller-types.mjs";
import { readDevelopmentWorkCheckpoint, runDevelopmentParts, type DevelopmentPart } from "./development-dispatch.mjs";
import { submissionIssues, type SubmissionIssue } from "./development-diagnostics.mjs";
import { checkPlanningInputAdmission, PlanningInputConflict } from "./development-input-admission.mjs";

interface Assignment { taskId?: string; acceptanceId: string; actionIds: string[] }
interface Outline { plan: Omit<DevelopmentPlan, "cases" | "activationCases" | "activationChecks">;
  actionOwners: { actionId: string; taskId: string; acceptanceId: string }[];
  activationScopes: { acceptanceId: string; executionScope: "isolated" | "shared" }[] }
interface CasePart { cases: DevelopmentCase[]; activationCases: DevelopmentCase[] }

function savedOutlines(ctx: DevelopmentContext) {
  const saved = ctx.record.workDispatches?.planning_outline;
  if (!saved) return [];
  const checkpoint = readDevelopmentWorkCheckpoint(saved, ctx.record.sessions), group = checkpoint.dispatch.groups[0];
  return [...group?.history ?? [], ...(group ? [group] : [])].flatMap(row => row.result?.updates
    .filter(update => update.path === "/parts/outline").map(update => update.value as Outline) ?? []);
}

function outlineResponsibilities(outline: Outline, priorPageFields: string[] = []) {
  const copy = structuredClone(outline), application = copy.plan.application!;
  // Explanatory prose follows the interface revision; assignments and executable configuration remain bound.
  if (application.page) for (const field of priorPageFields) Reflect.deleteProperty(application.page, field);
  Reflect.deleteProperty(copy.plan, "summary");
  for (const task of copy.plan.tasks) {
    Reflect.deleteProperty(task, "title"); Reflect.deleteProperty(task, "description");
  }
  for (const action of application.actions) Reflect.deleteProperty(action, "title");
  for (const action of [...application.actions, ...application.service?.operations ?? []]) {
    Reflect.deleteProperty(action, "inputSchema"); Reflect.deleteProperty(action, "outputSchema");
  }
  return hashValue(copy);
}
const object = (properties: Record<string, ToolSchema>): ToolSchema => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const id: ToolSchema = { type: "string", minLength: 1, maxLength: 80 };
function check(input: unknown, schema: ToolSchema) {
  const result = toolInputValidation(input, schema);
  if (!result.valid) throw new InputError("规划分组结构不符合当前提交契约：" + JSON.stringify(result.issues));
}

export function shouldDistributeDevelopmentPlanning(ctx: DevelopmentContext) {
  return ctx.record.workloadPolicyVersion === 1 && !ctx.record.plan
    && (ctx.record.architecture.requirements.length > 24 || ctx.record.architecture.design.acceptance.length > 10);
}

export function planningResolverTools(controller: DevelopmentController, ctx: DevelopmentContext): NeumaTool[] {
  const { architecture } = ctx.record;
  const page = pageResolverTools(controller,ctx,true), offline = !developmentNetworkAllowed(architecture);
  if (!controller.services || architecture.design.schemaVersion !== 3 || offline && !hasEnvironmentPolicy(architecture)
    || !architecture.design.execution || architecture.design.execution.hosting === "builtin") return page;
  const tool = (name: string, description: string, parameters: ToolSchema, resolve: (value: Record<string, unknown>) => Promise<unknown>): NeumaTool => ({
    name, label: description, description, parameters, executionMode: "sequential", execute: async (_id, input) => {
      controller.guard(ctx);
      await controller.current(ctx);
      if (!name.startsWith("resolve_cached_") && !developmentNetworkAllowed(ctx.record.architecture))
        throw new InputError("当前需求禁止联网，未请求依赖或镜像。");
      const result = await resolve(objectFields(input)); controller.guard(ctx);
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: {} };
    } });
  const dependencies = tool(offline ? "resolve_cached_service_dependencies" : "resolve_service_dependencies",
    offline ? "离线复核本地后台依赖锁，缺包时不发网络请求" : "核实服务依赖的固定版本与真实工件", object({ packages: { type: "array", minItems:1,maxItems: 40,
    items: object({ name: { type: "string" }, version: { type: "string" } }) } }), value => resolveServiceLock(controller,ctx,value.packages));
  if (architecture.design.execution.hosting !== "docker") return [...page, dependencies];
  return [...page, dependencies, tool(offline ? "resolve_cached_service_image" : "resolve_service_image",
    offline ? "仅查本机已核实的容器镜像摘要" : "核实官方容器镜像摘要", object({ image: { type: "string" } }),
    value => resolveImageLock(controller,ctx,value.image))];
}

export function outlineSchema(schema: ToolSchema) {
  const plan = structuredClone(schema);
  for (const key of ["cases", "activationCases", "activationChecks"]) delete plan.properties![key];
  plan.required = plan.required!.filter(key => !["cases", "activationCases", "activationChecks"].includes(key));
  plan.properties!.tasks!.items!.properties!.requirementIds!.maxItems = 24;
  plan.properties!.tasks!.items!.properties!.acceptanceIds!.maxItems = 6;
  plan.properties!.tasks!.items!.properties!.description!.maxLength = 1200;
  return object({ plan, actionOwners: { type: "array", maxItems: 82, items: object({ actionId: id, taskId: id, acceptanceId: id }) },
    activationScopes: { type: "array", maxItems: 80, items: object({ acceptanceId: id, executionScope: { type: "string", enum: ["isolated", "shared"] } }) } });
}

function caseGroups(outline: Outline, architecture: DevelopmentRunRecord["architecture"], version: 1 | 2 | 3) {
  const jobs: Assignment[] = outline.plan.tasks.flatMap(task => task.acceptanceIds.flatMap(acceptanceId => {
    const actions = outline.actionOwners.filter(owner => owner.taskId === task.id && owner.acceptanceId === acceptanceId).map(owner => owner.actionId);
    return Array.from({ length: Math.max(1, Math.ceil(actions.length / 4)) }, (_, index) => ({ taskId: task.id, acceptanceId, actionIds: actions.slice(index * 4, index * 4 + 4) }));
  }));
  const groups: { assignments: Assignment[]; activation: boolean; minimum: number }[] = [];
  for (const job of jobs) {
    const weight = Math.max(1, job.actionIds.length), previous = groups.at(-1);
    if (previous && previous.assignments.length < 4 && previous.minimum + weight <= 12) {
      previous.assignments.push(job); previous.minimum += weight;
    } else groups.push({ assignments: [job], activation: false, minimum: weight });
  }
  for (const scope of outline.activationScopes) groups.push({ assignments: [{ acceptanceId: scope.acceptanceId, actionIds: [] }], activation: true, minimum: 1 });
  const acceptance = new Map(architecture.design.acceptance.map(item => [item.id, item]));
  const mixedGroups = version !== 3 ? [] : groups.map(({ assignments }) => assignments.some(row => {
    const normal = acceptance.get(row.acceptanceId);
    if (!row.taskId || normal?.kind !== "success" || (normal.verification?.adapterId ?? "action") !== "action") return false;
    return assignments.some(other => {
      const kind = acceptance.get(other.acceptanceId)?.kind;
      return other.taskId === row.taskId && (kind === "boundary" || kind === "missing_input" || kind === "tool_failure");
    });
  }));
  const allowances = planningCaseAllowances(groups.map(group => group.minimum), version === 1, mixedGroups);
  return groups.map((group, index) => ({ ...group, ...allowances[index]! }));
}

export function validatePlanningOutline(input: unknown, architecture: DevelopmentContext["record"]["architecture"], previous?: Outline): Outline {
  const schema = outlineSchema(architecture.design.schemaVersion === 3 ? PLAN_V3_SCHEMA : PLAN_V2_SCHEMA);
  const activation = activationBusinessAcceptanceItems(architecture);
  check(input, schema);
  const outline = input as Outline;
  if (Buffer.byteLength(JSON.stringify(outline)) > 1024 * 1024) throw new InputError("规划骨架超过1 MiB，请缩小重复说明。");
  const plan = validatePlanningFragment({ ...outline.plan, cases: [] }, { architecture });
  const earlierPage = previous?.plan.application?.page;
  const missing = earlierPage ? pageAcceptanceIssues(earlierPage, previous!.plan.application!.actions, architecture.design.interaction?.assistant?.enabled === true)
    .filter(issue => earlierPage[issue.field] === undefined).map(issue => issue.field) : [];
  if (previous && outlineResponsibilities(previous, missing) !== outlineResponsibilities(outline, missing)) throw new PlanningInputConflict([{
    path: "plan", reason: "planning_scope_changed", remedy: "本轮可修正输入输出契约、摘要、标题和任务说明；保留任务编号、依赖、动作、文件授权、运行配置和验收分配，避免使已收分组失去归属。" }]);
  checkPlanningInputAdmission(plan, architecture);
  if (new Set(plan.tasks.flatMap(task => task.files)).size > 200) throw new InputError("任务授权文件合计不能超过200个。");
  const requiredActions = [...plan.application!.actions.map(action => action.id), ...Object.values(plan.application!.service?.migration ?? {})
    .filter((value): value is string => typeof value === "string")];
  if (new Set(outline.actionOwners.map(owner => owner.actionId)).size !== outline.actionOwners.length
    || hashValue(outline.actionOwners.map(owner => owner.actionId).sort()) !== hashValue([...new Set(requiredActions)].sort()))
    throw new InputError("每个公开动作及迁移/验证动作必须恰有一项研发任务与验收归属。");
  for (const owner of outline.actionOwners) {
    const task = plan.tasks.find(task => task.id === owner.taskId), acceptance = architecture.design.acceptance.find(item => item.id === owner.acceptanceId);
    if (!task?.acceptanceIds.includes(owner.acceptanceId) || acceptance?.verification && acceptance.verification.adapterId !== "action")
      throw new InputError("动作必须分配给负责真实action验收的任务组合。");
  }
  if (new Set(outline.activationScopes.map(row => row.acceptanceId)).size !== outline.activationScopes.length
    || hashValue(outline.activationScopes.map(row => row.acceptanceId).sort()) !== hashValue(activation.map(row => row.id).sort()))
    throw new InputError("启用前验证作用域必须完整且仅覆盖原host-business验收。");
  const pending = plan.tasks.map(task => ({ ...task, status: "pending" })), available = new Set<string>();
  for (let index = 0; index < pending.length; index++) {
    const task = nextReadyDevelopmentTask(pending)!; task.files.forEach(file => available.add(file));
    if (task.acceptanceIds.some(id => !["input-contract", "page-resources"].includes(architecture.design.acceptance.find(row => row.id === id)?.verification?.adapterId ?? "action"))
      && !available.has(plan.entrypoint)) throw new InputError(`任务${task.id}需要执行代码，入口必须包含在当前或已完成任务的文件授权中。`);
    task.status = "verified";
  }
  const pageResources = new Set((plan.application?.page?.resources ?? []).map(resource => resource.path));
  const outlineConflicts: SubmissionIssue[] = [];
  for (const [taskIndex, task] of plan.tasks.entries()) {
    const ownedActions = outline.actionOwners.filter(owner => owner.taskId === task.id).map(owner => owner.actionId);
    if (ownedActions.length && !task.files.includes(plan.entrypoint)) {
      outlineConflicts.push({
        path: `plan.tasks[${taskIndex}].files`,
        reason: "action_entrypoint_unauthorized",
        remedy: `该任务承担动作 ${ownedActions.join("、")} 的实现与导出，但 files 未包含运行入口 ${plan.entrypoint}；多个任务可共享同一入口文件，请将 ${plan.entrypoint} 加入该任务的 files。`,
      });
    }
    const hasPageResources = task.acceptanceIds.some(id => architecture.design.acceptance.find(row => row.id === id)?.verification?.adapterId === "page-resources");
    if (hasPageResources && !task.files.some(file => /\.(?:mjs|js)$/.test(file) && file !== plan.entrypoint && !pageResources.has(file))) {
      outlineConflicts.push({
        path: `plan.tasks[${taskIndex}].files`,
        reason: "page_check_file_missing",
        remedy: "该任务承担 page-resources 验收，必须在 files 中预留至少一个独立的 .mjs/.js 检查脚本（如 checks/page.mjs），且不能同时列入 application.page.resources 或与公开入口同名，以便后续用例组编写 node-check。",
      });
    }
  }
  const availableActions = plan.application?.service?.operations ?? plan.application?.actions ?? [];
  if (plan.tasks.some(task => task.acceptanceIds.some(id => ["action", "input-contract"].includes(architecture.design.acceptance.find(row => row.id === id)?.verification?.adapterId ?? "action")))
    && !availableActions.length) {
    outlineConflicts.push({
      path: "plan.application.actions",
      reason: "action_missing",
      remedy: "已分配 action 或 input-contract 验收，application.actions 不能为空；请补充对应公开动作，若架构验收存在冲突请使用 submit_development_blocker 报告。",
    });
  }
  if (outlineConflicts.length) throw new PlanningInputConflict(outlineConflicts.slice(0, 12));
  caseGroups(outline, architecture, 3);
  return structuredClone(outline);
}

export function planningCaseDispatch(original: Outline, record: Pick<DevelopmentRunRecord, "architecture" | "workDispatches" | "dispatchedWork">) {
  const outlineHash = hashValue(original);
  // The original schema, quotas and instruction are part of an issued dispatch's binding.
  const issued = (key: string) => Object.hasOwn(record.workDispatches ?? {}, key) || record.dispatchedWork?.includes(key) === true;
  const legacyKey = `planning_cases_${outlineHash}`, v2Key = `planning_cases_v2_${outlineHash}`;
  const version = issued(legacyKey) ? 1 : issued(v2Key) ? 2 : 3;
  const key = version === 1 ? legacyKey : version === 2 ? v2Key : `planning_cases_v3_${outlineHash}`;
  return { key, outlineHash, legacy: version === 1, groups: caseGroups(original, record.architecture, version) };
}

export async function planDevelopmentParts(controller: DevelopmentController, ctx: DevelopmentContext) {
  const architecture = ctx.record.architecture, planSchema = architecture.design.schemaVersion === 3 ? PLAN_V3_SCHEMA : PLAN_V2_SCHEMA;
  const schema = outlineSchema(planSchema);
  const previous = savedOutlines(ctx).at(-1);
  const validateOutline = (input: unknown) => validatePlanningOutline(input, architecture, previous);
  const binding = { runId: ctx.record.id, architectureHash: hashValue(architecture), kind: "initial_planning" };
  const outlineInstruction = "仅规划全局接口和可运行任务骨架，不写用例或文件。plan不能包含cases、activationCases或activationChecks。每任务最多24条需求、6项验收；按模块拆分。actionOwners为每个公开动作和迁移/验证动作指定taskId与acceptanceId。activationScopes逐项声明真实启用验收的isolated/shared范围。用例交由后续独立Agent设计。直接调用submit_development_plan_part提交。";
  const needsPageCheckFile = architecture.design.acceptance.some(item => item.verification?.adapterId === "page-resources");
  const [outline] = await runDevelopmentParts(controller, ctx, "planning_outline", binding, [{ id: "outline", role: "planner", schema,
    instruction: outlineInstruction,
    ...(needsPageCheckFile ? { liveInstruction: outlineInstruction + " 承担 page-resources 验收的每个任务必须在自身 files 中预留至少一个独立的 .mjs/.js 检查脚本（如 checks/page.mjs，不能同时列入 application.page.resources 或与公开入口同名），供后续用例组编写 node-check。" } : {}),
    payload: { ...controller.base(ctx), planSchema: schema, ...(ctx.record.libraryDecisions ? {libraryDecisions:ctx.record.libraryDecisions} : {}) },
    ...(previous ? { delivery: { previousPlan: previous.plan,
      planningRepair: "沿用最新稿和上一轮反馈修正输入输出契约及测试可行性，可同步摘要、标题和任务说明。错误输入要能到达约定检查方，错误结果须能通过输出契约；故障触发手段以testCapabilities为准，不能把待开发代码当作可模拟工具。真实架构缺口按planningBlockerContract报告。相关既有样本和预期按需读取；任务编号、依赖、动作、文件授权、运行配置及验收分配保持。" } } : {}),
    tools: planningResolverTools(controller, ctx), allowBlocker: true, validate: validateOutline,
    checkSubmission: outline => verifyDependencyLocks(controller,ctx,outline.plan.application) }], 12);
  // Bind groups to their original assignments; deliver the latest validated interface and recheck saved results against it.
  const original = savedOutlines(ctx)[0] ?? outline!;
  const { key, outlineHash, legacy, groups } = planningCaseDispatch(original, ctx.record);
  const createBudget = () => ({ material: 0, expanded: 0, text: 0 });
  const parts: DevelopmentPart<CasePart, ReturnType<typeof createBudget>>[] = groups.map((group, index) => {
    const partId = `cases_${index}`, prefix = `g${index}_`, caseSchema = structuredClone(planSchema.properties.cases.items!);
    const activationSchema = structuredClone(planSchema.properties.activationCases?.items ?? caseSchema);
    for (const current of [caseSchema, activationSchema]) current.properties!.id = { type: "string", pattern: `^${prefix}[A-Za-z0-9_-]{1,60}$` };
    const partSchema = object({ cases: { type: "array", minItems: group.activation ? 0 : group.minimum,
      maxItems: group.activation ? 0 : group.capacity, items: caseSchema },
      activationCases: { type: "array", minItems: group.activation ? 1 : 0, maxItems: group.activation ? group.capacity : 0, items: activationSchema } });
    const requirementIds = new Set(group.assignments.flatMap(row => architecture.design.acceptance.find(item => item.id === row.acceptanceId)!.requirementIds));
    const { expandedBytes, materialBytes } = group;
    return { id: partId, role: "planner", schema: partSchema,
      page: group.assignments.some(row => ownsPageResources(outline!.plan.tasks.find(task => task.id === row.taskId), outline!.plan.application?.page)
        || architecture.design.acceptance.some(item => item.id === row.acceptanceId && item.verification?.adapterId === "page-resources")),
      liveInstruction: `本组最多${group.capacity}例，id 使用 ${prefix} 前缀。每项分配至少一例，指定 actionIds 须实际执行。两数组都提交，${group.activation ? "cases 填 []，仅按分配的 host-business 义务填写 activationCases，保留共享序列原顺序" : "activationCases 填 []，只填写 cases"}。${legacy ? "" : "按 expandedBytes、materialBytes 控制本组份额，必要边界可使用计划剩余额度。"}`,
      instruction: legacy
        ? `只设计caseAssignments中的冻结用例，最多${group.capacity}例；id使用${prefix}前缀。每项任务/验收组合必须有对应实际用例，指定actionIds各至少一次真实action执行；不能用入口拒绝代替。激活专用组仅返回activationCases，其他组仅返回cases。共享序列在本组按业务顺序提交。完整契约和夹具仍适用，直接提交分项，不写文件、不修改骨架。`
        : `按caseAssignments.rows覆盖核心正常和必要异常、边界，够用就停，本组最多${group.capacity}例。id使用${prefix}前缀，每项任务/验收组合至少一例，指定actionIds各至少一次真实action执行。cases 和 activationCases 直接交原生 JSON 数组，${group.activation ? "cases" : "activationCases"}填 []，共享序列按业务顺序提交。expandedBytes和materialBytes是本组份额，必要边界可使用计划剩余额度。`,
      payload: { ...controller.base(ctx), requirements: architecture.requirements.filter(item => requirementIds.has(item.id)),
        design: { ...architecture.design, acceptance: architecture.design.acceptance.filter(item => group.assignments.some(row => row.acceptanceId === item.id)) },
        plan: original.plan, fullRequirements: architecture.requirements, fullDesign: architecture.design,
        caseAssignments: { rows: group.assignments, activation: group.activation, capacity: group.capacity, expandedBytes, materialBytes },
        planSchema: partSchema },
      delivery: { plan: outline!.plan },
      diagnose: (input, error) => {
        const shape = toolInputValidation(input, partSchema, { root: "plan" });
        if (!shape.valid) return submissionIssues(input, partSchema, { root: "plan", error, architecture });
        const part = input as CasePart;
        return submissionIssues({ ...outline!.plan, cases: part.cases, ...(part.activationCases.length ? { activationCases: part.activationCases } : {}) }, { ...planSchema, properties: { ...planSchema.properties,
          cases: { ...planSchema.properties.cases!, minItems: 0 } } }, { root: "plan", error, architecture });
      },
      validate: (input, total = createBudget()) => {
        check(input, partSchema);
        const part = input as CasePart, field = group.activation ? "activationCases" : "cases", rows = part[field];
        const material = Buffer.byteLength(JSON.stringify(part));
        total.material += material;
        const materialMax = legacy ? materialBytes : CASE_MATERIAL_BYTES;
        if (total.material > materialMax) throw new PlanningInputConflict([{
          path: legacy ? `plan.${field}` : "caseAssignments.materialBytes", reason: "group_material_limit",
          remedy: `用例材料共 ${total.material} 字节，上限 ${materialMax} 字节。精简重复材料，保留必要边界。` }]);
        if (material > PLAN_ARTIFACT_LIMITS.fileBytes) {
          // saveRepairCandidate seals each case as a one-element JSON array.
          const oversized = rows.findIndex(row => Buffer.byteLength(JSON.stringify([row])) > PLAN_ARTIFACT_LIMITS.fileBytes);
          if (oversized >= 0) throw new PlanningInputConflict([{ path: `plan.${field}[${oversized}]`, reason: "group_material_limit",
            remedy: "每个用例单独封存为材料文件，最多 2 MiB。精简字面量和模拟回执，长度或体积边界用声明式夹具表达。" }]);
        }
        for (const [index, row] of rows.entries()) if (!group.assignments.some(item => item.acceptanceId === row.acceptanceId && (group.activation || item.taskId === row.taskId))) {
          const key = group.assignments.some(item => item.acceptanceId === row.acceptanceId) ? "taskId" : "acceptanceId";
          throw new PlanningInputConflict([{ path: `plan.${field}[${index}].${key}`, reason: "group_case_assignment",
            remedy: "按 caseAssignments.rows 中同一行填写本组任务与验收归属。" }]);
        }
        for (const [index, item] of group.assignments.entries()) {
          const owned = rows.filter(row => row.acceptanceId === item.acceptanceId && (group.activation || row.taskId === item.taskId));
          const missing = item.actionIds.findIndex(id => !owned.some(row => row.actionId === id && (row.kind ?? "action") === "action"));
          if (!owned.length || missing >= 0) throw new PlanningInputConflict([{
            path: `caseAssignments.rows[${index}]` + (missing >= 0 ? `.actionIds[${missing}]` : ""),
            reason: "group_case_coverage", remedy: "为该分配补齐用例。指定动作须由本组 kind=action 的用例实际执行。" }]);
        }
        const budget: FixtureBudget = { bytes: 0 };
        const checked = validatePlanningFragment({ ...outline!.plan, cases: part.cases, ...(part.activationCases.length ? { activationCases: part.activationCases } : {}) }, { architecture, freshWorkspace: true }, budget);
        total.expanded += budget.bytes ?? 0;
        total.text += budget.textBytes ?? 0;
        const fixtureMax = legacy ? expandedBytes : FIXTURE_LIMITS.planBytes;
        if (total.expanded > fixtureMax || total.text > fixtureMax)
          throw new PlanningInputConflict([{ path: legacy ? `plan.${field}` : "caseAssignments.expandedBytes", reason: "group_fixture_limit",
            remedy: `夹具展开 ${total.expanded} 字节，合成与测量的文本工作量 ${total.text} 字节，两项各限 ${fixtureMax} 字节。合并重复样本，保留必要边界。` }]);
        return { cases: checked.cases, activationCases: checked.activationCases ?? [] };
      } };
  });
  const assemble = (results: CasePart[]) => {
    const cases = results.flatMap(part => part.cases), activationCases = results.flatMap(part => part.activationCases);
    return validatePlan({ ...outline!.plan, cases, ...(activationCases.length ? { activationCases,
      activationChecks: outline!.activationScopes.map(scope => ({ ...scope, caseIds: activationCases.filter(test => test.acceptanceId === scope.acceptanceId).map(test => test.id) })) } : {}) }, { architecture, freshWorkspace: true });
  };
  const results = await runDevelopmentParts(controller, ctx, key, { ...binding, outlineHash }, parts, 8, assemble, legacy ? undefined : createBudget);
  const candidate = assemble(results);
  const saved = await controller.artifacts.saveRepairCandidate(ctx.record.agentId, ctx.record.id, candidate, { signal: ctx.signal });
  if (hashValue(saved.plan) !== hashValue(candidate)) throw new InputError("分组规划合并材料与候选不一致。");
  ctx.record.planningArtifact = saved.snapshot;
  ctx.record.pendingPlan = { plan: candidate, planHash: hashValue(candidate) };
  await controller.save(ctx);
  return candidate;
}
