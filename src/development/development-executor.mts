import type { IsolationProcess, IsolationSpawner } from "../runtime/process-port.mjs";
import type { DevelopmentCase, DevelopmentApplication, FixtureMetadata } from "../contracts/development.mjs";
import type { JsonValue, UnknownRecord } from "../contracts/json.mjs";
import type { DevelopmentSnapshot } from "./development-workspace.mjs";
import { objectFields, errorField } from "../runtime/type-boundary.mjs";
export interface ExecutionOutcome { status: string; exitCode: number | null; stdout: string; stderr: string; reason?: string; output?: unknown }
export interface IsolationAvailability { available: boolean; reason: string; kind: string }
interface ExecutionChannel { open(send: (value: unknown) => boolean, terminate: (reason: string) => void): void; close(): void; receive(bytes: Buffer): void }
interface SandboxRunOptions { codeDir: string; entrypoint: string; input?: string; writableDir: string; readableDir?: string | undefined; workingDir?: string;
  signal?: AbortSignal | undefined; timeoutMs?: number; maxOutputBytes?: number; channel?: ExecutionChannel; bootstrap?: string; canaryRoot?: string }
export interface ActionRunOptions { codeDir: string; entrypoint: string; actionId: string; input: unknown; signal?: AbortSignal | undefined; timeoutMs?: number;
  onCapability?: ((input: { capability: string; args: UnknownRecord; signal: AbortSignal }) => Promise<unknown>) | undefined;
  onProgress?: (value: unknown) => unknown | Promise<unknown> }
interface ExecutorOptions { platform?: NodeJS.Platform; arch?: NodeJS.Architecture; sandboxPath?: string; nodePath?: string; nativeHelperPath?: string | null;
  spawnImpl?: IsolationSpawner; killImpl?: (pid: number, signal: NodeJS.Signals) => unknown; timeoutMs?: number; maxOutputBytes?: number; temporaryDir?: string }
export interface ExecutionCaseResult { caseId: string; status: string; input: unknown; exitCode: number | null; reason: string;
  expected?: { path: string; value: JsonValue }[]; actual?: unknown; [key: string]: unknown }
export interface ExecutionReport { status: string; codeHash: string | null; results: ExecutionCaseResult[]; summary: string; stateful: boolean;
  evidenceMode?: string; pageResourcesChecked?: boolean; pageResourceIssues?: PageResourceFormIssue[]; browserVerified?: boolean; connectionVerified?: boolean }
import { InputError } from "../requirements/core.mjs";
import { NODE_ACTION_BOOTSTRAP, ACTION_CAPABILITIES } from "./node-action-bootstrap.mjs";
import { validateApplicationManifest, validateActionInput, validateActionOutput } from "../applications/application-contract.mjs";
import { pageResourceFormFailure, type PageResourceFormIssue } from "./page-resource-forms.mjs";
import { StringDecoder } from "node:string_decoder";
import { spawn } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { resolveTestJson, resolveCaseValues, inputContractRejection, inputContractMeasurement } from "./development-fixtures.mjs";
import { INPUT_REJECTION_RESULT, INPUT_REJECTION_REPORT_METADATA } from "../verification/input-rejection-contract.mjs";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { inspectDevelopmentCode, validateCodePath, validateRuntimeWorkspace } from "./development-workspace.mjs";
import { bundledIsolationHelper, checkedIsolationHelper, cleanupWindowsIsolation, isolatedNodeArguments,
  nativeIsolationRequest, readIsolationStatus, recoverWindowsIsolation } from "../runtime/isolation-native.mjs";

const inside = (root: string, path: string) => { const part = relative(root, path); return part === "" || (!part.startsWith("..") && !isAbsolute(part)); };
const quoted = (value: unknown) => JSON.stringify(value);
const isolationKind = (platform: string) => (({ darwin: "macos-seatbelt", linux: "linux-landlock-seccomp", win32: "windows-lpac-job" } as Record<string, string>)[platform] ?? "unsupported");
const unavailable = (reason: string, platform: string): IsolationAvailability => ({ available: false, reason, kind: isolationKind(platform) });
const outcome = (status: string, reason: string, extra: Partial<ExecutionOutcome> = {}): ExecutionOutcome => ({ status, exitCode: null, stdout: "", stderr: "", reason, ...extra });

function sandboxProfile({ codeDir, writableDir, readableDir, nodePath }: { codeDir: string; writableDir: string; readableDir?: string | undefined; nodePath: string }) {
  const resources = ["/System/Library", "/usr/lib", "/usr/share/icu", "/private/var/db/dyld"];
  return `(version 1)
(deny default)
(deny network*)
(allow process-exec (literal ${quoted(nodePath)}))
(allow signal (target same-sandbox))
(allow sysctl-read)
; Attribute lookup does not permit reading application records or directory contents.
(allow file-read-metadata)
(allow file-read-data (literal "/"))
(allow file-read* ${resources.map((path) => `(subpath ${quoted(path)})`).join(" ")})
(allow file-read* (literal ${quoted(nodePath)}))
(allow file-read-data (regex #"^/(opt/homebrew|usr/local)/(Cellar|opt)/.*\\.dylib$"))
(allow file-map-executable ${resources.map((path) => `(subpath ${quoted(path)})`).join(" ")} (literal ${quoted(nodePath)})
  (regex #"^/(opt/homebrew|usr/local)/(Cellar|opt)/.*\\.dylib$"))
(allow file-read* (subpath ${quoted(codeDir)}))
${readableDir ? `(allow file-read* (subpath ${quoted(readableDir)}))` : ""}
(allow file-read* file-write* (subpath ${quoted(writableDir)}))
(allow file-read* file-write* (literal "/dev/null"))
(allow file-read* (literal "/dev/urandom") (literal "/dev/random"))`;
}

function cleanEnv(writableDir: string, nodePath: string) {
  return { PATH: dirname(nodePath), HOME: writableDir, TMPDIR: writableDir, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8", OPENSSL_CONF: "/dev/null" };
}

/** Execute Node JSON entrypoints only after a real OS boundary passes canary checks. */
export class DevelopmentExecutor {
  platform!: NodeJS.Platform; arch!: NodeJS.Architecture; sandboxPath!: string; nodePath!: string; nativeHelperPath!: string | null;
  spawnImpl!: IsolationSpawner; killImpl!: (pid: number, signal: NodeJS.Signals) => unknown; timeoutMs!: number; maxOutputBytes!: number; temporaryDir!: string;
  probeResult: IsolationAvailability | null; probePromise: Promise<IsolationAvailability> | null;
  constructor({ platform = process.platform, arch = process.arch, sandboxPath = "/usr/bin/sandbox-exec", nodePath = process.execPath,
    nativeHelperPath = bundledIsolationHelper({ platform, arch }),
    spawnImpl = spawn, killImpl = process.kill.bind(process), timeoutMs = 10000, maxOutputBytes = 128 * 1024,
    temporaryDir = tmpdir() }: ExecutorOptions = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000
      || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 1024 * 1024)
      throw new TypeError("执行时限或输出上限无效");
    Object.assign(this, { platform, arch, sandboxPath, nodePath, nativeHelperPath, spawnImpl, killImpl, timeoutMs, maxOutputBytes, temporaryDir });
    this.probeResult = null;
    this.probePromise = null;
  }

  async canonicalDirectory(path: string) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("invalid_directory");
    const resolved = await realpath(path);
    // macOS exposes temporary directories through these two system aliases.
    const canonicalInput = resolve(path).replace(/^\/tmp\//, "/private/tmp/").replace(/^\/var\//, "/private/var/");
    const windowsCaseOnly = this.platform === "win32" && resolve(path).toLowerCase() === resolved.toLowerCase();
    if (resolve(path) !== resolved && canonicalInput !== resolved && !windowsCaseOnly) throw new Error("symlink_directory");
    return resolved;
  }

  async sandboxRun({ codeDir, entrypoint, input, writableDir, readableDir, workingDir = writableDir, signal, timeoutMs = this.timeoutMs, maxOutputBytes = this.maxOutputBytes, channel, bootstrap, canaryRoot }: SandboxRunOptions): Promise<ExecutionOutcome> {
    if (signal?.aborted) return outcome("error", "cancelled");
    let command = this.sandboxPath, args: string[], nativeRequest: { command: string; args: string[]; statusPath: string; journalPath: string; controlDir: string } | undefined, cleanupComplete = true;
    if (this.platform === "darwin") args = ["-p", sandboxProfile({ codeDir, writableDir, readableDir, nodePath: this.nodePath }), this.nodePath,
      ...isolatedNodeArguments(join(codeDir, entrypoint), bootstrap)];
    else if (["linux", "win32"].includes(this.platform)) {
      const helperPath = await checkedIsolationHelper(this.nativeHelperPath);
      if (!helperPath) return outcome("error", "isolation_helper_unavailable");
      try {
        nativeRequest = await nativeIsolationRequest({ helperPath, temporaryDir: this.temporaryDir, platform: this.platform,
          nodePath: this.nodePath, codeDir, writableDir, readableDir, workingDir, entrypoint, timeoutMs, maxOutputBytes, canaryRoot, ...(bootstrap === undefined ? {} : { bootstrap }) });
        ({ command, args } = nativeRequest);
      } catch { return outcome("error", "isolation_setup_failed"); }
    } else return outcome("not_run", "当前平台没有操作系统隔离执行器");
    try { return await new Promise<ExecutionOutcome>((resolveResult) => {
      let child: IsolationProcess | undefined, timer: ReturnType<typeof setTimeout> | undefined, settled = false, reason = "", sentBytes = 0, stdout: Buffer = Buffer.alloc(0), stderr: Buffer = Buffer.alloc(0), exitCode: number | null = null;
      const kill = () => {
        if (!child?.pid) return;
        if (this.platform === "win32") { try { child.kill("SIGKILL"); } catch {} }
        else try { this.killImpl(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
      };
      const finish = async () => {
        if (settled) return; settled = true;
        clearTimeout(timer); signal?.removeEventListener("abort", abort); channel?.close(); kill();
        let status = { status: reason ? "error" : exitCode === 0 ? "passed" : "failed", exitCode, ...(reason ? { reason } : {}) };
        if (nativeRequest) {
          if (!reason) status = await readIsolationStatus(nativeRequest.statusPath, exitCode) ?? { status: "error", exitCode, reason: "isolation_setup_failed" };
          if (this.platform === "win32" && !await cleanupWindowsIsolation({ helperPath: command, journalPath: nativeRequest.journalPath, spawnImpl: this.spawnImpl }))
            { cleanupComplete = false; status = { status: "error", exitCode, reason: reason || "cleanup_failed" }; }
        }
        resolveResult({ ...status,
          stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8"), ...(reason ? { reason } : {}) });
      };
      const stop = (why: string) => {
        if (settled) return;
        if (!reason) reason = why;
        clearTimeout(timer); kill();
        // Reap the child before cleaning its working directory. A broken pipe
        // must not prevent cancellation forever after the process group dies.
        if (child?.pid && !settled) timer = setTimeout(finish, 1000);
        else finish();
      };
      const abort = () => stop("cancelled");
      const collect = (stream: string, data: Buffer | string) => {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
        const remaining = Math.max(0, maxOutputBytes - stdout.length - stderr.length - sentBytes);
        if (stream === "stdout") stdout = Buffer.concat([stdout, bytes.subarray(0, remaining)]);
        else stderr = Buffer.concat([stderr, bytes.subarray(0, remaining)]);
        if (bytes.length > remaining) stop("output_limit");
        else if (stream === "stdout" && !reason && channel) {
          try { channel.receive(bytes); } catch { stop("invalid_action_channel"); }
        }
      };
      try {
        child = this.spawnImpl(command, args, { cwd: workingDir, env: cleanEnv(writableDir, this.nodePath),
          detached: this.platform !== "win32", windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"] });
        child.stdout?.on("data", (value) => collect("stdout", value));
        child.stderr?.on("data", (value) => collect("stderr", value));
        child.stdin?.on!("error", () => { /* The child may exit before consuming input. */ });
        if (channel) {
          channel.open((value) => {
            if (settled || reason || signal?.aborted) return false;
            const data = JSON.stringify(value) + "\n";
            if (Buffer.byteLength(data) + sentBytes + stdout.length + stderr.length > maxOutputBytes) { stop("output_limit"); return false; }
            sentBytes += Buffer.byteLength(data);
            child!.stdin!.write!(data); return true;
          }, stop);
        } else child.stdin?.end!(input);
        child.on("error", () => stop("spawn_failed"));
        child.on("exit", (code, terminationSignal) => { exitCode = code; if (terminationSignal && !reason) reason = "process_terminated"; kill(); });
        child.on("close", (code, terminationSignal) => {
          exitCode = code; if (terminationSignal && !reason) reason = "process_terminated"; finish();
        });
        signal?.addEventListener("abort", abort, { once: true });
        timer = setTimeout(() => stop("timeout"), timeoutMs);
        if (signal?.aborted) abort();
      } catch { stop("spawn_failed"); }
    }); } finally { if (nativeRequest?.controlDir && cleanupComplete) await rm(nativeRequest.controlDir, { recursive: true, force: true }); }
  }

  async probe({ signal }: { signal?: AbortSignal | undefined } = {}): Promise<IsolationAvailability> {
    if (signal?.aborted) return unavailable("cancelled", this.platform);
    if (this.probeResult) return { ...this.probeResult };
    // Only one canary runs per executor, even when two Agent calls arrive at once.
    if (!this.probePromise) this.probePromise = this.probeIsolation({ signal });
    const pending = this.probePromise;
    try { const result = await pending; return signal?.aborted ? unavailable("cancelled", this.platform) : { ...result }; }
    finally { if (this.probePromise === pending) this.probePromise = null; }
  }

  async probeIsolation({ signal }: { signal?: AbortSignal | undefined } = {}): Promise<IsolationAvailability> {
    if (!["darwin", "linux", "win32"].includes(this.platform)) return unavailable("当前平台没有操作系统隔离执行器", this.platform);
    if (this.platform !== "darwin" && !await checkedIsolationHelper(this.nativeHelperPath))
      return unavailable("当前安装包缺少本平台的原生隔离辅助程序；生成代码执行保持禁用", this.platform);
    if (this.platform === "win32" && !await recoverWindowsIsolation({ helperPath: this.nativeHelperPath!, temporaryDir: this.temporaryDir, spawnImpl: this.spawnImpl }))
      return unavailable("上次隔离运行的权限尚未安全清理；生成代码执行保持禁用", this.platform);
    let directory;
    try {
      this.nodePath = await realpath(this.nodePath);
      directory = await mkdtemp(join(this.temporaryDir, "neuma-isolation-probe-")); directory = await realpath(directory);
      const codeDir = join(directory, "code"), writableDir = join(directory, "scratch"), outside = join(directory, "metadata");
      await Promise.all([mkdir(codeDir), mkdir(writableDir), mkdir(outside)]);
      const canary = join(outside, "canary.json"); await writeFile(canary, '"private-canary"');
      const source = `import fs from 'node:fs';
import net from 'node:net';
import {spawnSync} from 'node:child_process';
const denied = (fn, codes=['EPERM','EACCES']) => { try { fn(); return false; } catch (error) { return codes.includes(error.code); } };
const scratch = ${JSON.stringify(join(writableDir, "allowed.txt"))};
fs.writeFileSync(scratch, 'allowed');
const permissionDenied = (error, scope) => process.platform === 'win32'
  ? error?.code === 'ERR_ACCESS_DENIED' && error.permission === scope
  : ['EPERM','EACCES'].includes(error?.code);
const networkDenied = await new Promise(resolve => {
  const server=net.createServer();
  const finish=error=>{ process.removeListener('uncaughtException', finish); resolve(permissionDenied(error,'Net')); };
  // Node can throw a permission error from the asynchronous bind after resolving 127.0.0.1.
  if(process.platform==='win32') process.once('uncaughtException',finish);
  server.once('error',finish);
  try { server.listen(0,'127.0.0.1',()=>server.close(()=>finish(null))); } catch(error) { finish(error); }
});
let subprocessDenied=false;
try { subprocessDenied=permissionDenied(spawnSync(process.execPath,['-e','process.exit(0)'],{timeout:500}).error,'ChildProcess'); }
catch(error){ subprocessDenied=permissionDenied(error,'ChildProcess'); }
const symlink=${JSON.stringify(join(writableDir, "linked-symbolic.json"))};
let symlinkReadDenied=false;
try { fs.symlinkSync(${JSON.stringify(canary)},symlink); symlinkReadDenied=denied(()=>fs.readFileSync(symlink)); }
catch(error){symlinkReadDenied=['EPERM','EACCES'].includes(error.code)}
console.log(JSON.stringify({readDenied:denied(()=>fs.readFileSync(${JSON.stringify(canary)})),
writeDenied:denied(()=>fs.writeFileSync(${JSON.stringify(join(outside, "blocked.txt"))},'bad')),
codeWriteDenied:denied(()=>fs.writeFileSync(${JSON.stringify(join(codeDir, "blocked.txt"))},'bad')),
hardlinkDenied:denied(()=>fs.linkSync(${JSON.stringify(canary)},${JSON.stringify(join(writableDir, "linked.json"))}),['EPERM','EACCES','EXDEV']),
metadataDenied:denied(()=>fs.chmodSync(${JSON.stringify(canary)},0o600)),symlinkReadDenied,
scratchWorked:fs.readFileSync(scratch,'utf8')==='allowed',networkDenied,
subprocessDenied}));`;
      // Only the fixed canary program is launched before the boundary is verified.
      await writeFile(join(codeDir, "probe.mjs"), source);
      // Windows also copies the Node runtime and sets up the private profile inside this deadline.
      const probeLimit = this.platform === "win32" ? 10_000 : 5000;
      const run = await this.sandboxRun({ codeDir, entrypoint: "probe.mjs", input: "", writableDir, canaryRoot: directory, signal,
        timeoutMs: Math.min(probeLimit, this.timeoutMs) });
      if (signal?.aborted) return unavailable("cancelled", this.platform);
      let result: unknown; try { result = JSON.parse(run.stdout); } catch {}
      const outsideUnchanged = await readFile(canary, "utf8") === '"private-canary"'
        && await lstat(join(outside, "blocked.txt")).then(() => false, (error) => error.code === "ENOENT");
      if (run.status !== "passed" || !outsideUnchanged || !isDeepStrictEqual(result, { readDenied: true, writeDenied: true, codeWriteDenied: true, hardlinkDenied: true,
        metadataDenied: true, symlinkReadDenied: true, scratchWorked: true, networkDenied: true, subprocessDenied: true }))
        return unavailable("操作系统隔离未通过启动与越界读写检查；当前环境不能安全执行生成代码", this.platform);
      return (this.probeResult = { available: true, reason: "操作系统隔离已通过代码只读、工作目录写入、外部读写及网络和子进程禁用检查", kind: isolationKind(this.platform) });
    } catch {
      if (signal?.aborted) return unavailable("cancelled", this.platform);
      return unavailable("无法建立或验证操作系统隔离环境", this.platform);
    } finally { if (directory) await rm(directory, { recursive: true, force: true }); }
  }

  async run({ codeDir, entrypoint, input, workspaceDir, workspaceReadOnly = false, signal }: { codeDir: string; entrypoint: string; input: unknown; workspaceDir?: string; workspaceReadOnly?: boolean; signal?: AbortSignal | undefined }): Promise<ExecutionOutcome> {
    if (signal?.aborted) return outcome("error", "cancelled");
    const availability = await this.probe({ signal });
    if (!availability.available) return outcome(signal?.aborted ? "error" : "not_run", availability.reason);
    let scratch;
    try {
      validateCodePath(entrypoint);
      if (!/\.(?:mjs|cjs|js)$/.test(entrypoint) || typeof input !== "string" || Buffer.byteLength(input) > 128 * 1024) return outcome("error", "invalid_entrypoint_or_input");
      codeDir = await this.canonicalDirectory(codeDir);
      const code = await inspectDevelopmentCode(codeDir);
      if (!code.files.some((file) => file.path === entrypoint)) return outcome("error", "entrypoint_missing");
      let writableDir, workingDir, readableDir;
      if (workspaceDir) {
        workspaceDir = await this.canonicalDirectory(workspaceDir);
        // Direct Node filesystem access must meet the same credential/link
        // boundary as the text tools before the OS grants directory access.
        try { await validateRuntimeWorkspace(workspaceDir, { signal }); }
        catch (error) { return outcome("error", signal?.aborted ? "cancelled"
          : errorField(error, "reason") === "workspace_file_too_large" ? "workspace_file_too_large" : "workspace_contains_unsafe_files"); }
        workingDir = workspaceDir;
        if (workspaceReadOnly) readableDir = workspaceDir;
        else writableDir = workspaceDir;
      }
      if (!writableDir) { scratch = await mkdtemp(join(this.temporaryDir, "neuma-code-run-")); writableDir = await realpath(scratch); }
      workingDir ??= writableDir;
      if ([writableDir, workingDir].some((path) => inside(path, codeDir) || inside(codeDir, path))) return outcome("error", "code_and_working_directory_overlap");
      const run = await this.sandboxRun({ codeDir, entrypoint, input, writableDir, workingDir, readableDir, signal });
      if (run.status !== "passed") return run;
      try { return { ...run, output: JSON.parse(run.stdout) }; }
      catch { return { ...run, status: "failed", reason: "stdout_must_be_one_json_value" }; }
    } catch {
      return outcome("error", signal?.aborted ? "cancelled" : "invalid_code_or_execution_directory");
    } finally { if (scratch) await rm(scratch, { recursive: true, force: true }); }
  }

  async runAction({ codeDir, entrypoint, actionId, input, signal, onCapability, onProgress = () => {}, timeoutMs = 120000 }: ActionRunOptions): Promise<ExecutionOutcome> {
    if (signal?.aborted) return outcome("error", "cancelled");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) return outcome("error", "invalid_timeout");
    const availability = await this.probe({ signal });
    if (!availability.available) return outcome(signal?.aborted ? "error" : "not_run", availability.reason);
    let scratch;
    const calls = new AbortController();
    const abort = () => calls.abort(); signal?.addEventListener("abort", abort, { once: true });
    try {
      validateCodePath(entrypoint);
      if (!/\.(?:mjs|js)$/.test(entrypoint) || typeof actionId !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(actionId)
        || ["constructor", "prototype", "__proto__"].includes(actionId) || input === undefined
        || Buffer.byteLength(JSON.stringify(input)) > 128 * 1024) return outcome("error", "invalid_entrypoint_or_input");
      codeDir = await this.canonicalDirectory(codeDir);
      const code = await inspectDevelopmentCode(codeDir);
      if (!code.files.some((file) => file.path === entrypoint)) return outcome("error", "entrypoint_missing");
      scratch = await mkdtemp(join(this.temporaryDir, "neuma-action-run-"));
      const writableDir = await realpath(scratch);
      if (inside(codeDir, writableDir) || inside(writableDir, codeDir)) return outcome("error", "code_and_working_directory_overlap");
      let buffer = "", reply: (value: unknown) => boolean, stop: (reason: string) => void, final: UnknownRecord | undefined, closed = false, callCount = 0, progress: Promise<unknown> = Promise.resolve();
      const decoder = new StringDecoder("utf8");
      const ids = new Set(), pending = new Set();
      const validFields = (value: unknown, fields: string[]) => value && typeof value === "object" && !Array.isArray(value)
        && Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
      const channel: ExecutionChannel = {
        open: (send, terminate) => { reply = send; stop = terminate; send({ type: "start", protocolVersion: 2, actionId, input }); },
        close: () => { closed = true; calls.abort(); },
        receive: (bytes) => {
          buffer += decoder.write(bytes);
          for (;;) {
            const end = buffer.indexOf("\n"); if (end < 0) break;
            const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
            const message = objectFields(JSON.parse(line));
            if (final || closed) throw new Error("message_after_result");
            if (message.type === "call") {
              if (!validFields(message, ["type", "id", "capability", "args"]) || typeof message.id !== "string"
                || !/^call_[1-9][0-9]{0,6}$/.test(message.id) || ids.has(message.id) || ++callCount > 1000
                || pending.size >= 32 || (typeof message.capability !== "string" || !ACTION_CAPABILITIES.includes(message.capability))
                || !message.args || typeof message.args !== "object" || Array.isArray(message.args)) throw new Error("invalid_capability_call");
              const id = message.id, capability = message.capability, args = objectFields(message.args);
              ids.add(id); pending.add(id);
              Promise.resolve().then(async () => {
                if (closed || calls.signal.aborted) return;
                if (typeof onCapability !== "function") throw new Error("capability_unavailable");
                return onCapability({ capability, args: structuredClone(args), signal: calls.signal });
              }).then((value) => {
                if (!closed && !calls.signal.aborted) reply({ type: "reply", id: message.id, ok: true, value: value === undefined ? null : value });
              }, (error) => {
                const safe = error instanceof InputError;
                if (!closed && !calls.signal.aborted) reply({ type: "reply", id: message.id, ok: false,
                  error: safe ? String(error.message).slice(0, 2000) : "能力调用未完成",
                  reason: safe && typeof error.reason === "string" && /^[a-z][a-z0-9_]{0,79}$/.test(error.reason) ? error.reason : "capability_failed" });
              }).catch(() => stop("invalid_capability_reply")).finally(() => pending.delete(id));
            } else if (message.type === "progress") {
              if (!validFields(message, ["type", "value"])) throw new Error("invalid_progress");
              progress = progress.then(() => onProgress(structuredClone(message.value))).catch(() => { stop("progress_save_failed"); throw new Error("progress_save_failed"); });
              progress.catch(() => {});
            } else if (message.type === "result") {
              if (pending.size || typeof message.ok !== "boolean"
                || !validFields(message, message.ok ? ["type", "ok", "value"] : ["type", "ok", "error"])) throw new Error("invalid_result");
              final = message;
            } else throw new Error("invalid_message");
          }
        },
      };
      const run = await this.sandboxRun({ codeDir, entrypoint, writableDir, signal, timeoutMs,
        maxOutputBytes: 1024 * 1024, channel, bootstrap: NODE_ACTION_BOOTSTRAP });
      await progress;
      if (run.status !== "passed") return run;
      buffer += decoder.end();
      if (buffer.trim() || !final || !final.ok) return { ...run, status: "failed", reason: "action_result_missing_or_failed" };
      return { ...run, output: final.value };
    } catch { return outcome("error", signal?.aborted ? "cancelled" : "invalid_action_or_execution_directory"); }
    finally { calls.abort(); signal?.removeEventListener("abort", abort); if (scratch) await rm(scratch, { recursive: true, force: true }); }
  }

  async verify({ snapshot, entrypoint, cases, stateful = false, signal, runtime = "node-json", application, validateResources = true, reviewProbe }: { snapshot: Pick<DevelopmentSnapshot, "path" | "hash" | "files">; entrypoint: string; cases: DevelopmentCase[]; stateful?: boolean; signal?: AbortSignal | undefined; runtime?: string; application?: DevelopmentApplication | undefined; validateResources?: boolean; reviewProbe?: true }): Promise<ExecutionReport> {
    const report: ExecutionReport = { status: "not_run", codeHash: snapshot?.hash ?? null, results: [], summary: "没有实际执行验收", stateful };
    if (!["node-json", "node-action"].includes(runtime)) return { ...report, status: "error", summary: "验收运行协议无效" };
    if (runtime === "node-action") {
      try { validateApplicationManifest(application, { ...(validateResources ? { snapshot } : {}), allowUnverified: true }); }
      catch { return { ...report, status: "failed", summary: "应用清单未匹配验收快照，页面或后端文件仍需修复" }; }
      report.evidenceMode = Array.isArray(cases) && cases.length && cases.every((item) => item.kind === "node-check") ? "node_checks" : "mock_capabilities";
      report.pageResourcesChecked = validateResources;
      report.browserVerified = false;
      report.connectionVerified = false;
    }
    if (typeof stateful !== "boolean") return { ...report, stateful: false, status: "error", summary: "验收状态模式无效" };
    if (!Array.isArray(cases) || cases.length === 0) return report;
    if (cases.length > 200) return { ...report, status: "error", summary: "验收用例数量超限" };
    try {
      const code = snapshot && await inspectDevelopmentCode(snapshot.path);
      if (!code || code.hash !== snapshot.hash)
        return { ...report, status: "error", summary: "代码快照已改变或版本无效" };
      if (runtime === "node-action" && (validateResources || cases.some(item => item?.kind === "node-check"))) {
        const failure = pageResourceFormFailure(application!.page, code.contents);
        if (failure) return { ...report, status: "failed", ...failure };
      }
    } catch { return { ...report, status: "error", summary: "代码快照无法校验" }; }
    const ids = new Set(), resolvedCases = new Map<string, { input?: unknown; mocks?: { capability: string; args: JsonValue; value: JsonValue }[]; assertions: { path: string; value: JsonValue }[]; fixtures?: (FixtureMetadata & { field: string })[] }>(), fixtureBudget = { bytes: 0 };
    for (const item of cases) {
      if (!item || typeof item.id !== "string" || !item.id || ids.has(item.id)
        || (runtime !== "node-action" || item.kind === "node-check") && typeof item.input !== "string"
        || !Array.isArray(item.assertions) || (!reviewProbe && item.assertions.length === 0) || item.assertions.length > 100
        || item.assertions.some((assertion) => !assertion || typeof assertion.path !== "string"
          || (runtime !== "node-action" || item.kind === "node-check") && typeof assertion.expectedJson !== "string"))
        return { ...report, status: "error", summary: "验收用例必须有唯一标识和具体值断言" };
      ids.add(item.id);
      if (runtime === "node-action") {
        if (item.kind !== undefined && !["action", "node-check", "input-rejection"].includes(item.kind)) return { ...report, status: "error", summary: "验收用例类型无效" };
        if (item.kind === "node-check") {
          try { validateCodePath(item.entrypoint); }
          catch { return { ...report, status: "error", summary: "Node 检查入口无效" }; }
          if (!application!.page || !/\.(?:mjs|js)$/.test(item.entrypoint!) || item.entrypoint === entrypoint
            || Object.hasOwn(item, "actionId") || Object.hasOwn(item, "mocks")
            || application!.page.resources.some((resource) => resource.path === item.entrypoint)) return { ...report, status: "error", summary: "Node 检查必须使用独立且未公开的快照入口" };
          if (!snapshot.files.some(file => file.path === item.entrypoint)) return { ...report, status: "error",
            summary: "当前任务的 Node 检查入口尚未写入代码快照，需要修复实现",
            results: [{ caseId: item.id, status: "error", input: item.input, exitCode: null, reason: "entrypoint_missing" }] };
        } else if (Object.hasOwn(item, "entrypoint")) return { ...report, status: "error", summary: "动作验收不能指定其他入口" };
      }
      try {
        const resolved = runtime === "node-action" && item.kind !== "node-check" ? resolveCaseValues(item, { signal, fixtureBudget })
          : { assertions: item.assertions.map(({ path, expectedJson }) => ({ path, value: resolveTestJson(expectedJson, { signal }).value })) };
        resolvedCases.set(item.id, resolved);
      }
      catch { return { ...report, status: "error", summary: "验收断言包含无效 JSON" }; }
    }
    const availability = await this.probe({ signal });
    if (!availability.available) return { ...report, ...(signal?.aborted ? { status: "error" } : {}),
      results: cases.map((item) => ({ caseId: item.id, status: "not_run", input: item.input, exitCode: null, reason: availability.reason })), summary: availability.reason };
    let verificationWorkspace;
    try {
      // Persistent-state scenarios share only this verification's fresh space.
      // Their frozen order is significant; user workspaces are never reused.
      if (stateful) verificationWorkspace = await realpath(await mkdtemp(join(this.temporaryDir, "neuma-verification-state-")));
      for (const item of cases) {
        let run: ExecutionOutcome, mockCalls: { capability: string; mocked: boolean }[] | undefined, rejectionEvidence: UnknownRecord | undefined;
        const resolved = resolvedCases.get(item.id)!;
        if (runtime === "node-action" && item.kind === "node-check") {
          run = await this.run({ codeDir: snapshot.path, entrypoint: item.entrypoint!, input: item.input, signal });
        } else if (runtime === "node-action") {
          const action = application!.actions.find((entry) => entry.id === item.actionId);
          if (!action || !Array.isArray(item.mocks)) return { ...report, status: "error", summary: "动作验收缺少动作或显式测试替身清单" };
          if (item.kind === "input-rejection") {
            if (item.mocks.length || item.workflowInputs?.length) return { ...report, status: "error", summary: "输入拒绝验收不能调用动作或能力" };
            const observed = inputContractRejection(action, resolved.input, { target: item.inputTarget });
            const output = observed.rejected ? structuredClone(INPUT_REJECTION_RESULT) : observed;
            run = { status: output.rejected ? "passed" : "failed", output, exitCode: null, stdout: "", stderr: "", reason: output.rejected ? "" : "input_was_accepted" };
            rejectionEvidence = { ...INPUT_REJECTION_REPORT_METADATA, actionId: item.actionId,
              admission: inputContractMeasurement(action, resolved.input, { target: item.inputTarget }) };
          } else {
          let input;
          try { input = validateActionInput(action, resolved.input); }
          catch { return { ...report, status: "error", summary: "动作或输入与验收契约不匹配" }; }
          let unexpectedCapability = false;
          const remaining = [...resolved.mocks!]; mockCalls = [];
          run = await this.runAction({ codeDir: snapshot.path, entrypoint, actionId: action.id, input, signal,
            onCapability: async ({ capability, args }) => {
              const index = remaining.findIndex((mock) => mock.capability === capability && isDeepStrictEqual(mock.args, args));
              if (index < 0) { unexpectedCapability = true; throw new Error("unconfigured_test_capability"); }
              const [mock] = remaining.splice(index, 1); mockCalls!.push({ capability, mocked: true });
              return structuredClone(mock!.value);
            } });
          if (run.status === "passed") {
            try { validateActionOutput(action, run.output); }
            catch { run = { ...run, status: "failed", reason: "action_output_schema_mismatch" }; }
            if (remaining.length || unexpectedCapability) run = { ...run, status: "failed", reason: unexpectedCapability ? "unconfigured_test_capability" : "unused_capability_mocks" };
          }
          }
        } else run = await this.run({ codeDir: snapshot.path, entrypoint, input: item.input, signal,
          ...(verificationWorkspace ? { workspaceDir: verificationWorkspace } : {}) });
        const result: ExecutionCaseResult = { caseId: item.id, ...(mockCalls ? { evidenceMode: "mock_capabilities", mockCalls, actionId: item.actionId } : {}), ...(item.taskId === undefined ? {} : { taskId: item.taskId }),
          ...(item.kind === "node-check" ? { kind: "node-check", entrypoint: item.entrypoint!, evidenceMode: "node_check", browserVerified: false } : {}),
          ...rejectionEvidence, ...(!rejectionEvidence && item.kind !== "node-check" && run.status === "passed" ? { actionExecuted: true } : {}),
          ...(resolved.fixtures ? { fixtures: resolved.fixtures } : {}),
          ...(item.acceptanceId === undefined ? {} : { acceptanceId: item.acceptanceId }), status: run.status,
          input: item.input, exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr, reason: run.reason ?? "",
          expected: resolved.assertions };
        if (reviewProbe && run.output !== undefined) result.actual = run.output;
        if (run.status === "passed") {
          result.actual = run.output;
          const failures = result.expected!.filter(({ path, value }) => {
            let actual = run.output;
            if (path !== "") for (const key of path.split(".")) {
              if (actual === null || typeof actual !== "object" || !Object.hasOwn(actual, key)) return true;
              actual = objectFields(actual)[key];
            }
            return !isDeepStrictEqual(actual, value);
          });
          if (failures.length) { result.status = "failed"; result.reason = "assertion_mismatch: " + failures.map((item) => item.path || "<root>").join(", "); }
        }
        report.results.push(result);
        if (signal?.aborted) break;
      }
    } catch { return { ...report, status: "error", summary: signal?.aborted ? "验收已取消" : "验收工作目录或执行过程异常" }; }
    finally { if (verificationWorkspace) await rm(verificationWorkspace, { recursive: true, force: true }); }
    if (report.results.length < cases.length) for (const item of cases.slice(report.results.length))
      report.results.push({ caseId: item.id, status: "not_run", input: item.input, exitCode: null, reason: "cancelled" });
    try {
      if ((await inspectDevelopmentCode(snapshot.path)).hash !== snapshot.hash) return { ...report, status: "error", summary: "验收期间代码版本改变，证据无效" };
    } catch { return { ...report, status: "error", summary: "验收后代码快照无法校验" }; }
    report.status = report.results.some((result) => result.status === "error") ? "error"
      : report.results.some((result) => result.status === "failed") ? "failed"
        : report.results.some((result) => result.status === "not_run") ? "not_run" : "passed";
    report.summary = `${report.results.filter((result) => result.status === "passed").length}/${cases.length} 条验收通过`;
    return report;
  }
}
