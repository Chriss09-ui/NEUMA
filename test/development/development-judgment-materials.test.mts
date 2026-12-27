import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import type { DevelopmentPlan, DevelopmentReview } from "../../src/contracts/development.mjs";
import { hashValue } from "../../src/development/development-contract.mjs";
import { pageReviewGuide } from "../../src/development/development-prompts.mjs";
import { developmentCaseFacts } from "../../src/development/development-case-facts.mjs";
import { developmentJudgmentStateV4, developmentJudgmentStateV5, developmentJudgmentStateV6, type JudgmentPayload, type JudgmentScope } from "../../src/development/development-judgment-materials.mjs";
import { judgeDevelopmentReview, type DevelopmentJudgmentCheckpoint } from "../../src/development/development-review-judgment.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import { jevMaterialOverflow } from "../../src/runtime/jev-material.mjs";
import { developmentArchitecture, developmentIssue, developmentJevResponse, developmentPlan, developmentReview } from "../helpers/development.mjs";
import { callFixture } from "../helpers/m7-test-boundaries.mjs";

type Issue = DevelopmentReview["issues"][number];
test("JEV v7 对冻结页面的规划、任务及整合复核继续使用原文", () => {
  const hash = (mode: string) => createHash("sha256").update(pageReviewGuide(mode)).digest("hex");
  assert.equal(hash("plan"), "bffb5ee960f8250fab2412944c5a6a862bc45810242a98fe1f0410913b4712fe");
  for (const mode of ["task", "integration"]) assert.equal(hash(mode), "f7af6a46a2c910cd95141142131e5e15d85084a489139352e94799ed5a37d6ee");
});
function materialsFixture() {
  const architecture = developmentArchitecture(), base = developmentPlan(architecture);
  const plan: DevelopmentPlan = { ...base, schemaVersion: 2, runtime: "node-action", application: {
    protocolVersion: 2, runtime: "node-action", page: null, entrypoint: base.entrypoint, stateVersion: 1, evidenceIds: [],
    actions: ["parse_value", "measure_value", "archive_value"].map(id =>
      ({ id, title: id, inputSchema: { type: "string" }, outputSchema: { type: "string" }, connectionIds: [] })) } };
  const [first, second] = plan.tasks;
  first!.files = [plan.entrypoint, "common.mjs", "worker.mjs"]; second!.files.push(plan.entrypoint, "common.mjs");
  const [a, b] = architecture.design.acceptance;
  plan.cases = [
    { id: "one", taskId: "core", acceptanceId: a!.id, actionId: "parse_value", input: '"a"', assertions: [{ path: "", expectedJson: '"a"' }] },
    { id: "two", taskId: "guard", acceptanceId: b!.id, kind: "node-check", entrypoint: "guard.mjs", input: "{}", assertions: [] },
    { id: "ten", taskId: "core", acceptanceId: a!.id, actionId: "measure_value", input: '"z"', assertions: [] },
  ];
  first!.acceptanceIds = [a!.id]; second!.acceptanceIds = [b!.id];
  plan.activationCases = [{ id: "activate_one", acceptanceId: a!.id, actionId: "parse_value", input: '"live"', assertions: [] },
    { id: "activate_two", acceptanceId: b!.id, actionId: "archive_value", input: '"archive"', assertions: [] }];
  plan.activationChecks = [{ acceptanceId: a!.id, caseIds: ["activate_one"] }, { acceptanceId: b!.id, caseIds: ["activate_two"] }];
  const facts = [...plan.cases, ...plan.activationCases].map(row => ({ caseId: row.id, measurement: row.id }));
  const state = (issue: Partial<Issue>, scope?: JudgmentScope, extra?: Partial<JudgmentPayload>) =>
    callFixture(developmentJudgmentStateV4, undefined, [{ record: { architecture, tasks: [] } }, "review_0", "plan",
      { ...developmentIssue("plan"), description: "检查当前交付", remedy: "校对依据", ...issue },
      { plan, planHash: hashValue(plan), admissionFacts: facts, caseFacts: { cases: facts }, ...extra }, null, scope]);
  return { architecture, plan, state, facts };
}

const planPaths = (state: ReturnType<typeof developmentJudgmentStateV4>) => state.materials.filter(row => row.source === "plan").map(row => row.path);

test("任务和动作争议保留完整索引，共用文件和验收关系不会扩大已定位的任务或附带用例正文", () => {
  const { plan, state } = materialsFixture(), shared = [plan.entrypoint, "common.mjs"];
  for (const anchor of [{ taskIds: ["guard"], files: shared }, { files: [...shared, "guard.mjs"] }, { candidatePaths: ["/tasks/1"], files: shared }]) {
    const result = state({ description: "deliverable 与 measure_value 的接口", ...anchor });
    assert.deepEqual(planPaths(result).sort(), ["/application/actions/1", "/tasks/1"]);
    assert.deepEqual(result.programFacts.admissionFacts, []); assert.deepEqual(result.programFacts.caseFacts?.cases, []);
    assert.deepEqual(result.caseIndex.map(row => [row.section, row.index, row.id]), [
      ["cases", 0, "one"], ["cases", 1, "two"], ["cases", 2, "ten"], ["activationCases", 0, "activate_one"], ["activationCases", 1, "activate_two"]]);
    assert.deepEqual(result.caseIndex[1], { section: "cases", index: 1, id: "two", taskId: "guard", acceptanceId: plan.cases[1]!.acceptanceId,
      kind: "node-check", actionId: null, entrypoint: "guard.mjs" });
    assert.deepEqual(result.actionIndex, ["parse_value", "measure_value", "archive_value"].map((id, index) => ({ id, index, entrypoint: plan.entrypoint })));
  }
  const broad = state({ description: "deliverable", files: shared, candidatePaths: ["/application/actions", "/cases"] });
  assert.deepEqual(planPaths(broad).sort(), ["/tasks/0", "/tasks/1"]);
  assert.deepEqual(broad.broadReferences, [{ path: "plan/application/actions", count: 3 }, { path: "plan/cases", count: 3 }]);
});

test("用例原文和程序事实跟随精确路径、点名、激活映射与实测失败，动作子字段保留原值", () => {
  const { plan, state, facts } = materialsFixture();
  const result = state({ candidatePaths: ["/cases/0/assertions/0/expectedJson", "/activationChecks/0/caseIds", "/application/actions/2/outputSchema"],
    description: "请检查 two 的实测" }, { kind: "cases", ids: ["activate_two"] },
    { report: { id: "report", status: "failed", codeHash: null, results: [{ caseId: "ten", status: "failed" }, { caseId: "activate_two", status: "passed" }] } });
  const paths = planPaths(result);
  const leaf = result.materials.find(row => row.path === "/cases/0/assertions/0/expectedJson");
  assert.equal(leaf?.value, plan.cases[0]!.assertions[0]!.expectedJson);
  assert.ok(paths.includes("/cases/0/input") && paths.includes("/cases/1") && paths.includes("/cases/2") && paths.includes("/activationCases/0"));
  assert.ok(!paths.includes("/activationCases/1"));
  assert.ok(paths.includes("/application/actions/0") && paths.includes("/application/actions/1"));
  assert.deepEqual(result.materials.find(row => row.path === "/application/actions/2/outputSchema")?.value, plan.application?.actions[2]?.outputSchema);
  assert.ok(paths.includes("/application/actions/2/inputSchema"));
  assert.deepEqual(result.programFacts.caseFacts?.cases, facts.slice(0, 4));
  assert.deepEqual(result.programFacts.admissionFacts, facts.slice(0, 4));
  assert.deepEqual(result.report?.results, [{ caseId: "ten", status: "failed" }]);
});

test("无明确用例的用例组只补本组相交任务或验收，直接点名优先于分工", () => {
  const { state, plan } = materialsFixture();
  const scope = { kind: "cases", ids: ["two", "ten", "activate_one", "activate_two"] };
  const selected = (issue: Partial<Issue>) => state(issue, scope).programFacts.caseFacts!.cases.map(row => row.caseId);
  assert.deepEqual(selected({}), ["two", "ten", "activate_one", "activate_two"]);
  assert.deepEqual(selected({ files: ["worker.mjs", plan.entrypoint] }), ["ten", "activate_one"]);
  assert.deepEqual(selected({ description: plan.cases[1]!.acceptanceId }), ["two", "activate_two"]);
  assert.deepEqual(selected({ description: "one" }), ["one"]);
});

test("开发争议保留直接设计行、验收和验证义务，限制间接设计摘要与确认引文", () => {
  const { state, architecture, plan } = materialsFixture();
  const [requirement] = architecture.requirements;
  architecture.requirements.push({ id: "R_probe", text: "交付前检查快照" }, { id: "R_other", text: "独立义务" });
  const probe = "不应内联的大型探测记录".repeat(3000);
  const obligation = { id: "sys_001", owner: "system", stage: "development", status: "deferred", requirementId: "R_probe",
    requirementIds: [requirement!.id], question: "需要快照吗", impact: "交付完整性", checks: probe, verification: probe,
    stageDecision: { stage: "development", reason: "交付前验证", checks: probe } };
  Object.assign(architecture, { deferredVerifications: { issues: [obligation, { id: "sys_010", requirementId: "R_other", stage: "runtime" }] },
    confirmedRequirementContext: { taskSources: [{ requirementId: requirement!.id, quoteIds: ["q1"] }],
      sourceQuotes: [{ id: "q1", quote: "已确认".repeat(20000), messageId: "m1", role: "user" }] } });
  architecture.design.coverage.push({ requirementId: "R_probe", componentIds: [architecture.design.components[0]!.id], verification: probe });
  architecture.design.coverage.forEach(row => { row.verification = probe; });
  architecture.design.failureHandling.push({ scenario: "明确点名的设计场景", response: "直接依据" }, { scenario: "其他故障", response: probe });
  const named = state({ kind: "code", taskIds: ["guard"], description: "deferredVerifications.sys_001 和 " + architecture.design.decisions[0]!.id,
    candidatePaths: ["/failureHandling/" + (architecture.design.failureHandling.length - 2)] });
  const linked = state({ description: requirement!.id });
  for (const result of [named, linked]) {
    assert.deepEqual(result.deferredVerifications.map(row => objectFields(row).id), ["sys_001"]);
    assert.deepEqual(result.deferredVerifications[0]!.stageDecision, { stage: "development", reason: "交付前验证" });
    assert.ok(result.requirements.some(row => row.id === "R_probe"));
    assert.ok(!JSON.stringify(result).includes(probe));
  }
  assert.deepEqual(named.confirmedRequirementContext.sourceQuotes, []);
  assert.ok(named.materials.some(row => row.path === "/decisions/0" && row.source === "design"));
  assert.deepEqual(named.materials.find(row => row.path.startsWith("/failureHandling/"))?.value, architecture.design.failureHandling.at(-2));
  assert.ok(named.design.related.length && Buffer.byteLength(JSON.stringify(named.design.related)) < 1600);
  assert.deepEqual(linked.confirmedRequirementContext.sourceQuotes.map(row => [row.id, row.excerpted]), [["q1", true]]);
  assert.ok(Buffer.byteLength(JSON.stringify(linked.confirmedRequirementContext)) < 4300);
  const acceptance = state({ description: plan.cases[0]!.acceptanceId });
  assert.deepEqual(acceptance.materials.find(row => row.source === "design" && row.path === "/acceptance/0")?.value, architecture.design.acceptance[0]);
});

test("v10 有页面时保留原页面规程与冻结检查，未启用助手也可按原材料恢复", async t => {
  const { architecture, plan } = materialsFixture();
  const page = plan.application!.page = { entrypoint: "index.html", resources: [],
    browserChecks: [{ kind: "click" as const, selector: "#submit" }, { kind: "assert-visible" as const, selector: "#result" }] };
  const planHash = hashValue(plan), original = developmentReview(planHash, { verdict: "revise", issues: [developmentIssue("plan")] });
  const record = { id: "page", architecture, architectureRef: { version: 1, candidateHash: architecture.candidateHash }, tasks: [],
    reviewJudgments: {} as Record<string, DevelopmentJudgmentCheckpoint> };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { state, questions } = JSON.parse(String(init.body));
    assert.match(questions.strictness.instructions, /action 适配器只能提交 action.*关键业务数值/);
    assert.match(questions.strictness.instructions, /browserChecks.*assert-changed.*visualReview.*不可.*打回规划/);
    assert.equal(state.pageReview, pageReviewGuide("plan"));
    assert.deepEqual(state.pageAcceptance, { browserChecks: page.browserChecks });
    return Response.json(developmentJevResponse(3, 1));
  });
  const run = () => callFixture(judgeDevelopmentReview, undefined, [{ config: { jevApiKey: "fixture-only" }, guard() {}, async save() {} },
    { record, signal: new AbortController().signal }, "single", "plan", original, { plan, planHash }]);
  const result = await run();
  assert.equal(Object.values(record.reviewJudgments)[0]!.version, 10);
  assert.deepEqual(await run(), result); assert.equal(fetch.mock.callCount(), 1);
});

test("v10 对直接引用的大用例在任何发送和扣次前执行逐题容量检查", async t => {
  const { plan, architecture } = materialsFixture();
  plan.cases[0]!.input = JSON.stringify("x".repeat(65536));
  const planHash = hashValue(plan), issue = { ...developmentIssue("plan"), candidatePaths: ["/cases/0"] };
  const original = developmentReview(planHash, { verdict: "revise", issues: [issue] });
  const record = { id: "capacity", architecture, architectureRef: { version: 1, candidateHash: architecture.candidateHash }, tasks: [],
    phase: "planning", reviewJudgments: {} as Record<string, DevelopmentJudgmentCheckpoint> };
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("容量检查应先于请求"); });
  const run = () => callFixture(judgeDevelopmentReview, undefined, [{ config: { jevApiKey: "fixture-only" }, guard() {}, async save() {} },
    { record, signal: new AbortController().signal }, "single", "plan", original, { plan, planHash }]);
  for (let i = 0; i < 2; i++) await assert.rejects(run(), error => {
    const diagnostic = objectFields(objectFields(error).diagnostic);
    assert.equal(diagnostic.reason, "review_judgment_material_capacity"); assert.equal(diagnostic.issueId, issue.id);
    return true;
  });
  const saved = Object.values(record.reviewJudgments)[0]!;
  assert.equal(saved.version, 10); assert.equal(saved.effective, null); assert.deepEqual(saved.receipts, {});
  assert.equal(fetch.mock.callCount(), 0);
});

test("架构类意见引用六条计划用例时完整交付直接证据，间接设计和相同测量不占用逐题预算", async t => {
  const { plan, architecture } = materialsFixture();
  const template = plan.cases[0]!;
  plan.cases = Array.from({ length: 24 }, (_, i) => ({ ...template, id: "fixture_" + i, input: JSON.stringify("冻结输入".repeat(120) + i) }));
  architecture.design.coverage.forEach(row => { row.verification = "庞大的间接覆盖".repeat(1500); });
  architecture.design.failureHandling.forEach(row => { row.response = "无关的失败说明".repeat(1500); });
  const planHash = hashValue(plan), caseFacts = developmentCaseFacts(plan, { planHash });
  const issue = { ...developmentIssue("architecture"), description: "检查 " + architecture.design.decisions[0]!.id,
    candidatePaths: [...plan.cases.slice(0, 6).map((_, i) => `/cases/${i}`), "/components/0/purpose"] };
  const original = developmentReview(planHash, { verdict: "revise", issues: [issue] });
  const record = { id: "six-cases", architecture, architectureRef: { version: 1, candidateHash: architecture.candidateHash }, tasks: [] };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { state, questions } = JSON.parse(String(init.body));
    const selected = state.materials.filter((row: { path: string }) => row.path.startsWith("/cases/"));
    assert.deepEqual(selected.map((row: { value: unknown }) => row.value), plan.cases.slice(0, 6));
    assert.deepEqual(state.requirements, architecture.requirements);
    assert.deepEqual(state.acceptanceIndex.map((row: { id: string }) => row.id), architecture.design.acceptance.map(row => row.id));
    assert.deepEqual(state.caseIndex.cases, plan.cases.map(row => row.id));
    assert.ok(state.materials.some((row: { path: string }) => row.path === "/components/0/purpose"));
    assert.ok(state.materials.some((row: { path: string }) => row.path === "/decisions/0"));
    assert.doesNotMatch(JSON.stringify(state), /庞大的间接覆盖|无关的失败说明/);
    const measured = state.programFacts.caseFacts.cases;
    assert.equal(measured.length, 6);
    for (const [index, row] of measured.entries()) {
      const original = caseFacts.cases[index]!.input;
      assert.equal(row.input.sha256, objectFields(original).sha256);
      assert.equal(row.input.utf8Bytes, objectFields(original).utf8Bytes);
      assert.equal(row.input.utf16Units, JSON.stringify(JSON.parse(String(plan.cases[index]!.input))).length);
      for (const field of ["sourceText", "canonicalJson", "arrayLengths", "taskEnvelope"]) assert.ok(!Object.hasOwn(row.input, field));
    }
    assert.equal(jevMaterialOverflow({ ...state, headroom: "!".repeat(6000) }, questions), null);
    // Exercise all six single-review slots and a long prior review using the current questions.
    const probes = Array.from({ length: 6 }, (_, n) => ({ actionId: "parse_value", inputHash: hashValue(n), inputBytes: 512,
      inputExcerpt: "x".repeat(512), outputBytes: 4096, outputExcerpt: "!".repeat(4096), reason: "", status: "passed" as const }));
    const round = { round: 2, isReReview: true, changedFiles: ["worker.mjs", ...Array.from({ length: 180 }, (_, i) => "file" + i + ".mjs")],
      priorBlockingIssues: Array.from({ length: 100 }, (_, i) => ({ id: "prior_" + i, kind: "code", files: [i === 99 ? "worker.mjs" : "other.mjs"],
        taskIds: [], description: "已有阻断".repeat(400), remedy: "修复".repeat(400) })) };
    const codeIssue = { ...developmentIssue("code"), files: ["worker.mjs"] };
    const rereview = callFixture(developmentJudgmentStateV6, undefined, [{ record }, "single", "task", codeIssue, { plan, planHash }, null, undefined, probes, round]);
    assert.equal(rereview.reviewerProbes.length, 6); assert.equal(rereview.reviewerProbes[0]!.outputBytes, 4096);
    assert.deepEqual(rereview.reviewRound!.changedFiles, ["worker.mjs"]); assert.equal(rereview.reviewRound!.priorBlockingIssues[0]!.id, "prior_99");
    assert.ok(Buffer.byteLength(JSON.stringify(rereview.reviewRound)) <= 4096);
    assert.equal(jevMaterialOverflow({ ...rereview, headroom: "!".repeat(6000) }, questions), null);
    assert.match(questions.necessity.instructions, /reviewerProbes.*contradicted/);
    assert.match(questions.strictness.instructions, /常规能力.*合理边界.*约定降级.*超出需求.*至少50.*能力缺失.*不适用/);
    return Response.json(developmentJevResponse(3, 1));
  });
  await callFixture(judgeDevelopmentReview, undefined, [{ config: { jevApiKey: "fixture-only" }, guard() {}, async save() {} },
    { record, signal: new AbortController().signal }, "review_1", "plan", original, { plan, planHash, caseFacts }]);
  assert.equal(fetch.mock.callCount(), 1);
});


test("相同冻结替身可沿原位置完整还原，独立输入计量与准入测量保留", () => {
  const { plan, architecture } = materialsFixture();
  const content = "完整文件内容".repeat(100);
  const argsJson = JSON.stringify({ file: "fixed.txt", content });
  const mock = { capability: "files.write", argsJson, resultJson: '{"saved":true}' };
  const first = { ...plan.cases[0]!, input: ' [ 1, 2 ] ', mocks: [mock] };
  const second = { ...first, id: "same_call", input: '{"other":null}' };
  const envelope = { ...first, id: "reject", kind: "input-rejection" as const, inputTarget: "task-envelope" as const, mocks: [] };
  plan.cases = [first, second, envelope];
  const facts = developmentCaseFacts(plan), issue = { ...developmentIssue("architecture"), candidatePaths: ["/cases/0", "/cases/1", "/cases/2"] };
  const state = callFixture(developmentJudgmentStateV5, undefined, [{ record: { architecture, tasks: [] } }, "group", "plan", issue,
    { plan, planHash: hashValue(plan), caseFacts: facts }, null]);
  assert.equal(createHash("sha256").update(JSON.stringify(state.testCapabilities)).digest("hex"),
    "bbb6a9a0555b64b1ff57f190b89cdb076f0da82bf5d4048358c927af1f99d755", "历史 v5 评分材料继续匹配已保存的回执");
  const roots: Record<string, unknown> = { caseFacts: structuredClone(state.programFacts.caseFacts), plan: { cases: [] } };
  for (const row of state.materials.filter(row => row.source === "plan" && /^\/cases\/\d+$/.test(row.path)))
    (objectFields(roots.plan).cases as unknown[])[Number(row.path.split("/")[2])] = structuredClone(row.value);
  const ref = (path: string) => {
    const parts = path.split("/").map(key => key.replace(/~1/g, "/").replace(/~0/g, "~"));
    const key = parts.pop()!;
    const parent = parts.reduce<Record<string, unknown>>((value, part) => value[part] as Record<string, unknown>, roots);
    return { parent, key };
  };
  assert.ok(Object.keys(state.repeatedValues!).some(path => path.startsWith("plan/cases/1/mocks")));
  for (const [path, source] of Object.entries(state.repeatedValues!)) {
    const to = ref(path), from = ref(source);
    assert.equal(to.parent[to.key], null); to.parent[to.key] = structuredClone(from.parent[from.key]);
  }
  assert.deepEqual(objectFields(roots.plan).cases, plan.cases);
  const inputs = (objectFields(roots.caseFacts).cases as { input: Record<string, unknown> }[]).map(row => row.input);
  const firstInput = objectFields(facts.cases[0]!.input);
  assert.deepEqual(inputs[0]!.sourceText, firstInput.sourceText);
  assert.deepEqual(inputs[0]!.arrayLengths, firstInput.arrayLengths);
  assert.equal(objectFields(inputs[2]!.taskEnvelope).status, "measured");
  assert.deepEqual(inputs[2]!.taskEnvelope, objectFields(facts.cases[2]!.input).taskEnvelope);
});

test("v10 默认使用 jev-1.16.0 并精简无关文件与已通过测试大输出，避免间接扇出撑爆预算", async t => {
  const { architecture, plan } = materialsFixture();
  const [first, second] = plan.tasks;
  first!.files = ["page/index.html", "page/styles.css", "page/src/plot.js", "page/src/view.js", "page/src/app.js", "checks/page.mjs"];
  second!.files = ["index.mjs", "page/src/bridge.js", "checks/bridge.mjs"];
  const bigSchema: Record<string, unknown> = { type: "object", properties: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`param_${i}`, { type: "number", description: "可视化演示参数说明".repeat(4) }])) };
  plan.application!.actions[0]!.inputSchema = bigSchema as never;
  const passedCases = Array.from({ length: 6 }, (_, i) => ({
    id: `case_passed_${i}`,
    taskId: i < 2 ? first!.id : second!.id,
    acceptanceId: architecture.design.acceptance[i < 2 ? 0 : 1]!.id,
    kind: "node-check" as const,
    entrypoint: i < 2 ? "checks/page.mjs" : "checks/bridge.mjs",
    input: JSON.stringify({ mode: "check", idx: i, detail: "正常输入参数".repeat(20) }),
    assertions: [{ path: "ok", expectedJson: "true" }],
  }));
  plan.cases = passedCases;
  const report = {
    id: "rep_passed_all",
    status: "passed",
    mode: "integration",
    codeHash: "a".repeat(64),
    results: passedCases.map(row => ({
      caseId: row.id, taskId: row.taskId, kind: "node-check", entrypoint: row.entrypoint,
      acceptanceId: row.acceptanceId, status: "passed", exitCode: 0, reason: "",
      input: row.input, stdout: JSON.stringify({ ok: true, samples: Array.from({ length: 60 }, (_, k) => ({ x: k, y: k * k, label: "采样点数据说明" })) }), stderr: "",
    })),
  };
  const allFiles = [...first!.files, ...second!.files];
  const contents = new Map(allFiles.map(path => [path, Buffer.from(`// ${path}\n` + "export const value = 1234567890;\n".repeat(260), "utf8")]));
  const code = { hash: "a".repeat(64), files: allFiles.map(path => ({ path, size: contents.get(path)!.length, hash: hashValue(path) })), contents };
  const planHash = hashValue(plan);
  const envIssue: Issue = {
    ...developmentIssue("environment"),
    id: "env_runtime_block",
    files: [],
    taskIds: [second!.id],
    description: `宿主浏览器验证失败；本组 6 条开发阶段用例（${passedCases.map(c => c.id).join("、")}）均已通过，未发现新的代码阻断缺陷。`,
    remedy: "排查并恢复宿主浏览器验证后重跑。",
  };
  const original = developmentReview(planHash, { verdict: "revise", issues: [envIssue] });
  const record = { id: "slim-env", architecture, architectureRef: { version: 1, candidateHash: architecture.candidateHash }, tasks: [],
    phase: "verifying", reviewJudgments: {} as Record<string, DevelopmentJudgmentCheckpoint> };
  const seenRequests: { model: string; state: Record<string, unknown>; questions: Record<string, unknown> }[] = [];
  const fetch = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const parsed = JSON.parse(String(init.body));
    seenRequests.push(parsed);
    return Response.json(developmentJevResponse(2, 3));
  });
  const fakeWorkspace = { async validateSnapshot() { return { path: "unused" }; } };
  const controller = { config: { jevApiKey: "fixture-only" }, guard() {}, async save() {}, workspace: fakeWorkspace };
  // Use a real temp dir snapshot for inspectDevelopmentCode
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { dirname, join } = await import("node:path");
  const snapDir = await mkdtemp(join(tmpdir(), "neuma-jev-slim-"));
  t.after(() => rm(snapDir, { recursive: true, force: true }));
  for (const [rel, buf] of contents) {
    await mkdir(dirname(join(snapDir, rel)), { recursive: true });
    await writeFile(join(snapDir, rel), buf);
  }
  const { inspectDevelopmentCode } = await import("../../src/development/development-workspace.mjs");
  const inspected = await inspectDevelopmentCode(snapDir);
  const snapshot = { path: snapDir, hash: inspected.hash, files: inspected.files };
  report.codeHash = inspected.hash;
  fakeWorkspace.validateSnapshot = async () => snapshot;
  await callFixture(judgeDevelopmentReview, undefined, [controller, { record, signal: new AbortController().signal },
    "review_3", "integration", original, { plan, planHash, report }, snapshot, { kind: "cases", ids: passedCases.map(c => c.id) }]);
  assert.equal(fetch.mock.callCount(), 1);
  const saved = Object.values(record.reviewJudgments)[0]!;
  assert.equal(saved.version, 10);
  assert.equal(seenRequests[0]!.model, "jev-1.16.0");
  const sentState = seenRequests[0]!.state;
  assert.equal(jevMaterialOverflow(sentState, seenRequests[0]!.questions), null);
  assert.deepEqual(sentState.code, [], "未指明代码文件的环境阻断不应扇出任务源码文件");
  assert.ok(Buffer.byteLength(JSON.stringify(sentState)) < 25_000, "精简后的争议材料应远低于 64KB / 28K token 上限");

  // Code issue naming 1 file while mentioning 6 passed cases in prose: only keeps that 1 file and bounded passed stdout!
  const codeIssue: Issue = {
    ...developmentIssue("code"),
    id: "single_file_bug",
    files: ["page/src/bridge.js"],
    taskIds: [second!.id],
    description: `page/src/bridge.js 未校验 stale；另外本组 6 条开发用例（${passedCases.map(c => c.id).join("、")}）均已通过。`,
    remedy: "在 page/src/bridge.js 校验 event.stale !== true。",
  };
  const codeReview = developmentReview(planHash, { verdict: "revise", issues: [codeIssue] });
  await callFixture(judgeDevelopmentReview, undefined, [controller, { record, signal: new AbortController().signal },
    "review_3", "integration", codeReview, { plan, planHash, report }, snapshot, { kind: "cases", ids: passedCases.map(c => c.id) }]);
  assert.equal(fetch.mock.callCount(), 2);
  const codeSent = seenRequests[1]!.state;
  assert.equal(jevMaterialOverflow(codeSent, seenRequests[1]!.questions), null);
  assert.deepEqual((codeSent.code as { path: string }[]).map(c => c.path), ["page/src/bridge.js"]);
  const sentResults = objectFields(codeSent.report).results as { status: string; stdout?: string; stdoutExcerpted?: boolean }[];
  assert.ok(sentResults.every(row => !row.stdout || Buffer.byteLength(row.stdout) <= 400), "已通过用例的 stdout 应精简为短摘录");
});

test("v10 批量大用例失败超出普通预算时分级收缩未引用及重复失败细节，保留结果摘要且无悬挂引用", async t => {
  const { architecture, plan } = materialsFixture();
  const sharedPayload = JSON.stringify({ records: Array.from({ length: 24 }, (_, k) => ({ id: `R${k}`, text: "跨访谈主题编码原话摘录内容".repeat(4) })) });
  plan.cases = Array.from({ length: 14 }, (_, i) => ({
    id: `batch_fail_${i}`,
    taskId: "core",
    acceptanceId: architecture.design.acceptance[0]!.id,
    kind: "action" as const,
    actionId: i % 2 === 0 ? "parse_value" : "measure_value",
    mocks: [
      { capability: "state.get", argsJson: "{}", resultJson: i < 4 ? sharedPayload : JSON.stringify({ state: { key: i, detail: "独立大夹具文本".repeat(60) } }) },
      { capability: "files.read", argsJson: JSON.stringify({ file: `interviews/R${i}.json` }), resultJson: JSON.stringify({ text: "访谈正文材料".repeat(70) + i }) },
    ],
    input: JSON.stringify(`input_${i}`),
    assertions: [{ path: "", expectedJson: JSON.stringify(`out_${i}`) }],
  }));
  const report = {
    id: "rep_batch_fail",
    status: "failed",
    mode: "task",
    codeHash: "b".repeat(64),
    results: plan.cases.map(row => ({
      caseId: row.id, taskId: row.taskId, acceptanceId: row.acceptanceId, status: "failed", exitCode: 1,
      reason: "", input: row.input, stdout: '{"type":"result","ok":false,"error":"action_failed"}', stderr: "", mockCalls: [],
    })),
  };
  const planHash = hashValue(plan);
  const record = { id: "batch-fail-fit", architecture, architectureRef: { version: 1, candidateHash: architecture.candidateHash }, tasks: [],
    phase: "verifying", reviewJudgments: {} as Record<string, DevelopmentJudgmentCheckpoint> };
  const sentStates: Record<string, unknown>[] = [];
  const fetch = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { state, questions } = JSON.parse(String(init.body));
    assert.equal(jevMaterialOverflow(state, questions), null, "兜底收缩后必须满足 64 KiB / 28,000 token 预算");
    sentStates.push(state);
    return Response.json(developmentJevResponse(4, 0));
  });
  const controller = { config: { jevApiKey: "fixture-only" }, guard() {}, async save() {} };

  // 场景 A：跨组 requirements 评审未逐条点名 14 个失败用例，触发步骤 7 收缩未直接引用的失败用例定义与详情。
  const crossGroupIssue: Issue = {
    ...developmentIssue("plan"),
    id: "missing_entry_auth",
    taskIds: ["core"],
    files: [plan.entrypoint],
    candidatePaths: [],
    description: "任务未授权入口文件导致全部 14 条 action 用例返回 action_failed。",
    remedy: "将入口文件加入任务 files 授权后重测。",
  };
  await callFixture(judgeDevelopmentReview, undefined, [controller, { record, signal: new AbortController().signal },
    "review_0", "task", developmentReview(planHash, { verdict: "revise", issues: [crossGroupIssue] }),
    { plan, planHash, report }, undefined, { kind: "requirements", ids: architecture.requirements.map(r => r.id) }]);
  assert.equal(fetch.mock.callCount(), 1);
  const stateA = sentStates[0]!;
  assert.equal((stateA.materials as { path: string }[]).filter(row => row.path.startsWith("/cases/")).length, 0);
  const resultsA = objectFields(stateA.report).results as Record<string, unknown>[];
  assert.equal(resultsA.length, 14);
  assert.ok(resultsA.every(row => row.detailsOmittedForBudget === true && row.mockCallCount === 0 && !Object.hasOwn(row, "input")));
  assert.equal(stateA.repeatedValues, undefined, "移除全部失败用例后不应残留悬挂的 repeatedValues");
  assert.match(String(stateA.instruction), /跨组未引用的失败保留结果及报告指纹/);

  // 场景 B：cases 组内全量点名 14 个大失败用例（但未使用 candidatePaths 指向），触发步骤 8 压缩为骨架摘要。
  const namedAllIssue: Issue = {
    ...developmentIssue("code"),
    id: "named_all_batch_fail",
    taskIds: ["core"],
    files: [plan.entrypoint],
    candidatePaths: [],
    description: `本组 14 条用例（${plan.cases.map(c => c.id).join("、")}）全部返回 action_failed。`,
    remedy: "导出缺失动作后重测。",
  };
  await callFixture(judgeDevelopmentReview, undefined, [controller, { record, signal: new AbortController().signal },
    "review_3", "task", developmentReview(planHash, { verdict: "revise", issues: [namedAllIssue] }),
    { plan, planHash, report }, undefined, { kind: "cases", ids: plan.cases.map(c => c.id) }]);
  assert.equal(fetch.mock.callCount(), 2);
  const stateB = sentStates[1]!;
  const summarized = (stateB.materials as { path: string; value: Record<string, unknown> }[]).filter(row => row.path.startsWith("/cases/"));
  assert.equal(summarized.length, 14);
  assert.ok(summarized.every(row => row.value.detailsOmittedForBudget === true && row.value.mocksCount === 2 && !Object.hasOwn(row.value, "mocks")));
  assert.match(String(stateB.instruction), /批量失败用例已按预算保留索引/);
});
