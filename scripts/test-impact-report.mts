import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { TestEvent } from "node:test/reporters";
import type { ImpactPlan } from "./test-impact.mjs";

const outcomes = ["passed", "failed", "parent", "cancelled", "skipped", "todo"] as const;
interface Result {
  file: string;
  title: string;
  status: typeof outcomes[number];
  ms: number;
  signature?: string;
  assertion?: boolean;
}

// 直接消费 Node 事件，不解析终端文本。报告不保存断言原文、堆栈或环境变量值。
export default async function* report(events: AsyncIterable<TestEvent>) {
  const results: Result[] = [];
  const parents: string[] = [];
  for await (const event of events) {
    if (event.type === "test:start") {
      parents[event.data.nesting] = event.data.name;
      continue;
    }
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const { name, file, nesting, details, skip, todo } = event.data;
    const error = "error" in details ? details.error as Error & { failureType?: string } : undefined;
    const kind = error?.failureType;
    const status = skip !== undefined && skip !== false ? "skipped" : todo !== undefined && todo !== false ? "todo"
      : kind === "subtestsFailed" ? "parent" : kind === "cancelledByParent" ? "cancelled"
      : event.type === "test:fail" ? "failed" : "passed";
    if (details.type === "suite" && status === "passed") continue;
    const source = file ? relative(process.cwd(), file).split(sep).join("/").replace(/\.test\.mjs$/, ".test.mts") : "";
    const title = [...parents.slice(0, nesting), name].join(" › ");
    const result: Result = { file: source, title, status, ms: Math.round(details.duration_ms) };
    if (error && status === "failed") {
      const cause = error.cause instanceof Error ? error.cause : error;
      if ("code" in cause && cause.code === "ERR_ASSERTION") result.assertion = true;
      result.signature = createHash("sha256").update(`${kind}\n${cause.name}\n${cause.message}`).digest("hex");
    }
    results.push(result);
  }
  yield JSON.stringify(results);
}

function isResults(value: unknown): value is Result[] {
  return Array.isArray(value) && value.every(row => row && typeof row.file === "string" &&
    typeof row.title === "string" && outcomes.includes(row.status) && Number.isFinite(row.ms) &&
    (row.signature === undefined || typeof row.signature === "string") &&
    (row.assertion === undefined || typeof row.assertion === "boolean"));
}

const id = (row: Result) => `${row.file} · ${row.title}`;

export function summarize(results: Result[], selected: string[], previous: Result[] = [], sameBuild = false) {
  const planned = new Set(selected);
  const counts = Object.fromEntries(outcomes.map(status => [status, results.filter(row => row.status === status).length]));
  const failures = results.filter(row => row.status === "failed");
  const missed = new Set<string>();
  const repeated = new Set<string>();
  const current = new Set<string>();
  const prior = new Map<string, Result>();
  for (const row of previous) {
    const key = id(row);
    if (prior.has(key)) repeated.add(key);
    prior.set(key, row);
  }
  for (const row of results) {
    const key = id(row);
    if (current.has(key)) repeated.add(key);
    current.add(key);
    if (row.status === "failed" && !planned.has(row.file)) missed.add(row.file || "无法定位文件");
  }
  const groups = new Map<string, string[]>();
  for (const row of failures) {
    const key = row.signature ?? id(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(id(row));
  }
  const changes = [];
  for (const row of results) {
    const key = id(row);
    const before = repeated.has(key) ? undefined : prior.get(key);
    if (row.status === "failed") {
      const signal = before?.status === "passed" ? (sameBuild ? "同一构建结果波动" : "上次通过")
        : before?.status === "failed" ? (before.signature === row.signature ? "上次同样失败" : "失败内容变化")
        : "无可比结果";
      changes.push({ test: key, signal });
    } else if (row.status === "passed" && before?.status === "failed") {
      changes.push({ test: key, signal: sameBuild ? "同一构建结果波动" : "本次恢复" });
    }
  }
  const slowest = results.filter(row => row.status === "passed" || row.status === "failed")
    .sort((a, b) => b.ms - a.ms).slice(0, 5).map(row => ({ test: id(row), ms: row.ms }));
  return { counts, failureGroups: [...groups.values()], missed: [...missed], changes,
    repeated: [...repeated].filter(key => current.has(key)), slowest };
}

export async function prepareReport(root: string, sourceHash: string, plan: ImpactPlan, full: boolean) {
  const directory = join(root, "dist", "test-impact");
  await mkdir(directory, { recursive: true });
  const temporary = await mkdtemp(join(directory, "run-"));
  const raw = join(temporary, "results.json");
  const name = full ? "ci.json" : "latest.json";
  const path = join(directory, name);
  const environment = [process.version, process.platform, process.arch, process.env.NEUMA_REQUIRE_BROWSER_TESTS === "1",
    Boolean(process.env.NEUMA_TEST_BROWSER), Boolean(process.env.NEUMA_TEST_SERVICE_PYTHON)].join("/");
  return {
    args: ["--test-reporter=spec", "--test-reporter-destination=stdout", `--test-reporter=${import.meta.url}`,
      `--test-reporter-destination=${raw}`],
    async finish(code: number) {
      try {
        const results: unknown = JSON.parse(await readFile(raw, "utf8"));
        if (!isResults(results) || !results.length) throw new Error("缺少有效测试结果");
        let previous: Result[] = [];
        let sameBuild = false;
        try {
          const last = JSON.parse(await readFile(path, "utf8"));
          if (last?.environment === environment && isResults(last.results)) {
            previous = last.results;
            sameBuild = last.sourceHash === sourceHash;
          }
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) console.warn("上次报告不可用，跳过比较");
        }
        const files = plan.selected.map(item => item.file);
        const executed = new Set(results.filter(row => ["passed", "failed"].includes(row.status)).map(row => row.file));
        const unchangedAssertions = results.filter(row => row.assertion && files.includes(row.file) && !plan.paths.includes(row.file)).map(id);
        const summary = { ...summarize(results, files, previous, sameBuild), unchangedAssertions,
          unverified: files.filter(file => !executed.has(file)) };
        const { counts, failureGroups, changes, slowest, missed, repeated } = summary;
        const report = { at: new Date().toISOString(), sourceHash, environment, plan, full, code, results, summary };
        await writeFile(join(temporary, name), JSON.stringify(report, null, 2) + "\n");
        await rename(join(temporary, name), path);
        console.log(`通过 ${counts.passed} · 独立失败 ${counts.failed}（${failureGroups.length} 组错误）· 父级连带 ${counts.parent} · 取消 ${counts.cancelled} · 跳过 ${counts.skipped} · 待办 ${counts.todo}`);
        for (const item of changes) console.log(`  ${item.signal} · ${item.test}`);
        if (full) console.log(`全量对照 · 预选 ${plan.selected.length}/${plan.total} 个文件 · 选测外失败文件 ${missed.length} ${missed.join("、")}`);
        if (summary.unverified.length) console.warn(`没有实际结果的预选文件 ${summary.unverified.join("、")}`);
        if (unchangedAssertions.length) console.warn(`${unchangedAssertions.length} 个断言失败来自未修改的关联测试，请对照产品约定排查回归或过时预期`);
        if (repeated.length) console.warn(`${repeated.length} 个同名用例需复核，未比较其历史结果`);
        if (slowest[0]) console.log(`耗时最长 ${slowest[0].ms} ms · ${slowest[0].test}`);
        console.log(`选测报告 dist/test-impact/${name}`);
      } finally { await rm(temporary, { recursive: true, force: true }); }
    },
  };
}
