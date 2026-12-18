import type { DependencyLock } from "../contracts/service.mjs";
import { managedPackageFiles, type ServiceRuntimeStore } from "./service-runtime.mjs";
import type { UnknownRecord } from "../contracts/json.mjs";
import { objectFields, isArray, errorField } from "../runtime/type-boundary.mjs";
interface RequestedPackage { name: string; version: string }
interface ResolutionOptions extends ProgressOptions { fetchImpl?: typeof fetch; host?: string; artifacts?: DependencyCache | undefined }
import semver from "semver";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { ServiceError, serviceHash } from "./service-contract.mjs";
import { privateDirectory } from "./service-files.mjs";
import { cleanServiceEnvironment, commandResult, managedSandboxProfile } from "./service-process.mjs";
import { boundedResponse, checkAcquisition, type DependencyCache } from "./dependency-cache.mjs";
import type { ProgressOptions } from "./service-port.mjs";

async function json(url: string, { signal, fetchImpl }: { signal?: AbortSignal | undefined; fetchImpl: typeof fetch }): Promise<UnknownRecord> {
  signal = signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
  const response = await fetchImpl(url, { signal, redirect: "error" });
  if (!response.ok) throw new ServiceError("dependency_metadata_unavailable");
  const text = (await boundedResponse(response, 32 * 1024 * 1024, signal)).toString("utf8");
  return objectFields(JSON.parse(text));
}
function requestedPackages(packages: unknown): asserts packages is RequestedPackage[] {
  if (!Array.isArray(packages) || !packages.length || packages.length > 80 || packages.some((pkg) => !pkg || typeof pkg.name !== "string" || !/^(?:@[a-z0-9._-]+\/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,150}$/.test(pkg.name) || typeof pkg.version !== "string" || !/^[0-9][a-zA-Z0-9.+_-]{0,99}$/.test(pkg.version))) throw new ServiceError("dependency_exact_versions_required");
}
export async function resolveNodeDependencies(packages: unknown, options: ResolutionOptions = {}) {
  const { signal, fetchImpl = fetch, host = "managed", artifacts } = options;
  requestedPackages(packages); const cache = new Map<string, Promise<UnknownRecord>>(), result: DependencyLock[] = [], paths = new Set<string>();
  const metadata = async (name: string) => {
    if (!cache.has(name)) {
      await checkAcquisition(options);
      cache.set(name, json(`https://registry.npmjs.org/${encodeURIComponent(name)}`, { signal, fetchImpl }));
    }
    return cache.get(name)!;
  };
  const visit = async (name: string, range: string, path: string, ancestors: RequestedPackage[]): Promise<void> => {
    signal?.throwIfAborted();
    if (ancestors.some((ancestor) => ancestor.name === name && semver.satisfies(ancestor.version, range))) return;
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || !semver.validRange(range)) throw new ServiceError("unsupported_dependency_reference");
    const data = await metadata(name), version = semver.maxSatisfying(Object.keys(objectFields(data.versions)), range);
    if (!version) throw new ServiceError("dependency_version_unavailable");
    const item = objectFields(objectFields(data.versions)[version]), dist = objectFields(item.dist);
    const platform = host === "docker" ? "linux" : "darwin";
    const supports = (constraints: unknown, current: string) => !constraints || isArray(constraints) && !constraints.includes(`!${current}`) && (!constraints.some((value) => typeof value !== "string" || !value.startsWith("!")) || constraints.includes(current) || constraints.includes("any"));
    if (!supports(item.os, platform) || !supports(item.cpu, "arm64")) throw new ServiceError("incompatible_node_dependency");
    let url; try { url = new URL(String(dist.tarball)); } catch { throw new ServiceError("invalid_dependency_metadata"); }
    if (url.origin !== "https://registry.npmjs.org" || url.username || url.password || url.hash || url.search) throw new ServiceError("untrusted_dependency_source");
    if (paths.has(path)) return; if (result.length >= 200 || ancestors.length > 30) throw new ServiceError("dependency_graph_limit");
    if (typeof dist.integrity !== "string") throw new ServiceError("dependency_integrity_missing");
    const match = /^(sha512|sha256)-([A-Za-z0-9+/=]+)$/.exec(dist.integrity);
    if (!match) throw new ServiceError("dependency_integrity_missing");
    await checkAcquisition(options);
    const timeout = signal ? AbortSignal.any([signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000);
    const bytes = artifacts ? await artifacts.acquire(url.href, { integrity: dist.integrity }, options)
      : await boundedResponse(await fetchImpl(url, { signal: timeout, redirect: "error" }), 128 * 1024 * 1024, timeout);
    const { createHash } = await import("node:crypto");
    if (createHash(match[1]!).update(bytes).digest("base64") !== match[2]) throw new ServiceError("dependency_digest_mismatch");
    if (host === "managed") managedPackageFiles(bytes, { name, version });
    paths.add(path); result.push({ name, version, url: url.href, sha256: serviceHash(bytes), filename: `${name.replace(/^@/, "").replaceAll("/", "-")}-${version}.tgz`, installPath: path });
    const next = [...ancestors, { name, version }];
    const required = { ...objectFields(item.dependencies), ...objectFields(item.optionalDependencies), ...Object.fromEntries(Object.entries(objectFields(item.peerDependencies)).filter(([key]) => !objectFields(objectFields(item.peerDependenciesMeta)[key]).optional)) };
    for (const [dependency, constraint] of Object.entries(required).sort(([a], [b]) => a.localeCompare(b))) {
      try { if (typeof constraint !== "string") throw new ServiceError("unsupported_dependency_reference"); await visit(dependency, constraint, `${path}/node_modules/${dependency}`, next); }
      catch (error) { if (!(Object.hasOwn(item.optionalDependencies ?? {}, dependency) && errorField(error, "reason") === "incompatible_node_dependency")) throw error; }
    }
  };
  for (const pkg of packages) await visit(pkg.name, pkg.version, `node_modules/${pkg.name}`, []);
  return result;
}

// The pinned Python runtime provides PEP 440, 508 and wheel-tag handling. The
// sandbox can only choose an index or ask for another name. It never fetches,
// imports, builds, or installs anything from a distribution.
const SELECT_WHEELS = `import sys,json,zipfile,email,os
from pip._vendor.packaging.markers import default_environment
from pip._vendor.packaging.requirements import Requirement
from pip._vendor.packaging.specifiers import SpecifierSet
from pip._vendor.packaging.utils import canonicalize_name as norm,parse_wheel_filename
from pip._vendor.packaging.version import Version
from pip._internal.utils.compatibility_tags import get_supported
data=json.load(sys.stdin)
env=default_environment()
platforms=None
if data['docker']:
 env.update(sys_platform='linux',platform_system='Linux',platform_machine='aarch64',os_name='posix',platform_release='',platform_version='')
 platforms=['manylinux_2_28_aarch64','manylinux_2_17_aarch64','manylinux2014_aarch64']
supported={tag:i for i,tag in enumerate(get_supported(platforms=platforms))}
def ask(**result):
 print(json.dumps(result));sys.exit(0)
def allowed(spec):
 return not spec or SpecifierSet(spec).contains(env['python_full_version'])
def choices(name,reqs):
 if name not in data['index']: ask(project=name)
 found=[]
 for row in data['index'][name]:
  i,filename,version,spec=row
  try:
   package,v,_,tags=parse_wheel_filename(filename)
   if package!=name or v!=Version(version) or not allowed(spec): continue
   if not all(r.specifier.contains(v) for r in reqs): continue
   quality=min(supported[tag] for tag in tags if tag in supported)
  except (ValueError,TypeError): continue
  found.append((v,-quality,i))
 return sorted(found,reverse=True)
def children(i,name,v,extras):
 path=str(i)+'.whl'
 if not os.path.exists(path): ask(wheel=i)
 with zipfile.ZipFile(path) as z:
  infos=[f for f in z.infolist() if f.filename.endswith('.dist-info/METADATA')]
  if len(infos)!=1 or infos[0].file_size>4194304: raise ValueError()
  meta=email.message_from_bytes(z.read(infos[0]))
 if norm(meta['Name'])!=name or Version(meta['Version'])!=v: raise ValueError()
 if not allowed(meta['Requires-Python']): return None
 deps=[]
 for line in meta.get_all('Requires-Dist',[]):
  r=Requirement(line)
  if r.marker and not any(r.marker.evaluate(dict(env,extra=e)) for e in extras|{''}): continue
  if r.url: ask(rejected='unsupported_dependency_reference')
  deps.append(r)
 return deps
attempts=0
def solve(queue,selected,expanded):
 global attempts
 attempts+=1
 if attempts>4000 or len(selected)>200 or len(queue)>4000: ask(rejected='invalid_python_dependency_set')
 if not queue: return sorted(i for i,v in selected.values())
 name=norm(queue[0].name)
 related=[r for r in queue if norm(r.name)==name]
 remaining=[r for r in queue if norm(r.name)!=name]
 extras=set().union(*(r.extras for r in related))
 if name in selected:
  i,v=selected[name]
  if not all(r.specifier.contains(v) for r in related): return None
  if extras<=expanded[name]: return solve(remaining,selected,expanded)
  extras|=expanded[name]
  choices_for_name=[(v,0,i)]
 else: choices_for_name=choices(name,related)
 for v,rank,i in choices_for_name:
  deps=children(i,name,v,extras)
  if deps is None: continue
  answer=solve(remaining+deps,{**selected,name:(i,v)},{**expanded,name:extras})
  if answer is not None: return answer
 return None
ask(result=solve([Requirement(x['name']+'=='+x['version']) for x in data['roots']],{},{}))`;

export async function resolvePythonDependencies(packages: unknown, options: ResolutionOptions & { runtimeStore: ServiceRuntimeStore }) {
  requestedPackages(packages);
  const {runtimeStore,host="managed",fetchImpl=fetch,signal} = options;
  const artifacts=options.artifacts ?? runtimeStore.cache;
  const docker=host==="docker";
  if (packages.some(pkg=>pkg.name.includes("/"))) throw new ServiceError("invalid_python_dependency_set");
  await checkAcquisition(options);
  const runtime = await runtimeStore.prepare("python",options);
  const parent = await privateDirectory(join(runtimeStore.rootDir,"resolution")), stage = await mkdtemp(join(parent,"resolve-"));
  const index: Record<string,[number,string,string,string][]> = Object.create(null);
  const assets: DependencyLock[] = [], obtained = new Set<number>();
  let bytesRemaining=512*1024*1024;
  const addProject = async (name:string) => {
    if (!/^[a-z0-9][a-z0-9-]{0,150}$/.test(name) || Object.hasOwn(index,name) || Object.keys(index).length>=200)
      throw new ServiceError("invalid_python_dependency_set");
    await checkAcquisition(options);
    const metadata = await json("https://pypi.org/pypi/"+name+"/json",{signal,fetchImpl});
    const entries: [number,string,string,string][] = [];
    for (const [version,items] of Object.entries(objectFields(metadata.releases))) {
      if (!/^[0-9][A-Za-z0-9.+_-]{0,99}$/.test(version) || !isArray(items)) continue;
      for (const value of items) {
        const row=objectFields(value), {filename,url}=row, {sha256}=objectFields(row.digests);
        if (row.yanked || row.packagetype !== "bdist_wheel" || typeof filename!=="string" || !/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,246}\.whl$/.test(filename)) continue;
        if (typeof url!=="string" || new URL(url).origin!=="https://files.pythonhosted.org" || typeof sha256!=="string" || !/^[a-f0-9]{64}$/.test(sha256))
          throw new ServiceError("untrusted_dependency_source");
        if (assets.length >= 100_000) throw new ServiceError("invalid_python_dependency_set");
        entries.push([assets.length,filename,version,typeof row.requires_python==="string" ? row.requires_python : ""]);
        assets.push({name,version,filename,url,sha256,target:docker?"linux-arm64":"darwin-arm64"});
      }
    }
    index[name]=entries;
  };
  try {
    const profile=managedSandboxProfile({executable:runtime.executable,runtimeRoot:runtime.runtimeRoot,codeDir:stage,workerDir:stage,scratchDir:stage});
    const env=cleanServiceEnvironment(stage,runtime.executable);
    for (let step=0;step<450;step++) {
      signal?.throwIfAborted();
      const input=JSON.stringify({docker,index,roots:packages});
      if (Buffer.byteLength(input)>16*1024*1024) throw new ServiceError("invalid_python_dependency_set");
      const selected=await commandResult(runtimeStore.sandboxPath,["-p",profile,runtime.executable,"-I","-B","-c",SELECT_WHEELS],
        {input,cwd:stage,env,signal,timeoutMs:30_000,maxBytes:256*1024});
      if (selected.code!==0) throw new ServiceError("invalid_python_dependency_metadata","无法在隔离环境中解析 Python 依赖与平台约束。");
      const choice=objectFields(JSON.parse(selected.stdout));
      if (choice.rejected==="unsupported_dependency_reference") throw new ServiceError("unsupported_dependency_reference");
      if (typeof choice.project==="string") { await addProject(choice.project); continue; }
      if (typeof choice.wheel==="number" && !obtained.has(choice.wheel) && assets[choice.wheel]) {
        const lock=assets[choice.wheel]!;
        const bytes=await artifacts.acquire(lock.url,lock,{...options,onProgress:row=>options.onProgress?.({...row,name:lock.name,version:lock.version})});
        bytesRemaining-=bytes.length;
        if (bytesRemaining<0) throw new ServiceError("invalid_python_dependency_set");
        await writeFile(join(stage,choice.wheel+".whl"),bytes,{flag:"wx",mode:0o600});
        obtained.add(choice.wheel);
        continue;
      }
      if (isArray(choice.result) && choice.result.length && choice.result.length<=200)
        return choice.result.map((i):DependencyLock=>{
          if (typeof i!=="number" || !obtained.has(i)) throw new ServiceError("invalid_python_dependency_set");
          return assets[i]!;
        }).sort((a,b)=>a.name.localeCompare(b.name,"en"));
      throw new ServiceError("python_dependency_resolution_failed","没有同时满足指定版本、依赖约束和目标平台的预编译 wheel。");
    }
    throw new ServiceError("invalid_python_dependency_set");
  } finally { await rm(stage,{recursive:true,force:true}); }
}
