import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PageBuild } from "../contracts/application.mjs";
import type { ProgressOptions } from "./service-port.mjs";
import { isPlainRecord, objectFields } from "../runtime/type-boundary.mjs";
import { ServiceError, serviceHash } from "./service-contract.mjs";
import { atomicJSON, readJSON } from "./service-files.mjs";
import { managedPackageFiles } from "./service-runtime.mjs";
import { DependencyCache } from "./dependency-cache.mjs";
import { packageKey, fixedVersion, validPackageName, type PageCatalog, type PagePin, type BrowserPackage } from "./page-catalog.mjs";
import semver from "semver";

export interface PageScope { agentId: string; runId: string; architectureHash: string; approvals?:string[] }
export interface PageLibrary { pin: PagePin; files: Map<string, Buffer>; metadata: Record<string, unknown>; imports: string[] }
export type PageLibraries = Map<string, PageLibrary>;
const byName = (a: BrowserPackage, b: BrowserPackage) => a.name.localeCompare(b.name, "en");
const hash = /^[a-f0-9]{64}$/;
const limit = 160 * 1024 * 1024;

export function pageLicenseFiles(files: ReadonlyMap<string, Buffer>): [string,Buffer][] {
  const separate=[...files].filter(([name,bytes])=>/^(?:licen[cs]e|notice|copying)(?:[-.][a-z0-9.-]+)?$/i.test(name) && bytes.length);
  if (separate.length) return separate;
  // Some distributions keep the author and permission notice in the source header.
  const headers: [string,Buffer][]=[];
  for (const [name,bytes] of files) {
    if (!/^[^/]+\.m?js$/i.test(name) || /\.min\.js$/i.test(name)) continue;
    const header=/^\s*(\/\*[\s\S]*?\*\/)/.exec(bytes.subarray(0,32768).toString("utf8"))?.[1];
    if (header && /copyright|author:/i.test(header) && /licen[cs]e|permission is hereby granted/i.test(header))
      headers.push([name+"#notice",Buffer.from(header)]);
  }
  return headers;
}

export function pageLibrarySet(catalog: PageCatalog, requests: unknown) {
  if (!Array.isArray(requests) || !requests.length || requests.length > 24) throw new ServiceError("invalid_page_packages");
  const roots = new Map<string, BrowserPackage>(), graph = new Map<string, PagePin>();
  const origins = new Map<string,string[]>();
  function visit(name: string, version: string, parent: string[] = []) {
    const chain = [...parent, packageKey({name,version})];
    const existing = graph.get(name);
    if (existing) {
      if (existing.version !== version) throw new ServiceError("page_dependency_conflict",
        `${origins.get(name)!.join(" → ")} 与 ${chain.join(" → ")} 版本冲突，请选择兼容版本。`);
      return;
    }
    const pin = catalog.pins[packageKey({ name, version })];
    if (!pin || graph.size >= 120) throw new ServiceError("invalid_page_dependency", name);
    graph.set(name, pin);
    origins.set(name,chain);
    for (const [dep, v] of Object.entries(pin.requires)) visit(dep, v, chain);
  }
  for (const request of requests) {
    if (!isPlainRecord(request) || !validPackageName(request.name) || roots.has(request.name)
      || Object.keys(request).some(key => !["name", "version"].includes(key))
      || request.version !== undefined && !fixedVersion(request.version)) throw new ServiceError("invalid_page_packages");
    const candidate = catalog.candidates.find(item => item.name === request.name && (!request.version || item.version === request.version));
    if (!candidate) throw new ServiceError("page_dependency_not_approved", `${request.name} 尚无获准的匹配版本。请查询本地候选或申请核实新库。`);
    roots.set(candidate.name, { name: candidate.name, version: candidate.version });
    visit(candidate.name, candidate.version);
  }
  const packages = [...roots.values()].sort(byName);
  const imports = Object.fromEntries(packages.map(pkg =>
    [pkg.name, catalog.candidates.find(row => packageKey(row) === packageKey(pkg))!.imports]));
  return { packages, pins: [...graph.values()].sort(byName), imports };
}

export function pageLock(scope: PageScope, catalog: PageCatalog, module: unknown, requests: unknown) {
  if (typeof module !== "string" || !/^[\w/-][\w./-]*\.m?js$/.test(module) || module.length > 300
    || module.split("/").some(part => !part || part.startsWith(".") || part === "node_modules")) throw new ServiceError("invalid_page_entry");
  const { packages, pins, imports } = pageLibrarySet(catalog, requests);
  const lock = { version: 1, agentId: scope.agentId, runId: scope.runId, architectureHash: scope.architectureHash, module, packages, pins, imports };
  return { build: { module, packages, lockRef: serviceHash(lock) }, lock };
}

export class PageDependencies {
  constructor(readonly cache: DependencyCache, readonly directory: (scope?:PageScope) => Promise<PageCatalog>) {}
  private lockPath(ref: string) {
    if (!hash.test(ref)) throw new ServiceError("invalid_page_lock");
    return join(this.cache.root, "page-locks", ref + ".json");
  }
  async find(query = "",scope?:PageScope) {
    const catalog = await this.directory(scope);
    const phrase = query.trim().toLowerCase();
    const words = new Set(phrase.split(/[\s，,、。！？]+/).filter(Boolean));
    // Chinese goals don't need whitespace between a capability and the rest of the sentence.
    const pairs = new Set([...phrase.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map(match => match[1]!));
    const ranked = catalog.candidates.map(item => {
      const content = [item.name, item.purpose, ...item.imports].join(" ").toLowerCase();
      let score = phrase ? 0 : 1;
      if (item.name === phrase) score += 1000;
      for (const word of words) if (content.includes(word)) score += 10 + word.length;
      for (const pair of pairs) if (content.includes(pair)) score++;
      return { item, score };
    });
    return ranked.filter(row => row.score > 0).sort((a, b) => b.score - a.score).slice(0, 24)
      .map(({item}) => ({ ...item, license: catalog.pins[packageKey(item)]!.license,
        dependencyCount: pageLibrarySet(catalog, [{ name: item.name, version: item.version }]).pins.length - 1 }));
  }
  private async prepare({pins,imports}: ReturnType<typeof pageLibrarySet>, options: ProgressOptions): Promise<PageLibraries> {
    const result: PageLibraries = new Map();
    let available = limit, count = 0;
    for (const pin of pins) {
      options.signal?.throwIfAborted();
      const bytes = await this.cache.acquire(pin.url, { integrity: pin.integrity, name: pin.name, version: pin.version }, { ...options,
        onProgress: row => options.onProgress?.({ ...row, name: pin.name, version: pin.version }) });
      const files = new Map<string, Buffer>();
      for (const entry of managedPackageFiles(bytes, pin, available)) {
        if (entry.directory) continue;
        if (files.has(entry.name) || entry.name.split("/").includes("node_modules")) throw new ServiceError("unsafe_page_package");
        available -= entry.content.length;
        if (available <= 0 || ++count > 50000) throw new ServiceError("page_dependency_limit");
        files.set(entry.name, entry.content);
      }
      const metadata = objectFields(JSON.parse(files.get("package.json")!.toString("utf8")));
      const peers = Object.entries(objectFields(metadata.peerDependencies)).filter(([id]) => !objectFields(objectFields(metadata.peerDependenciesMeta)[id]).optional);
      const ranges = { ...objectFields(metadata.dependencies), ...Object.fromEntries(peers) };
      if (Object.keys(ranges).length !== Object.keys(pin.requires).length || Object.entries(ranges).some(([id, range]) =>
        typeof range !== "string" || !Object.hasOwn(pin.requires, id) || !semver.satisfies(pin.requires[id]!, range)))
        throw new ServiceError("page_dependency_mismatch", packageKey(pin) + " 的依赖声明不匹配");
      result.set(pin.name, { pin, files, metadata, imports: Object.hasOwn(imports,pin.name) ? imports[pin.name]! : [] });
    }
    return result;
  }
  async probe(catalog:PageCatalog, options:ProgressOptions) {
    return this.prepare(pageLibrarySet(catalog,catalog.candidates.map(({name,version}) => ({name,version}))),options);
  }
  async resolve(scope: PageScope, module: unknown, requests: unknown, options: ProgressOptions) {
    const catalog = await this.directory(scope);
    const { build, lock } = pageLock(scope, catalog, module, requests);
    const libs = await this.prepare(lock, options);
    options.signal?.throwIfAborted();
    await atomicJSON(this.lockPath(build.lockRef), lock);
    return { build, total: libs.size, imports: Object.values(lock.imports) };
  }
  async verify(scope: PageScope, input: PageBuild) {
    const { build, lock } = pageLock(scope, await this.directory(scope), input.module, input.packages);
    if (!isDeepStrictEqual(build, input) || !isDeepStrictEqual(await readJSON(this.lockPath(build.lockRef)), lock))
      throw new ServiceError("invalid_page_lock", "依赖锁未签发、已撤销或与本次研发不匹配，请由当前规划重新解析。");
    return lock;
  }
  async materialize(scope: PageScope, input: PageBuild, options: ProgressOptions) {
    const lock = await this.verify(scope, input);
    return this.prepare(lock, options);
  }
}
