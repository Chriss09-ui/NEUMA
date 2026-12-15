import { callFixture, fixtureToolAt, fixtureSchema } from "../helpers/m7-test-boundaries.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import type { ExecutionOptions } from "../../src/runtime/execution-port.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { designHash, requirementItems } from "../../src/architecture/architecture-contract.mjs";
import { createPlatformSnapshot, platformEvidence, PLATFORM_CONTRACT_VERSION } from "../../src/architecture/platform-contract.mjs";
import { runtimeCapabilityContract } from "../../src/runtime/runtime-capability-contract.mjs";
import { architectureReviewEvidenceContext } from "../../src/architecture/architecture-review-evidence.mjs";
import { createMainReviewCheckpoint } from "../../src/architecture/architecture-main-review-checkpoint.mjs";
import { createReviewProgressCheckpoint } from "../../src/architecture/architecture-review-progress.mjs";
import { createArchitectureFidelityProgress } from "../../src/architecture/architecture-fidelity-progress.mjs";
import { readArchitectureFidelityRevision } from "../../src/architecture/architecture-fidelity-revision.mjs";
import { judgeArchitectureFidelity } from "../../src/architecture/architecture-fidelity-judgment.mjs";
import { requestJevDecision } from "../../src/requirements/providers.mjs";
import type { FidelityReport, FidelityJudgmentCheckpoint } from "../../src/contracts/architecture.mjs";
import { ACCEPTANCE_ADAPTER_GUIDE } from "../../src/verification/acceptance-contract.mjs";
import { validDraft, validDesign, passingReview } from "../helpers/architecture.mjs";
import { fidelityResult } from "../helpers/fidelity.mjs";
import { architectureRecordFidelityContext } from "../../src/architecture/architecture-fidelity-context.mjs";
import { diagnoseStoredFidelityReport, verifyRequirementFidelity } from "../../src/architecture/requirement-fidelity.mjs";

function fixture(verdict = "narrowed", contextVersion?: string, extraRequirements = 0, largeContext = false) {
  const draft = validDraft(), requirements = [...requirementItems(draft), ...Array.from({ length: extraRequirements }, (_, index) => ({ id: `extra_${index}`, text: `额外要求${index}` }))],
    design = validDesign(requirements, { schemaVersion: 3 });
  if (largeContext) design.decisions[0]!.alternatives = Array.from({ length: 40 }, () => ({ option: "a".repeat(2000), reason: "b".repeat(2000) }));
  const confirmedRequirementContext = largeContext ? { accepted: "a".repeat(2 * 1024 * 1024 - 80 * 1024) } : null;
  const candidateHash = designHash(design), runtimeCapabilities = runtimeCapabilityContract(), platformSnapshot = createPlatformSnapshot({ allowNetwork: false }),
    platformHash = designHash(platformSnapshot), evidence = [platformEvidence(platformSnapshot)];
  const context = architectureReviewEvidenceContext({ design, requirements, runtimeCapabilities, evidence, confirmedRequirementContext, acceptanceAdapterGuide: ACCEPTANCE_ADAPTER_GUIDE });
  const snapshotBody = { version: 1, candidateHash, platformHash, acceptanceAdapterGuide: context.acceptanceAdapterGuide, contextManifest: context.contextManifest };
  const snapshot = { ...snapshotBody, hash: designHash(snapshotBody) };
  const baseRecord = { agentId: "fidelity_revision", name: "synthetic", version: 2, sourceFingerprint: "synthetic-source", draft, requirements,
    design, candidateHash, contractVersion: 3, platformContractVersion: PLATFORM_CONTRACT_VERSION, platformSnapshot, platformHash,
    runtimeCapabilities, evidence, confirmedRequirementContext, modules: [], researchGaps: [], issues: [], attempts: [], review: null, status: "failed",
    reviewContext: { candidateHash, platformHash }, reviewEvidence: { version: 2, snapshot, snapshotHash: snapshot.hash } };
  const record: typeof baseRecord & Record<string, unknown> & {
    mainReviewCheckpoint?: ReturnType<typeof createMainReviewCheckpoint>;
    requirementFidelityProgress?: ReturnType<typeof createArchitectureFidelityProgress>;
    reviewProgressCheckpoint?: ReturnType<typeof createReviewProgressCheckpoint>;
  } = baseRecord;
  const current = architectureRecordFidelityContext(record, context, { contextVersion });
  const result = fidelityResult({ ...current, contextHash: designHash(current) }, verdict, { canonical: true });
  const decision = { ...result, ...(contextVersion ? { contextVersion } : {}), modelCalls: 1, fidelityDiagnostic: { schemaVersion: 1,
    ...(contextVersion ? { contextVersion } : {}), contextHash: result.contextHash, modelCalls: 1,
    submissionAttempts: 1, schemaRejections: 0, semanticRejections: 0, stopReason: "submitted" } };
  const review = passingReview(candidateHash, design);
  record.mainReviewCheckpoint = createMainReviewCheckpoint(record, review, 3, { fidelityStatus: "not_preserved", fidelityEvidence: decision });
  return { record, context, decision, review };
}

function scopeJudgment() {
  const f = fixture("narrowed", "full-v2"), paths = ["/instructions", "/acceptance/0/expected"];
  const original: FidelityReport = { ...f.decision, verdict: "narrowed",
    checks: f.decision.checks.map((row, i) => ({ ...row, admissionPreserved: i >= 2, newUnconfirmedRestriction: i < 2 })),
    restrictions: paths.map((candidatePath, i) => ({ candidatePath, requirementId: f.record.requirements[i]!.id, source: "requirements",
      path: `/${i}/text`, reason: "候选增加受理前提", quote: f.record.requirements[i]!.text })) };
  const saves: FidelityJudgmentCheckpoint[] = [];
  const options = { original, parent: f.record.mainReviewCheckpoint!, context: f.context, config: {},
    save: async (value: FidelityJudgmentCheckpoint) => { saves.push(structuredClone(value)); } };
  return { ...f, paths, original, saves, options };
}

function scopeScore(necessity: number, strictness: number) {
  const score = (level: number) => ({ type: "score", score: level, confidence: 1,
    probabilities: Object.fromEntries([0, 1, 2, 3, 4].map(i => [i, Number(i === level)])) });
  return { answers: { necessity: score(necessity), strictness: score(strictness) } };
}

test("范围未证时撤销另一要求的异议不能连带改写未证标记或触发自动修订", async () => {
  const f = scopeJudgment();
  const original: FidelityReport = { ...f.original, verdict: "unproven", restrictions: f.original.restrictions.slice(1),
    checks: f.original.checks.map((row, i) => i ? row : { ...row, admissionPreserved: true, deliveryPreserved: false, newUnconfirmedRestriction: false }) };
  const context = architectureRecordFidelityContext(f.record, f.context, { contextVersion: "full-v2" });
  assert.equal(diagnoseStoredFidelityReport(context, original).valid, true);
  const effective = await judgeArchitectureFidelity({ ...f.options, original,
    request: async ({ onAttempt }) => { await onAttempt(1); return scopeScore(0, 4); } });
  assert.equal(diagnoseStoredFidelityReport(context, effective).valid, true);
  assert.equal(effective.verdict, "unproven");
  assert.deepEqual(effective.checks, original.checks);
  f.record.mainReviewCheckpoint = createMainReviewCheckpoint(f.record, f.review, 3, { fidelityStatus: "not_preserved", fidelityEvidence: original });
  const source = readArchitectureFidelityRevision(f.record, f.context);
  assert.ok(source);
  assert.deepEqual(source.evidence, original);
  assert.deepEqual(source.issues, []);
});

test("历史未证报告只撤销一条后仍能恢复全部原检查，完整回执不重复发出请求", async () => {
  const f = scopeJudgment(), { parent } = f.options;
  const original: FidelityReport = { ...f.original, verdict: "unproven" };
  let bindingHash = "";
  // Use the v1 request's own frozen questions and platform wording to build a pre-upgrade checkpoint.
  await judgeArchitectureFidelity({ ...f.options, request: async ({ state, questions, onAttempt }) => {
    bindingHash = designHash({ version: 1, parentBinding: parent.bindingHash, reviewHash: parent.reviewHash, original,
      questions, platformBoundaries: objectFields(state).platformBoundaries });
    await onAttempt(1); return scopeScore(4, 0);
  } });
  const pending = { version: 1 as const, original, bindingHash, receipts: [], effective: null };
  let calls = 0;
  const verdict = await judgeArchitectureFidelity({ ...f.options, original, checkpoint: { ...pending, hash: designHash(pending) },
    request: async ({ onAttempt }) => { await onAttempt(1); return ++calls === 1 ? scopeScore(0, 4) : scopeScore(4, 0); } });
  assert.equal(calls, 2);
  assert.deepEqual(verdict, original);
  const saved = f.saves.at(-1)!;
  assert.equal(saved.effective?.verdict, "unproven");
  assert.equal(saved.effective?.restrictions.length, 1);
  assert.deepEqual(await judgeArchitectureFidelity({ ...f.options, original, checkpoint: saved,
    request: async () => assert.fail("已完成的旧回执不能重新发送") }), original);
  f.record.fidelityJudgmentCheckpoint = saved;
  f.record.mainReviewCheckpoint = createMainReviewCheckpoint(f.record, f.review, 3, { fidelityStatus: "not_preserved", fidelityEvidence: saved.effective! });
  const before = structuredClone(f.record);
  const source = readArchitectureFidelityRevision(f.record, f.context);
  assert.deepEqual(source?.evidence, original);
  assert.deepEqual(source?.issues, []);
  assert.equal(source?.source.evidenceHash, designHash(saved.effective));
  assert.deepEqual(f.record, before);
  const other = { ...saved.effective!, restrictions: original.restrictions.slice(0, 1) };
  f.record.mainReviewCheckpoint = createMainReviewCheckpoint(f.record, f.review, 3, { fidelityStatus: "not_preserved", fidelityEvidence: other });
  assert.equal(readArchitectureFidelityRevision(f.record, f.context), null);
});

test("同一要求的两个限制在旧版续判时只有一条被撤销，另一条仍然阻断", async () => {
  const f = scopeJudgment(), first = f.original.restrictions[0]!;
  const original: FidelityReport = { ...f.original, restrictions: [first, { ...first, candidatePath: f.paths[1]! }],
    checks: f.original.checks.map((row, i) => i === 1 ? { ...row, admissionPreserved: true, newUnconfirmedRestriction: false } : row) };
  let votes = 0;
  const effective = await judgeArchitectureFidelity({ ...f.options, original,
    request: async ({ onAttempt }) => { await onAttempt(1); return votes++ === 0 ? scopeScore(0, 4) : scopeScore(4, 0); } });
  assert.equal(votes, 2);
  assert.equal(effective.verdict, "narrowed");
  assert.deepEqual(effective.checks[0], original.checks[0]);
  assert.deepEqual(effective.restrictions, original.restrictions.slice(1));
});

test("范围裁决逐条撤销过严异议，局部修订只接收已证实的限制", async () => {
  const f = scopeJudgment();
  let index = 0;
  const effective = await judgeArchitectureFidelity({ ...f.options, request: async ({ state, onAttempt }) => {
    const packet = objectFields(state);
    assert.equal(objectFields(packet.requirement).id, f.original.restrictions[index]!.requirementId);
    assert.deepEqual(packet.materials, [{ source: "candidate", path: f.paths[index],
      value: index ? f.record.design.acceptance[0]!.expected : f.record.design.instructions }]);
    assert.equal(Object.hasOwn(packet, "candidate"), false); assert.equal(Object.hasOwn(packet, "requirements"), false);
    await onAttempt(1);
    return index++ === 0 ? scopeScore(4, 2) : scopeScore(3, 1);
  } });
  assert.deepEqual(effective.restrictions, f.original.restrictions.slice(1));
  assert.equal(effective.checks[0]!.admissionPreserved, true); assert.equal(effective.checks[1]!.admissionPreserved, false);
  const saved = f.saves.at(-1)!;
  assert.deepEqual(saved.original, f.original); assert.deepEqual(saved.effective, effective);
  f.record.fidelityJudgmentCheckpoint = saved;
  f.record.mainReviewCheckpoint = createMainReviewCheckpoint(f.record, f.review, 3, { fidelityStatus: "not_preserved", fidelityEvidence: effective });
  assert.deepEqual(readArchitectureFidelityRevision(f.record, f.context)?.issues.map(row => row.candidatePaths), [[f.paths[1]]]);
  const tampered = structuredClone(saved); tampered.receipts[1]!.assessment!.route = "pass";
  const { hash, ...body } = tampered; tampered.hash = designHash(body);
  f.record.fidelityJudgmentCheckpoint = tampered;
  assert.equal(readArchitectureFidelityRevision(f.record, f.context), null);
});

test("范围裁决中断后只补未判异议，保存格式退回、请求次数及最终通过结论", async () => {
  const f = scopeJudgment(); let calls = 0;
  await assert.rejects(judgeArchitectureFidelity({ ...f.options, config: { jevApiKey: "fixture-only" },
    request: args => requestJevDecision({ ...args, fetchImpl: async () => {
      if (++calls === 1) return Response.json(scopeScore(2, 0));
      if (calls === 2) return Response.json({ answers: {} });
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    } }) }), { diagnostic: { stage: "architecture", phase: "evaluating", role: "reviewer", reason: "fidelity_judgment_request",
      index: 1, attempts: 2, providerReason: "connection_failed", code: "ECONNREFUSED" } });
  const partial = f.saves.at(-1)!;
  assert.equal(partial.effective, null);
  assert.deepEqual(partial.receipts.map(row => [row.attempts, row.formatFailures]), [[1, 0], [2, 1]]);
  assert.deepEqual(partial.receipts[1]!.transportFailures, [{ attempt: 2, reason: "connection" }]);
  const result = await judgeArchitectureFidelity({ ...f.options, checkpoint: JSON.parse(JSON.stringify(partial)), request: async ({ state, onAttempt }) => {
    assert.equal(objectFields(objectFields(state).objection).candidatePath, f.paths[1]);
    await onAttempt(1); return scopeScore(4, 4);
  } });
  assert.equal(result.verdict, "preserved"); assert.deepEqual(result.restrictions, []);
  assert.ok(result.checks.every(row => row.admissionPreserved && row.deliveryPreserved && !row.newUnconfirmedRestriction));
  const done = f.saves.at(-1)!; assert.deepEqual(done.receipts[0], partial.receipts[0]);
  assert.equal(done.receipts[1]!.attempts, 3); assert.deepEqual(done.receipts[1]!.responses.map(row => row.attempt), [1, 3]);
  const unexpected = async () => assert.fail("已完成的裁决不再请求或写入");
  assert.deepEqual(await judgeArchitectureFidelity({ ...f.options, checkpoint: done, request: unexpected, save: unexpected }), result);
});

test("范围 JEV 原样传递取消异常", async () => {
  const f = scopeJudgment(), abort = new DOMException("操作已取消", "AbortError");
  await assert.rejects(judgeArchitectureFidelity({ ...f.options, request: async () => { throw abort; } }), error => error === abort);
});

test("范围异议按单条原文预检容量，无关确认资料留在来源中", async () => {
  const f = scopeJudgment(), target = f.original.restrictions[0]!.requirementId, huge = "材".repeat(40_000);
  const context = { ...f.context, confirmedRequirementContext: {
    taskSources: [{ requirementId: target, quoteIds: ["q1"] }, { requirementId: "unrelated", quoteIds: ["q2"] }],
    sourceQuotes: [{ id: "q1", quote: "已确认的交付" }, { id: "q2", quote: huge }] },
    deferredVerifications: { issues: [{ id: "d1", requirementId: target }, { id: "d2", requirementId: "unrelated", question: huge }] } };
  await judgeArchitectureFidelity({ ...f.options, context, request: async ({ state, onAttempt }) => {
    assert.ok(!JSON.stringify(state).includes(huge));
    if (objectFields(objectFields(state).requirement).id === target) {
      assert.match(JSON.stringify(state), /已确认的交付/); assert.match(JSON.stringify(state), /"id":"d1"/);
    }
    await onAttempt(1); return scopeScore(0, 4);
  } });
  await assert.rejects(judgeArchitectureFidelity({ ...f.options, context: { ...context, candidate: { ...f.record.design, instructions: huge } },
    request: async () => assert.fail("超容量不得发送") }), error => objectFields(objectFields(error).diagnostic).reason === "fidelity_judgment_material_capacity");
  assert.deepEqual(f.saves.at(-1)!.receipts, []);
});

test("三份无效范围评分锁定原条目，重启也不增加请求次数", async () => {
  const f = scopeJudgment(), invalid = (error: unknown) => objectFields(objectFields(error).diagnostic).reason === "fidelity_judgment_format";
  await assert.rejects(judgeArchitectureFidelity({ ...f.options, request: async ({ onAttempt }) => {
    await onAttempt(1); return { answers: { necessity: 75, strictness: 0 } };
  } }), invalid);
  const checkpoint = f.saves.at(-1)!;
  assert.equal(checkpoint.receipts[0]!.attempts, 3);
  assert.equal(checkpoint.receipts[0]!.formatFailures, 3);
  assert.equal(checkpoint.effective, null);
  await assert.rejects(judgeArchitectureFidelity({ ...f.options, checkpoint, request: async () => assert.fail("已用完格式纠正机会") }), invalid);
});

test("有效否定只提供绑定的技术修改依据，保留原文与实际花费，不伪造主评审", () => {
  for (const verdict of ["narrowed", "unproven"]) {
    const { record, context, decision } = fixture(verdict), before = structuredClone(record);
    const basis = readArchitectureFidelityRevision(record, context);
    assert.ok(basis); assert.equal(basis.trust, "untrusted-technical-reference");
    assert.equal(basis.source.candidateHash, record.candidateHash); assert.equal(basis.source.architectureVersion, record.version);
    assert.equal(basis.source.bindingHash, record.mainReviewCheckpoint!.bindingHash); assert.equal(basis.source.reviewHash, record.mainReviewCheckpoint!.reviewHash);
    assert.equal(basis.source.contextHash, decision.contextHash); assert.match(basis.source.schemaHash, /^[a-f0-9]{64}$/);
    assert.equal(basis.source.evidenceHash, designHash(decision)); assert.equal(basis.modelCalls, 3);
    assert.deepEqual(basis.evidence, decision); assert.notEqual(basis.evidence, decision);
    assert.equal(Object.hasOwn(basis, "review"), false); assert.deepEqual(record, before);
  }
});

test("旧40条契约的有效负评按原摘要兼容读取，不改写41项需求或原预算", async () => {
  for (const contextVersion of [undefined, "full-v2"]) {
    const { record, context, decision } = fixture("narrowed", contextVersion, 33), current = architectureRecordFidelityContext(record, context, { contextVersion });
    let schemaHash;
    await verifyRequirementFidelity({ context: current, config: {}, cwd: "/tmp", dataDir: "/tmp", sessionFactory: async (options: ExecutionOptions) => {
      const schema = fixtureSchema(structuredClone(options.customTools![0]!.parameters)); schema.properties!.restrictions!.maxItems = 40; schemaHash = designHash(schema);
      return { modelCallAccounting: true, dispose() {}, async prompt(text) { await options.onModelCall!();
        await fixtureToolAt(options.customTools).execute("capture", fidelityResult(JSON.parse(text), "narrowed")); } };
    } });
    record.requirementFidelityProgress = createArchitectureFidelityProgress(record, { ...(contextVersion ? { contextVersion } : {}),
      contextHash: decision.contextHash, schemaHash, sessionFile: "legacy.jsonl", sessionBindingHash: "a".repeat(64), calls: 1,
      diagnostic: decision.fidelityDiagnostic }, 12);
    const before = structuredClone(record), reference = readArchitectureFidelityRevision(record, context);
    assert.ok(reference); assert.equal(reference.source.schemaHash, schemaHash); assert.equal(reference.modelCalls, 12);
    assert.equal(objectFields(reference.evidence.checks).length, 41); assert.deepEqual(record, before);
  }
});

test("多份合法来源合并超过2MiB仍能只读恢复，单份原额度保持", () => {
  const { record, context } = fixture("narrowed", "full-v2", 0, true), before = designHash(record);
  assert.ok(Buffer.byteLength(JSON.stringify(context)) > 2 * 1024 * 1024);
  for (const value of Object.values(context)) assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 2 * 1024 * 1024);
  assert.ok(readArchitectureFidelityRevision(record, context)); assert.equal(designHash(record), before);
  const oversized = structuredClone(context); objectFields(oversized.confirmedRequirementContext).accepted = "a".repeat(2 * 1024 * 1024);
  assert.equal(readArchitectureFidelityRevision(record, oversized), null);
});

test("需求、平台、候选、依据或主评审绑定变化时不沿用范围否定", () => {
  const { record, context } = fixture();
  for (const change of [(value: { agentId: string; }) => { value.agentId = "other"; }, (value: { version: number; }) => { value.version++; }, (value: { draft: { task: { value: string; }; }; }) => { value.draft.task.value += "changed"; },
(    value: { requirements: { text: string; }[]; }) => { value.requirements[0]!.text += "changed"; }, (value: { platformHash: string; }) => { value.platformHash = "b".repeat(64); },
(    value: { runtimeCapabilities: { version: number; }; }) => { value.runtimeCapabilities.version++; }, (value: { design: { instructions: string; }; }) => { value.design.instructions += "changed"; }, (value: { evidence: never[]; }) => { value.evidence = []; },
(    value: { reviewEvidence: { snapshot: { acceptanceAdapterGuide: { version: number; }; }; }; }) => { value.reviewEvidence.snapshot.acceptanceAdapterGuide.version++; }, (value: { mainReviewCheckpoint: { reviewHash: string; }; }) => { value.mainReviewCheckpoint.reviewHash = "c".repeat(64); }]) {
    const changed = structuredClone(record); callFixture(change, undefined, [changed]); assert.equal(readArchitectureFidelityRevision(changed, context), null);
  }
  const changed = structuredClone(context); changed.requirements[0]!.text += "different";
  assert.equal(readArchitectureFidelityRevision(record, changed), null);
});

test("完整版本有效否定重建同版事实，删除或改变版本不能沿用旧摘要", () => {
  const { record, context, decision, review } = fixture("unproven", "full-v2");
  const reference = readArchitectureFidelityRevision(record, context);
  assert.ok(reference); assert.equal(reference.source.contextHash, decision.contextHash);
  for (const contextVersion of [undefined, "full-v3", "legacy-v1"]) {
    const changed = structuredClone(record), evidence = structuredClone(decision);
    if (contextVersion === undefined) delete evidence.contextVersion; else evidence.contextVersion = contextVersion;
    changed.mainReviewCheckpoint = createMainReviewCheckpoint(changed, review, 3, { fidelityStatus: "not_preserved", fidelityEvidence: evidence });
    assert.equal(readArchitectureFidelityRevision(changed, context), null);
  }
});

test("重新计算外层检查点也不能把坏范围证据或伪造主评审变成技术修改依据", () => {
  const { record, context, review, decision } = fixture();
  for (const change of [(value: { contextHash: string; }) => { value.contextHash = "e".repeat(64); }, (value: { restrictions: { quote: string; }[]; }) => { value.restrictions[0]!.quote = "UNMATCHED"; },
(    value: { restrictions: { candidatePath: string; }[]; }) => { value.restrictions[0]!.candidatePath = "/missing"; }, (value: { checks: void[]; }) => { value.checks.pop(); },
(    value: ReturnType<typeof fidelityResult>) => { value.checks[1]!.requirementId = value.checks[0]!.requirementId; }, (value: { modelCalls: number; }) => { value.modelCalls = 0; },
(    value: { fidelityDiagnostic: { modelCalls: number; }; }) => { value.fidelityDiagnostic.modelCalls = 2; }, (value: { extra: string; }) => { value.extra = "unknown"; },
(    value: { checks: { admissionPreserved: boolean; }[]; }) => { Reflect.set(value.checks[0]!, "newUnconfirmedRestriction", false); value.checks[0]!.admissionPreserved = true; }]) {
    const changed = structuredClone(record), invalid = structuredClone(decision); callFixture(change, undefined, [invalid]);
    changed.mainReviewCheckpoint = createMainReviewCheckpoint(changed, review, 3, { fidelityStatus: "not_preserved", fidelityEvidence: invalid });
    assert.equal(readArchitectureFidelityRevision(changed, context), null);
  }
  const changed = structuredClone(record), invalidReview = structuredClone(review); invalidReview.checks[0]!.passed = false;
  changed.mainReviewCheckpoint = createMainReviewCheckpoint(changed, invalidReview, 3, { fidelityStatus: "not_preserved", fidelityEvidence: decision });
  assert.equal(readArchitectureFidelityRevision(changed, context), null);
  changed.mainReviewCheckpoint = createMainReviewCheckpoint(changed, review, 3);
  assert.equal(readArchitectureFidelityRevision(changed, context), null);
});

test("修订来源保留全部已用计数的最高值，坏进度引用不能省略后重置", () => {
  const { record, context, decision } = fixture(), basis = readArchitectureFidelityRevision(record, context);
  record.reviewProgressCheckpoint = createReviewProgressCheckpoint(record, null, 11);
  record.requirementFidelityProgress = createArchitectureFidelityProgress(record, { contextHash: basis!.source.contextHash,
    schemaHash: basis!.source.schemaHash, sessionFile: "synthetic.jsonl", sessionBindingHash: "a".repeat(64), calls: 1,
    diagnostic: decision.fidelityDiagnostic }, 12);
  assert.equal(readArchitectureFidelityRevision(record, context)!.modelCalls, 12);
  record.requirementFidelityProgress!.state.sessionFile = "../bad.jsonl";
  assert.equal(readArchitectureFidelityRevision(record, context), null);
  for (const key of ["reviewProgressCheckpoint", "requirementFidelityProgress"]) for (const bad of [null, false, 0, ""]) {
    const clean = fixture(); clean.record[key] = bad;
    assert.equal(readArchitectureFidelityRevision(clean.record, clean.context), null, `${key}=${String(bad)}`);
  }
});

test("有效负评附带进度必须对应原上下文、提交契约与诊断，不因重新签外层而忽略损坏", () => {
  for (const contextVersion of [undefined, "full-v2"]) {
    const { record, context, decision, review } = fixture("narrowed", contextVersion), reference = readArchitectureFidelityRevision(record, context);
    assert.ok(reference, "无进度的既有有效否定继续兼容");
    const state = { ...(contextVersion ? { contextVersion } : {}), contextHash: reference.source.contextHash,
      schemaHash: reference.source.schemaHash, sessionFile: "bound.jsonl", sessionBindingHash: "a".repeat(64), calls: 1,
      diagnostic: structuredClone(decision.fidelityDiagnostic) };
    record.requirementFidelityProgress = createArchitectureFidelityProgress(record, state, 12);
    assert.equal(readArchitectureFidelityRevision(record, context)!.modelCalls, 12);
    for (const change of [(value: { contextHash: string; }) => { value.contextHash = "b".repeat(64); }, (value: { schemaHash: string; }) => { value.schemaHash = "c".repeat(64); },
(      value: { calls: number; }) => { value.calls = 2; }, (value: { diagnostic: { schemaVersion: number; }; }) => { value.diagnostic.schemaVersion = 2; },
(      value: { diagnostic: { contextHash: string; }; }) => { value.diagnostic.contextHash = "d".repeat(64); }, (value: { diagnostic: { modelCalls: number; }; }) => { value.diagnostic.modelCalls = 2; },
(      value: { diagnostic: { contextVersion: string; }; }) => { value.diagnostic.contextVersion = "unknown"; }, (value: { diagnostic: { contextVersion: string; }; }) => {
        if (contextVersion) Reflect.deleteProperty(value.diagnostic, "contextVersion"); else value.diagnostic.contextVersion = "full-v2";
      }]) {
      const changed = structuredClone(record), progress = structuredClone(state); callFixture(change, undefined, [progress]);
      changed.requirementFidelityProgress = createArchitectureFidelityProgress(changed, progress, 12);
      assert.equal(readArchitectureFidelityRevision(changed, context), null);
    }
    for (const change of [(value: { fidelityDiagnostic: { schemaVersion: number; }; }) => { value.fidelityDiagnostic.schemaVersion = 2; },
(      value: { fidelityDiagnostic: { contextVersion: string; }; }) => { value.fidelityDiagnostic.contextVersion = "unknown"; }]) {
      const changed = structuredClone(record), evidence = structuredClone(decision); callFixture(change, undefined, [evidence]);
      changed.mainReviewCheckpoint = createMainReviewCheckpoint(changed, review, 3, { fidelityStatus: "not_preserved", fidelityEvidence: evidence });
      assert.equal(readArchitectureFidelityRevision(changed, context), null);
    }
  }
});

test("未知或主动对象不会执行getter、产生来源或修改记录", () => {
  const { record, context } = fixture(); let reads = 0;
  const hostile = { ...record }; Object.defineProperty(hostile, "draft", { enumerable: true, get() { reads++; return record.draft; } });
  assert.equal(readArchitectureFidelityRevision(hostile, context), null); assert.equal(reads, 0);
  const hostileContext = { ...context }; Object.defineProperty(hostileContext, "contextManifest", { enumerable: true, get() { reads++; return context.contextManifest; } });
  assert.equal(readArchitectureFidelityRevision(record, hostileContext), null); assert.equal(reads, 0);
  assert.equal(readArchitectureFidelityRevision(null, context), null); assert.equal(readArchitectureFidelityRevision(record, null), null);
});
