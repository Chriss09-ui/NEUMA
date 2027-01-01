import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { agentId } from "../agents/agent-storage.mjs";
import { InputError } from "../requirements/core.mjs";
import type { HttpRequest } from "../runtime/http-port.mjs";
import { errorField, objectFields } from "../runtime/type-boundary.mjs";
import { atomicJSON } from "./service-files.mjs";

export const VM_HOST_AUTH_FILE = "vm-host-auth.json";
export const VM_HOST_SECRET_HEADER = "x-neuma-host-secret";
export const VM_HOST_SESSION_COOKIE = "neuma_host_session";

const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const TICKET_TTL_MS = 30_000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_PENDING_TICKETS = 32;
const MAX_ACTIVE_SESSIONS = 16;
const AUTH_FAILURE_WINDOW_MS = 60_000;
const AUTH_FAILURE_LIMIT = 20;
const AUTH_FAILURE_MAX_BUCKETS = 256;

export interface VmHostAuthRecord {
  version: 1;
  secret: string;
  secretHash: string;
  createdAt: string;
}

export class VmHostAuthError extends Error {
  constructor(readonly reason: "host_unauthorized" | "host_rate_limited", message: string, readonly statusCode: 401 | 429) {
    super(message);
  }
}

export function isValidHostSecret(value: unknown): value is string {
  return typeof value === "string" && SECRET_PATTERN.test(value);
}

export function hashHostSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function sanitizeRemoteTarget(raw: string | null | undefined): { target: string; hash: string } {
  const value = (raw ?? "").trim();
  if (value === "settings") return { target: "settings", hash: "#settings" };
  if (value === "schedules") return { target: "schedules", hash: "#schedules" };
  const agentMatch = /^agent\/([\w-]+)$/.exec(value);
  if (agentMatch) {
    try {
      const id = agentId(agentMatch[1]);
      return { target: `agent/${id}`, hash: `#agent/${encodeURIComponent(id)}` };
    } catch { /* fall through to default */ }
  }
  return { target: "agents", hash: "#agents" };
}

export async function readVmHostSecret(dataDir: string): Promise<VmHostAuthRecord | null> {
  const file = join(dataDir, VM_HOST_AUTH_FILE);
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if (errorField(error, "code") === "ENOENT") return null;
    throw new InputError("无法读取节点配对密钥文件，请检查数据目录权限。");
  }
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 4096) {
    throw new InputError("节点配对密钥文件异常，请保留文件并检查权限。");
  }
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new InputError("节点配对密钥文件权限过宽（须为 0600），已拒绝加载。请执行 chmod 600 修复。");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new InputError("节点配对密钥文件格式损坏，请运行 neuma vm setup --rotate-secret 重新生成。");
  }
  const fields = objectFields(raw);
  if (fields.version !== 1 || !isValidHostSecret(fields.secret)
    || typeof fields.secretHash !== "string" || !HASH_PATTERN.test(fields.secretHash)
    || hashHostSecret(fields.secret) !== fields.secretHash
    || typeof fields.createdAt !== "string" || !fields.createdAt) {
    throw new InputError("节点配对密钥校验未通过，请运行 neuma vm setup --rotate-secret 重新生成。");
  }
  return {
    version: 1,
    secret: fields.secret,
    secretHash: fields.secretHash,
    createdAt: fields.createdAt,
  };
}

export async function ensureVmHostSecret(
  dataDir: string,
  options: { rotate?: boolean | undefined } = {},
): Promise<{ secret: string; secretHash: string; created: boolean; rotated: boolean; file: string }> {
  const file = join(dataDir, VM_HOST_AUTH_FILE);
  const existing = await readVmHostSecret(dataDir).catch((error) => {
    if (options.rotate) return null;
    throw error;
  });
  if (existing && !options.rotate) {
    return { secret: existing.secret, secretHash: existing.secretHash, created: false, rotated: false, file };
  }
  const secret = randomBytes(32).toString("base64url");
  const secretHash = hashHostSecret(secret);
  const record: VmHostAuthRecord = { version: 1, secret, secretHash, createdAt: new Date().toISOString() };
  await atomicJSON(file, record);
  return { secret, secretHash, created: !existing, rotated: Boolean(existing && options.rotate), file };
}

function extractCookie(cookieHeader: string | string[] | undefined, name: string): string | null {
  const raw = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader;
  if (!raw) return null;
  for (const segment of raw.split(";")) {
    const idx = segment.indexOf("=");
    if (idx <= 0) continue;
    if (segment.slice(0, idx).trim() === name) return segment.slice(idx + 1).trim();
  }
  return null;
}

export class VmHostAuth {
  private secretHash: string | null = null;
  private readonly tickets = new Map<string, { expiresAt: number }>();
  private readonly sessions = new Map<string, { expiresAt: number }>();
  private readonly failures = new Map<string, { count: number; resetAt: number }>();
  private readonly failureLimit: number;
  private readonly failureWindowMs: number;
  private readonly ticketTtlMs: number;
  readonly ready: Promise<void>;

  constructor(options: {
    dataDir: string;
    secret?: string | null | undefined;
    failureLimit?: number;
    failureWindowMs?: number;
    ticketTtlMs?: number;
  }) {
    this.failureLimit = options.failureLimit ?? AUTH_FAILURE_LIMIT;
    this.failureWindowMs = options.failureWindowMs ?? AUTH_FAILURE_WINDOW_MS;
    this.ticketTtlMs = options.ticketTtlMs ?? TICKET_TTL_MS;
    const explicit = options.secret?.trim();
    if (explicit) {
      if (!isValidHostSecret(explicit)) {
        this.ready = Promise.reject(new InputError("NEUMA_VM_HOST_SECRET 格式无效，须为 43 位 base64url 密钥。"));
        this.ready.catch(() => {});
      } else {
        this.secretHash = hashHostSecret(explicit);
        this.ready = Promise.resolve();
      }
    } else {
      this.ready = readVmHostSecret(options.dataDir).then((record) => {
        if (record) this.secretHash = record.secretHash;
      });
      this.ready.catch(() => {});
    }
  }

  get enabled(): boolean {
    return this.secretHash !== null;
  }

  private bucketFor(scope: string, request: HttpRequest): string {
    const socket = objectFields(objectFields(request).socket);
    const remote = typeof socket.remoteAddress === "string" && socket.remoteAddress ? socket.remoteAddress : "local";
    return `${scope}:${remote}`;
  }

  private checkFailures(bucket: string, now: number) {
    const entry = this.failures.get(bucket);
    if (!entry) return;
    if (entry.resetAt <= now) { this.failures.delete(bucket); return; }
    if (entry.count >= this.failureLimit) {
      throw new VmHostAuthError("host_rate_limited", "节点配对校验失败次数过多，请稍后重试。", 429);
    }
  }

  private recordFailure(bucket: string, now: number) {
    const existing = this.failures.get(bucket);
    if (existing && existing.resetAt > now) {
      existing.count += 1;
      return;
    }
    if (existing) this.failures.delete(bucket);
    if (this.failures.size >= AUTH_FAILURE_MAX_BUCKETS) {
      for (const [key, entry] of this.failures) if (entry.resetAt <= now) this.failures.delete(key);
    }
    if (this.failures.size >= AUTH_FAILURE_MAX_BUCKETS) {
      let evicted = false;
      for (const [key, entry] of this.failures) {
        if (entry.count < this.failureLimit) { this.failures.delete(key); evicted = true; break; }
      }
      if (!evicted) {
        const oldest = this.failures.keys().next().value;
        if (oldest !== undefined) this.failures.delete(oldest);
      }
    }
    this.failures.set(bucket, { count: 1, resetAt: now + this.failureWindowMs });
  }

  private matchesSecret(candidate: unknown): boolean {
    if (!this.secretHash || !isValidHostSecret(candidate)) return false;
    return timingSafeEqual(Buffer.from(hashHostSecret(candidate), "hex"), Buffer.from(this.secretHash, "hex"));
  }

  private hasValidCookie(request: HttpRequest, now: number): boolean {
    const token = extractCookie(request.headers.cookie, VM_HOST_SESSION_COOKIE);
    if (!isValidHostSecret(token)) return false;
    const key = hashHostSecret(token);
    const session = this.sessions.get(key);
    if (!session) return false;
    if (session.expiresAt <= now) {
      this.sessions.delete(key);
      return false;
    }
    session.expiresAt = now + SESSION_TTL_MS;
    return true;
  }

  assertHeader(request: HttpRequest): void {
    if (!this.secretHash) return;
    const now = Date.now();
    const bucket = this.bucketFor("header", request);
    this.checkFailures(bucket, now);
    const raw = request.headers[VM_HOST_SECRET_HEADER];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!this.matchesSecret(value)) {
      this.recordFailure(bucket, now);
      throw new VmHostAuthError("host_unauthorized", "缺少或无效的节点配对密钥。", 401);
    }
    this.failures.delete(bucket);
  }

  assertHeaderOrCookie(request: HttpRequest): void {
    if (!this.secretHash) return;
    const now = Date.now();
    const rawHeader = request.headers[VM_HOST_SECRET_HEADER];
    if (rawHeader !== undefined) {
      this.assertHeader(request);
      return;
    }
    if (this.hasValidCookie(request, now)) return;
    throw new VmHostAuthError("host_unauthorized", "此云端托管节点已开启同机配对锁，请通过本机 NEUMA 打开或携带有效节点配对密钥。", 401);
  }

  issueTicket(): string {
    const now = Date.now();
    for (const [key, entry] of this.tickets) if (entry.expiresAt <= now) this.tickets.delete(key);
    while (this.tickets.size >= MAX_PENDING_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (oldest === undefined) break;
      this.tickets.delete(oldest);
    }
    const ticket = randomBytes(32).toString("base64url");
    this.tickets.set(hashHostSecret(ticket), { expiresAt: now + this.ticketTtlMs });
    return ticket;
  }

  redeemTicket(ticket: unknown, request: HttpRequest): { cookieHeader: string } {
    const now = Date.now();
    const bucket = this.bucketFor("ticket", request);
    this.checkFailures(bucket, now);
    if (!isValidHostSecret(ticket)) {
      this.recordFailure(bucket, now);
      throw new VmHostAuthError("host_unauthorized", "云端访问票据无效或已过期，请从本机 NEUMA 重新打开。", 401);
    }
    const key = hashHostSecret(ticket);
    const entry = this.tickets.get(key);
    this.tickets.delete(key);
    if (!entry || entry.expiresAt <= now) {
      this.recordFailure(bucket, now);
      throw new VmHostAuthError("host_unauthorized", "云端访问票据无效或已过期，请从本机 NEUMA 重新打开。", 401);
    }
    this.failures.delete(bucket);
    for (const [sessionKey, session] of this.sessions) if (session.expiresAt <= now) this.sessions.delete(sessionKey);
    while (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    const sessionToken = randomBytes(32).toString("base64url");
    this.sessions.set(hashHostSecret(sessionToken), { expiresAt: now + SESSION_TTL_MS });
    return {
      cookieHeader: `${VM_HOST_SESSION_COOKIE}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
    };
  }
}
