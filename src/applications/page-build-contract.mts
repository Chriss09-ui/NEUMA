import { isPlainRecord, objectFields } from "../runtime/type-boundary.mjs";
import type { ToolSchema } from "../contracts/tools.mjs";
import type { PageBuild } from "../contracts/application.mjs";

export const RELEASE_DIR = "neuma-release";
export const PAGE_OUTPUT = RELEASE_DIR + "/page/";
export const ENVIRONMENT_FILE = RELEASE_DIR + "/environment.json";
export const isReleasePath = (path: string) => /^neuma-release(?:\/|$)/i.test(path);
export const hasEnvironmentPolicy = (architecture: unknown) => {
  const snapshot = objectFields(objectFields(architecture).platformSnapshot);
  return snapshot.version === 4 && snapshot.environmentVersion === 1;
};
export const hasBrowserProbe = (architecture: unknown) => hasEnvironmentPolicy(architecture)
  && objectFields(objectFields(architecture).platformSnapshot).browserProbeVersion === 1;
export const libraryRequests: ToolSchema = { type: "array", minItems:1, maxItems:24,
  items:{ type:"object", required:["name"], additionalProperties:false, properties:{
    name: {type:"string", minLength:1, maxLength:180}, version:{type:"string",minLength:1,maxLength:100} } } };
export const modulePath: ToolSchema = {type:"string", minLength:1, maxLength:300};
export const pageBuildSchema: ToolSchema = { type:"object", additionalProperties:false,
  description:"按需构建。完整复制 resolve_page_dependencies 回执中的 build，resources 只列自写页面源码和本地资源。",
  properties:{ module:modulePath, packages:{...libraryRequests,items:{...libraryRequests.items,required:["name","version"]}},
    lockRef:{type:"string",pattern:"^[a-f0-9]{64}$"} }, required:["module","packages","lockRef"] };

export function validPageBuild(build: unknown): build is PageBuild {
  return isPlainRecord(build) && Object.keys(build).length === 3
    && typeof build.module === "string" && /^[\w/-][\w./-]*\.m?js$/.test(build.module) && build.module.length <= 300
    && !build.module.split("/").some(part => !part || part.startsWith(".") || part === "node_modules") && !isReleasePath(build.module)
    && typeof build.lockRef === "string" && /^[a-f0-9]{64}$/.test(build.lockRef)
    && Array.isArray(build.packages) && build.packages.length > 0 && build.packages.length <= 24
    && build.packages.every((pkg:unknown) => isPlainRecord(pkg) && Object.keys(pkg).length === 2
      && typeof pkg.name === "string" && /^(?:@[a-z0-9][a-z0-9._-]{0,59}\/)?[a-z0-9][a-z0-9._-]{0,120}$/.test(pkg.name)
      && typeof pkg.version === "string" && pkg.version.length <= 100 && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(pkg.version))
    && new Set(build.packages.map((item:unknown) => objectFields(item).name)).size === build.packages.length;
}
