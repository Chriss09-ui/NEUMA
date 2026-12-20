import { objectFields, isInteger } from "../../src/runtime/type-boundary.mjs";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DevelopmentExecutor } from "../../src/development/development-executor.mjs";

let remainingBytes = 16384, printed = 0;
const loaderWrapper = fileURLToPath(new URL("./windows-loader.exe", import.meta.url));
const report = (line: string) => {
  if (printed >= 128) return;
  const match = /^NEUMA_ISOLATION_FAIL line=(\d{1,6}) win32=(\d{1,10})$/.exec(line.trim());
  if (match) { printed += 1; console.log(`NEUMA_ISOLATION_FAIL line=${match[1]} win32=${match[2]}`); return; }
  const safe = line.trim();
  if (/^NEUMA_LOADER_(?:DLL|MESSAGE) pid=\d{1,10} name=[A-Za-z0-9_.-]{1,128}$/.test(safe)
    || /^NEUMA_LOADER_EXCEPTION pid=\d{1,10} code=\d{1,10} first=[01]$/.test(safe)
    || /^NEUMA_LOADER_EXIT pid=\d{1,10} code=\d{1,10}$/.test(safe)
    || /^NEUMA_LOADER_ERROR code=\d{1,10}$/.test(safe)) { printed += 1; console.log(safe); }
};
const executor = new DevelopmentExecutor({ spawnImpl: (command, args, options) => {
  const useWrapper = process.platform === "win32" && args[0] === "--node" && existsSync(loaderWrapper);
  const child = spawn(useWrapper ? loaderWrapper : command, useWrapper ? [command, ...args] : args,
    options.stdio === "ignore" ? { ...options, stdio: ["ignore", "ignore", "pipe"] } : options);
  let pending = "";
  child.stderr?.on("data", (data) => {
    if (remainingBytes <= 0) return;
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const part = bytes.subarray(0, remainingBytes); remainingBytes -= part.length;
    pending += part.toString("utf8");
    const lines = pending.split("\n"); pending = lines.pop()!.slice(-512);
    for (const line of lines) report(line);
  });
  child.once("close", () => report(pending));
  return child;
} });
const checks = ["readDenied", "writeDenied", "codeWriteDenied", "hardlinkDenied", "metadataDenied", "symlinkReadDenied", "scratchWorked", "networkDenied", "subprocessDenied"];
// Only emit fixed categories for the built-in probe. Loader output and child stderr can contain private paths.
const startupSignals = {
  fatal: /FATAL ERROR|Fatal process|Fatal error in/i,
  v8: /\bv8\b|Isolate::|Isolate initialization/i,
  memory: /allocation failed|out of memory|heap limit|reserve virtual|page allocation/i,
  codeRange: /code range|code space|code memory/i,
  heap: /[Hh]eap::|heap setup|[Rr]ead[Oo]nly[Ss]pace/,
  alloc: /CommitPage|SetPermissions|[Pp]age[Aa]llocator|[Mm]emory[Aa]llocator/,
  deserialization: /deserialize|deserialization|Deserializer/i,
  wasm: /WebAssembly|wasm/i,
  caged: /sandbox|cage|reservation/i,
  thread: /thread creation|uv_thread_create|WorkerThreadsTaskRunner/i,
  permissions: /access is denied|permission denied|EACCES|EPERM|ERR_ACCESS_DENIED/i,
  workingDirectory: /uv_cwd|current working directory|process\.cwd/i,
  snapshot: /snapshot|deserializ/i,
  openssl: /openssl|crypto initialization/i,
  timezone: /icu initialization|time zone/i,
  module: /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find module/i,
  assertion: /assertion failed|check failed/i,
};
const sandboxRun = executor.sandboxRun.bind(executor);
// This script only calls the executor's fixed canary. Publish its booleans and
// bounded status fields rather than raw output, which may contain OS paths.
executor.sandboxRun = async (input) => {
  const result = await sandboxRun(input);
  let canary: Record<string, unknown> | undefined;
  try { canary = objectFields(JSON.parse(result.stdout)); } catch {}
  const status = ["passed", "failed", "error", "not_run"].includes(result.status) ? result.status : "unknown";
  const exitCode = isInteger(result.exitCode) && result.exitCode >= 0 && result.exitCode <= 0xffffffff ? result.exitCode : null;
  const observed = Object.fromEntries(checks.map((key) => [key, typeof canary?.[key] === "boolean" ? canary[key] : null]));
  if (status !== "passed") {
    const stderr = result.stderr.split(/\r?\n/).filter(line => !line.startsWith("NEUMA_")).join("\n").trim();
    const signals = Object.entries(startupSignals).filter(([, pattern]) => pattern.test(stderr)).map(([key]) => key);
    console.log(JSON.stringify({ childStderrBytes: Buffer.byteLength(stderr), signals }));
  }
  console.log(JSON.stringify({ canaryStatus: status, exitCode, checks: observed }));
  return result;
};
const result = await executor.probe();
console.log(JSON.stringify({ available: result.available, kind: result.kind }));
if (!result.available) process.exitCode = 1;
if (process.platform === "linux" && !result.available) {
  for (const flags of [["--v8-pool-size=1"], ["--max-semi-space-size=2"], ["--no-node-snapshot"],
    ["--disable-wasm-trap-handler"], ["--jitless"], ["--single-threaded"], ["--lite-mode"]]) {
    const check = new DevelopmentExecutor({ spawnImpl: (command, args, options) => {
      const i = args.indexOf("--");
      return spawn(command, i < 0 ? args : [...args.slice(0, i + 1), ...flags, ...args.slice(i + 1)], options);
    } });
    console.log(JSON.stringify({ node: process.version, flags, available: (await check.probe()).available }));
  }
}
