import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";

export function tar(files: [string, string, string?][]) {
  const blocks = [];
  for (const [name, text, type = "0"] of files) {
    const bytes = Buffer.from(text), header = Buffer.alloc(512); header.write(name, 0, 100); header.write(bytes.length.toString(8).padStart(11, "0") + "\0", 124, 12); header.write(type, 156, 1);
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

export function npmRegistry(packages: { name: string; version: string; files: Record<string, string>; dependencies?: Record<string, string>;
  exports?: string; scripts?: Record<string, string> }[]): typeof fetch {
  const responses = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const { files, ...metadata } of packages) {
    const { name, version } = metadata;
    const bytes = tar([["package/package.json", JSON.stringify(metadata)], ...Object.entries(files).map(([path, content]): [string, string] => ["package/" + path, content])]);
    const tarball = `https://registry.npmjs.org/${name}/package.tgz`, integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
    responses.set(tarball, new Uint8Array(bytes));
    responses.set("https://registry.npmjs.org/" + encodeURIComponent(name),
      new TextEncoder().encode(JSON.stringify({ versions: { [version]: { ...metadata, dist: { tarball, integrity } } } })));
  }
  return async url => {
    const bytes = responses.get(String(url));
    if (!bytes) throw new Error("未配置的测试依赖请求");
    return new Response(bytes);
  };
}
