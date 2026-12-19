import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ENVIRONMENT_FILE, PAGE_OUTPUT, hasEnvironmentPolicy, isReleasePath } from "../applications/page-build-contract.mjs";
import { bindApplicationManifest, bindPreviewManifest, validateApplicationManifest } from "../applications/application-contract.mjs";
import type { PagePreviewDescriptor } from "../applications/application-service.mjs";
import { InputError } from "../requirements/core.mjs";
import { bundlePage, PAGE_COMPILER } from "../applications/page-bundle.mjs";
import { serviceHash, ServiceError } from "../services/service-contract.mjs";
import { atomicJSON, readJSON } from "../services/service-files.mjs";
import { MANAGED_PYTHON } from "../services/service-runtime.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import { pageLicenseFiles, type PageLibraries } from "../services/page-dependencies.mjs";
import type { DevelopmentController } from "./development.mjs";
import type { DevelopmentContext, DevelopmentRunRecord, DevelopmentDeliveryRecord, EnvironmentSummary } from "./development-controller-types.mjs";
import { developmentSnapshotHash, inspectDevelopmentCode, type DevelopmentSnapshot, type DevelopmentWorkspace } from "./development-workspace.mjs";
import { dependencyScope, acquisitionPolicy, verifyDependencyLocks } from "./development-dependencies.mjs";
import { hashValue } from "./development-contract.mjs";

export const deliveryVersionFor = (runId: string, snapshot:DevelopmentSnapshot) => runId + ":" + snapshot.hash;

// Opening or rolling back a delivery reads only the sealed snapshot. No resolver, network or rebuild.
export async function validateDeliverySnapshot(workspace:Pick<DevelopmentWorkspace,"validateSnapshot">, record:DevelopmentRunRecord | DevelopmentDeliveryRecord, agentId:string) {
  const pkg = record.package;
  if (!pkg || record.agentId !== agentId || pkg.planHash !== record.planHash)
    throw new InputError("应用交付与当前研发计划不一致");
  let receipt:Buffer | undefined;
  const snapshot = await workspace.validateSnapshot(pkg.snapshot,agentId,files => { receipt=files.get(ENVIRONMENT_FILE); });
  if (snapshot.hash !== pkg.codeHash) throw new InputError("应用交付摘要与验收快照不一致");
  const plan = record.plan, app = plan?.application;
  const policy = hasEnvironmentPolicy(record.architecture);
  if (!pkg.release && !(policy && (app?.page?.build || app?.service))) return snapshot;
  const invalid = () => new InputError("运行环境与已验收的源码、依赖或交付清单不一致");
  if (!policy || pkg.release?.version !== 1 || !receipt || !plan || !app || hashValue(plan) !== pkg.planHash
    || pkg.release.sourceHash !== developmentSnapshotHash(snapshot.files.filter(file=>!isReleasePath(file.path)))
    || pkg.acceptanceLedger && pkg.acceptanceLedger.binding.codeHash !== snapshot.hash) throw invalid();
  let parsed;
  try { parsed = objectFields(JSON.parse(receipt.toString("utf8"))); } catch { throw invalid(); }
  const input = objectFields(parsed.input), browser = objectFields(parsed.browser);
  const assets = snapshot.files.filter(file=>file.path.startsWith(PAGE_OUTPUT)).map(({path,hash,size})=>({path,sha256:hash,bytes:size}));
  if (input.version !== 1 || input.sourceHash !== pkg.release.sourceHash || input.planHash !== pkg.planHash
    || !isDeepStrictEqual(input.scope,dependencyScope(record)) || !isDeepStrictEqual(input.build,app.page?.build ?? null)
    || !isDeepStrictEqual(input.backend,app.service?.dependencies?.packages ?? [])
    || (app.page?.build ? !isDeepStrictEqual(browser.assets,assets) || !assets.length : parsed.browser !== null || assets.length))
    throw invalid();
  const manifest = validateApplicationManifest(pkg.application,{snapshot,stored:true});
  if (!isDeepStrictEqual(manifest,bindApplicationManifest(app,snapshot,manifest.evidenceIds))) throw invalid();
  return snapshot;
}

function libraryNotices(libraries: PageLibraries) {
  return [...libraries.values()].map(({pin,files}) => {
    const entries = pageLicenseFiles(files);
    if (!entries.length) throw new ServiceError("page_license_missing",pin.name+" 缺少可归档的许可说明。");
    const notices = entries.map(([name,bytes]) => ({ name, sha256:serviceHash(bytes), text:bytes.toString("utf8") }));
    return { ...pin, notices };
  });
}

export async function sealDevelopmentRelease(controller: DevelopmentController, ctx: DevelopmentContext, source: DevelopmentSnapshot) {
  return buildSnapshot(controller, ctx, source, false);
}

export async function buildDevelopmentPreview(controller: DevelopmentController, ctx: DevelopmentContext,
  source: DevelopmentSnapshot): Promise<PagePreviewDescriptor> {
  await controller.current(ctx);
  const { record } = ctx, app = record.plan?.application;
  if (!app?.page || source.agentId !== record.agentId || !record.planHash || hashValue(record.plan) !== record.planHash)
    throw new InputError("预览缺少本批次冻结的页面计划");
  const frozen = await controller.workspace.validateSnapshot(source, record.agentId);
  const snapshot = await buildSnapshot(controller, ctx, frozen, true);
  const manifest = bindPreviewManifest(app, snapshot);
  const frontendOnly = !snapshot.files.some(file => file.path === manifest.entrypoint);
  await controller.current(ctx);
  return { agent: { id: record.agentId, revision: record.version }, architecture: record.architecture,
    preview: { sourceHash: source.hash, frontendOnly }, snapshot, manifest,
    deliveryVersion: "preview_" + deliveryVersionFor(record.id, snapshot) };
}

async function buildSnapshot(controller: DevelopmentController, ctx: DevelopmentContext, source: DevelopmentSnapshot, preview: boolean) {
  const { record,signal } = ctx, app = record.plan!.application;
  const page = app?.page, build = page?.build, service = app?.service;
  if (!hasEnvironmentPolicy(record.architecture) || !build && !service) { if (!preview) delete record.environment; return source; }
  await controller.current(ctx);
  await verifyDependencyLocks(controller,ctx,app);
  const cache = controller.pageDependencies.cache;
  const runtime = service?.host === "docker" ? { host:service.host, docker:service.docker }
    : { host:service?.host ?? "builtin", platform:process.platform, arch:process.arch,
      ...(service?.language === "python" ? {python:MANAGED_PYTHON} : {node:process.versions.node}) };
  const input = { version:1, scope:dependencyScope(record), sourceHash:source.hash, planHash:record.planHash,
    runtime, backend:service?.dependencies?.packages ?? [], build:build ?? null, compiler:build ? PAGE_COMPILER : null };
  const key = hashValue(input), pointer = join(cache.root,"release-index",key+".json");
  const describe = async (snapshot:DevelopmentSnapshot) => {
    if (preview) return snapshot;
    const assets = snapshot.files.filter(item=>item.path.startsWith(PAGE_OUTPUT));
    const packages:EnvironmentSummary["packages"] = input.backend.map(item=>({
      name:item.name,version:item.version,source:new URL(item.url).hostname,target:"service",purpose:"后台运行组件",
      ...record.artifactStats?.[item.sha256] }));
    if (build) {
      const lock = await controller.pageDependencies.verify(input.scope,build);
      const directory = await controller.pageDependencies.directory(input.scope);
      for (const pin of lock.pins) {
        const direct = build.packages.some(item=>item.name===pin.name);
        const candidate = directory.candidates.find(item=>item.name===pin.name && item.version===pin.version);
        packages.push({name:pin.name,version:pin.version,license:pin.license,source:new URL(pin.url).hostname,target:"browser",
          purpose:direct ? candidate?.purpose ?? "页面组件" : "间接依赖",...record.artifactStats?.[pin.integrity]});
      }
    }
    const runtimeLabel = service?.host === "docker" ? `Docker · ${service.docker!.baseImage}`
      : [service ? "受管" : "内置", service?.language === "python" ? `Python ${MANAGED_PYTHON.version}` : `Node.js ${process.versions.node}`,
        `${process.platform}/${process.arch}`].join(" · ");
    record.environment = {sourceHash:source.hash, runtime:runtimeLabel, assets:assets.length, bytes:assets.reduce((n,item)=>n+item.size,0),
      ...(build ? {compiler:PAGE_COMPILER.esbuild} : {}),packages};
    return snapshot;
  };
  const prior = objectFields(await readJSON(pointer));
  if (prior.key === key && typeof prior.hash === "string" && /^[a-f0-9]{64}$/.test(prior.hash)) {
    const candidate = {agentId:source.agentId,path:join(source.path,"..",prior.hash),hash:prior.hash,files:prior.files};
    if (Array.isArray(candidate.files)) {
      const frozen = await controller.workspace.validateSnapshot({...candidate,files:candidate.files},source.agentId);
      const bytes = (await inspectDevelopmentCode(frozen.path)).contents.get(ENVIRONMENT_FILE);
      if (!bytes || !isDeepStrictEqual(objectFields(JSON.parse(bytes.toString("utf8"))).input,JSON.parse(JSON.stringify(input))))
        throw new ServiceError("invalid_release_receipt","已封存的运行环境与本次研发不匹配。");
      return describe(frozen);
    }
  }
  const files = new Map<string,Buffer>();
  let browser = null;
  if (page && build) {
    ctx.onProgress({type:"status",phase:"verifying",label:"正在打包页面、样式和本地字体…"});
    const libs = await controller.pageDependencies.materialize(input.scope,build,preview ? {signal,allowNetwork:false} : acquisitionPolicy(controller,ctx));
    const code = await inspectDevelopmentCode(source.path);
    if (code.hash !== source.hash) throw new ServiceError("snapshot_changed");
    const result = await bundlePage(page,code.contents,libs,signal);
    for (const [path,bytes] of [...result.outputs].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)) files.set(PAGE_OUTPUT+path,bytes);
    browser = { used:result.used, libraries:libraryNotices(libs),
      assets:[...files].map(([path,bytes]) => ({ path,sha256:serviceHash(bytes),bytes:bytes.length })) };
  }
  const receipt = Buffer.from(JSON.stringify({ input, browser }));
  if (receipt.length > 2*1024*1024) throw new ServiceError("page_bundle_invalid","依赖声明和许可超过 2 MiB，请缩小依赖范围。");
  files.set(ENVIRONMENT_FILE,receipt);
  await controller.current(ctx);
  const release = await controller.workspace.release(source,files,signal);
  controller.guard(ctx);
  await atomicJSON(pointer,{key, hash:release.hash,files:release.files});
  return describe(release);
}
