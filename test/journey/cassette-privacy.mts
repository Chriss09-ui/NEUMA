import { homedir, tmpdir, userInfo } from "node:os";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isPlainRecord } from "../../src/runtime/type-boundary.mjs";
import type { JsonValue } from "../../src/contracts/json.mjs";

const hidden = "<REDACTED>";
const credential = /^(?:.*[_-])?(?:authorization|(?:x[-_])?api[-_]?key|(?:access|refresh|id|auth)[_-]?token|token|password|passwd|(?:client[-_]?)?secret|private[-_]?key|(?:set[-_])?cookie|credentials?)$/i;
const assignment = /(\b(?:[\w-]{1,96}[_-])?(?:authorization|(?:x[-_])?api[-_]?key|(?:access|refresh|id|auth)[_-]?token|token|password|passwd|(?:client[-_]?)?secret|(?:set[-_])?cookie)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&"'}]+)/gi;
const localPath = /(?:\b[A-Z]:[\\/]|~\/|\/(?:Users|home|root|private|tmp|var|etc|mnt|Volumes|opt|usr|srv)\/)[^\s"'<>;,)}\]]*/gi;
const isoTime = /\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?\b/g;
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const digest = /(?<![a-f0-9])[a-f0-9]{64}(?![a-f0-9])/gi;
const loopback = /(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\b/gi;
const escape = (s: string) => s.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
const leak = (): never => { throw new Error("样本安全校验拦截了敏感内容，未写入文件。"); };
export const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function credentials(text: string) {
  return text.replace(/-----BEGIN [^-\r\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\r\n]*PRIVATE KEY-----|$)/gi, hidden)
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;"'<>\\]+/gi, hidden)
    .replace(/(?:\bsk-[a-z0-9_-]+|\b(?:gh[pousr]_|github_pat_|xox[baprs]-)[\w-]+|\bAKIA[A-Z0-9]{16}|\beyJ[\w-]+\.[\w-]+\.[\w-]+)/gi, hidden)
    .replace(/(https?:\/\/)[^\s/"@]+@/gi, "$1" + hidden + "@")
    .replace(assignment, (_full, lead: string) => lead + '"' + hidden + '"')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "<EMAIL>");
}

export class SamplePrivacy {
  private readonly secrets = new Set<string>();
  private readonly paths: [string, string][] = [];
  private readonly hosts: RegExp | undefined;
  private readonly port: RegExp | undefined;
  private readonly user: RegExp;
  constructor(readonly dataDir = "", upstream?: URL) {
    const account = userInfo().username;
    // Common system account names are also protocol roles and program identifiers.
    const prefix = /^(?:root|user|admin|test|system|runner|node)$/i.test(account) ? "(?<=(?:username|login|用户名)[:=] ?)" : "(?<![\\w-])";
    this.user = new RegExp(prefix + escape(account) + "(?![\\w-])", "gi");
    for (const name of Object.keys(process.env)) if (credential.test(name) || /(?:TOKEN|PASSWORD|SECRET|CREDENTIAL|(?:PRIVATE|SECRET|ACCESS|API)[_-]?KEY)(?:$|_ID$)/i.test(name))
      this.protect(process.env[name]);
    if (dataDir) this.paths.push([dataDir, "<NEUMA_DATA_DIR>"], [dirname(dataDir), "<WORKSPACE>"]);
    this.paths.push([process.cwd(), "<CWD>"], [homedir(), "<HOME>"], [tmpdir().replace(/[/\\]$/, ""), "<TEMP>"]);
    if (upstream) {
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(upstream.hostname);
      if (!local || upstream.port) this.hosts = new RegExp(escape(upstream.host) + (local ? "" : "|" + escape(upstream.hostname)), "gi");
      if (upstream.port) this.port = new RegExp("(?<![\\w])" + upstream.port + "(?![\\w])", "g");
    }
    this.paths.sort((a, b) => b[0].length - a[0].length);
  }
  protect(value?: string) { if (value) this.secrets.add(value); }
  protectHeaders(headers: Headers) {
    for (const [name, value] of headers) if (credential.test(name)) {
      this.protect(value);
      if (name === "authorization") this.protect(value.replace(/^(?:Bearer|Basic)\s+/i, ""));
      if (/cookie/i.test(name)) for (const part of value.split(";")) this.protect(part.trim().split("=").slice(1).join("="));
    }
  }
  clean(text: string): string {
    for (const secret of this.secrets) if (text.includes(secret)) text = text.replaceAll(secret, hidden);
    for (const [value, marker] of this.paths) if (value) text = text.replaceAll(value, marker);
    if (this.hosts) text = text.replace(this.hosts, "<UPSTREAM_HOST>");
    if (this.port) text = text.replace(this.port, "<UPSTREAM_PORT>");
    return credentials(text).replace(localPath, "<LOCAL_PATH>").replace(this.user, "<USER>");
  }
  assertText(text: string) {
    // Check the exact final bytes as well as decoded JSON strings and SSE delta lanes.
    if ([...this.secrets].some(value => text.includes(value)) || this.clean(text) !== text) leak();
    if (/(?:file:\/\/\/|data:[^,;\s]+;base64,|-----BEGIN [^-]*PRIVATE KEY|\b(?:Bearer|Basic)\s+(?!<REDACTED>))/i.test(text)) leak();
    if (/%[\da-f]{2}/i.test(text)) {
      let decoded: string;
      try { decoded = decodeURIComponent(text); } catch { decoded = text.replace(/%([\da-f]{2})/gi, (_, n: string) => String.fromCharCode(parseInt(n, 16))); }
      if (this.clean(decoded) !== decoded) leak();
    }
  }
  assertValue(value: unknown): void {
    if (typeof value === "string") {
      this.assertText(value);
      if (/^\s*[[{]/.test(value)) {
        let nested: unknown;
        try { nested = JSON.parse(value); } catch { /* Plain text. */ }
        if (nested) this.assertValue(nested);
      }
      return;
    }
    if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) {
      this.assertText(key);
      if (credential.test(key) && child !== hidden && child !== null) leak();
      this.assertValue(child);
    }
  }
}

type Transform = (value: string, key: string, integrationTaskId?: boolean) => string;
function walk(value: unknown, map: Transform, key = "", canonical = false, integrationTaskId = false): JsonValue {
  if (typeof value === "string") {
    if (/^\s*[[{]/.test(value)) {
      let nested: unknown;
      try { nested = JSON.parse(value); } catch { /* A prompt or partial JSON delta. */ }
      if (nested && typeof nested === "object") {
        const mapped = walk(nested, map, "", canonical);
        return !canonical && isDeepStrictEqual(mapped, nested) ? value : JSON.stringify(mapped);
      }
    }
    return map(value, key, integrationTaskId);
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (/port$/i.test(key)) {
      const mapped = map(String(value), key);
      return mapped === String(value) ? value : mapped;
    }
    if (/^(created|timestamp|createdAt|updatedAt)$/i.test(key) && value >= 1_000_000_000) {
      const mapped = map(String(value), key);
      return /^\d+$/.test(mapped) ? Number(mapped) : mapped;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(item => walk(item, map, key, canonical));
  if (!isPlainRecord(value)) throw new Error("样本正文必须是 JSON");
  const keys = Object.keys(value);
  return Object.fromEntries((canonical ? keys.sort() : keys).map(k => [map(k, ""), credential.test(k) && value[k] !== null
    ? hidden : walk(value[k], map, k, canonical, key === "task" && k === "id" && value.integration === true)]));
}
export const cleanValue = (value: unknown, privacy: SamplePrivacy) => walk(value, text => privacy.clean(text));

/** Bind request-owned identities to the values in this run. Answers can quote them inside nested tool arguments. */
export class RequestBindings {
  private readonly values = new Map<string, string>();
  private readonly originals = new Map<string, string>();
  private readonly counts = new Map<string, number>();
  constructor(readonly privacy: SamplePrivacy) {}
  private bind(value: string, kind: string, register: boolean) {
    const existing = this.values.get(value);
    if (existing) return existing;
    if (!register) return value;
    const index = (this.counts.get(kind) ?? 0) + 1, marker = "<N:" + kind + ":" + index + ">";
    this.counts.set(kind, index); this.values.set(value, marker); this.originals.set(marker, value);
    return marker;
  }
  normalize(value: unknown, register: boolean): JsonValue {
    return walk(value, (text, key, integrationTaskId) => {
      let s = this.privacy.clean(text);
      if (key === "model") return "<MODEL>";
      if ((integrationTaskId || key === "taskId") && /^integration_[0-9a-f]{8}$/.test(s))
        return this.bind(s, "repairTask", register && integrationTaskId === true);
      if (/^(created|timestamp|createdAt|updatedAt)$/i.test(key) && /^\d{10,13}$/.test(s)) return this.bind(s, "epoch", register);
      s = s.replace(uuid, v => this.bind(v, "uuid", register))
        .replace(/(?<=_)[0-9a-f]{32}\b/gi, v => this.bind(v, "id", register))
        .replace(isoTime, v => {
          const bound = this.bind(v, "time", register);
          return register || bound === v ? "<TIME>" : bound;
        }).replace(loopback, v => this.bind(v, "listener", register))
        .replace(digest, v => this.bind(v, "hash", register && (/^(?:hash|ledgerHash|progressHash|candidateHash|contextHash|subjectHash|planHash)$/i.test(key)
          || s.startsWith("<NEUMA_DATA_DIR>/") && s.includes("/architecture-materials/"))));
      return s;
    }, "", register);
  }
  restore(value: JsonValue, model: string, host: string): JsonValue {
    const restore = (v: JsonValue): JsonValue => {
      if (Array.isArray(v)) return v.map(restore);
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, restore(item)]));
      if (typeof v !== "string") return v;
      if (/^\s*[[{]/.test(v)) {
        let nested: JsonValue | undefined;
        try { nested = JSON.parse(v); } catch { /* Plain text. */ }
        if (nested && typeof nested === "object") {
          const mapped = restore(nested);
          return isDeepStrictEqual(mapped, nested) ? v : JSON.stringify(mapped);
        }
      }
      if (v === "<UPSTREAM_PORT>") return Number(new URL("http://" + host).port);
      if (/^<N:epoch:\d+>$/.test(v)) {
        const epoch = this.originals.get(v);
        if (!epoch) throw new Error("样本时间戳缺少当前请求绑定");
        return Number(epoch);
      }
      return v.replace(/<N:\w+:\d+>/g, key => {
        const original = this.originals.get(key);
        if (!original) throw new Error("样本引用了当前请求中不存在的动态值");
        return original;
      }).replaceAll("<NEUMA_DATA_DIR>", this.privacy.dataDir).replaceAll("<WORKSPACE>", dirname(this.privacy.dataDir))
        .replaceAll("<UPSTREAM_HOST>", host).replaceAll("<UPSTREAM_PORT>", new URL("http://" + host).port)
        .replaceAll("<MODEL>", model).replaceAll("<TEMP>", tmpdir())
        .replaceAll("<TIME>", "2000-01-01T00:00:00.000Z");
    };
    return restore(value);
  }
}
