import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildDependencyGraph, type DependencyGraph } from "./hygiene-graph.mjs";

const exec = promisify(execFile);
export interface ImpactOptions { list: boolean; json: boolean; base?: string; commit?: string }
export function impactOptions(args: string[]) {
  const options: ImpactOptions = { list: false, json: false };
  for (let i = 0; i < args.length; i++) {
    const option = args[i];
    if (option === "--list") options.list = true;
    else if (option === "--json") options.list = options.json = true;
    else if ((option === "--base" || option === "--commit") && !options.base && !options.commit) {
      const ref = args[++i];
      if (!ref || ref.startsWith("-") || /[\s\0]/u.test(ref)) throw new Error("请指定有效的 Git 版本");
      if (option === "--base") options.base = ref;
      else options.commit = ref;
    } else throw new Error("用法：npm run test:impact -- [--base <版本> | --commit <提交>] [--list | --json]");
  }
  return options;
}

export async function changedFiles(root: string, options: ImpactOptions) {
  async function git(...args: string[]) {
    const result = await exec("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    return result.stdout;
  }
  const revision = async (ref: string) => (await git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}")).trim();
  const head = await revision("HEAD");
  const base = await revision(options.commit ?? options.base ?? "HEAD");
  const diff = ["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z"];
  let names: string[];
  if (options.commit) {
    const [, parent] = (await git("rev-list", "--parents", "-1", base)).trim().split(" ");
    if (!parent && (await git("rev-parse", "--is-shallow-repository")).trim() === "true")
      throw new Error("浅克隆缺少目标提交的父版本，请补齐历史");
    names = [parent ? await git(...diff, parent, base, "--") : await git("ls-tree", "-r", "-z", "--name-only", base)];
  } else {
    names = await Promise.all([git(...diff, base, "--"), git(...diff, "--cached", base, "--"),
      git("ls-files", "--others", "--exclude-standard", "-z", "--")]);
  }
  const paths = [...new Set(names.flatMap(value => value.split("\0")).filter(file => file &&
    !/(^|\/)\.env(?:\.|$)/.test(file)))].sort();
  return { head, base, mode: options.commit ? "commit" : "worktree", paths };
}

// 静态导入不能覆盖宿主注入、历史快照、跨进程页面及资源文件。规则只补充这些业务边界。
const rules: [RegExp, string, string[]][] = [
  [/^src\/(?:agents\/(?:agent-prototype|flowchart-tool)|runtime\/web-capabilities|architecture\/(?:platform|architecture)-contract)\.mts$/, "私聊工具与历史定义",
    ["agents/agent-material-runtime", "agents/agent-web-runtime", "architecture/architecture-integration", "architecture/platform-contract"]],
  [/^src\/(?:architecture\/(?:platform-contract|architecture-input-context)|requirements\/(?:consultation|task-spec)|runtime\/(?:web-capabilities|platform-boundaries))\.mts$|^test\/fixtures\/published-light-delivery\./, "平台快照与旧评估",
    ["architecture/architecture-deferred-verification", "architecture/platform-contract", "collaboration/main-requirements", "requirements/core"]],
  [/^src\/(?:runtime\/(?:execution-[^/]+|work-round-memory|history-compaction)|development\/development-(?:progress|sessions))\.mts$/, "恢复、记账与工具授权",
    ["runtime/session-state", "runtime/execution-history", "runtime/execution-runtime", "development/development-session-recovery"]],
  [/^public\/(?:index\.html|style\.css|confirm-dialog\.ts|page-elements\.ts)$/, "共享页面与确认操作",
    ["ui/browser-page", "ui/sidebar-layout", "ui/shell", "agents/agents-ui", "collaboration/collaboration-ui",
      "projects/projects-ui", "requirements/requirements-ui", "installation/skills-ui", "server"]],
  [/^public\/(?:groups|group-(?:decisions|context(?:-items)?|materials|capabilities|view))\.ts$/, "群组工作台动态加载",
    ["collaboration/collaboration-ui"]],
  [/^public\/(?:app|agents|main-agent|groups|projects|skills|flowchart[^/]*)\.ts$|^public\/assets\//, "桌面工作台",
    ["ui/browser-page", "ui/shell"]],
  [/^src\/(?:verification\/(?:activation-|browser-|page-preview)|development\/(?:page-|development-(?:prompts|dispatch))|applications\/browser-check-contract)|^public\/(?:activation-browser-host|application-frame-bridge)/, "页面试用与激活验收",
    ["applications/activation-browser", "applications/activation-assistant", "development/page-probe", "development/development-ui", "journey/desktop"]],
  [/^test\/journey\/samples\//, "桌面旅程录制样本", ["journey/cassette-browser", "journey/cassette", "journey/cassette-match"]],
  [/^scripts\/(?:test-impact|run-tests|hygiene-graph)|^\.github\/workflows\/typescript-check\.yml$/, "测试选择与登记",
    ["build/test-impact", "build/test-layers", "build/hygiene-graph", "build/hygiene-tests"]],
  [/^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|tsconfig.*\.json|scripts\/build(?:-core)?\.[cm]?[tj]s)$/, "构建与测试入口",
    ["build/test-impact", "build/build-pipeline", "build/test-layers", "build/typescript-boundaries", "build/prepare-package"]],
];

interface Candidate { file: string; chain: string[]; rules: { title: string; path: string }[] }
export interface Selection {
  total: number;
  selected: Candidate[];
  indirect: Candidate[];
  warnings: string[];
}

export function selectImpact(paths: string[], tests: string[], graph: Pick<DependencyGraph, "edges" | "unresolved" | "nonLiteralImports">): Selection {
  const available = new Set(tests);
  const selected = new Map<string, Candidate>();
  const warnings = new Set<string>();
  const back = new Map<string, Set<string>>();
  const typeUsers = new Map<string, Set<string>>();
  const changed = new Set(paths);
  for (const edge of graph.edges) {
    const index = edge.category === "type" ? typeUsers : back;
    if (!index.has(edge.target)) index.set(edge.target, new Set());
    index.get(edge.target)!.add(edge.source);
  }
  const indirect = new Map<string, Candidate>();
  const wide = new Set<string>();
  for (const path of changed) {
    if (/^(?:docs\/.*|[^/]+)\.md$/i.test(path)) continue;
    let matched = false;
    for (const [pattern, title, files] of rules) if (pattern.test(path)) {
      for (const name of files) {
        const file = `test/${name}.test.mts`;
        if (!available.has(file)) { warnings.add(`规则「${title}」缺少 ${file}`); continue; }
        matched = true;
        const entry: Candidate = selected.get(file) ?? { file, chain: [], rules: [] };
        entry.rules.push({ title, path });
        selected.set(file, entry);
      }
    }
    // 每个改动独立反查，避免公共模块的巨大依赖环淹没局部改动的最短路径。
    const parent = new Map<string, string | null>([[path, null]]);
    const found: string[][] = [];
    for (const file of parent.keys()) {
      if (available.has(file)) {
        const chain = [file];
        let previous = parent.get(file);
        while (previous) { chain.push(previous); previous = parent.get(previous); }
        found.push(chain.reverse());
      }
      for (const importer of back.get(file) ?? []) if (!parent.has(importer)) parent.set(importer, file);
      if (file === path) for (const importer of typeUsers.get(file) ?? []) if (!parent.has(importer)) parent.set(importer, file);
    }
    const broad = found.length > available.size / 2;
    if (broad) wide.add(path);
    for (const chain of found) {
      const file = chain.at(-1)!;
      const focus = !broad || chain.length <= 2 || chain.length === found[0]!.length || chain.slice(1).every(f => f.startsWith("test/"));
      const bucket = focus || selected.has(file) ? selected : indirect;
      const entry = bucket.get(file) ?? { file, chain, rules: [] };
      if (!entry.chain.length || entry.chain.length > chain.length) entry.chain = chain;
      bucket.set(file, entry);
    }
    if (graph.nonLiteralImports.has(path)) warnings.add(`动态导入需复核 ${path}`);
    if (!matched && !found.length) warnings.add(`未能定位相关测试 ${path}`);
    if (/^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|tsconfig.*\.json|scripts\/build(?:-core)?\.[cm]?[tj]s)$/.test(path))
      warnings.add(`构建或依赖变化 ${path}`);
  }
  for (const file of selected.keys()) indirect.delete(file);
  if (wide.size) warnings.add(`单个改动关联过半测试 ${[...wide].join("、")}`);
  if (graph.unresolved.length) warnings.add(`存在 ${graph.unresolved.length} 条无法解析的依赖，首处 ${graph.unresolved[0]!.source}`);
  const rank = (item: Candidate) => item.chain.length === 1 ? 0 : item.rules.length ? 1 : item.chain.length;
  const sorted = (entries: Map<string, Candidate>) => [...entries.values()].sort((a, b) => rank(a) - rank(b) || a.file.localeCompare(b.file));
  return { total: available.size, selected: sorted(selected), indirect: sorted(indirect), warnings: [...warnings] };
}

export async function analyzeImpact(root: string, files: string[], options: ImpactOptions) {
  const changes = await changedFiles(root, options);
  const graph = await buildDependencyGraph(root, { includeTests: true });
  const tests = files.map(file => "test/" + file.replace(/\.mjs$/, ".mts"));
  return { ...changes, ...selectImpact(changes.paths, tests, graph) };
}

export type ImpactPlan = Awaited<ReturnType<typeof analyzeImpact>>;
export function printImpact(plan: ImpactPlan, json = false) {
  if (json) { console.log(JSON.stringify(plan, null, 2)); return; }
  console.log(`${plan.mode === "commit" ? "指定提交的改动" : "工作区对比"} ${plan.base.slice(0, 10)} · 当前源码依赖 · ${plan.paths.length} 个改动文件`);
  console.log(`选中 ${plan.selected.length}/${plan.total} 个测试文件，另有 ${plan.indirect.length} 个间接关联未选中`);
  for (const { file, chain, rules } of plan.selected) {
    const why = [...new Set(rules.map(rule => rule.title))];
    if (chain.length) why.push(chain.length === 1 ? "测试本身已修改" : chain.join(" → "));
    else if (rules[0]) why.push(rules[0].path);
    console.log(`  ${file}  ${why.join(" · ")}`);
  }
  for (const warning of plan.warnings) console.warn(`建议全量复核 · ${warning}`);
  if (plan.indirect.length) console.log("通过 --json 查看全部间接路径，CI 仍执行全量。");
}
