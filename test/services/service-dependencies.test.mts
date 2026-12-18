import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { tar, npmRegistry } from "../helpers/npm-registry.mjs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveNodeDependencies, resolvePythonDependencies } from "../../src/services/service-dependencies.mjs";
import { commandResult, cleanServiceEnvironment } from "../../src/services/service-process.mjs";
import { ServiceRuntimeStore, extractPackageTar } from "../../src/services/service-runtime.mjs";
import { DockerServiceRuntime } from "../../src/services/service-docker.mjs";
import { validateServiceManifest } from "../../src/services/service-contract.mjs";
import type { BinaryLike } from "crypto";

const hash = (bytes: BinaryLike|NonSharedBuffer) => createHash("sha256").update(bytes).digest("hex");
async function setup(t: test.TestContext) { const root = await mkdtemp(join(tmpdir(), "neuma-dependencies-test-")); t.after(() => rm(root, { recursive: true, force: true })); return root; }
test("official npm metadata resolver locks recursive scoped packages and independently hashes bytes", async () => {
  const fetchImpl = npmRegistry([{ name: "@scope/root", version: "1.0.0", dependencies: { leaf: "^2.0.0" }, files: {} },
    { name: "leaf", version: "2.1.0", files: {} }]);
  const result = await resolveNodeDependencies([{ name: "@scope/root", version: "1.0.0" }], { fetchImpl });
  assert.equal(result.length, 2); assert.equal(result[0]!.filename, "scope-root-1.0.0.tgz"); assert.equal(result[1]!.installPath, "node_modules/@scope/root/node_modules/leaf");
  assert.equal(result[0]!.sha256, hash(Buffer.from(await (await fetchImpl(result[0]!.url)).arrayBuffer())));
});
test("受管 Python 只允许固定发布源的跳转，撤权后不再访问下一跳", async t=>{
  for (const revoked of [false,true]) {
    const rootDir=await setup(t), calls:string[]=[];
    const store=new ServiceRuntimeStore({rootDir,platform:"darwin",arch:"arm64",fetchImpl:async (url,init)=>{
      calls.push(String(url));
      assert.equal(init?.redirect,"manual");
      return Response.redirect(revoked ? "https://release-assets.githubusercontent.com/artifact" : "https://other.invalid/asset",302);
    }});
    await assert.rejects(store.prepare("python",{beforeDownload:async()=>{
      if (calls.length) throw new Error("permission revoked");
    }}),revoked ? /permission revoked/ : {reason:"insecure_runtime_download"});
    assert.equal(calls.length,1);
  }
});
test("Python 只解析官方 wheel，按目标平台求解间接约束，撤权和外链均在下载前停止",
  {skip: !process.env.NEUMA_TEST_SERVICE_PYTHON || process.platform!=="darwin",timeout:60_000},async t=>{
  const dir=await setup(t);
  const calls:string[]=[];
  const wheels=new Map<string,Buffer>();
  const fetchImpl:typeof fetch=async (url,init)=>{
    assert.equal(init?.redirect,"error");
    calls.push(String(url));
    const data=wheels.get(String(url));
    if (data) return new Response(new Uint8Array(data));
    const name=new URL(String(url)).pathname.split("/")[2]!;
    assert.equal(String(url),"https://pypi.org/pypi/"+name+"/json");
    const releases=Object.fromEntries([...wheels].flatMap(([path,bytes])=>{
      const filename=path.split("/").at(-1)!;
      if (!filename.startsWith(name+"-")) return [];
      return [[filename.split("-")[1],[{packagetype:"bdist_wheel",url:path,filename,digests:{sha256:hash(bytes)}}]]];
    }));
    return Response.json({releases});
  };
  const runtimeStore=new ServiceRuntimeStore({rootDir:process.env.NEUMA_TEST_SERVICE_PYTHON,fetchImpl});
  const env=await runtimeStore.prepare("python",{allowNetwork:false});
  for (const [name,version,deps] of [["study","1.0","Requires-Dist: helper<2\nRequires-Dist: other; sys_platform == 'win32'"],
    ["bad","1.0","Requires-Dist: other @ https://invalid.example/other.whl"],["helper","1.0",""],["helper","2.0",""]] as const) {
    const wheel=await commandResult(env.executable,["-I","-B","-S","-c",
      "import sys,io,zipfile,base64\nb=io.BytesIO()\nwith zipfile.ZipFile(b,'w') as z: z.writestr('info.dist-info/METADATA',sys.stdin.read())\nprint(base64.b64encode(b.getvalue()).decode())"],
      {input:`Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n${deps}\n`,cwd:dir,env:cleanServiceEnvironment(dir,env.executable)});
    assert.equal(wheel.code,0);
    wheels.set(`https://files.pythonhosted.org/packages/${name}-${version}-py3-none-any.whl`,Buffer.from(wheel.stdout,"base64"));
  }
  const resolve=(name:string,beforeDownload?:()=>Promise<void>)=>resolvePythonDependencies([{name,version:"1.0"}],{runtimeStore,fetchImpl,
    ...(beforeDownload?{beforeDownload}:{})});
  await assert.rejects(resolve("study",async()=>{if(calls.length) throw new Error("revoked");}),/revoked/);
  assert.deepEqual(calls,["https://pypi.org/pypi/study/json"]);
  const locks=await resolve("study");
  assert.deepEqual(locks.map(item=>[item.name,item.version]),[["helper","1.0"],["study","1.0"]]);
  for (const item of locks) assert.ok(await runtimeStore.cache.read(item.sha256));
  await assert.rejects(resolve("bad"),{reason:"unsupported_dependency_reference"});
  assert.ok(!calls.some(url=>url.includes("other") || url.includes("2.0")));
});
test("规划锁定前识别安装钩子和原生文件，已发布的纯 JS 包不执行 prepare", async t => {
  const pkg = { name: "example", version: "1.0.0" };
  for (const extra of [{ scripts: { postinstall: "exit 1" } }, { files: { "lib/native.node": "" } }, { files: { "binding.gyp": "" } }]) {
    const fetchImpl = npmRegistry([{ ...pkg, files: {}, ...extra }]);
    await assert.rejects(resolveNodeDependencies([pkg], { fetchImpl }), { reason: "native_dependency_requires_docker" });
    assert.equal((await resolveNodeDependencies([pkg], { fetchImpl, host: "docker" })).length, 1);
  }
  const fetchImpl = npmRegistry([{ ...pkg, scripts: { prepare: "exit 1" }, files: { "index.js": "module.exports = 1" } }]);
  const packages = await resolveNodeDependencies([pkg], { fetchImpl });
  const store = new ServiceRuntimeStore({ rootDir: await setup(t), fetchImpl });
  const installed = await store.prepareDependencies({ language: "javascript", host: "managed", dependencies: { packages } }, null);
  assert.equal(await readFile(join(installed.path, "node_modules/example/index.js"), "utf8"), "module.exports = 1");
});
test("仅缺少已安装目录时按原校验和恢复，拒绝覆盖被替换的内容", async t => {
  const pkg = { name:"helper", version:"1.0.0" };
  const fetchImpl = npmRegistry([{...pkg,files:{"index.js":"module.exports = 42"}}]);
  const packages = await resolveNodeDependencies([pkg],{fetchImpl});
  const rootDir = await setup(t);
  const manifest = {language:"javascript",host:"managed",dependencies:{packages}} as const;
  const installed = await new ServiceRuntimeStore({rootDir,fetchImpl}).prepareDependencies(manifest,null);
  await rm(installed.path,{recursive:true});
  let requests = 0;
  const fresh = new ServiceRuntimeStore({rootDir,fetchImpl: async ()=>{requests++;throw new Error("不允许联网");}});
  const recover = () => fresh.prepareDependencies(manifest,null,{allowNetwork:false});
  assert.deepEqual(await Promise.all([recover(),recover()]),[installed,installed]);
  const entry = join(installed.path,"node_modules/helper/index.js");
  assert.equal(await readFile(entry,"utf8"),"module.exports = 42");
  await writeFile(entry,"changed");
  await assert.rejects(recover(),{reason:"dependencies_changed"});
  assert.equal(await readFile(entry,"utf8"),"changed");
  assert.equal(requests,0);
});
test("npm archive extraction rejects traversal and all archive links", async (t) => {
  const root = await setup(t);
  await assert.rejects(extractPackageTar(tar([["package/../../outside", "bad"]]), root), { reason: "invalid_package_archive_path" });
  await assert.rejects(extractPackageTar(tar([["package/link", "", "2"]]), root), { reason: "package_links_denied" });
});
test("全程禁网且缺少锁定工件时不能在准备阶段发起下载", async t => {
  let calls = 0;
  const store = new ServiceRuntimeStore({ rootDir: await setup(t), fetchImpl: async () => { calls++; throw new Error("禁止下载"); } });
  const pkg = { name: "missing", version: "1.0.0", url: "https://registry.npmjs.org/missing/missing.tgz", sha256: "a".repeat(64), filename: "missing.tgz" };
  const offline = { signal: new AbortController().signal, allowNetwork: false };
  await assert.rejects(store.prepareDependencies({ language: "javascript", host: "managed", dependencies: { packages: [pkg] } }, null, offline));
  assert.equal(calls, 0);
});
test("dependency store validates integrity and never runs lifecycle scripts", async (t) => {
  const root = await setup(t), bytes = tar([["package/package.json", JSON.stringify({ name: "unsafe", version: "1.0.0", scripts: { install: "touch outside" } })]]);
  const store = new ServiceRuntimeStore({ rootDir: root, fetchImpl: async () => new Response(bytes) });
  const pkg = { name: "unsafe", version: "1.0.0", url: "https://registry.npmjs.org/unsafe/unsafe.tgz", sha256: hash(bytes), filename: "unsafe.tgz" };
  await assert.rejects(store.prepareDependencies({ language: "javascript", host: "managed", dependencies: { packages: [pkg] } }, null), { reason: "native_dependency_requires_docker" });
  await assert.rejects(store.prepareDependencies({ language: "javascript", host: "managed", dependencies: { packages: [{ ...pkg, sha256: "a".repeat(64) }] } }, null), { reason: "dependency_digest_mismatch" });
});
test("Docker build pins image, uses isolated runtime limits and requires real canary evidence", async (t) => {
  const root = await setup(t), codeDir = join(root, "code"), packages = join(root, "packages"); await mkdir(codeDir); await mkdir(packages); await writeFile(join(codeDir, "action.mjs"), "export function run(){return null}");
  const calls: string[][] = [], imageId = `sha256:${"a".repeat(64)}`;
  const command = async (exe: string, args: string[]) => {
    calls.push(args);
    if (args[0] === "info") return { code: 0, stdout: JSON.stringify({ OSType: "linux", Architecture: "aarch64", ServerVersion: "test" }) };
    if (args[0] === "image") return { code: 0, stdout: imageId };
    if (args[0] === "run") return { code: 0, stdout: JSON.stringify({ scratch: true, code: true, network: true, subprocess: true }) };
    return { code: 0, stdout: "" };
  };
  const docker = new DockerServiceRuntime({ ownerId: "test-owner", command });
  const manifest = validateServiceManifest({ schemaVersion: 1, language: "javascript", host: "docker", entrypoint: "action.mjs", operations: [{ id: "run", inputSchema: { type: "null" }, outputSchema: { type: "null" } }], docker: { baseImage: `node@sha256:${"b".repeat(64)}` } });
  const image = await docker.build({ directory: root, codeDir, dependencies: { path: packages }, manifest });
  assert.equal(image.imageId, imageId); assert.equal(image.isolation!.available, true);
  const build = calls.find((args) => args[0] === "build"), run = calls.find((args) => args[0] === "run");
  assert.ok(build!.includes("--network=none")); assert.ok(run!.includes("--pull=never")); assert.ok(run!.includes("--read-only")); assert.ok(run!.includes("--memory=512m")); assert.ok(run!.includes("--cap-drop=ALL")); assert.ok(!run!.some((part) => part.includes("docker.sock")));
  const config = JSON.parse(await readFile(image.seccompPath, "utf8")); assert.ok(config.syscalls.some((item: { names: string[] }) => item.names.includes("fork")));
  const unavailable = new DockerServiceRuntime({ command: async () => ({ code: 1 }) }); assert.equal((await unavailable.probe()).reason, "docker_not_running");
});
