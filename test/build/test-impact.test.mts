import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { buildDependencyGraph, type DependencyEdge } from "../../scripts/hygiene-graph.mjs";
import { discoverTestFiles } from "../../scripts/run-tests.mjs";
import { changedFiles, impactOptions, selectImpact } from "../../scripts/test-impact.mjs";
import { prepareReport, summarize } from "../../scripts/test-impact-report.mjs";

const exec = promisify(execFile);
async function temporary(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "neuma-test-impact-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("工作区合并暂存、未暂存、改名两端和新增文件，指定提交只看其自身差异", async t => {
  const root = await temporary(t);
  const git = (...args: string[]) => exec("git", ["-c", "user.name=NEUMA", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root });
  await git("init", "-q");
  for (const file of ["old file", "staged", "local"]) await writeFile(join(root, file), "one");
  await git("add", ".");
  await git("commit", "-qm", "one");
  await writeFile(join(root, "previous"), "two");
  await git("add", ".");
  await git("commit", "-qm", "two");
  await git("mv", "old file", "new file");
  await writeFile(join(root, "staged"), "three");
  await git("add", "staged");
  await writeFile(join(root, "local"), "three");
  await writeFile(join(root, "new 目录"), "three");
  const paths = async (...args: string[]) => (await changedFiles(root, impactOptions(args))).paths;
  const worktree = ["local", "new file", "new 目录", "old file", "staged"];
  assert.deepEqual(await paths(), worktree);
  assert.deepEqual(await paths("--base", "HEAD^"), [...worktree, "previous"].sort());
  assert.deepEqual(await paths("--commit", "HEAD"), ["previous"]);
  assert.deepEqual(await paths("--commit", "HEAD^"), ["local", "old file", "staged"]);
  await assert.rejects(paths("--base", "unknown-ref"));
  assert.throws(() => impactOptions(["--commit", "HEAD", "--base", "HEAD"]));
  assert.throws(() => impactOptions(["--base", "--list"]));
  assert.equal(impactOptions(["--json"]).list, true);
});

const edge = (source: string, target: string, category: "runtime" | "type" = "runtime"): DependencyEdge =>
  ({ source, target, category, line: 1, specifier: target });
const graph = (edges: DependencyEdge[]) => ({ edges, unresolved: [], nonLiteralImports: new Map<string, number>() });

test("逆向路径穿过循环和测试助手，类型依赖只从改动目标出发，未知路径不会假报覆盖", () => {
  const tests = ["a", "b", "c", "d"].map(name => `test/${name}.test.mts`);
  const deps = graph([edge("test/help", "src/a"), edge("src/a", "test/help"), edge(tests[0]!, "test/help"),
    edge("src/types", "src/a"), edge(tests[1]!, "src/types", "type")]);
  deps.nonLiteralImports.set("src/a", 1);
  const plan = selectImpact(["src/a", tests[2]!, "missing", "docs/notes.md"], tests, deps);
  assert.deepEqual(plan.selected.map(item => item.chain), [[tests[2]], ["src/a", "test/help", tests[0]]]);
  assert.ok(plan.warnings.some(note => note.includes("missing")));
  assert.ok(plan.warnings.some(note => note.includes("src/a")));
  assert.deepEqual(selectImpact(["src/types"], tests, deps).selected.map(item => item.file), [tests[1]]);
  assert.deepEqual(selectImpact(["README.md"], tests, deps).warnings, []);
});

test("共用模块关联过半时保留最近及局部变更路径，报告仍列出其余间接关联", () => {
  const deps = graph([edge("a", "common"), edge("hub", "common"), edge("b", "hub"), edge("c", "hub"), edge("d", "hub"),
    edge("b", "local")]);
  const plan = selectImpact(["common", "local"], ["a", "b", "c", "d"], deps);
  assert.deepEqual(plan.selected.map(item => item.chain), [["common", "a"], ["local", "b"]]);
  assert.deepEqual(plan.indirect.map(item => item.file), ["c", "d"]);
  assert.ok(plan.warnings.length);
});

test("真实工程能解析测试和声明，流程图、旧快照、共享弹窗等业务边界有独立选测依据", async () => {
  const { sourceRoot } = JSON.parse(await readFile(new URL("../../.neuma-build.json", import.meta.url), "utf8"));
  const deps = await buildDependencyGraph(sourceRoot, { includeTests: true });
  assert.deepEqual(deps.unresolved, []);
  const files = (await discoverTestFiles()).map(file => "test/" + file.replace(/\.mjs$/, ".mts"));
  const paths = ["src/agents/flowchart-tool.mts", "src/architecture/platform-contract.mts", "public/confirm-dialog.ts",
    "src/runtime/execution-port.mts", "src/verification/activation-browser-verification.mts", "test/journey/samples/hosted-page-pass.sample.json", "public/app.ts",
    "scripts/run-tests.mts", "package.json"];
  const plan = selectImpact(paths, files, deps);
  assert.deepEqual(plan.warnings.filter(w => w.includes("缺少")), []);
  for (const [index, file] of ["architecture/architecture-integration", "architecture/architecture-deferred-verification",
    "ui/browser-page"].entries()) {
    const selected = plan.selected.find(item => item.file === `test/${file}.test.mts`);
    assert.ok(selected?.rules.some(rule => rule.path === paths[index]));
  }
  assert.ok(plan.selected.some(item => item.chain[0] === "scripts/run-tests.mts" && item.file.endsWith("/test-layers.test.mts")));
  for (const path of ["public/group-decisions.ts", "public/group-context.ts", "public/group-context-items.ts", "public/group-materials.ts", "public/groups.ts"]) {
    const ui = selectImpact([path], files, deps);
    assert.ok(ui.selected.some((item) => item.file === "test/collaboration/collaboration-ui.test.mts"), path);
    assert.deepEqual(ui.warnings, []);
  }
});

test("真实 Node 报告保留失败退出码，分离父级、跳过和相同错误，并在全量对照中提示漏选", async t => {
  // 夹具会故意失败，避免其摘要混入真实的本轮测试报告。
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const root = await temporary(t);
  await mkdir(join(root, "test"));
  const file = "test/sample.test.mts";
  await writeFile(join(root, file), `import test from "node:test";
    import assert from "node:assert/strict";
    test("parent", async t => {
      await t.test("first", () => { assert.fail("only in terminal"); });
      await t.test("second", () => { assert.fail("only in terminal"); });
    });
    test.skip("skipped", () => {});
    test("ok", () => {});`);
  const plan = { head: "head", base: "base", mode: "worktree", paths: [], ...selectImpact([], [file], graph([])) };
  const report = await prepareReport(root, "build", plan, true);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  await assert.rejects(exec(process.execPath, ["--test", ...report.args, file], { cwd: root, env }), { code: 1 });
  await report.finish(1);
  const content = await readFile(join(root, "dist/test-impact/ci.json"), "utf8");
  const { summary, code } = JSON.parse(content);
  assert.equal(code, 1);
  assert.deepEqual(summary.counts, { passed: 1, failed: 2, parent: 1, cancelled: 0, skipped: 1, todo: 0 });
  assert.deepEqual(summary.missed, [file]);
  assert.equal(summary.failureGroups.length, 1);
  assert.ok(summary.failureGroups[0][0].endsWith("parent › first"));
  assert.ok(!content.includes("only in terminal"));
  const selected = selectImpact(["src/a"], [file, "test/other.test.mts"], graph([edge(file, "src/a"), edge("test/other.test.mts", "src/a")]));
  const next = await prepareReport(root, "build", { ...plan, paths: ["src/a"], ...selected }, true);
  await assert.rejects(exec(process.execPath, ["--test", ...next.args, file], { cwd: root, env }), { code: 1 });
  await next.finish(1);
  const latest = JSON.parse(await readFile(join(root, "dist/test-impact/ci.json"), "utf8")).summary;
  assert.deepEqual(latest.missed, []);
  assert.deepEqual(latest.unverified, ["test/other.test.mts"]);
  assert.equal(latest.unchangedAssertions.length, 2);
  assert.equal(latest.changes[0].signal, "上次同样失败");
});

test("只比较同文件同名的实际执行结果，识别恢复和同构建波动，同名冲突留给人工复核", () => {
  const ok = { file: "a", title: "one", status: "passed", ms: 20 } as const;
  const failed = { ...ok, status: "failed", ms: 30, signature: "error" } as const;
  assert.equal(summarize([failed], ["a"], [ok]).changes[0]?.signal, "上次通过");
  assert.equal(summarize([ok], ["a"], [failed]).changes[0]?.signal, "本次恢复");
  assert.equal(summarize([failed], ["a"], [ok], true).changes[0]?.signal, "同一构建结果波动");
  assert.equal(summarize([failed], ["a"], [failed]).changes[0]?.signal, "上次同样失败");
  const duplicate = summarize([failed, ok], ["a"], [ok]);
  assert.equal(duplicate.changes[0]?.signal, "无可比结果");
  assert.deepEqual(duplicate.missed, []);
  assert.equal(duplicate.repeated.length, 1);
});
