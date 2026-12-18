import { posix, relative, sep } from "node:path";
import type { Loader, Plugin } from "esbuild";
import type { DefaultTreeAdapterTypes as HTML } from "parse5";
import type { ApplicationPage, PageBuild } from "../contracts/application.mjs";
import type { PageLibraries, PageLibrary } from "../services/page-dependencies.mjs";
import { createHash } from "node:crypto";
import { deserialize } from "node:v8";
import { readFileSync } from "node:fs";

const objectFields = (value:unknown) => value && typeof value==="object" ? value as Record<string,unknown> : {};
const serviceHash = (bytes:Buffer) => createHash("sha256").update(bytes).digest("hex");


const decoder = new TextDecoder("utf-8", { fatal:true });
const fileTypes = new Set([".woff2", ".woff", ".svg", ".png", ".gif", ".jpg", ".jpeg", ".webp", ".ico"]);
const loaders: Record<string, Loader> = { ".js":"js", ".mjs":"js", ".cjs":"js", ".css":"css", ".json":"json" };
const root = "$page";
class InvalidPage extends Error {}
function fail(message: string): never { throw new InvalidPage(message); }
function safeFile(name: string) {
  if (!name || name.length > 500 || /[\\\x00-\x1f?#:%]/.test(name) || posix.isAbsolute(name)
    || name.split("/").some(part => !part || part.startsWith(".") || part === "node_modules"))
    fail("页面不允许导入外部或越界文件：" + name);
  return name;
}
function local(from: string, path: string) {
  if (posix.isAbsolute(path)) fail("请使用相对路径：" + path);
  return safeFile(posix.join(posix.dirname(from), path));
}
function exported(library: PageLibrary, subpath: string, require: boolean) {
  const pkg = library.metadata;
  if (pkg.exports !== undefined) {
    let selected: string | undefined;
    try { selected = resolveExports(pkg, subpath ? "./" + subpath : ".", { browser:true, require, conditions:["production","module"] })?.[0]; }
    catch { fail(library.pin.name + " 没有可用的浏览器导出：" + (subpath || ".")); }
    if (!selected?.startsWith("./")) fail("不支持的包导出：" + library.pin.name);
    return safeFile(selected.slice(2));
  }
  const entry = subpath || [pkg.browser, pkg.module, pkg.main].find((name): name is string => typeof name === "string") || "index.js";
  return safeFile(entry.replace(/^\.\//, ""));
}

function inputPlugin(build: PageBuild, libs: PageLibraries, sources: Map<string, Buffer>, styles: string[], used: Set<string>): Plugin {
  const direct = new Set(build.packages.map(pkg => pkg.name));
  const entry = [...styles, build.module].map(file => "import " + JSON.stringify("./" + file) + ";").join("\n");
  return { name:"neuma-page", setup(api) {
    // Every resolution stays inside a virtual namespace. No fallback to the host filesystem or its node_modules.
    api.onResolve({ filter:/.*/ }, args => {
      if (args.kind === "entry-point") return { path:"entry", namespace:"neuma" };
      const [owner, from] = args.importer === "entry" ? [root, "entry"] : args.importer.split(":");
      if (!owner || !from || args.namespace !== "neuma") fail("无法识别页面资源来源");
      const library = libs.get(owner);
      let id = owner, path = args.path;
      if (/^[a-z]+:|^[\\/]|[\\?#%]/i.test(path)) fail("不允许外部、绝对或动态资源路径：" + path);
      const aliases = objectFields(library?.metadata.browser);
      // A browser:false mapping disables an optional server-only import within this package.
      if (Object.hasOwn(aliases,path) && aliases[path] === false) return { namespace:"neuma", path:"disabled" };
      if (path.startsWith(".") || args.kind === "url-token" || args.kind === "import-rule") {
        path = local(from, path);
        const alias = Object.hasOwn(aliases, "./" + path) ? aliases["./" + path] : undefined;
        if (typeof alias === "string") path = safeFile(alias.replace(/^\.\//, ""));
        if (alias === false) return { namespace:"neuma", path:"disabled" };
      } else {
        const parts = path.split("/");
        id = parts.splice(0, path.startsWith("@") ? 2 : 1).join("/");
        const pkg = libs.get(id);
        if (!pkg || !(owner === root ? direct.has(id) : owner === id || library && Object.hasOwn(library.pin.requires,id)))
          fail("未声明的浏览器依赖：" + id + "，请通过研发规划解析或补充依赖。");
        if (owner === root && !pkg.imports.includes(path)) fail("该入口未核准：" + path + "。可用入口：" + pkg.imports.join("、"));
        path = exported(pkg, parts.join("/"), args.kind === "require-call");
      }
      const files = id === root ? sources : libs.get(id)?.files;
      const found = [path,path+".js",path+".mjs",path+".cjs",path+".json",path+"/index.js"].find(file => files?.has(file));
      if (!found) fail("在已授权的页面文件中找不到 " + id + "/" + path);
      return { namespace:"neuma", path:id+":"+found };
    });
    api.onLoad({filter:/.*/,namespace:"neuma"}, args => {
      if (args.path === "entry") return { contents:entry, loader:"js" };
      if (args.path === "disabled") return { contents:"module.exports = {};", loader:"js" };
      const [id, path] = args.path.split(":");
      if (!id || !path) fail("模块来源无效");
      const bytes = (id === root ? sources : libs.get(id)?.files)?.get(path);
      if (!bytes) fail("页面模块未准备：" + path);
      if (id !== root) used.add(id);
      const ext = posix.extname(path).toLowerCase();
      if (fileTypes.has(ext)) return { contents:bytes, loader:"file" };
      const loader = loaders[ext];
      if (!loader) fail("不支持的浏览器文件格式：" + path);
      let contents = decoder.decode(bytes);
      if (loader === "css") {
        // KaTeX ships WOFF2, WOFF and TTF alternatives. Keep a complete local WOFF2 face.
        contents = contents.replace(/(\bsrc\s*:\s*url\([^)]*\.woff2["']?\)\s*format\(["']?woff2["']?\))\s*,[^;}]+/gi, "$1");
      }
      return { contents, loader };
    });
  } };
}

function assemble(html: string, page: ApplicationPage, build: PageBuild, sources: Map<string, Buffer>, outputs: Map<string,Buffer>) {
  const doc = parse(html), styles: string[] = [];
  let scripts = 0;
  const visit = (parent: HTML.ParentNode) => {
    for (const node of [...parent.childNodes]) {
      if (!("tagName" in node)) continue;
      const attr = (name: string) => node.attrs.find(a => a.name === name)?.value;
      const tag = node.tagName;
      if (tag === "script") {
        const src = attr("src");
        if (++scripts > 1 || !src || local(page.entrypoint,src) !== build.module || node.childNodes.some(n => "value" in n && n.value.trim()))
          fail("受管页面只允许一个本地模块入口：" + build.module);
        parent.childNodes.splice(parent.childNodes.indexOf(node),1);
        continue;
      }
      if (tag === "link" && attr("rel") === "stylesheet") {
        const file = local(page.entrypoint,attr("href") ?? "");
        if (!file.endsWith(".css") || !sources.has(file)) fail("样式未列入页面资源：" + file);
        styles.push(file);
        parent.childNodes.splice(parent.childNodes.indexOf(node),1);
        continue;
      }
      if (["base","iframe","object","embed","link"].includes(tag) || attr("srcset") !== undefined
        || tag === "meta" && attr("http-equiv")?.toLowerCase() === "refresh") fail("受管页面不能自动加载外部内容：" + tag);
      if (tag === "style" && node.childNodes.some(n => "value" in n && /url\(|@import/i.test(n.value))) fail("带资源的样式请放入独立 CSS 文件。");
      for (const a of node.attrs) {
        if (a.name.startsWith("on")) fail("请在模块中注册页面事件。");
        if (!["src","href","poster"].includes(a.name) || a.value.startsWith("#") || a.value.startsWith("data:image/")) continue;
        const file = local(page.entrypoint, a.value), bytes = sources.get(file), ext = posix.extname(file);
        if (!bytes || !fileTypes.has(ext)) fail("页面引用未授权的资源：" + a.value);
        const target = "media/" + serviceHash(bytes).slice(0,24) + ext;
        outputs.set(target,bytes); a.value = "./" + target;
      }
      if ("content" in node) visit(node.content);
      visit(node);
    }
  };
  visit(doc);
  return { styles, render: (css: boolean) => serialize(doc)
    .replace("</head>", (css ? '<link rel="stylesheet" href="./app.css">' : "") + '<script type="module" src="./app.js"></script></head>') };
}

async function compile(page: ApplicationPage, files: ReadonlyMap<string, Buffer>, libs: PageLibraries, compilerOptions:{format:"esm";target:string}) {
  const { build } = page;
  if (!build) fail("缺少页面构建声明");
  const sources = new Map<string,Buffer>(), outputs = new Map<string, Buffer>(), used = new Set<string>();
  for (const file of page.resources) {
    const bytes = files.get(safeFile(file.path));
    if (!bytes || file.sha256 && file.sha256 !== serviceHash(bytes)) fail("缺少页面源码或摘要不匹配：" + file.path);
    sources.set(file.path,bytes);
  }
  const markup = sources.get(page.entrypoint);
  if (!markup || !sources.has(build.module)) fail("入口须列入页面资源");
  const { styles, render } = assemble(decoder.decode(markup),page,build,sources,outputs);
  const compiler = await context({
    entryPoints:{app:"entry"}, bundle:true, platform:"browser", format:compilerOptions.format, target:compilerOptions.target,
    write:false, metafile:true, minify:true, splitting:false, outdir:"output", assetNames:"assets/[hash]",
    legalComments:"eof", logLevel:"silent", logLimit:5, tsconfigRaw:{}, define:{"process.env.NODE_ENV":'"production"'},
    logOverride:{"empty-glob":"error","unsupported-dynamic-import":"error","unsupported-require-call":"error","direct-eval":"error"},
    plugins:[inputPlugin(build,libs,sources,styles,used)]
  });
  try {
    const result = await compiler.rebuild();
    if (Object.keys(result.metafile!.inputs).some(name=>!name.startsWith("neuma:"))
      || Object.values(result.metafile!.outputs).some(item => item.imports.some(row => row.external))) fail("打包结果仍依赖外部文件");
    for (const output of result.outputFiles!) {
      const path = safeFile(relative("output",output.path).split(sep).join("/"));
      if (outputs.has(path)) fail("重复的页面输出：" + path);
      outputs.set(path,Buffer.from(output.contents));
    }
  } catch (error) {
    if (error instanceof InvalidPage) throw error;
    const messages = objectFields(error).errors;
    if (!Array.isArray(messages)) throw error;
    const issues = messages.slice(0,5).map(item=>{
      const issue=objectFields(item);
      const locations = [issue,...(Array.isArray(issue.notes)?issue.notes:[])].map(row=>objectFields(objectFields(row).location));
      const at = locations.find(loc=>typeof loc.file==="string" && loc.file.startsWith("neuma:"));
      return (at ? String(at.file).replace(/^neuma:(?:\$page:)?/,"")+":"+at.line+":"+(Number(at.column)+1)+" " : "") + String(issue.text);
    });
    fail("页面构建未通过：" + issues.join("\n").slice(0,2000));
  } finally { await compiler.dispose(); }
  if (!outputs.has("app.js")) fail("缺少构建入口");
  const unused = build.packages.filter(item => !used.has(item.name));
  if (unused.length) fail("未使用的直接依赖，请移除或正确导入：" + unused.map(item => item.name).join(", "));
  outputs.set("index.html",Buffer.from(render(outputs.has("app.css"))));
  if (outputs.size > 200 || [...outputs.values()].some(file => file.length > 2*1024*1024)
    || [...outputs.values()].reduce((n,b) => n+b.length,0) > 10*1024*1024) fail("页面输出超过 200 项、单项 2 MiB 或合计 10 MiB 限额，请改用按需导入。");
  return { outputs: [...outputs].map(([name,data])=>[name,data.toString("base64")]), used:[...used].sort() };
}

// Older supported Mac Node versions rely on the inherited Seatbelt network denial.
const deniedNetwork = process.allowedNodeEnvironmentFlags.has("--allow-net")
  ? process.permission && !process.permission.has("net") : process.platform==="darwin";
if (!process.permission || !deniedNetwork || process.permission.has("fs.read") || process.permission.has("fs.write"))
  throw new Error("Page compiler isolation unavailable");
// These paths are fixed by the host. Page input is not read until all compiler modules have loaded.
const [bundler, resolver, parser] = process.argv.slice(2);
if (!bundler || !resolver || !parser || ![bundler, resolver, parser].every(entry => entry.startsWith("file:")))
  throw new Error("Missing compiler modules");
const { context, version }: typeof import("esbuild") = await import(bundler);
const { exports: resolveExports }: typeof import("resolve.exports") = await import(resolver);
const { parse, serialize }: typeof import("parse5") = await import(parser);
const input = deserialize(readFileSync(0));
if (input.options?.esbuild !== version) throw new Error("Page compiler version mismatch");
try {
  process.stdout.write(JSON.stringify(await compile(input.page,input.files,input.libs,input.options)));
} catch (error) {
  if (!(error instanceof InvalidPage)) throw error;
  process.stdout.write(JSON.stringify({invalid:error.message.slice(0,2400)}));
}
