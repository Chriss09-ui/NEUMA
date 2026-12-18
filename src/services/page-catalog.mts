import semver from "semver";
import { readFile } from "node:fs/promises";
import { isPlainRecord, objectFields } from "../runtime/type-boundary.mjs";
import { boundedResponse, checkAcquisition } from "./dependency-cache.mjs";
import type { ProgressOptions } from "./service-port.mjs";
import { ServiceError, serviceHash } from "./service-contract.mjs";

export interface BrowserPackage { name: string; version: string }
export interface PageCandidate extends BrowserPackage { purpose: string; imports: string[]; example?: string }
export interface PagePin extends BrowserPackage {
  url: string; integrity: string; license: string; requires: Record<string, string>;
}
export interface PageCatalog { version: 1; candidates: PageCandidate[]; pins: Record<string, PagePin> }
export const packageKey = ({ name, version }: BrowserPackage) => name + "@" + version;
const namePattern = /^(?:@[a-z0-9][a-z0-9._-]{0,59}\/)?[a-z0-9][a-z0-9._-]{0,120}$/;
export const validPackageName = (input: unknown): input is string => typeof input === "string" && namePattern.test(input)
  && !input.includes("..") && !["constructor", "prototype", "node_modules"].includes(input);
export const fixedVersion = (v: unknown): v is string => typeof v === "string" && v.length <= 100
  && /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(v) && semver.maxSatisfying([v], v) === v;
const checkPin = (pin: unknown, key: string): pin is PagePin => {
  if (!isPlainRecord(pin) || !validPackageName(pin.name) || !fixedVersion(pin.version) || key !== pin.name + "@" + pin.version
    || typeof pin.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pin.integrity)
    || typeof pin.url !== "string" || pin.url !== `https://registry.npmjs.org/${pin.name}/-/${pin.name.split("/").at(-1)}-${pin.version}.tgz`
    || typeof pin.license !== "string" || !pin.license.trim() || pin.license.length > 160 || !isPlainRecord(pin.requires)) return false;
  return Object.entries(pin.requires).every(([name, version]) => validPackageName(name) && fixedVersion(version));
};
export function readCatalog(value: unknown): PageCatalog {
  if (!isPlainRecord(value) || value.version !== 1 || !Array.isArray(value.candidates) || !isPlainRecord(value.pins)
    || !value.candidates.length || value.candidates.length > 200 || Object.keys(value.pins).length > 500)
    throw new ServiceError("invalid_page_directory");
  const pins = value.pins;
  for (const [key, pin] of Object.entries(pins)) {
    if (!checkPin(pin, key) || Object.entries(pin.requires).some(([name, version]) => !Object.hasOwn(pins, name + "@" + version)))
      throw new ServiceError("invalid_page_dependency", "页面依赖目录不完整或来源无效：" + key);
  }
  for (const row of value.candidates) {
    if (!isPlainRecord(row) || !validPackageName(row.name) || !fixedVersion(row.version)
      || !Object.hasOwn(pins, row.name + "@" + row.version) || typeof row.purpose !== "string" || !row.purpose.trim() || row.purpose.length > 200
      || row.example !== undefined && (typeof row.example !== "string" || !row.example.trim() || row.example.length > 500)
      || !Array.isArray(row.imports) || row.imports.length > 20 || !row.imports.every((path: unknown) => typeof path === "string"
        && (path === row.name || path.startsWith(row.name + "/")) && !path.includes("..") && path.length <= 300)) throw new ServiceError("invalid_page_candidate");
  }
  return value as unknown as PageCatalog;
}
export async function shippedCatalog() {
  return readCatalog(JSON.parse(await readFile(new URL("./page-libraries.json", import.meta.url), "utf8")));
}

// Registry metadata is only a proposal. It cannot authorize a download or update an accepted lock.
export async function proposeCatalog(candidates: PageCandidate[], options: ProgressOptions & { fetchImpl?: typeof fetch } = {}) {
  const documents = new Map<string, Promise<Record<string, unknown>>>();
  const pins = new Map<string, PagePin>();
  const versions = new Map(candidates.map(c => [c.name, c.version]));
  function metadata(name: string) {
    if (!validPackageName(name)) throw new ServiceError("invalid_page_package");
    const existing = documents.get(name);
    if (existing) return existing;
    if (documents.size >= 120) throw new ServiceError("dependency_graph_limit");
    const job = (async () => {
      await checkAcquisition(options);
      const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(30000)]);
      const response = await (options.fetchImpl ?? fetch)("https://registry.npmjs.org/" + encodeURIComponent(name),
        { signal, redirect: "error", headers: { accept: "application/json" } });
      const raw = JSON.parse((await boundedResponse(response, 32 * 1024 * 1024, signal)).toString("utf8"));
      return objectFields(objectFields(raw).versions);
    })();
    documents.set(name, job);
    return job;
  }
  async function visit(name: string, range: string, depth: number): Promise<string> {
    if (depth > 25 || pins.size > 180 || !semver.validRange(range)) throw new ServiceError("unsupported_dependency_reference");
    const doc = await metadata(name);
    const preferred = versions.get(name);
    const version = preferred && semver.satisfies(preferred, range) ? preferred : semver.maxSatisfying(Object.keys(doc), range);
    if (!version || !fixedVersion(version) || !Object.hasOwn(doc, version)) throw new ServiceError("dependency_version_unavailable", name + " " + range);
    const key = packageKey({ name, version });
    if (pins.has(key)) return version;
    const row = objectFields(doc[version]), dist = objectFields(row.dist);
    if (row.deprecated || row.gypfile || row.hasInstallScript || Object.keys(objectFields(row.scripts)).some(id => ["install","preinstall","postinstall"].includes(id)))
      throw new ServiceError("incompatible_page_package", key);
    const requires: Record<string,string> = {};
    const pin = { name, version, url: dist.tarball, integrity: dist.integrity, license: row.license, requires };
    if (!checkPin(pin, key)) throw new ServiceError("invalid_page_dependency", key);
    pins.set(key, pin);
    const peers = Object.entries(objectFields(row.peerDependencies)).filter(([id]) => !objectFields(objectFields(row.peerDependenciesMeta)[id]).optional);
    const dependencies = { ...objectFields(row.dependencies), ...Object.fromEntries(peers) };
    for (const [id, spec] of Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b, "en"))) {
      if (typeof spec !== "string" || !validPackageName(id)) throw new ServiceError("unsupported_dependency_reference");
      requires[id] = await visit(id, spec, depth + 1);
    }
    return version;
  }
  for (const candidate of candidates) {
    if (!fixedVersion(candidate.version)) throw new ServiceError("dependency_exact_versions_required");
    await visit(candidate.name, candidate.version, 0);
  }
  const catalog = readCatalog({ version: 1, candidates, pins: Object.fromEntries([...pins].sort(([a], [b]) => a.localeCompare(b, "en"))) });
  return { catalog, digest: serviceHash(catalog) };
}
