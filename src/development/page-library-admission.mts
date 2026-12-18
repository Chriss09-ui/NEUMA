import { extname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { isPlainRecord, objectFields } from "../runtime/type-boundary.mjs";
import { runBrowserPage } from "../verification/browser-page.mjs";
import { bundlePage, PAGE_COMPILER } from "../applications/page-bundle.mjs";
import { InputError } from "../requirements/core.mjs";
import { fixedVersion, packageKey, proposeCatalog, readCatalog, shippedCatalog, validPackageName, type PageCatalog } from "../services/page-catalog.mjs";
import { pageLicenseFiles, pageLock, type PageDependencies, type PageScope } from "../services/page-dependencies.mjs";
import { serviceHash } from "../services/service-contract.mjs";
import { atomicJSON, readJSON } from "../services/service-files.mjs";
import type { DependencyCache } from "../services/dependency-cache.mjs";
import type { ProgressOptions } from "../services/service-port.mjs";
import type { PageProposal } from "./development-controller-types.mjs";

const mime:Record<string,string> = { ".js":"text/javascript", ".css":"text/css", ".html":"text/html", ".woff2":"font/woff2", ".woff":"font/woff",
  ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".svg":"image/svg+xml", ".webp":"image/webp", ".gif":"image/gif" };

async function probeImport(outputs: Map<string,Buffer>, signal?: AbortSignal) {
  const origin = "https://neuma-probe.invalid/", url = origin+"index.html";
  const report = await runBrowserPage(url,{timeoutMs:15000,failFast:true,...(signal ? {signal} : {}),
    beforeNavigate: async page => {
      const context = page.context();
      await context.setOffline(true);
      await context.route("**/*",async route => {
        const path = route.request().url().slice(origin.length), bytes = outputs.get(path);
        if (!route.request().url().startsWith(origin) || !bytes || route.request().method() !== "GET") return route.abort();
        await route.fulfill({body:bytes,contentType:mime[extname(path)] ?? "application/octet-stream",
          headers:{"content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            "x-content-type-options":"nosniff","cache-control":"no-store"}});
      });
    } },async page => {
      await page.locator("#checked").waitFor({state:"visible"});
      if (await page.evaluate(() => "neuma" in window)) throw new Error("unexpected bridge");
    });
  signal?.throwIfAborted();
  if (!report.ok) throw new InputError("新库在无页面桥、无联网的浏览器中未通过导入和显示检查。请换用兼容的入口或库。");
}

function location(cache:DependencyCache, digest:string) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new InputError("页面组件核实记录标识无效。");
  return join(cache.root,"page-proposals",digest+".json");
}
const identity = ({agentId,runId,architectureHash}:PageScope) => ({agentId,runId,architectureHash,compiler:PAGE_COMPILER});
function summary(catalog:PageCatalog,digest:string,bytes:number):PageProposal {
  const {name,version,purpose} = catalog.candidates[0]!;
  return {name,version,purpose,digest,bytes,packages:Object.values(catalog.pins)
    .map(({name,version,license,url}) => ({name,version,license,source:url}))};
}

export async function checkedProposal(cache:DependencyCache,scope:PageScope,digest:string) {
  const saved = objectFields(await readJSON(location(cache,digest)));
  if (!isDeepStrictEqual(saved.target,identity(scope)) || serviceHash(saved)!==digest || typeof saved.bytes !== "number")
    throw new InputError("组件核实记录与本次研发不匹配，请重新核实。");
  const catalog = readCatalog(saved.catalog);
  return {catalog,proposal:summary(catalog,digest,saved.bytes)};
}

export async function approvedPageCatalog(cache:DependencyCache,scope?:PageScope) {
  const result = await shippedCatalog();
  for (const digest of scope?.approvals ?? []) {
    const {catalog} = await checkedProposal(cache,scope!,digest);
    for (const [key,pin] of Object.entries(catalog.pins)) {
      if (result.pins[key] && !isDeepStrictEqual(result.pins[key],pin))
        throw new InputError("已批准组件与当前目录存在版本或来源冲突，不能替换既有依赖。");
      result.pins[key] = pin;
    }
    result.candidates.push(...catalog.candidates);
  }
  return readCatalog(result);
}

export async function inspectCandidate(deps:PageDependencies,scope:PageScope,input:unknown,options:ProgressOptions) {
  if (!isPlainRecord(input) || !validPackageName(input.name) || !fixedVersion(input.version) ||
    typeof input.purpose !== "string" || !input.purpose.trim() || input.purpose.length > 200 ||
    Object.keys(input).some(key=>!["name","version","purpose","imports"].includes(key))) throw new InputError("请给出有效的 npm 包名、精确版本和用途。");
  const {name,version,purpose} = input, imports = input.imports ?? [name];
  if (!Array.isArray(imports) || !imports.length || imports.length>10 || imports.some((id:unknown) =>
    typeof id !== "string" || id.length>300 || id!==name && !id.startsWith(name+"/") || !/^[@\w./-]+$/.test(id) || id.includes("..")))
    throw new InputError("只允许指定同一包的公开导入入口。");
  const existing = await deps.directory(scope);
  if (existing.candidates.some(entry => entry.name===name && entry.version===version))
    throw new InputError("该版本已经准入，可直接调用 resolve_page_dependencies。");
  const {catalog} = await proposeCatalog([{name,version,purpose,imports}],{...options,fetchImpl:deps.cache.fetchImpl});
  if (Object.entries(catalog.pins).some(([key,pin]) => existing.pins[key] && !isDeepStrictEqual(existing.pins[key],pin)))
    throw new InputError("新组件的依赖与已有目录冲突，不能替换已批准工件。");
  const libraries = await deps.probe(catalog,options);
  for (const lib of libraries.values()) if (!pageLicenseFiles(lib.files).length)
    throw new InputError(packageKey(lib.pin)+" 缺少许可文件，不能准入。");
  const {build} = pageLock(scope,catalog,"probe.js",[{name,version}]);
  const sources = new Map([["index.html",Buffer.from("<!doctype html><html><head></head><body></body></html>")],
    ["probe.js",Buffer.from(imports.map((path:string,i:number) => path.endsWith(".css") ? "import "+JSON.stringify(path)+";"
      : "import * as lib"+i+" from "+JSON.stringify(path)+";Object.keys(lib"+i+");").join("\n")+
      "\nconst check=document.createElement('div');check.id='checked';check.textContent='ok';document.body.append(check);")]]);
  const {outputs} = await bundlePage({build,entrypoint:"index.html",resources:[...sources.keys()].map(path=>({path,sha256:""}))},sources,libraries,options.signal);
  await probeImport(outputs,options.signal);
  const bytes = [...outputs.values()].reduce((n,value) => n+value.length,0);
  const saved = {version:1,target:identity(scope),catalog,bytes,probe:randomUUID()};
  const digest = serviceHash(saved);
  await atomicJSON(location(deps.cache,digest),saved);
  return summary(catalog,digest,bytes);
}
