import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { realpath } from "node:fs/promises";
import { readJson } from "../../src/agents/agent-storage.mjs";
import { readDevelopmentRunRecord } from "../../src/development/development-record.mjs";
import { developmentSummary } from "../../src/development/development.mjs";
import { validId } from "./scenario.mjs";
import { lookupDataOwner } from "../../src/installation/instance-lock.mjs";

// Running older servers need no restart. Bind their immutable records to the live instance, including from a Git worktree.
export async function legacyDataDirectory(instanceId: unknown) {
  if (typeof instanceId !== "string" || !instanceId) throw new Error("旧服务未提供可以核对的本机实例编号。");
  const roots = [process.cwd(), homedir()];
  const git = await promisify(execFile)("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: 2000 }).catch(() => null);
  if (git) roots.push(dirname(git.stdout.trim()));
  for (const root of new Set(roots)) {
    const directory = await realpath(join(root, ".neuma")).catch(() => null);
    if (directory && (await lookupDataOwner(directory))?.instanceId === instanceId) return directory;
  }
  throw new Error("旧服务没有只读查询接口，也未在当前仓库或用户目录匹配到该服务的数据锁。");
}


export async function legacyDevelopment(directory: string, agent: string, run: string) {
  if (!validId(agent) || !validId(run)) throw new Error("历史研发编号无效。");
  const root = join(directory, "agents", agent, "development", "records");
  if (await realpath(root) !== root) throw new Error("历史研发目录不能经过链接。");
  const value = await readJson(join(root, run + ".json"));
  if (!value || value.id !== run || value.agentId !== agent) throw new Error("找不到属于该智能体的历史研发批次。");
  return developmentSummary(readDevelopmentRunRecord(value));
}
