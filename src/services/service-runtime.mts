import type { DependencyLock, ServiceManifest } from "../contracts/service.mjs";
import type { ProgressOptions, RuntimeEnvironment, ReadyEnvironment, InstalledDependencies } from "./service-port.mjs";
import { errorField, objectFields } from "../runtime/type-boundary.mjs";
interface RuntimeLock { version: string; url: string; sha256: string; maxBytes?: number; release?: string; platform?: string; arch?: string }
interface RuntimeOptions { rootDir?: string | undefined; nodePath?: string; platform?: NodeJS.Platform; arch?: string; fetchImpl?: typeof fetch; pythonLock?: RuntimeLock; sandboxPath?: string }
import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { ServiceError, serviceHash } from "./service-contract.mjs";
import { atomicJSON, directoryBytes, inside, privateDirectory, readJSON } from "./service-files.mjs";
import { cleanServiceEnvironment, commandResult, managedSandboxProfile } from "./service-process.mjs";
import { checkAcquisition, DependencyCache } from "./dependency-cache.mjs";

// Pinned upstream release asset, verified against the publisher's GitHub release digest.
export const MANAGED_PYTHON = Object.freeze({ version: "3.13.16", release: "20261013", platform: "darwin", arch: "arm64",
  url: "https://github.com/astral-sh/python-build-standalone/releases/download/20261013/cpython-3.13.16%2B20261013-aarch64-apple-darwin-install_only_stripped.tar.gz",
  sha256: "16a5332fb0dcb77f163fc8f8cbccd95be1644cc53e68e5d2a79f50afd6680a0e", maxBytes: 64 * 1024 * 1024 });

async function downloadLocked(lock: Pick<DependencyLock, "url" | "sha256" | "maxBytes">, target: string, cache:DependencyCache, options:ProgressOptions) {
  const existing = await cache.read(lock.sha256);
  if (existing) {
    options.signal?.throwIfAborted();
    await writeFile(target,existing,{mode:0o600,flag:"wx"});
    return;
  }
  let { signal,onProgress=()=>{} } = options;
  const deadline = AbortSignal.timeout(600000);
  signal = signal ? AbortSignal.any([signal,deadline]) : deadline;
  signal?.throwIfAborted();
  let url = new URL(lock.url), response:Response;
  for (let hop=0;;hop++) {
    if (hop>3 || url.protocol!=="https:" || url.port || url.username || url.password || url.hash
      || (hop===0 ? url.hostname!=="github.com" || !url.pathname.startsWith("/astral-sh/python-build-standalone/releases/download/")
        : !["release-assets.githubusercontent.com","objects.githubusercontent.com"].includes(url.hostname)))
      throw new ServiceError("insecure_runtime_download");
    await checkAcquisition({...options,signal});
    response = await cache.fetchImpl(url.href,{signal,redirect:"manual"});
    if (![301,302,303,307,308].includes(response.status)) break;
    const next = response.headers.get("location");
    await response.body?.cancel();
    if (!next) throw new ServiceError("insecure_runtime_download");
    url = new URL(next,url);
  }
  if (!response.ok || !response.body) throw new ServiceError("runtime_download_failed");
  if (response.redirected || response.url && new URL(response.url).origin!==url.origin) throw new ServiceError("insecure_runtime_download");
  const maxBytes = lock.maxBytes ?? 128 * 1024 * 1024, hash = createHash("sha256"), chunks = []; let size = 0;
  for await (const chunk of response.body) {
    signal?.throwIfAborted(); size += chunk.length;
    if (size > maxBytes) throw new ServiceError("runtime_download_limit");
    hash.update(chunk); chunks.push(chunk); await onProgress({ status: "downloading", bytes: size });
  }
  if (hash.digest("hex") !== lock.sha256) throw new ServiceError("dependency_digest_mismatch");
  const bytes = Buffer.concat(chunks);
  signal.throwIfAborted();
  await cache.remember(bytes,lock.sha256);
  await writeFile(target, bytes, { mode: 0o600, flag: "wx" });
}

async function waitForPreparation(job:Promise<unknown>,signal?:AbortSignal) {
  signal?.throwIfAborted();
  let stop:(()=>void)|undefined;
  try {
    const done = job.catch(()=>undefined);
    if (!signal) { await done; return; }
    await Promise.race([done,new Promise<never>((_,reject)=>{
      stop=()=>reject(signal.reason); signal.addEventListener("abort",stop,{once:true});
    })]);
  } finally { if (stop) signal?.removeEventListener("abort",stop); }
  signal?.throwIfAborted();
}

// npm artifacts are extracted as regular files only; archive links and path traversal are refused.
function packageFiles(bytes: Buffer, maxOutputLength = 512 * 1024 * 1024) {
  const entries: { name: string; directory: boolean; content: Buffer }[] = [];
  const archive = gunzipSync(bytes, { maxOutputLength }); let offset = 0, count = 0, nextName;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512); offset += 512;
    if (header.every((byte) => byte === 0)) break;
    const text = (start: number, length: number) => header.subarray(start, start + length).toString("utf8").replace(/\0.*$/s, "");
    const size = Number.parseInt(text(124, 12).trim() || "0", 8), type = text(156, 1), prefix = text(345, 155);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > archive.length || ++count > 30000) throw new ServiceError("invalid_package_archive");
    const content = archive.subarray(offset, offset + size); offset += Math.ceil(size / 512) * 512;
    if (type === "x") {
      let index = 0;
      while (index < content.length) {
        const space = content.indexOf(32, index), length = Number(content.subarray(index, space).toString());
        if (!Number.isSafeInteger(length) || length < 4 || index + length > content.length) throw new ServiceError("invalid_package_archive");
        const record = content.subarray(space + 1, index + length - 1).toString("utf8");
        if (record.startsWith("path=")) nextName = record.slice(5);
        if (record.startsWith("linkpath=")) throw new ServiceError("package_links_denied");
        index += length;
      }
      continue;
    }
    if (!["", "0", "5"].includes(type)) throw new ServiceError("package_links_denied");
    let name = nextName ?? [prefix, text(0, 100)].filter(Boolean).join("/"); nextName = undefined;
    name = name.replace(/\/$/, "");
    if (!name.startsWith("package/") && name !== "package") throw new ServiceError("invalid_package_archive_root");
    name = name.slice(8); if (!name) continue;
    if (name.includes("\\") || /[\x00-\x1f]/.test(name) || name.split("/").some((part) => !part || part === "." || part === "..")) throw new ServiceError("invalid_package_archive_path");
    entries.push({ name, directory: type === "5", content });
  }
  return entries;
}

export function managedPackageFiles(bytes: Buffer, pkg: Pick<DependencyLock, "name" | "version">, maxOutputLength?: number) {
  const entries = packageFiles(bytes, maxOutputLength);
  const manifests = entries.filter(entry => entry.name === "package.json" && !entry.directory);
  if (manifests.length !== 1 || manifests[0]!.content.length > 8 * 1024 * 1024) throw new ServiceError("invalid_dependency_metadata");
  let metadata;
  try { metadata = objectFields(JSON.parse(manifests[0]!.content.toString("utf8"))); }
  catch { throw new ServiceError("invalid_dependency_metadata"); }
  if (metadata.name !== pkg.name || metadata.version !== pkg.version) throw new ServiceError("package_identity_mismatch");
  // Registry archives are already packed. Never run prepare or any other script during extraction.
  if (metadata.gypfile || Object.keys(objectFields(metadata.scripts)).some(name => ["preinstall", "install", "postinstall"].includes(name))
    || entries.some(entry => /\.(?:node|dylib|so|dll|exe)$/i.test(entry.name) || entry.name === "binding.gyp"))
    throw new ServiceError("native_dependency_requires_docker");
  return entries;
}

export async function extractPackageTar(bytes: Buffer, destination: string, managed?: DependencyLock) {
  for (const { name, directory, content } of managed ? managedPackageFiles(bytes, managed) : packageFiles(bytes)) {
    const target = join(destination, name); if (!inside(destination, target)) throw new ServiceError("invalid_package_archive_path");
    if (directory) await mkdir(target, { recursive: true, mode: 0o700 });
    else { await mkdir(dirname(target), { recursive: true, mode: 0o700 }); await writeFile(target, content, { flag: "wx", mode: 0o600 }); }
  }
}

const WHEEL_INSTALLER = `import json,os,sys,stat,zipfile
wheel,target=sys.argv[1:3]
with zipfile.ZipFile(wheel) as archive:
 total=0
 for info in archive.infolist():
  name=info.filename
  parts=name.rstrip('/').split('/')
  if name.startswith('/') or '\\\\' in name or any(p in ('','..','.') for p in parts) or stat.S_ISLNK(info.external_attr>>16): raise RuntimeError('unsafe_wheel')
  if name.endswith('.pth'): raise RuntimeError('wheel_startup_hooks_denied')
  if parts[0].endswith('.data'):
   if len(parts)<3 or parts[1] not in ('purelib','platlib'): continue
   parts=parts[2:]
  total+=info.file_size
  if total>536870912 or len(archive.infolist())>30000: raise RuntimeError('wheel_size_limit')
  path=os.path.join(target,*parts)
  if info.is_dir(): os.makedirs(path,exist_ok=True); continue
  os.makedirs(os.path.dirname(path),exist_ok=True)
  with open(path,'xb') as output: output.write(archive.read(info))
print(json.dumps({'installed':True}))`;

export class ServiceRuntimeStore {
  readonly cache: DependencyCache;
  declare rootDir: string; declare nodePath: string; declare platform: NodeJS.Platform; declare arch: string; declare fetchImpl: typeof fetch; declare pythonLock: RuntimeLock; declare sandboxPath: string;
  pending: Map<string, Promise<ReadyEnvironment | InstalledDependencies>>;
  constructor({ rootDir, nodePath = process.execPath, platform = process.platform, arch = process.arch, fetchImpl = fetch, pythonLock = MANAGED_PYTHON, sandboxPath = "/usr/bin/sandbox-exec" }: RuntimeOptions = {}) {
    if (!rootDir) throw new TypeError("rootDir is required");
    this.cache = new DependencyCache(resolve(rootDir), fetchImpl);
    Object.assign(this, { rootDir: resolve(rootDir), nodePath, platform, arch, fetchImpl, pythonLock, sandboxPath });
    this.pending = new Map();
  }
  runtimeKey(language: string) {
    const compatibility = language === "python" ? this.pythonLock.sha256 : [process.versions.node.split(".")[0], process.versions.modules];
    return serviceHash([this.platform, this.arch, language, compatibility]);
  }
  async environment(language: string): Promise<RuntimeEnvironment> {
    if (language === "javascript") return { available: true, language, version: process.version, executable: await realpath(this.nodePath), runtimeRoot: null };
    const location = join(this.rootDir, "python", this.pythonLock.sha256), record = objectFields(await readJSON(join(location, "installation.json")));
    if (!record || record.archiveHash !== this.pythonLock.sha256) return { available: false, language, reason: "python_not_prepared", version: this.pythonLock.version };
    const runtimeRoot = await realpath(join(location, "python")), executable = await realpath(join(runtimeRoot, "bin", "python3.13"));
    if (!inside(await realpath(location), executable) || (await directoryBytes(runtimeRoot, { allowInternalLinks: true, hash: true })).hash !== record.treeHash) throw new ServiceError("python_runtime_changed");
    return { available: true, language, executable, runtimeRoot, version: this.pythonLock.version };
  }
  async prepare(language: string, options: ProgressOptions = {}): Promise<ReadyEnvironment> {
    const {signal} = options;
    signal?.throwIfAborted();
    if (this.platform !== "darwin" || this.arch !== "arm64") throw new ServiceError("unsupported_managed_platform", "新托管运行环境目前仅验证 Apple 芯片 Mac");
    const existing = await this.environment(language); if (existing.available) return existing;
    if (language !== "python") throw new ServiceError("unsupported_service_runtime");
    if (options.allowNetwork === false && !await this.cache.read(this.pythonLock.sha256))
      throw new ServiceError("dependency_offline", `本机没有已核验的 Python ${this.pythonLock.version}，制作阶段禁止联网。请准备对应的运行环境。`);
    const current=this.pending.get(language);
    if (current) {
      await waitForPreparation(current,signal);
      return this.prepare(language,options);
    }
    const pending = this.installPython(options); this.pending.set(language, pending);
    try { return await pending; } finally { this.pending.delete(language); }
  }
  async installPython(options:ProgressOptions): Promise<ReadyEnvironment> {
    const {signal,onProgress=()=>{}} = options;
    const parent = await privateDirectory(join(this.rootDir, "python")), final = join(parent, this.pythonLock.sha256), staging = await privateDirectory(join(parent, `install-${randomUUID()}`));
    try {
      const archive = join(staging, "python.tar.gz");
      await downloadLocked(this.pythonLock, archive, this.cache,options);
      // Only this publisher-pinned archive may contain the official internal runtime symlinks.
      const listing = await commandResult("/usr/bin/tar", ["-tzf", archive], { signal, maxBytes: 8 * 1024 * 1024 });
      if (listing.code !== 0 || listing.stdout.split("\n").filter(Boolean).some((name) => !name.startsWith("python/") || name.split("/").includes(".."))) throw new ServiceError("invalid_python_archive");
      await onProgress({ status: "installing", version: this.pythonLock.version });
      const unpack = await commandResult("/usr/bin/tar", ["-xzf", archive, "-C", staging], { signal, timeoutMs: 60000 });
      if (unpack.code !== 0) throw new ServiceError("python_install_failed");
      await rm(archive);
      const tree = await directoryBytes(join(staging, "python"), { allowInternalLinks: true, hash: true });
      await atomicJSON(join(staging, "installation.json"), { archiveHash: this.pythonLock.sha256, treeHash: tree.hash, version: this.pythonLock.version });
      signal?.throwIfAborted(); await rename(staging, final);
      const environment = await this.environment("python"); if (!environment.available) throw new ServiceError(environment.reason); await onProgress({ status: "ready", version: environment.version }); return environment;
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  async prepareDependencies(manifest: Pick<ServiceManifest, "language" | "host" | "dependencies">, environment: ReadyEnvironment | null, options: ProgressOptions = {}): Promise<InstalledDependencies> {
    options.signal?.throwIfAborted();
    const key = serviceHash({version:2, language: manifest.language, host: manifest.host,
      target:manifest.host==="docker" ? "linux/arm64" : [this.platform,this.arch,environment?.version ?? null],
      packages: manifest.dependencies.packages });
    const parent = await privateDirectory(join(this.rootDir, "dependencies")), final = join(parent, key);
    const stored = await readJSON(join(final, "lock.json")), existing = stored ? objectFields(stored) : null;
    let restoreHash: string | undefined;
    if (existing) {
      if (existing.key!==key || serviceHash(existing.packages)!==serviceHash(manifest.dependencies.packages)
        || typeof existing.treeHash !== "string" || await realpath(final) !== final)
        throw new ServiceError("dependencies_changed");
      const path = join(final,"packages");
      const info = await lstat(path).catch(error=>{ if (errorField(error,"code")!=="ENOENT") throw error; return null; });
      if (info) {
        if (!info.isDirectory() || info.isSymbolicLink() || (await directoryBytes(path, { hash:true })).hash !== existing.treeHash)
          throw new ServiceError("dependencies_changed");
        return { path, hash:key, treeHash:existing.treeHash };
      }
      restoreHash = existing.treeHash;
    }
    const current=this.pending.get(key);
    if (current) {
      if (options.allowNetwork===false) for (const pkg of manifest.dependencies.packages)
        if (!await this.cache.read(pkg.sha256)) throw new ServiceError("dependency_offline");
      await waitForPreparation(current,options.signal);
      return this.prepareDependencies(manifest,environment,options);
    }
    const pending = this.installDependencies(manifest, environment, { ...options, parent, final, key, restoreHash }); this.pending.set(key, pending);
    try { return await pending; } finally { this.pending.delete(key); }
  }
  async installDependencies(manifest: Pick<ServiceManifest, "language" | "host" | "dependencies">, environment: ReadyEnvironment | null, options: ProgressOptions & { parent: string; final: string; key: string; restoreHash?: string | undefined }): Promise<InstalledDependencies> {
    const { parent, final, key, signal } = options;
    const stage = await privateDirectory(join(parent, `install-${randomUUID()}`)), packages = await privateDirectory(join(stage, "packages"));
    try {
      for (const pkg of manifest.dependencies.packages) {
        signal?.throwIfAborted(); const artifact = join(stage, pkg.filename);
        const bytes = await this.cache.acquire(pkg.url, pkg, options);
        await writeFile(artifact, bytes, { flag: "wx", mode: 0o600 });
        if (manifest.host === "docker") {
          // Docker performs the reviewed offline installation inside its build environment.
          await rename(artifact, join(packages, pkg.filename)); continue;
        }
        if (manifest.language === "javascript") {
          const target = await privateDirectory(join(packages, pkg.installPath ?? `node_modules/${pkg.name}`));
          await extractPackageTar(await readFile(artifact), target, pkg);
          await directoryBytes(target);
        } else {
          if (!/(?:py3|py2\.py3)-none-any\.whl$/.test(pkg.filename) && !/(?:cp313-cp313|cp3\d+-abi3)-macosx_[0-9_]+_(?:arm64|universal2)\.whl$/.test(pkg.filename)) throw new ServiceError("incompatible_python_wheel");
          if (!environment) throw new ServiceError("python_not_prepared");
          const profile = managedSandboxProfile({ executable: environment.executable, runtimeRoot: environment.runtimeRoot, codeDir: stage, workerDir: stage, scratchDir: stage });
          const installed = await commandResult(this.sandboxPath, ["-p", profile, environment.executable, "-I", "-S", "-B", "-c", WHEEL_INSTALLER, artifact, packages], { signal, cwd: stage, env: cleanServiceEnvironment(stage, environment.executable), timeoutMs: 60000 });
          if (installed.code !== 0) throw new ServiceError("wheel_install_failed");
        }
        await rm(artifact);
      }
      if (manifest.language === "javascript" && manifest.host === "managed") await writeFile(join(packages, "package.json"), '{"private":true}', { mode: 0o600 });
      const tree = await directoryBytes(packages, { hash: true });
      if (options.restoreHash !== undefined) {
        if (tree.hash !== options.restoreHash || await realpath(final)!==final) throw new ServiceError("dependencies_changed");
        signal?.throwIfAborted();
        await rename(packages,join(final,"packages"));
      } else {
        await atomicJSON(join(stage, "lock.json"), { key, packages: manifest.dependencies.packages, treeHash: tree.hash });
        signal?.throwIfAborted();
        await rename(stage, final);
      }
      return { path: join(final, "packages"), hash: key, treeHash: tree.hash! };
    } finally { await rm(stage, { recursive: true, force: true }); }
  }
}
