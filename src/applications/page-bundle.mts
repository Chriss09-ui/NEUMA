import { mkdtemp, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serialize } from "node:v8";
import { version } from "esbuild";
import type { ApplicationPage } from "../contracts/application.mjs";
import type { PageLibraries } from "../services/page-dependencies.mjs";
import { ServiceError } from "../services/service-contract.mjs";
import { cleanServiceEnvironment, commandResult, managedSandboxProfile } from "../services/service-process.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";

export const PAGE_COMPILER = { version: 1, esbuild: version, target: "es2022", format: "esm" } as const;
const unavailable = () => new ServiceError("page_compiler_unavailable","页面隔离构建环境不可用，请核实本机 Node 版本和 NEUMA 安装。");

async function launch(stage:string,input:Buffer,signal?:AbortSignal) {
  const node = await realpath(process.execPath);
  const worker = await realpath(fileURLToPath(new URL("./page-compiler.mjs",import.meta.url)));
  const resolve = createRequire(import.meta.url).resolve;
  const binary = await realpath(resolve(`@esbuild/${process.platform}-${process.arch}/${process.platform==="win32" ? "esbuild.exe" : "bin/esbuild"}`));
  // Resolve trusted entries before isolation so linked installations need no access to a node_modules parent.
  const entries = await Promise.all(["esbuild", "resolve.exports", "parse5"].map(name =>
    realpath(fileURLToPath(import.meta.resolve(name)))));
  const modules = [...entries, createRequire(entries[2]!).resolve("entities/decode")];
  const roots = await Promise.all(modules.map(path => realpath(dirname(dirname(path)))));
  const reads = [worker, binary, ...roots];
  const flags = ["--permission", "--allow-child-process", "--max-old-space-size=512",
    ...reads.map(path => "--allow-fs-read=" + path), worker, ...entries.map(path => pathToFileURL(path).href)];
  const env = { ...cleanServiceEnvironment(stage,node),ESBUILD_BINARY_PATH:binary,ESBUILD_WORKER_THREADS:"0",
    GOMEMLIMIT:"384MiB",GOMAXPROCS:"2",...(process.platform==="win32" ? { SystemRoot:process.env.SystemRoot } : {}) };
  const options = {signal,input,env,cwd:stage,timeoutMs:30_000,maxBytes:16*1024*1024};
  if (process.platform!=="darwin") return commandResult(node,flags,options);
  // Only the trusted compiler can spawn its pinned native service. The profile is inherited by both processes.
  const profile = managedSandboxProfile({executable:node,codeDir:worker,workerDir:binary,scratchDir:stage})
    + "\n(allow process-fork)\n(allow process-exec (literal "+JSON.stringify(binary)+"))\n"
    + "(allow file-read* "+roots.map(path=>"(subpath "+JSON.stringify(path)+")").join(" ")+")";
  return commandResult("/usr/bin/sandbox-exec",["-p",profile,node,...flags],options);
}

export async function bundlePage(page:ApplicationPage, files:ReadonlyMap<string,Buffer>, libs:PageLibraries, signal?:AbortSignal) {
  signal?.throwIfAborted();
  const sources = new Map<string,Buffer>();
  for (const resource of page.resources) {
    const bytes=files.get(resource.path);
    if (!bytes) throw new ServiceError("page_bundle_invalid","缺少页面文件："+resource.path);
    sources.set(resource.path,bytes);
  }
  const stage=await realpath(await mkdtemp(join(tmpdir(),"neuma-page-build-")));
  try {
    const input=serialize({page,files:sources,libs,options:PAGE_COMPILER});
    if (input.length>200*1024*1024) throw new ServiceError("page_dependency_limit");
    const result=await launch(stage,input,signal);
    signal?.throwIfAborted();
    if (result.code!==0) throw unavailable();
    const report=objectFields(JSON.parse(result.stdout));
    if (typeof report.invalid==="string") throw new ServiceError("page_bundle_invalid",report.invalid);
    if (!Array.isArray(report.outputs) || report.outputs.length>200 || !Array.isArray(report.used)
      || !report.used.every((name:unknown)=>typeof name==="string" && libs.has(name))) throw unavailable();
    const outputs = new Map<string,Buffer>();
    let total=0;
    for (const item of report.outputs) {
      if (!Array.isArray(item) || item.length!==2 || typeof item[0]!=="string" || typeof item[1]!=="string"
        || !/^(?:index\.html|app\.(?:js|css)|(?:assets|media)\/[a-zA-Z0-9_-]+\.(?:woff2?|svg|png|gif|jpe?g|webp|ico))$/.test(item[0])
        || outputs.has(item[0])) throw unavailable();
      const bytes=Buffer.from(item[1],"base64");
      total+=bytes.byteLength;
      if (bytes.length>2*1024*1024 || total>10*1024*1024) throw unavailable();
      outputs.set(item[0],bytes);
    }
    if (!outputs.has("index.html") || !outputs.has("app.js")) throw unavailable();
    return {outputs,used:report.used as string[]};
  } catch(error) {
    signal?.throwIfAborted();
    if (error instanceof ServiceError) throw error;
    throw unavailable();
  } finally { await rm(stage,{recursive:true,force:true}); }
}
