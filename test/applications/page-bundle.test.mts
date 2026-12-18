import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tar } from "../helpers/npm-registry.mjs";
import { DependencyCache } from "../../src/services/dependency-cache.mjs";
import { pageLicenseFiles, pageLibrarySet, PageDependencies } from "../../src/services/page-dependencies.mjs";
import { readCatalog, shippedCatalog } from "../../src/services/page-catalog.mjs";
import { bundlePage } from "../../src/applications/page-bundle.mjs";

const scope = { agentId: "study", runId: "dev01", architectureHash: "a".repeat(64) };
async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "neuma-browser-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const downloads: string[] = [];
  const artifacts = new Map<string, Buffer>();
  const pins: Record<string, unknown> = {};
  const add = (name: string, files: Record<string,string>, requires: Record<string,string> = {}, meta = {},version="1.0.0") => {
    const url = `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`;
    const bytes = tar([["package/package.json", JSON.stringify({ name, version, dependencies: requires, ...meta })],
      ...Object.entries(files).map(([file, data]): [string,string] => ["package/" + file, data])]);
    artifacts.set(url, bytes);
    pins[name + "@" + version] = { name, version, url, requires, license: "MIT", integrity: "sha512-" + createHash("sha512").update(bytes).digest("base64") };
  };
  add("curve", { "main.js": "import {slope} from 'core';export {slope}", "style.css": "@font-face{font-family:math;src:url('./math.woff2')} body{font-family:math}",
    "math.woff2": "wOF2:binary", "server.js": "throw Error('server only')" }, { core:"1.0.0" },
    { exports: { ".": { browser:"./main.js", default:"./server.js" }, "./style.css":"./style.css" } });
  add("core", { "index.js":"require('crypto');export const slope=x=>2*x;", "node.js":"throw Error('server only')" },
    {}, { browser:{crypto:false}, exports:{".":{ module:"./index.js", import:"./node.js" }} });
  add("unused", { "index.js":"export const unused=1" });
  add("unused", { "index.js":"export const unused=2" },{},{}, "2.0.0");
  const catalog = readCatalog({ version:1, candidates:["curve", "unused"].map(name => ({
    name,version:"1.0.0",purpose:"曲线",imports:name==="curve" ? [name,"curve/style.css"] : [name]
  })),pins });
  const cache = new DependencyCache(dir, async url => {
    downloads.push(String(url));
    const data = artifacts.get(String(url));
    if (!data) throw new Error("unexpected network");
    return new Response(new Uint8Array(data));
  });
  return { dir, cache, downloads, catalog, deps:new PageDependencies(cache, async () => catalog) };
}

test("目录只含精确元数据，纯绘图不准备不相关的包", async () => {
  const catalog = await shippedCatalog();
  const names = pageLibrarySet(catalog, [{name:"d3-scale"}]).pins.map(pin => pin.name);
  assert.ok(names.includes("d3-array"));
  assert.equal(names.includes("three"), false);
  for (const candidate of catalog.candidates) assert.ok(pageLibrarySet(catalog,[{name:candidate.name}]).pins.length);
});
test("只按业务目标查找适用入口，保留精确包名查询且不发下载请求", async t => {
  const root = await mkdtemp(join(tmpdir(), "neuma-page-search-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  const deps = new PageDependencies(new DependencyCache(root, async () => { calls++; throw Error("unexpected download"); }), shippedCatalog);
  for (const [goal, entry] of [
    ["让用户拖动切点看斜率", "d3-drag"], ["给我做个交互仪表盘", "echarts/core"],
    ["离线显示数学公式", "katex/dist/katex.min.css"], ["旋转三维曲面", "three"]
  ] as const) {
    const [choice] = await deps.find(goal);
    assert.ok(choice && choice.imports.includes(entry), goal);
    assert.ok(choice.example);
  }
  assert.equal((await deps.find("react-dom"))[0]?.name, "react-dom");
  assert.deepEqual(await deps.find("安装系统软件"), []);
  assert.equal(calls, 0);
});

test("许可归档可读取包头部的作者声明，不收集业务代码",()=>{
  const notices=pageLicenseFiles(new Map([["helper.js",Buffer.from("/* Author: Author. MIT license */\nfunction calculate(){}")]]));
  assert.deepEqual(notices.map(([,bytes])=>bytes.toString()),["/* Author: Author. MIT license */"]);
  assert.deepEqual(pageLicenseFiles(new Map([["other.js",Buffer.from("/* hello */")]])),[]);
});
test("同一份源码可并发锁定两个版本，离线复用各自构建结果",async t=>{
  const {catalog,deps,downloads}=await fixture(t);
  catalog.candidates.push({name:"unused",version:"2.0.0",imports:["unused"],purpose:"第二版"});
  const files=new Map([["app.js",Buffer.from("import {unused} from 'unused';document.body.textContent=String(unused)")],
    ["home.html",Buffer.from("<body></body>")]]);
  const compile=async (agentId:string,version:string,allowNetwork:boolean)=>{
    const current={...scope,agentId};
    const {build}=await deps.resolve(current,"app.js",[{name:"unused",version}],{allowNetwork});
    const lib=await deps.materialize(current,build,{allowNetwork:false});
    const page={entrypoint:"home.html",resources:[...files.keys()].map(path=>({path,sha256:""})),build};
    const {outputs}=await bundlePage(page,files,lib);
    return {lock:build.lockRef,hash:createHash("sha256").update(outputs.get("app.js")!).digest("hex")};
  };
  const [one,two]=await Promise.all([compile("study","1.0.0",true),compile("plot","2.0.0",true)]);
  assert.notEqual(one.hash,two.hash);
  assert.deepEqual(await compile("study","1.0.0",false),one);
  const changed=await compile("study","2.0.0",false);
  assert.notEqual(changed.lock,one.lock);
  assert.equal(changed.hash,two.hash);
  assert.equal(downloads.length,2);
});
test("入口撤销使旧锁失效，冲突指出两条依赖链", async t => {
  const { deps, catalog } = await fixture(t);
  const {build} = await deps.resolve(scope,"app.js",[{name:"curve"}],{});
  catalog.candidates[0]!.imports.pop();
  await assert.rejects(deps.verify(scope,build),{reason:"invalid_page_lock"});
  catalog.candidates[0]!.imports.push("curve/style.css");
  catalog.pins["core@2.0.0"]={...catalog.pins["core@1.0.0"]!,version:"2.0.0"};
  catalog.pins["unused@1.0.0"]!.requires={core:"2.0.0"};
  assert.throws(() => pageLibrarySet(catalog,[{name:"curve"},{name:"unused"}]),
    /curve@1\.0\.0.*core@1\.0\.0.*unused@1\.0\.0.*core@2\.0\.0/);
  assert.equal((await deps.verify(scope,build)).pins.find(row=>row.name==="core")?.version,"1.0.0");
});
test("页面锁仅对本次研发有效，首次按需获取，离线跨助手复用并检测损坏", async t => {
  const { deps, downloads, dir, cache, catalog } = await fixture(t);
  const requests = [{ name:"curve" }];
  assert.equal((await deps.find("曲线")).length,2);
  await assert.rejects(deps.resolve(scope,"app.js",requests,{allowNetwork:false}),{reason:"dependency_offline",message:/core@1\.0\.0/});
  await assert.rejects(deps.resolve(scope,"app.js",[{name:"other"}],{}),{reason:"page_dependency_not_approved"});
  assert.equal(downloads.length,0);
  const {build} = await deps.resolve(scope,"app.js",requests,{});
  assert.equal(downloads.length,2);
  await assert.rejects(deps.verify({...scope,runId:"dev02"},build),{reason:"invalid_page_lock"});
  await assert.rejects(deps.verify(scope,{...build,module:"other.js"}),{reason:"invalid_page_lock"});
  const second = await deps.resolve({...scope,agentId:"study2"},"app.js",requests,{allowNetwork:false});
  assert.notEqual(second.build.lockRef,build.lockRef);
  assert.equal((await deps.materialize(scope,build,{allowNetwork:false})).size,2);
  const data = await cache.lookup(catalog.pins["core@1.0.0"]!.integrity);
  const file = join(dir,"artifacts",createHash("sha256").update(data!).digest("hex"));
  await rm(file); await writeFile(file,"changed");
  await assert.rejects(deps.materialize(scope,build,{}),{reason:"dependency_digest_mismatch"});
  assert.equal(downloads.length,2);
});

test("构建只读取本页与锁内模块，浏览器导出、相对路径和字体一起交付",async t => {
  const {deps, downloads} = await fixture(t);
  const {build} = await deps.resolve(scope,"ui/app.js",[{name:"curve"}],{});
  const libs = await deps.materialize(scope,build,{allowNetwork:false});
  const files = new Map([["ui/app.js",Buffer.from("import {slope} from 'curve';import 'curve/style.css';document.body.textContent=String(slope(2))")],
    ["ui/home.html",Buffer.from('<html><body><script type="module" src="./app.js"></script></body></html>')],
    ["backend.js",Buffer.from("throw Error('private')")]]);
  const page = {entrypoint:"ui/home.html", resources:["ui/app.js","ui/home.html"].map(path => ({path,sha256:""})),build};
  const {outputs,used} = await bundlePage(page,files,libs);
  assert.deepEqual(used,["core","curve"]);
  assert.match(outputs.get("index.html")!.toString(),/\.\/app\.css/);
  assert.equal(outputs.get("app.js")!.toString().includes("server only"),false);
  assert.ok([...outputs.keys()].some(file=>file.endsWith(".woff2")));
  for (const specifier of ["../backend.js","/etc/hosts","https://example.org/no.js","core","node:fs","crypto","esbuild"]) {
    files.set("ui/app.js",Buffer.from("import "+JSON.stringify(specifier)));
    await assert.rejects(bundlePage(page,files,libs),{reason:"page_bundle_invalid"});
  }
  for (const expression of ["import(window.moduleName)", "require(window.packageName)", "import('./'+window.moduleName+'.js')"]) {
    files.set("ui/app.js",Buffer.from("import {slope} from 'curve';window.value=slope(2);"+expression));
    await assert.rejects(bundlePage(page,files,libs),{reason:"page_bundle_invalid"},expression);
  }
  files.set("ui/app.js",Buffer.from("import {slope} from 'curve';window.value=slope(2);import './app.css'"));
  files.set("ui/app.css",Buffer.from("body {background:url(https://example.org/pixel.png)}"));
  await assert.rejects(bundlePage({...page,resources:[...page.resources,{path:"ui/app.css",sha256:""}]},files,libs),
    {reason:"page_bundle_invalid"});
  assert.equal(downloads.length,2);
});
test("首次核对缓存只清理失联进程的过期临时工件，保留已发布包和在写文件", async t => {
  const { dir, cache } = await fixture(t);
  const folder = join(dir, "artifacts");
  await mkdir(folder, {recursive:true});
  const body = Buffer.from("release"), digest = createHash("sha256").update(body).digest("hex");
  const obsolete = `pending-2147483646-${randomUUID()}.part`;
  const current = `pending-${process.pid}-${randomUUID()}.part`;
  const recent = `pending-2147483646-${randomUUID()}.part`;
  for (const file of [digest, obsolete, current, recent, "unrelated.part"]) {
    const path = join(folder, file);
    await writeFile(path, body);
    if (file !== recent) await utimes(path, 1, 1);
  }
  assert.deepEqual(await cache.read(digest), body);
  assert.deepEqual((await readdir(folder)).sort(), [digest, current, recent, "unrelated.part"].sort());
});

test("并发下载按摘要复用，权限收回后不请求下一份依赖",async t => {
  const { deps, downloads } = await fixture(t);
  const action = () => deps.resolve(scope,"app.js",[{name:"curve"}],{beforeDownload:async () => {
    if(downloads.length) throw new Error("revoked");
  }});
  await assert.rejects(action(), /revoked/);
  assert.equal(downloads.length,1);
  await Promise.all([actionWithAccess(), actionWithAccess()]);
  function actionWithAccess() { return deps.resolve(scope,"app.js",[{name:"curve"}],{}); }
  assert.equal(downloads.length,2);
});

test("并发共享下载时取消一方只让该订阅者退出，离线请求不能借用尚未完成的下载",async t=>{
  const dir = await mkdtemp(join(tmpdir(),"neuma-cache-coalescing-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const gate = () => {
    let resolve!:()=>void;
    const promise = new Promise<void>(done=>{resolve=done;});
    return {promise,resolve};
  };
  const release=gate(),started=gate(),joined=gate();
  const buffer=Buffer.from("locked payload"),url="https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz";
  const lock = {sha256:createHash("sha256").update(buffer).digest("hex")};
  let downloads=0;
  const cache=new DependencyCache(dir,async (_url,options)=>{
    downloads++;started.resolve();await release.promise;
    options?.signal?.throwIfAborted();
    return new Response(new Uint8Array(buffer));
  });
  const one=new AbortController();
  const cancelled=cache.acquire(url,lock,{signal:one.signal});
  await started.promise;
  const other=cache.acquire(url,lock,{beforeDownload:async ()=>joined.resolve()});
  await joined.promise;
  await assert.rejects(cache.acquire(url,lock,{allowNetwork:false}),{reason:"dependency_offline"});
  one.abort();await assert.rejects(cancelled,{name:"AbortError"});
  release.resolve();
  assert.deepEqual(await other,buffer);
  assert.deepEqual(await cache.acquire(url,lock,{allowNetwork:false}),buffer);
  assert.equal(downloads,1);
});
