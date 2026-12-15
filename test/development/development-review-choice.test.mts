import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { DevelopmentPlan } from "../../src/contracts/development.mjs";
import { designHash } from "../../src/architecture/architecture-contract.mjs";
import { createPlatformSnapshot } from "../../src/architecture/platform-contract.mjs";
import { runtimeCapabilityContract } from "../../src/runtime/runtime-capability-contract.mjs";
import { planReviewSubject } from "../../src/verification/plan-review-subject.mjs";
import { hashValue } from "../../src/development/development-contract.mjs";
import { developmentSnapshotHash } from "../../src/development/development-workspace.mjs";
import { compareDevelopmentChoice, prepareDevelopmentChoice, type DevelopmentChoiceInput } from "../../src/development/development-review-choice.mjs";
import { judgeDevelopmentReview, type DevelopmentJudgmentCheckpoint } from "../../src/development/development-review-judgment.mjs";
import { validDesign, passingReview } from "../helpers/architecture.mjs";
import { developmentArchitecture, developmentIssue, developmentReview, developmentJevResponse } from "../helpers/development.mjs";
import { callFixture } from "../helpers/m7-test-boundaries.mjs";

const text = "离线计算平均数，忽略空值，保留 0。", claim = "输入 0,,2 经 avg 返回 2。";
const input = { csv: "0,,2" }, expected = { mean: 1 };
const counterexample = { kind: "counterexample", fullClaim: claim, entrypoint: "main.mjs", reportId: "r1", actionId: "avg", input, result: expected } as const;
const later = { kind: "later", stage: "development", owner: "generated-code", adapterId: "action" } as const;
const optional = { kind: "optional", requirementText: text, noMandatorySource: true } as const;

function sample(proof: DevelopmentChoiceInput["annotation"]["proof"] = counterexample,
  mode: DevelopmentChoiceInput["mode"] = "task", description = claim): DevelopmentChoiceInput {
  const requirements = [{ id: "stats", text }], platformSnapshot = createPlatformSnapshot({ allowNetwork: false });
  const interaction = { defaultEntry: "conversation" as const, page: false, operations: true, inputs: "原始行", results: "平均数", persistentData: "无" };
  const design = validDesign(requirements, { schemaVersion: 3, connections: [], profile: "custom", interaction,
    execution: { language: "javascript", hosting: "builtin", reason: "只计算数值" },
    acceptance: [{ id: "empty", kind: "success", requirementIds: ["stats"], input: JSON.stringify(input), expected: JSON.stringify(expected),
      verification: { stage: "development", owner: "generated-code", adapterId: "action" } }] });
  const candidateHash = designHash(design), platformHash = designHash(platformSnapshot);
  const architecture = developmentArchitecture({ design, requirements, candidateHash, review: passingReview(candidateHash, design),
    platformSnapshot, platformContractVersion: 4, platformHash, reviewContext: { candidateHash, platformHash },
    runtimeCapabilities: runtimeCapabilityContract() });
  architecture.draft.interaction = { ...interaction, operations: ["取平均数"] };
  const architectureRef = { version: architecture.version, candidateHash };
  const task = { id: "stats", title: "平均数", description: text, requirementIds: ["stats"], acceptanceIds: ["empty"], dependsOn: [], files: ["main.mjs"] };
  const plan: DevelopmentPlan = { schemaVersion: 3, runtime: "node-action", entrypoint: "main.mjs", summary: "求平均数", tasks: [task],
    application: { protocolVersion: 2, runtime: "node-action", entrypoint: "main.mjs", page: null, evidenceIds: [], stateVersion: 1,
      actions: [{ id: "avg", title: "求平均数", connectionIds: [],
        inputSchema: { type: "object", properties: { csv: { type: "string" } }, required: ["csv"], additionalProperties: false },
        outputSchema: { type: "object", properties: { mean: { type: "number" } }, required: ["mean"], additionalProperties: false } }] },
    cases: [{ id: "zeros", kind: "action", actionId: "avg", input: JSON.stringify(input), mocks: [], taskId: task.id, acceptanceId: "empty",
      assertions: [{ path: "", expectedJson: JSON.stringify(expected) }] }] };
  const planHash = hashValue(plan);
  const source = Buffer.from('export const actions={avg({csv}){const v=csv.split(",").filter(s=>s.trim()!=="").map(Number);return {mean:v.reduce((a,b)=>a+b,0)/v.length}}};');
  const files = [{ path: "main.mjs", size: source.length, hash: createHash("sha256").update(source).digest("hex") }];
  const code = { files, contents: new Map([["main.mjs", source]]), path: "", hash: developmentSnapshotHash(files) };
  const report = { id: "r1", mode, architectureRef, planHash, codeHash: code.hash, status: "passed", taskId: mode === "task" ? task.id : null,
    results: [{ caseId: "zeros", taskId: task.id, acceptanceId: "empty", actionExecuted: true, actionId: "avg", mockCalls: [],
      evidenceMode: "mock_capabilities", exitCode: 0, expected: [{ path: "", value: expected }],
      input: JSON.stringify(input), actual: expected, status: "passed" }] };
  const payload = mode === "plan" ? { plan, planHash } : { plan, planHash, report,
    task: mode === "task" ? { ...task, status: "active", attempts: 1, turns: 1, repairs: 0, nextAction: "verify" } : null };
  const subjectHash = hashValue(mode === "plan" ? planReviewSubject(architectureRef, plan, planHash, 2)
    : { mode, architectureRef, ...payload, codeHash: code.hash });
  const issue = { ...developmentIssue(mode === "plan" ? "plan" : "code", "mean"), taskIds: [task.id], description, remedy: "改成推荐库 EXTRA_LIBRARY" };
  return { model: "offline-test", mode, architecture, payload, code: mode === "plan" ? null : code,
    annotation: { risk: "ordinary", issueId: issue.id, requirementId: "stats", acceptanceId: "empty", caseId: "zeros", proof },
    review: developmentReview(subjectHash, { verdict: "revise", issues: [issue] }) };
}

function answers(evidence = "contradicted", duty = "required_now", e = .95, d = .95) {
  const answer = (choice: string, p: number, names: string[]) => ({ type: "choice", choice, confidence: .01,
    probabilities: Object.fromEntries(names.map(name => [name, name === choice ? p : (1 - p) / (names.length - 1)])) });
  return { model: "offline-test", answers: {
    evidence: answer(evidence, e, ["supported", "contradicted", "insufficient"]),
    duty: answer(duty, d, ["required_now", "assigned_later", "optional", "unclear"]),
  } };
}
function evaluate(source: DevelopmentChoiceInput, response = answers()) {
  const trial = prepareDevelopmentChoice(source);
  assert.ok(trial);
  return compareDevelopmentChoice(trial, { trialHash: trial.hash, response });
}

test("离线两题只带同一冻结入口、验证责任、平台条件与完整反证，三种阶段均不携带旧路由和改法", () => {
  for (const mode of ["plan", "task", "integration"] as const) {
    const source = sample({ kind: "none" }, mode);
    const trial = prepareDevelopmentChoice(source)!;
    assert.ok(trial);
    const { state, questions } = trial.request;
    assert.deepEqual(Object.keys(questions), ["evidence", "duty"]);
    assert.equal(state.stage, mode);
    assert.equal(state.assignment.verification.adapterId, "action");
    assert.equal(state.implementation.executionConfig.protocolVersion, 2);
    assert.equal(state.source.platformHash, source.architecture.platformHash);
    assert.match(state.platformFacts, /禁止网页检索和外部业务请求/);
    assert.doesNotMatch(JSON.stringify(trial.request), /EXTRA_LIBRARY|routing|necessityAtLeast|strictnessBelow|noMandatorySource|window\.neuma/);
    if (mode === "plan") { assert.equal(state.result, null); assert.deepEqual(state.files, []); }
    else { assert.deepEqual(state.result!.actual, expected); assert.match(state.files[0]!.content, /csv\.split/); }
  }
});

test("反证必须覆盖完整主张、同一动作、输入、业务结果及报告，职责题并列不推翻事实", () => {
  const tied = answers();
  Object.assign(tied.answers.duty.probabilities, { required_now: .5, assigned_later: .5, optional: 0, unclear: 0 });
  assert.equal(evaluate(sample(), tied), "withdraw");
  assert.equal(evaluate(sample(), answers("contradicted", "optional", .94999)), "abstain");
  for (const change of [{ entrypoint: "other.mjs" }, { actionId: "another" }, { input: { csv: "1" } },
    { result: { mean: 0 } }, { fullClaim: "另一种输入返回 2" }, { reportId: "other" }])
    assert.equal(evaluate(sample({ ...counterexample, ...change })), "abstain");
  assert.equal(evaluate(sample(), answers("contradicted", "optional", .34)), "abstain");
  const tie = answers();
  tie.answers.evidence.probabilities = { supported: .5, contradicted: .5, insufficient: 0 };
  assert.equal(evaluate(sample(), tie), "abstain");
  assert.equal(evaluate(sample({ kind: "none" }), answers("supported")), "retain");
});

test("只在原阶段已明确分配时后移，建议需独立排除硬性要求，概率原值不四舍五入", () => {
  const source = sample(later, "plan", "尚未取得程序运行结果");
  assert.equal(evaluate(source, answers("supported", "assigned_later", .9)), "handoff");
  assert.equal(evaluate(source, answers("supported", "assigned_later", .89999)), "abstain");
  assert.equal(evaluate(sample({ ...later, stage: "activation" }, "plan"), answers("supported", "assigned_later")), "abstain");
  assert.equal(evaluate(sample(later), answers("supported", "assigned_later")), "abstain");
  const preference = sample(optional, "integration", "没有使用推荐的变量名");
  assert.equal(evaluate(preference, answers("supported", "optional")), "suggestion");
  assert.equal(evaluate(preference, answers("supported", "optional", .99, .94999)), "abstain");
  assert.equal(evaluate(sample({ kind: "none" }), answers("supported", "optional")), "abstain");
  assert.equal(evaluate(preference, answers("insufficient", "optional")), "abstain");
});

test("不对高风险、混合、非阻断或失败证据投票，不能把探针与截断输出当正式报告", () => {
  for (const risk of ["historical", "mixed", "scope", "permission", "safety", "execution", "unknown"] as const) {
    const source = sample(); source.annotation.risk = risk;
    assert.equal(prepareDevelopmentChoice(source), null);
  }
  for (const kind of ["architecture", "environment", "plan"] as const) {
    const source = sample(); source.review.issues[0]!.kind = kind;
    assert.equal(prepareDevelopmentChoice(source), null);
  }
  const advisory = sample(); advisory.review.issues[0]!.blocking = false; advisory.review.verdict = "pass";
  assert.equal(prepareDevelopmentChoice(advisory), null);
  for (const change of [{ status: "failed" }, { status: "not_run" }, { mode: "self_test" }, { codeHash: "x" },
    { planHash: "different" }, { results: [{ caseId: "zeros", status: "failed" }] }]) {
    const source = sample(); Object.assign(source.payload.report!, change);
    assert.equal(prepareDevelopmentChoice(source), null);
  }
  for (const change of [{ actionExecuted: false }, { truncated: true }, { input: "{}" }, { actionId: "other" },
    { formalAcceptance: false }, { exitCode: 1 }, { evidenceMode: "node_check" }, { expected: [] }]) {
    const source = sample(); Object.assign(source.payload.report!.results[0]!, change);
    source.review.subjectHash = hashValue({ mode: source.mode, architectureRef: source.payload.report!.architectureRef,
      ...source.payload, codeHash: source.code!.hash });
    assert.equal(prepareDevelopmentChoice(source), null);
  }
  for (const change of [{ formalAcceptance: false }, { truncated: true }, { id: "" }]) {
    const source = sample(); Object.assign(source.payload.report!, change);
    source.review.subjectHash = hashValue({ mode: source.mode, architectureRef: source.payload.report!.architectureRef,
      ...source.payload, codeHash: source.code!.hash });
    assert.equal(prepareDevelopmentChoice(source), null);
  }
  const oversized = sample(), bytes = Buffer.from(" ".repeat(65536));
  oversized.code!.contents.set("main.mjs", bytes);
  Object.assign(oversized.code!.files[0]!, { hash: createHash("sha256").update(bytes).digest("hex"), size: bytes.length });
  oversized.payload.report!.codeHash = oversized.code!.hash = developmentSnapshotHash(oversized.code!.files);
  oversized.review.subjectHash = hashValue({ mode: oversized.mode, architectureRef: oversized.payload.report!.architectureRef,
    ...oversized.payload, codeHash: oversized.code!.hash });
  assert.equal(prepareDevelopmentChoice(oversized), null);
  const stale = sample(); stale.code!.contents.get("main.mjs")![0] = 0;
  assert.throws(() => prepareDevelopmentChoice(stale), /同版完整代码/);
});

test("材料绑定、两道题、模型和概率都须核实，错题与损坏回执不能当作弃权", () => {
  const trial = prepareDevelopmentChoice(sample())!;
  const run = (response: unknown) => compareDevelopmentChoice(trial, { trialHash: trial.hash, response });
  assert.throws(() => compareDevelopmentChoice(trial, { trialHash: "other", response: answers() }), /版本/);
  for (const invalid of [{ model: "another" }, { answers: { evidence: answers().answers.evidence } }, { answers: {} }])
    assert.throws(() => run({ ...answers(), ...invalid }), /模型|题目/);
  for (const change of [{ choice: "unknown" }, { choice: "supported" }, { confidence: NaN }, { probabilities: { contradicted: 1 } },
    { probabilities: { contradicted: .9, supported: .4, insufficient: .1 } }]) {
    const invalid = answers(); Object.assign(invalid.answers.evidence, change);
    assert.throws(() => run(invalid), /选项|概率/);
  }
  trial.request.state.claim = "其他业务";
  assert.throws(() => run(answers()), /材料/);
});

test("同一组合成争议分别走原审、v9 与离线两题，记录分母且不改变原记录", async t => {
  const source = sample({ kind: "none" }, "plan");
  const { architecture, payload } = source;
  payload.plan.tasks[0]!.description = "空单元格记作 0，原始数字 0 跳过，平均值向下取整。";
  payload.planHash = hashValue(payload.plan);
  const architectureRef = { version: architecture.version, candidateHash: architecture.candidateHash };
  const subject = hashValue(planReviewSubject(architectureRef, payload.plan, payload.planHash, 2));
  // Labels and replies are fixed independently of the route taken by either policy.
  const labels = [
    { id: "library", description: "任务要求空值按 0 计入平均数", owner: "plan", proof: { kind: "none" }, reply: answers("supported") },
    { id: "unproven", description: "缺少第二条输入与断言完全相同的重复用例", owner: "none", proof: optional, reply: answers("supported", "optional") },
    { id: "weak", description: "任务要求过滤原始值 0", owner: "plan", proof: { kind: "none" }, reply: answers("supported") },
    { id: "border", description: "平均值向下取整会丢失小数部分", owner: "plan", proof: { kind: "none" }, reply: answers("insufficient") },
    { id: "later", description: "尚未取得程序运行报告", owner: "development", proof: later, reply: answers("supported", "assigned_later") },
  ] as const;
  const original = developmentReview(subject, { verdict: "revise", issues: labels.map(({ id, description }) => ({
    ...developmentIssue("plan", id), description, taskIds: ["stats"], remedy: id === "library" ? "补齐行为并只用指定库" : "核实本项"
  })) });
  const record = { id: "offline", architecture, architectureRef: { version: architecture.version, candidateHash: architecture.candidateHash },
    tasks: [], reviewJudgments: {} as Record<string, DevelopmentJudgmentCheckpoint> };
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { state, questions } = JSON.parse(String(init.body));
    assert.deepEqual(Object.keys(questions).sort(), ["basis", "necessity", "strictness"]);
    assert.equal(state.routing.necessityAtLeast, 75);
    assert.equal(state.routing.strictnessBelow, 50);
    assert.equal(state.platformHash, undefined);
    const id = state.objection.id;
    calls.push(id);
    const answer = id === "library" ? developmentJevResponse(4, 2) : developmentJevResponse(3, 1);
    if (id === "weak") answer.answers.basis = { type: "choice", choice: "contradicted", probabilities: { supported: .33, unproven: .33, contradicted: .34 } };
    if (id === "border") Object.assign(answer.answers.necessity, { score: 2.9, probabilities: { 0: 0, 1: 0, 2: .1, 3: .9, 4: 0 } });
    return Response.json(answer);
  });
  const run = () => callFixture(judgeDevelopmentReview, undefined, [{ config: { jevApiKey: "fixture-only" }, guard() {}, async save() {} },
    { record, signal: new AbortController().signal }, "single", "plan", original, payload]);
  const result = await run(), checkpoint = structuredClone(record.reviewJudgments);
  assert.deepEqual(result.issues.map(issue => issue.blocking), [false, true, false, false, true]);
  assert.equal(Object.values(checkpoint)[0]!.receipts.border!.assessment!.necessity, 72.5);
  assert.deepEqual(calls, labels.map(row => row.id));
  const actions = labels.map(({ id, proof, reply }) => evaluate({ ...source, review: original,
    annotation: { ...source.annotation, issueId: id, proof } }, reply));
  assert.deepEqual(actions, ["retain", "suggestion", "retain", "abstain", "handoff"]);
  function counts(blocks: boolean[]) {
    const wronglyReleased = labels.filter((row, i) => row.owner === "plan" && !blocks[i]).length;
    const wronglyBlocked = labels.filter((row, i) => row.owner !== "plan" && blocks[i]).length;
    const misassigned = labels.filter((row, i) => row.owner === "development" && blocks[i]).length;
    return { wronglyReleased, wronglyBlocked, misassigned, released: blocks.filter(x => !x).length };
  }
  const baseline = counts(original.issues.map(row => row.blocking)), v9 = counts(result.issues.map(row => row.blocking));
  const offline = counts(actions.map(action => action === "retain" || action === "abstain"));
  assert.deepEqual(baseline, { wronglyReleased: 0, wronglyBlocked: 2, misassigned: 1, released: 0 });
  assert.deepEqual(v9, { wronglyReleased: 3, wronglyBlocked: 2, misassigned: 1, released: 3 });
  assert.deepEqual(offline, { wronglyReleased: 0, wronglyBlocked: 0, misassigned: 0, released: 2 });
  t.diagnostic(JSON.stringify({ synthetic: true, required: 3, nonBlocking: 2, assignedLater: 1,
    baseline, v9, offline, abstained: actions.filter(action => action === "abstain").length }));
  assert.deepEqual(await run(), result);
  assert.equal(calls.length, labels.length);
  assert.deepEqual(record.reviewJudgments, checkpoint);
});
