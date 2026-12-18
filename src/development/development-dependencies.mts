import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DependencyRequest, DevelopmentApplication, DevelopmentPlan } from "../contracts/development.mjs";
import type { ToolSchema } from "../contracts/tools.mjs";
import type { NeumaTool } from "../runtime/execution-port.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import { InputError } from "../requirements/core.mjs";
import { hasEnvironmentPolicy, libraryRequests, modulePath } from "../applications/page-build-contract.mjs";
import { DependencyCache } from "../services/dependency-cache.mjs";
import { PageDependencies } from "../services/page-dependencies.mjs";
import { approvedPageCatalog, inspectCandidate } from "./page-library-admission.mjs";
import { atomicJSON, readJSON } from "../services/service-files.mjs";
import type { ProgressOptions } from "../services/service-port.mjs";
import type { ManagedServiceManager } from "../services/managed-service-manager.mjs";
import { hashValue } from "./development-contract.mjs";
import { PlanningInputConflict } from "./development-input-admission.mjs";
import { MANAGED_PYTHON } from "../services/service-runtime.mjs";
import { developmentNetworkAllowed } from "./development-platform.mjs";
import type { DevelopmentContext, DevelopmentRunRecord, TaskProgress } from "./development-controller-types.mjs";
import { ownsPageResources } from "./development-context.mjs";
import type { DevelopmentController } from "./development.mjs";

export function createPageDependencies(dataDir: string, services?: ManagedServiceManager) {
  const cache = services?.runtimeStore?.cache ?? new DependencyCache(join(dataDir, "page-environments", "artifacts"));
  return new PageDependencies(cache, scope => approvedPageCatalog(cache,scope));
}

export function dependencyScope(record: Pick<DevelopmentRunRecord,"agentId"|"id"|"architectureRef"|"libraryDecisions">) {
  const approvals = record.libraryDecisions?.filter(choice=>choice.approved).map(choice=>choice.digest);
  return { agentId:record.agentId, runId:record.id, architectureHash:record.architectureRef.candidateHash,
    ...(approvals?.length ? { approvals } : {}) };
}

export async function pageImportGuide(controller: DevelopmentController,ctx: DevelopmentContext,files:string[]) {
  const page = ctx.record.plan?.application?.page;
  if (!page?.build || !ownsPageResources({files},page)) return {};
  const scope = dependencyScope(ctx.record);
  const lock = await controller.pageDependencies.verify(scope, page.build);
  const catalog = await controller.pageDependencies.directory(scope);
  const packages = lock.packages.map(pkg => {
    const { example } = catalog.candidates.find(item => item.name === pkg.name && item.version === pkg.version)!;
    return { ...pkg, imports: lock.imports[pkg.name], ...(example ? { example } : {}) };
  });
  return {pageImports:{module:lock.module, packages,
    usage:"从已列出的入口静态 import，样式也从模块中导入。不要写 node_modules、远端脚本或构建产物。"}};
}

export function checkDependencyRequest(record: DevelopmentRunRecord, task: Pick<TaskProgress,"files">, request: DependencyRequest) {
  const app = record.plan?.application;
  if (!app || !hasEnvironmentPolicy(record.architecture) || record.plan?.schemaVersion !== 3
    || request.target === "browser" && (!app.page || !ownsPageResources(task,app.page)
      || request.module && !app.page.resources.some(file => file.path === request.module && /\.m?js$/.test(file.path)))
    || request.target === "service" && (!app.service || !task.files.includes(app.service.entrypoint)))
    throw new PlanningInputConflict([{path:"work.dependencyRequest",reason:"dependency_scope_invalid",
      remedy:"依赖变更仅限当前任务负责的页面或受管后台，模块须已列入授权资源。"}]);
  const previous = request.target === "browser" ? app.page?.build?.packages : app.service?.dependencies?.packages;
  if (!previous?.length && !request.packages.length) throw new PlanningInputConflict([{path:"work.dependencyRequest.packages",
    reason:"dependency_removal_empty",remedy:"当前没有可删除的依赖，请检查目标环境。"}]);
}

export function pendingDependencyRequest(record: DevelopmentRunRecord) {
  const handoff = record.handoffs.at(-1);
  return record.needsReplan && handoff?.dependencyRequest && handoff.dependencyPlanHash === record.planHash ? handoff : null;
}

function packageName(name: string, python: boolean) {
  return python ? name.toLowerCase().replace(/[-_.]+/g, "-") : name;
}

// A resolved tree includes transitive dependencies. Its hash alone cannot tell which roots the planner requested.
function serviceRoots(packages: unknown, python: boolean) {
  if (!Array.isArray(packages)) throw new InputError("请提供后台所需的直接包与精确版本。");
  const roots = packages.map(value => {
    const { name, version } = objectFields(value);
    if (typeof name !== "string" || typeof version !== "string") throw new InputError("后台依赖需要包名和精确版本。");
    return [packageName(name, python), version] as const;
  }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (new Set(roots.map(([name]) => name)).size !== roots.length) throw new InputError("同一个后台依赖不能重复申请。");
  return hashValue(roots);
}

export function checkDependencyRevision(record: DevelopmentRunRecord, next: DevelopmentPlan, codeHash: string) {
  const handoff = pendingDependencyRequest(record);
  if (!handoff) return;
  const request = handoff.dependencyRequest!, previous = record.plan!;
  const task = record.tasks.find(item => item.id === handoff.taskId);
  if (handoff.codeHash !== codeHash || !task || hashValue(previous) !== handoff.dependencyPlanHash)
    throw new InputError("依赖变更引用的代码或计划已变化，不能套用旧申请。");
  checkDependencyRequest(record,task,request);
  const withoutChange = (plan: DevelopmentPlan) => {
    const value = structuredClone(plan);
    if (request.target === "browser" && value.application?.page) delete value.application.page.build;
    if (request.target === "service" && value.application?.service) delete value.application.service.dependencies;
    return value;
  };
  const page = next.application?.page?.build, browser = request.target === "browser";
  const selected = (browser ? page?.packages : next.application?.service?.dependencies?.packages) ?? [];
  const python = !browser && next.application?.service?.language === "python";
  if (isDeepStrictEqual(next,previous) || !isDeepStrictEqual(withoutChange(previous),withoutChange(next))
    || browser && (page?.module !== request.module || selected.length !== request.packages.length)
    || !request.packages.length && selected.length || request.packages.some(({name,version}) =>
      !selected.some(item => item.name === packageName(name, python) && (!version || version === item.version))))
    throw new PlanningInputConflict([{path:browser?"plan.application.page.build":"plan.application.service.dependencies",
      reason:"dependency_revision_invalid",remedy:"本轮只允许按申请更换页面 build 或后台 dependencies。请保持所有任务、原用例、断言、权限和其他配置不变。"}]);
}

export function acquisitionPolicy(controller: DevelopmentController, ctx: DevelopmentContext): ProgressOptions {
  return { signal:ctx.signal, allowNetwork:developmentNetworkAllowed(ctx.record.architecture),
    beforeDownload: async () => {
      await controller.current(ctx);
      if (!developmentNetworkAllowed(ctx.record.architecture)) throw new InputError("制作阶段禁止联网，只能复用已验证的本地组件。");
    },
    onProgress: row => {
      controller.guard(ctx);
      if (typeof row.bytes === "number" && typeof row.sha256 === "string") {
        const stats = ctx.record.artifactStats ??= {};
        for (const key of [row.key,row.sha256]) if (typeof key==="string" && !Object.hasOwn(stats,key))
          stats[key] = {cached:row.status==="dependency_cached",bytes:row.bytes};
      }
      const label = row.status === "dependency_cached" ? "正在核对本地组件" : "正在准备运行组件";
      ctx.onProgress({ type:"status", phase:ctx.record.phase, label:label+(row.name ? " "+String(row.name) : "") });
    } };
}

export function pageResolverTools(controller: DevelopmentController, ctx: DevelopmentContext, planning: boolean): NeumaTool[] {
  const { architecture } = ctx.record;
  if (!hasEnvironmentPolicy(architecture) || architecture.design.schemaVersion !== 3 || !architecture.design.interaction?.page) return [];
  const tool = (name: string, description: string, parameters: ToolSchema, run: (v: Record<string, unknown>) => Promise<unknown>): NeumaTool => ({
    name, label:description, description, parameters, executionMode:"sequential",
    execute: async (_id, value) => {
      await controller.current(ctx);
      const data = await run(objectFields(value));
      controller.guard(ctx);
      return { content:[{type:"text",text:JSON.stringify(data)}], details:{} };
    } });
  const tools = [tool("find_dependencies", "按能力或库名查询本机已准入的页面库、版本与导入入口，空查询列出候选，不下载。",
    {type:"object", additionalProperties:false, properties:{ query:{type:"string",maxLength:150} }, required:[] },
    v => controller.pageDependencies.find(typeof v.query === "string" ? v.query : "",dependencyScope(ctx.record)))];
  if (planning) tools.push(tool("resolve_page_dependencies", "核实页面所需的全部直接依赖，按需准备并返回本次规划专用的 build。禁网时只用已验证的本地包。",
    {type:"object", additionalProperties:false, properties:{module:modulePath,packages:libraryRequests},required:["module","packages"]},
    v => controller.pageDependencies.resolve(dependencyScope(ctx.record),v.module,v.packages,acquisitionPolicy(controller,ctx))));
  if (planning && developmentNetworkAllowed(architecture)) {
    const probe = tool("propose_page_dependency","仅在目录内无等效方案时核实一个 npm 精确版本。隔离导入通过后暂停研发，等待用户就本次研发作决定。",
      {type:"object",additionalProperties:false,required:["name","version","purpose"],properties:{
        name:{type:"string",maxLength:180},version:{type:"string",maxLength:100},purpose:{type:"string",minLength:1,maxLength:200},
        imports:{type:"array",minItems:1,maxItems:10,items:{type:"string",maxLength:300}}}},
      async value => {
        if (ctx.record.pageProposal || ctx.record.libraryDecisions?.some(item=>item.name===value.name && item.version===value.version))
          throw new InputError("本轮已经有该库的准入决定或待确认项，请按现有决定选择。");
        ctx.onProgress({type:"status",phase:"planning",label:"正在核实组件来源，并在独立浏览器中检查兼容性…"});
        const proposal = await inspectCandidate(controller.pageDependencies,dependencyScope(ctx.record),value,acquisitionPolicy(controller,ctx));
        await controller.current(ctx);
        ctx.record.pageProposal = proposal;
        ctx.record.status = "blocked";
        ctx.record.delivery = "blocked";
        ctx.record.summary = "新页面组件 "+proposal.name+" "+proposal.version+" 已通过隔离导入检查，请在研发进度中确认是否允许本次使用。";
        await controller.save(ctx);
        return {pendingApproval:true, name:proposal.name, version:proposal.version};
      });
    tools.push({...probe,execute:async (...args)=>({...await probe.execute(...args),terminate:true})});
  }
  return tools;
}

function serviceIdentity(record: DevelopmentRunRecord) {
  const { language, hosting } = record.architecture.design.execution!;
  return { language, host:hosting, platform:hosting === "docker" ? "linux" : process.platform,
    arch:hosting==="docker" ? "arm64" : process.arch,
    runtime:language==="python" ? MANAGED_PYTHON.sha256 : process.versions.node };
}

function proofPath(cache: DependencyCache, record: DevelopmentRunRecord, packages: unknown) {
  const {agentId,runId,architectureHash} = dependencyScope(record);
  return join(cache.root, "service-locks", hashValue([agentId,runId,architectureHash,serviceIdentity(record),packages])+".json");
}

export async function resolveServiceLock(controller: DevelopmentController, ctx: DevelopmentContext, packages: unknown) {
  const policy = acquisitionPolicy(controller,ctx), target = serviceIdentity(ctx.record);
  const resolve = () => controller.services!.resolveDependencies({ ...policy, language:target.language,host:target.host,packages });
  if (!hasEnvironmentPolicy(ctx.record.architecture)) return resolve();
  const cache = controller.pageDependencies.cache;
  const pending = pendingDependencyRequest(ctx.record)?.dependencyRequest;
  const roots = serviceRoots(packages, target.language === "python");
  if (pending?.target === "service" && roots !== serviceRoots(pending.packages, target.language === "python"))
    throw new InputError("本轮只能解析补库申请中的全部直接依赖和精确版本。");
  const request = { target, packages }, path = join(cache.root,"service-resolutions",hashValue(request)+".json");
  const prior = objectFields(await readJSON(path));
  let locks = isDeepStrictEqual(prior.request,request) && Array.isArray(prior.locks) && prior.hash === hashValue(prior.locks) ? prior.locks : null;
  if (locks) {
    for (const item of locks) {
      const {sha256} = objectFields(item);
      const data = typeof sha256 === "string" && await cache.read(sha256);
      if (!data) { locks = null; break; }
      await policy.onProgress?.({status:"dependency_cached",sha256,bytes:data.length});
    }
  }
  if (!locks) {
    if (!policy.allowNetwork) throw new InputError("没有命中该平台的完整本地依赖锁，未联网。请选择本机已有版本或报告环境缺口。");
    locks = await resolve();
    controller.guard(ctx);
    await atomicJSON(path,{ request,locks,hash:hashValue(locks) });
  }
  await controller.current(ctx);
  await atomicJSON(proofPath(cache,ctx.record,{ roots, locks }), { roots });
  await atomicJSON(proofPath(cache,ctx.record,locks),locks);
  return locks;
}

export async function resolveImageLock(controller:DevelopmentController, ctx:DevelopmentContext, image:unknown) {
  const policy = acquisitionPolicy(controller,ctx);
  if (!hasEnvironmentPolicy(ctx.record.architecture)) return controller.services!.resolveDockerImage({image,...policy});
  if (typeof image!=="string" || image.length>250) throw new InputError("请提供 Docker Hub 官方基础镜像和精确标签。");
  const cache = controller.pageDependencies.cache;
  const path = join(cache.root,"service-images",hashValue([image,"linux/arm64"])+".json");
  const stored = objectFields(await readJSON(path));
  let receipt = objectFields(stored.receipt);
  if (stored.hash!==hashValue(receipt) || stored.image!==image || typeof receipt.baseImage!=="string") {
    if (!policy.allowNetwork) throw new InputError("本机没有这个版本的已验证镜像摘要，未联网。");
    receipt = await controller.services!.resolveDockerImage({image,...policy});
    await atomicJSON(path,{image,receipt,hash:hashValue(receipt)});
  }
  await controller.current(ctx);
  await atomicJSON(proofPath(cache,ctx.record,receipt.baseImage),receipt);
  return receipt;
}

export async function verifyDependencyLocks(controller: DevelopmentController, ctx: DevelopmentContext, app?: DevelopmentApplication) {
  if (!hasEnvironmentPolicy(ctx.record.architecture)) return;
  const build = app?.page?.build, packages = app?.service?.dependencies?.packages;
  if (app?.service?.host==="docker") {
    const image = app.service.docker?.baseImage;
    if (!image || objectFields(await readJSON(proofPath(controller.pageDependencies.cache,ctx.record,image))).baseImage!==image)
      throw new PlanningInputConflict([{path:"plan.application.service.docker.baseImage",reason:"invalid_service_image_lock",
        remedy:"Docker 基础镜像摘要须来自本次研发的官方镜像核实结果。"}]);
  }
  if (build) {
    try { await controller.pageDependencies.verify(dependencyScope(ctx.record),build); }
    catch { throw new PlanningInputConflict([{path:"plan.application.page.build",reason:"invalid_page_lock",
      remedy:"与本次获准的页面依赖锁不一致，请重新调用 resolve_page_dependencies 并完整复制 build。"}]); }
  }
  const pending = pendingDependencyRequest(ctx.record)?.dependencyRequest;
  if (packages?.length && pending?.target === "service") {
    const roots = serviceRoots(pending.packages, app?.service?.language === "python");
    const proof = await readJSON(proofPath(controller.pageDependencies.cache, ctx.record, { roots, locks: packages }));
    if (objectFields(proof).roots !== roots)
      throw new PlanningInputConflict([{ path:"plan.application.service.dependencies", reason:"dependency_revision_invalid",
        remedy:"请按本轮申请的全部直接依赖与精确版本解析并提交完整回执，不能混入其他直接包。" }]);
  }
  if (packages?.length && !isDeepStrictEqual(await readJSON(proofPath(controller.pageDependencies.cache,ctx.record,packages)),packages))
    throw new PlanningInputConflict([{path:"plan.application.service.dependencies",reason:"invalid_service_lock",
      remedy:"完整的后台依赖锁须来自本次获准的后台解析工具，不能自行填写下载地址或摘要。"}]);
}
