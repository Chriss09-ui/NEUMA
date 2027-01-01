import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { analyzeImpact, impactOptions, printImpact } from "./test-impact.mjs";
import { prepareReport } from "./test-impact-report.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

// 按文件分层，混用替身与真实模型传输或进程执行的文件归入集成层。
// test/ 顶层只保留 server 组装测试和 native-check.yml 固定引用的四个入口；其余测试按领域子目录存放，条目使用相对 test 根的路径。
export const TEST_LAYERS = Object.freeze({
  unit: Object.freeze([
    "applications/activation-assistant.test.mjs",
    "journey/cassette-match.test.mjs",
    "runtime/repair-scheduler.test.mjs",
    "runtime/session-replay.test.mjs",
    "runtime/execution-lifecycle.test.mjs", "runtime/execution-history.test.mjs", "runtime/model-adapter.test.mjs",
    "installation/source-launcher.test.mjs", "installation/vm-host-setup.test.mjs", "build/typescript-boundaries.test.mjs", "build/m4-architecture-boundaries.test.mjs", "build/m4-development-boundaries.test.mjs",
    "runtime/model-context.test.mjs", "architecture/architecture-model-context.test.mjs",
    "applications/application-ui.test.mjs", "applications/application-context-ui.test.mjs", "applications/application-assistant-ui.test.mjs", "applications/application-context.test.mjs", "runtime/web-capabilities.test.mjs", "agents/agent-connections.test.mjs",
    "agents/agent-api.test.mjs", "agents/agent-attachments.test.mjs", "agents/agent-avatar.test.mjs", "agents/agent-conversations.test.mjs",
    "agents/agent-details.test.mjs", "agents/agent-library.test.mjs", "agents/agent-runtime.test.mjs", "runtime/agent-scheduler.test.mjs",
    "agents/agents-ui.test.mjs", "architecture/architecture-contract.test.mjs", "architecture/architecture-platform.test.mjs", "architecture/platform-contract.test.mjs", "architecture/architecture-research.test.mjs", "build/browser-selection.test.mjs",
    "architecture/architecture-review-progress.test.mjs", "architecture/architecture-reference-selectors.test.mjs", "architecture/architecture-native-finding-closure.test.mjs",
    "ui/chat-ui.test.mjs", "ui/rich-text.test.mjs", "collaboration/collaboration-api.test.mjs", "collaboration/collaboration-ui.test.mjs", "requirements/core.test.mjs",
    "development/development-api.test.mjs", "development/development-case-schema.test.mjs", "development/development-context.test.mjs", "development/development-contract.test.mjs", "development/development-diagnostics.test.mjs", "development/development-fixtures.test.mjs", "development/development-store.test.mjs",
    "development/development-ui.test.mjs", "development/development-workspace.test.mjs", "development/development-judgment-materials.test.mjs",
    "development/development-review-choice.test.mjs", "requirements/input-framing.test.mjs", "collaboration/group-question.test.mjs", "collaboration/group-context.test.mjs",
    "collaboration/groups.test.mjs", "collaboration/group-avatar.test.mjs", "collaboration/group-messages.test.mjs", "collaboration/group-conversations.test.mjs", "collaboration/group-conversation-removal.test.mjs", "collaboration/group-mentions.test.mjs", "collaboration/group-mention-composer.test.mjs", "collaboration/group-routing.test.mjs", "collaboration/group-reply-protocol.test.mjs", "collaboration/group-replies.test.mjs", "installation/installation-migration.test.mjs", "isolation-native.test.mjs", "requirements/jev-connection.test.mjs",
    "collaboration/main-agent.test.mjs", "collaboration/main-context-focus.test.mjs", "collaboration/main-materials.test.mjs", "collaboration/main-requirements.test.mjs", "requirements/requirement-calculation-diagnostics.test.mjs", "requirements/requirement-calculations.test.mjs", "requirements/requirement-capacity-guidance.test.mjs", "requirements/requirement-platform-binding.test.mjs", "requirements/requirement-routing.test.mjs", "requirements/requirement-system-notes.test.mjs", "requirements/requirement-system-resume.test.mjs", "requirements/requirement-verification.test.mjs",
    "requirements/requirement-facts.test.mjs", "runtime/model-connection-api.test.mjs", "ui/panel-resize.test.mjs", "build/preview-release.test.mjs", "projects/project-diagnostics.test.mjs",
    "projects/project-folder-picker.test.mjs", "projects/project-inspection.test.mjs", "projects/project-removal.test.mjs", "project-runtime.test.mjs",
    "projects/project-script-plan.test.mjs", "projects/project-view.test.mjs", "projects/projects-ui.test.mjs", "runtime/providers.test.mjs",
    "build/release.test.mjs", "requirements/requirements-ui.test.mjs", "ui/runtime-view.test.mjs", "server.test.mjs",
    "runtime/session-shutdown.test.mjs", "runtime/settings-ui.test.mjs", "runtime/settings.test.mjs", "ui/shell.test.mjs",
    "ui/select-menu.test.mjs", "installation/skills-api.test.mjs", "installation/skills-splitter.test.mjs", "installation/skills-ui.test.mjs", "installation/skills.test.mjs", "ui/state.test.mjs", "requirements/task-spec-schema.test.mjs", "build/test-layers.test.mjs", "development/value-schema-rules.test.mjs",
    "build/hygiene-leftovers.test.mjs", "build/hygiene-tests.test.mjs", "build/hygiene-docs.test.mjs", "agents/agent-close-failures.test.mjs", "services/agent-cloud-ui.test.mjs", "services/managed-close-failure.test.mjs", "applications/application-close-failure.test.mjs",
  ]),
  // R5 起显式登记全部集成测试（原 integration 兜底发现改为登记基线，运行器兜底仍保留防漏测）；
  // 新增集成测试必须在此登记，hygiene 的测试登记检查会拒绝新遗漏。
  integration: Object.freeze([
    "journey/contract.test.mjs", "journey/cassette.test.mjs",
    "architecture/architecture-review-judgment.test.mjs", "architecture/architecture-review-choice.test.mjs",
    "services/workflow-crash-recovery.test.mjs", "services/vm-hosting.test.mjs", "services/schedules.test.mjs",
    "agents/agent-operations.test.mjs",
    "runtime/execution-runtime.test.mjs", "runtime/conversation-queue.test.mjs",
    "development/development-crash-recovery.test.mjs",
    "agents/agent-active-runtime.test.mjs", "agents/agent-attachments-api.test.mjs", "agents/agent-build-view.test.mjs", "agents/agent-capabilities.test.mjs",
    "agents/agent-material-runtime.test.mjs", "agents/agent-prototype.test.mjs", "agents/agent-storage.test.mjs", "agents/agent-web-runtime.test.mjs",
    "agents/materials.test.mjs", "agents/workspace-utf8-nul.test.mjs", "applications/application-artifact-download.test.mjs",
    "applications/application-contract-errors.test.mjs", "applications/application-delivery-integration.test.mjs", "applications/application-errors.test.mjs",
    "applications/application-manifest-diagnostics.test.mjs", "applications/application-resources.test.mjs", "applications/application-service.test.mjs",
    "applications/page-bundle.test.mjs",
    "applications/application-store.test.mjs", "applications/activation-browser-integration.test.mjs", "applications/dashboard-application-integration.test.mjs", "applications/task-artifacts.test.mjs",
    "architecture/architecture-confirmed-context.test.mjs", "architecture/architecture-consultation.test.mjs", "architecture/architecture-decision-evidence.test.mjs",
    "architecture/architecture-deferred-verification.test.mjs", "architecture/architecture-delegation-wire.test.mjs",
    "architecture/architecture-design-integration.test.mjs", "architecture/architecture-design-pipeline.test.mjs", "architecture/architecture-design-stages.test.mjs",
    "architecture/architecture-development-reference-carry.test.mjs", "architecture/architecture-development-revision.test.mjs",
    "architecture/architecture-evidence-pagination-capacity.test.mjs", "architecture/architecture-evidence-reader.test.mjs",
    "architecture/architecture-feedback-capacity.test.mjs", "architecture/architecture-feedback-closure-reuse.test.mjs",
    "architecture/architecture-feedback-ledger.test.mjs", "architecture/architecture-feedback-offline-regression.test.mjs",
    "architecture/architecture-feedback-review-routing.test.mjs", "architecture/architecture-fidelity-context.test.mjs",
    "architecture/architecture-fidelity-progress.test.mjs", "architecture/architecture-fidelity-rejected-reference.test.mjs",
    "architecture/architecture-fidelity-revision.test.mjs", "architecture/architecture-guard-continuation.test.mjs",
    "architecture/architecture-handoff-capacity.test.mjs", "architecture/architecture-handoff-verification.test.mjs",
    "architecture/architecture-historical-planning-reference.test.mjs", "architecture/architecture-integration.test.mjs",
    "architecture/architecture-main-review-checkpoint-contract.test.mjs", "architecture/architecture-main-review-checkpoint.test.mjs",
    "architecture/architecture-module-output-limit.test.mjs", "architecture/architecture-module-recovery.test.mjs",
    "architecture/architecture-part-error-diagnostics.test.mjs", "architecture/architecture-platform-claims.test.mjs",
    "architecture/architecture-prior-findings.test.mjs", "architecture/architecture-recorded-failures.test.mjs", "architecture/architecture-repair-evidence.test.mjs",
    "architecture/architecture-review-batch-contract.test.mjs", "architecture/architecture-review-batches.test.mjs",
    "architecture/architecture-review-evidence.test.mjs", "architecture/architecture-review-parts-native-closure.test.mjs",
    "architecture/architecture-review-parts.test.mjs", "architecture/architecture-review-prompt.test.mjs", "architecture/architecture-review-recovery.test.mjs",
    "architecture/architecture-review-revision.test.mjs", "architecture/architecture-revision-recovery.test.mjs",
    "architecture/architecture-secondary-structured-submission.test.mjs", "architecture/architecture-submission-continuation.test.mjs",
    "architecture/architecture-submission-repair.test.mjs", "architecture/architecture-thought.test.mjs", "architecture/architecture-tool-diagnostics.test.mjs",
    "architecture/architecture-unsubmitted-draft.test.mjs", "architecture/architecture.test.mjs", "architecture/requirement-fidelity-execution-facts.test.mjs",
    "architecture/requirement-fidelity-recovery.test.mjs", "architecture/requirement-fidelity-reference-contract.test.mjs",
    "architecture/requirement-fidelity-selectors.test.mjs", "architecture/requirement-fidelity.test.mjs", "build/build-pipeline.test.mjs",
    "build/hygiene-graph.test.mjs", "build/test-impact.test.mjs", "build/prepare-package.test.mjs", "collaboration/agent-collaboration-runtime.test.mjs",
    "collaboration/controller-storage-boundaries.test.mjs", "collaboration/groups-integration.test.mjs",
    "collaboration/main-context-integration.test.mjs", "collaboration/prompt-identity.test.mjs", "development-executor.test.mjs",
    "development/acceptance-delivery-integration.test.mjs", "development/acceptance-execution-facts.test.mjs", "development/acceptance-verification.test.mjs",
    "development/activation-business-verification.test.mjs", "development/conversation-verification.test.mjs", "development/development-activation-checks.test.mjs",
    "development/development.test.mjs", "development/development-artifacts.test.mjs", "development/development-case-facts.test.mjs", "development/development-delivery.test.mjs",
    "development/development-file-tools.test.mjs", "development/development-fixture-integration.test.mjs", "development/development-fixture-text-integration.test.mjs",
    "development/development-index-contract.test.mjs", "development/development-input-admission.test.mjs", "development/development-integration.test.mjs",
    "development/development-plan-diagnostics.test.mjs", "development/development-planning-blocker.test.mjs", "development/development-planning-draft-recovery.test.mjs",
    "development/development-planning-recovery.test.mjs", "development/development-planning-tool-failures.test.mjs", "development/development-session-recovery.test.mjs", "development/development-recovery-routing.test.mjs", "development/development-work-dispatch.test.mjs",
    "development/development-submission-continuation.test.mjs", "development/development-task-order.test.mjs", "development/development-test-material-audit.test.mjs",
    "development/development-tool-inputs.test.mjs", "development/managed-development-integration.test.mjs", "development/managed-workflow-verification.test.mjs",
    "development/node-action.test.mjs", "development/page-probe.test.mjs", "development/raw-json-input-integration.test.mjs", "installation/installation.test.mjs",
    "installation/skills-boundaries.test.mjs", "project-platform.test.mjs", "projects/project-script-runtime.test.mjs", "projects/projects.test.mjs",
    "requirements/input-framing-integration.test.mjs", "requirements/requirement-calculation-integration.test.mjs",
    "requirements/requirement-consultation-history.test.mjs", "requirements/requirement-consultation.test.mjs", "requirements/requirement-limits.test.mjs",
    "requirements/requirement-sessions.test.mjs", "requirements/unicode-text-contract.test.mjs", "runtime/materials-runner.test.mjs",
    "runtime/model-connection.test.mjs", "runtime/model-context-native.test.mjs", "runtime/model-idle-timeout.test.mjs", "runtime/model-profile.test.mjs", "runtime/model-stream-bounds.test.mjs",
    "runtime/agent-loop.test.mjs", "runtime/session-state.test.mjs", "runtime/submission-contract.test.mjs", "runtime/tool-input-diagnostics.test.mjs",
    "services/agent-services-ui.test.mjs", "services/connections-protocols.test.mjs", "services/managed-application.test.mjs", "services/managed-services.test.mjs",
    "services/python-gateway-integration.test.mjs", "services/service-data-migrations.test.mjs", "services/service-dependencies.test.mjs",
    "services/service-gateway.test.mjs", "services/service-workflows.test.mjs", "ui/rich-text-assets.test.mjs", "ui/sidebar-motion.test.mjs"
  ]),
  // The build-view file also checks state without a browser and intentionally runs in integration.
  browser: Object.freeze(["journey/desktop.test.mjs", "journey/cassette-browser.test.mjs", "applications/activation-browser.test.mjs", "agents/agent-artifact-document.test.mjs", "agents/agent-build-view.test.mjs", "agents/agent-layout.test.mjs",
    "collaboration/group-layout.test.mjs", "ui/browser-page.test.mjs", "ui/sidebar-layout.test.mjs", "ui/streaming-cursor.test.mjs", "services/workflow-form-browser.test.mjs"]),
});

export function selectTestFiles(layer: string, availableFiles: Iterable<string>) {
  if (!Object.hasOwn(TEST_LAYERS, layer)) throw new Error("测试层必须是 unit、integration 或 browser");
  const available = [...new Set(availableFiles)].filter((name) => name.endsWith(".test.mjs")).sort();
  const known = new Set(Object.values(TEST_LAYERS).flat());
  const unclassified = available.filter((name) => !known.has(name));
  const selected = new Set(TEST_LAYERS[layer as keyof typeof TEST_LAYERS]);
  if (layer === "integration") for (const name of unclassified) selected.add(name);
  return { files: available.filter((name) => selected.has(name)), unclassified,
    missing: [...known].filter((name) => !available.includes(name)).sort() };
}

// 递归发现全部测试入口，以相对 test 根的完整路径标识；发现、分类、--list 与实际启动共用该集合。
// root 默认为运行器自身根；源码检查（hygiene）以显式传入的源码根调用，不依赖进程工作目录。
export async function discoverTestFiles(root: string = ROOT): Promise<string[]> {
  const directory = resolve(root, "test");
  const files: string[] = [];
  const walk = async (relative: string) => {
    for (const entry of await readdir(resolve(directory, relative), { withFileTypes: true })) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile() && (entry.name.endsWith(".test.mjs") || entry.name.endsWith(".test.mts")))
        files.push(child.replace(/\.test\.mts$/, ".test.mjs"));
    }
  };
  await walk("");
  return [...new Set(files)].sort();
}

export function testEnvironment(layer: string, source: NodeJS.ProcessEnv) {
  if (!Object.hasOwn(TEST_LAYERS, layer)) throw new Error("测试层必须是 unit、integration 或 browser");
  const env = { ...source };
  if (layer === "browser") env.NEUMA_REQUIRE_BROWSER_TESTS = "1";
  else { delete env.NEUMA_REQUIRE_BROWSER_TESTS; delete env.NEUMA_TEST_BROWSER; }
  return env;
}

export async function previewImpact(root: string, args: string[]) {
  const options = impactOptions(args);
  printImpact(await analyzeImpact(root, await discoverTestFiles(root), options), options.json);
}

async function main() {
  const [layer = "all", ...options] = process.argv.slice(2);
  const impact = layer === "impact" ? impactOptions(options) : undefined;
  if (!impact && (options.some((option) => option !== "--list") || options.length > 1))
    throw new Error("用法：node dist/ts-build/package/scripts/run-tests.mjs <all|unit|integration|browser|impact> [--list]");
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const list = impact?.list ?? options.includes("--list");
  if ((!list || impact) && !manifest.neumaBuild) {
    const { buildProject, execute } = await import("./build.mjs");
    const built = await buildProject();
    await execute(process.execPath, [resolve(built, "scripts/run-tests.mjs"), layer, ...options], { cwd: built });
    return;
  }
  let sourceRoot = ROOT, sourceHash = "";
  if (!list || impact) {
    const { assertFreshBuild } = await import("./build.mjs");
    ({ sourceRoot, sourceHash } = await assertFreshBuild(ROOT));
  }
  const available = await discoverTestFiles();
  const plan = impact && await analyzeImpact(sourceRoot, available, impact);
  if (plan) {
    printImpact(plan, impact.json);
    if (list) return;
    if (!plan.selected.length) {
      if (plan.warnings.length) throw new Error("有未覆盖的变更，未运行测试，请核对选测范围");
      console.log("没有待运行的代码变更。");
      return;
    }
    if (plan.selected.length === plan.total) throw new Error("选测覆盖全部文件，请显式选择全量测试或缩小改动范围");
  }
  const { files, unclassified, missing } = plan
    ? { files: plan.selected.map(item => item.file.slice(5).replace(/\.mts$/, ".mjs")), unclassified: [], missing: [] }
    : layer === "all"
    ? { files: available.filter((name) => name.endsWith(".test.mjs")).sort(), unclassified: [], missing: [] }
    : selectTestFiles(layer, available);
  if (unclassified.length) process.stderr.write(`未分类测试默认加入 integration，请更新 scripts/run-tests.mts 的 TEST_LAYERS：${unclassified.join("、")}\n`);
  if (missing.length) process.stderr.write(`测试分类中的文件已不存在，请清理清单：${missing.join("、")}\n`);
  if (!files.length) throw new Error(`测试层 ${layer} 没有可运行的测试文件`);
  process.stdout.write(`测试层 ${layer}：${files.length} 个文件${options.includes("--list") ? "（仅列出）" : ""}\n`);
  if (options.includes("--list")) { for (const file of files) process.stdout.write(`test/${file}\n`); return; }
  let report: Awaited<ReturnType<typeof prepareReport>> | undefined;
  if (plan) report = await prepareReport(sourceRoot, sourceHash, plan, false);
  else if (layer === "all" && process.env.NEUMA_TEST_IMPACT_BASE) {
    // 对照只观察全量的执行结果。缺少 Git 历史时也不能缩减或阻断全量。
    try {
      const comparison = await analyzeImpact(sourceRoot, available, impactOptions(["--base", process.env.NEUMA_TEST_IMPACT_BASE]));
      report = await prepareReport(sourceRoot, sourceHash, comparison, true);
    } catch (error) { console.warn("选测对照不可用，继续全量测试", error); }
  }
  const started = performance.now();
  const code = await new Promise<number>((done, reject) => {
    const child = spawn(process.execPath, ["--expose-gc", "--test", "--test-concurrency=1", ...(report?.args ?? []), ...files.map((file) => `test/${file}`)], {
      cwd: ROOT, env: layer === "all" || impact ? process.env : testEnvironment(layer, process.env), stdio: "inherit", windowsHide: true,
    });
    child.once("error", reject);
    child.once("close", (exitCode, signal) => done(exitCode ?? (signal === "SIGINT" ? 130 : 1)));
  });
  process.stdout.write(`测试层 ${layer} 耗时 ${((performance.now() - started) / 1000).toFixed(2)} 秒\n`);
  process.exitCode = code;
  if (report) {
    try { await report.finish(code); }
    catch (error) {
      if (plan && !code) throw error;
      console.warn("选测报告不可用，保留原测试结果", error);
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  main().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
