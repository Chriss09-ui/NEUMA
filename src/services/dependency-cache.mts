import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { errorField } from "../runtime/type-boundary.mjs";
import { atomicJSON, privateDirectory, readJSON } from "./service-files.mjs";
import { ServiceError, serviceHash } from "./service-contract.mjs";
import type { ProgressOptions } from "./service-port.mjs";

const LIMIT = 128 * 1024 * 1024;
export async function checkAcquisition(options: ProgressOptions) {
  options.signal?.throwIfAborted();
  if (options.allowNetwork === false) throw new ServiceError("dependency_offline", "制作阶段禁止联网，所需工件尚未缓存。");
  await options.beforeDownload?.();
  options.signal?.throwIfAborted();
}

export async function boundedResponse(response: Response, maxBytes: number, signal?: AbortSignal) {
  if (!response.ok || !response.body || response.redirected) throw new ServiceError("dependency_download_failed");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    signal?.throwIfAborted();
    size += chunk.byteLength;
    if (size > maxBytes) throw new ServiceError("dependency_download_limit");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size);
}

// Final names are content digests. Never age out an approved archive or a live writer.
async function removeAbandonedWrites(directory: string) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const name of await readdir(directory)) {
    const match = /^pending-([1-9]\d{0,9})-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.part$/.exec(name);
    if (!match || Number(match[1]) === process.pid) continue;
    const path = join(directory, name);
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isFile() || info.nlink !== 1 || info.mtimeMs > cutoff) continue;
    try { process.kill(Number(match[1]), 0); }
    catch (error) {
      if (errorField(error, "code") === "ESRCH") await rm(path, { force: true }).catch(() => undefined);
    }
  }
}

type DownloadIdentity = ({ sha256: string } | { integrity: string }) & { name?: string; version?: string };
interface Pending { controller: AbortController; consumers: number; value: Promise<Buffer> }
export class DependencyCache {
  private pending = new Map<string, Pending>();
  constructor(readonly root: string, readonly fetchImpl: typeof fetch = fetch) {}

  private cleanup?: Promise<void>;
  private async directory() {
    const directory = await privateDirectory(join(this.root, "artifacts"));
    this.cleanup ??= removeAbandonedWrites(directory).catch(() => undefined);
    await this.cleanup;
    return directory;
  }

  async read(digest: string) {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new ServiceError("invalid_dependency_lock");
    const file = join(await this.directory(), digest);
    try {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > LIMIT) throw new ServiceError("unsafe_service_file");
      const bytes = await readFile(file);
      if (serviceHash(bytes) !== digest) throw new ServiceError("dependency_digest_mismatch");
      return bytes;
    } catch (error) {
      if (errorField(error, "code") === "ENOENT") return null;
      throw error;
    }
  }

  async remember(bytes: Buffer, digest: string) {
    if (bytes.length > LIMIT || serviceHash(bytes) !== digest) throw new ServiceError("dependency_digest_mismatch");
    const parent = await this.directory(), temp = join(parent, `pending-${process.pid}-${randomUUID()}.part`);
    try {
      await writeFile(temp, bytes, { flag: "wx", mode: 0o400 });
      await rename(temp, join(parent, digest));
    } finally { await rm(temp, { force: true }); }
  }

  async lookup(integrity: string) {
    const match = /^(sha512|sha256)-([A-Za-z0-9+/=]+)$/.exec(integrity);
    if (!match) throw new ServiceError("dependency_integrity_missing");
    const alias = await readJSON(join(this.root, "integrity", serviceHash(integrity)));
    if (typeof alias !== "string") return null;
    const bytes = await this.read(alias);
    if (bytes && createHash(match[1]!).update(bytes).digest("base64") !== match[2])
      throw new ServiceError("dependency_digest_mismatch");
    return bytes;
  }

  // Each waiter owns its cancellation. An abandoned transfer cannot publish a partial file.
  async acquire(url: string, expected: DownloadIdentity, options: ProgressOptions = {}) {
    const target = new URL(url);
    if (target.protocol !== "https:" || target.username || target.password || target.port || target.hash || target.search
      || !["registry.npmjs.org", "files.pythonhosted.org"].includes(target.hostname)) throw new ServiceError("untrusted_dependency_source");
    const hash = "sha256" in expected ? expected.sha256 : undefined;
    options.signal?.throwIfAborted();
    const cached = "sha256" in expected ? await this.read(expected.sha256) : await this.lookup(expected.integrity);
    const receipt = (bytes:Buffer) => ({key:"integrity" in expected ? expected.integrity : expected.sha256,
      sha256:serviceHash(bytes),bytes:bytes.length});
    options.signal?.throwIfAborted();
    if (cached) { await options.onProgress?.({ status: "dependency_cached",...receipt(cached) }); return cached; }
    if (options.allowNetwork === false && expected.name && expected.version)
      throw new ServiceError("dependency_offline", `本机缺少 ${expected.name}@${expected.version}，制作阶段禁止联网。请准备该版本或选用已缓存的组件。`);
    await checkAcquisition(options);
    options.signal?.throwIfAborted();
    const key = serviceHash([url, hash ?? ("integrity" in expected && expected.integrity)]);
    let entry = this.pending.get(key);
    if (!entry || entry.controller.signal.aborted) {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]);
      const value = (async () => {
        const response = await this.fetchImpl(url, { signal, redirect: "error" });
        const bytes = await boundedResponse(response, LIMIT, signal);
        const digest = serviceHash(bytes);
        if ("integrity" in expected) {
          const match = /^(sha512|sha256)-([A-Za-z0-9+/=]+)$/.exec(expected.integrity);
          if (!match || createHash(match[1]!).update(bytes).digest("base64") !== match[2]) throw new ServiceError("dependency_digest_mismatch");
        } else if (digest !== expected.sha256) throw new ServiceError("dependency_digest_mismatch");
        signal.throwIfAborted();
        await this.remember(bytes, digest);
        if ("integrity" in expected) await atomicJSON(join(this.root, "integrity", serviceHash(expected.integrity)), digest);
        return bytes;
      })().finally(() => { if (this.pending.get(key)?.controller === controller) this.pending.delete(key); });
      entry = { controller, value, consumers: 0 };
      this.pending.set(key, entry);
    }
    entry.consumers++;
    const { signal } = options;
    let abort: (() => void) | undefined;
    try {
      const bytes = await (signal ? Promise.race([entry.value, new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      })]) : entry.value);
      signal?.throwIfAborted();
      await options.onProgress?.({ status: "dependency_downloaded",...receipt(bytes) });
      return bytes;
    } finally {
      if (abort) signal!.removeEventListener("abort", abort);
      if (--entry.consumers === 0) entry.controller.abort();
    }
  }
}
