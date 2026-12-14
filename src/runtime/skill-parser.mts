import { basename, dirname } from "node:path";
import { parse } from "yaml";
import type { SkillDiagnostic } from "../contracts/skill.mjs";
import { objectFields } from "./type-boundary.mjs";

export interface ParsedSkill {
  skill: {
    name: string; description: string; filePath: string; baseDir: string; disableModelInvocation: boolean;
    sourceInfo: { path: string; source: "catalog"; scope: "temporary"; origin: "top-level"; baseDir: string };
  } | null;
  diagnostics: SkillDiagnostic[];
}

/** Only parse the bounded catalog snapshot. The body is never loaded into an agent. */
export function parseRuntimeSkill(buffer: Buffer, file: string, signal?: AbortSignal): ParsedSkill {
  signal?.throwIfAborted();
  const text = buffer.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const end = text.startsWith("---") ? text.indexOf("\n---", 3) : -1;
  const diagnostics: SkillDiagnostic[] = [];
  const warn = (message: string) => diagnostics.push({ type: "warning", message });
  let header: unknown;
  if (end > 3) {
    try { header = parse(text.slice(4, end), { logLevel: "error", prettyErrors: false }); }
    catch {
      warn("SKILL.md 的 YAML 格式无效");
      return { skill: null, diagnostics };
    }
  }
  const { name: declaredName, description, "disable-model-invocation": disabled } = objectFields(header);
  const baseDir = dirname(file);
  const name = typeof declaredName === "string" && declaredName ? declaredName : basename(baseDir);
  const present = typeof description === "string" && description.trim() !== "";
  if (!present) warn("description is required");
  else if (description.length > 1024) warn(`description exceeds 1024 characters (${description.length})`);
  if (name.length > 64) warn(`name exceeds 64 characters (${name.length})`);
  if (!/^[a-z0-9-]+$/.test(name)) warn("name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)");
  if (name.startsWith("-") || name.endsWith("-")) warn("name must not start or end with a hyphen");
  if (name.includes("--")) warn("name must not contain consecutive hyphens");
  return { skill: present ? { name, description, filePath: file, baseDir, disableModelInvocation: disabled === true,
    sourceInfo: { path: file, source: "catalog", scope: "temporary", origin: "top-level", baseDir } } : null, diagnostics };
}
