import { callFixture, fixtureTools, recordArray } from "../helpers/m7-test-boundaries.mjs";
import type { ExecutionOptions } from "../../src/runtime/execution-port.mjs";
import type { DevelopmentPlan, DevelopmentCase, FixtureNode } from "../../src/contracts/development.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import { failureFields } from "../helpers/failure-fields.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { InputError } from "../../src/requirements/core.mjs";
import { PLAN_SCHEMA, PLAN_V2_SCHEMA, PLAN_V3_SCHEMA, WORK_SCHEMA, validatePlan, validatePlanningFragment } from "../../src/development/development-contract.mjs";
import { ensureDevelopmentPolicy } from "../../src/development/development-policy.mjs";
import { submissionIssues, planningToolIssues, recordSubmission, lastSubmissionDiagnostic, type SubmissionRecord } from "../../src/development/development-diagnostics.mjs";
import { DevelopmentController } from "../../src/development/development.mjs";
import { developmentArchitecture, developmentPlan, developmentWork } from "../helpers/development.mjs";
import type { RequirementDraft } from "../../public/ui-types.js";
import type { RequirementItem,ArchitectureBase,ArchitectureReview } from "../../src/contracts/architecture.mjs";
import type { ToolSchema } from "../../src/contracts/tools.mjs";
import { checkPlanningInputAdmission } from "../../src/development/development-input-admission.mjs";
import { diagnosePlanningPlan } from "../../src/development/development-plan-diagnostics.mjs";

const valueSchema = () => ({ type: "object", properties: {}, required: [], additionalProperties: false });

test("当前提交成功后不再把历史拒绝作为当前失败原因，原回执仍保留", () => {
  const record: SubmissionRecord = {};
  recordSubmission(record, { role: "planner", phase: "planning", turn: 1, stage: "contract", status: "rejected",
    issues: [{ path: "plan", reason: "mock_capability_invalid", remedy: "检查真实工具名" }] });
  assert.ok(lastSubmissionDiagnostic(record, "planner"));
  recordSubmission(record, { role: "planner", phase: "planning", turn: 2, stage: "contract", status: "accepted", issues: [] });
  assert.equal(lastSubmissionDiagnostic(record, "planner"), undefined);
  assert.equal(record.submissionAttempts![0]!.status, "rejected"); assert.equal(record.submissionCounts!.planner!.rejected, 1);
});

test("骨架输入检查不猜测自然语言、多动作归属或原始数据封装，保留平台拒绝的分工", () => {
  const { architecture, plan } = fixture();
  const item = architecture.design.acceptance[0]!;
  Object.assign(item, { input: '{"n":"bad"}', verification: { stage: "development", owner: "generated-code", adapterId: "action" } });
  plan.tasks[0]!.acceptanceIds = [item.id];
  const action = plan.application!.actions[0]!;
  action.inputSchema = { type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false };
  assert.throws(() => checkPlanningInputAdmission(plan, architecture), /planning_input_conflict/);
  for (const input of ["提交错误整数", "1", '{"raw":{"n":"bad"}}']) {
    item.input = input; assert.doesNotThrow(() => checkPlanningInputAdmission(plan, architecture));
  }
  item.input = '{"n":"bad"}'; item.verification = { stage: "development", owner: "platform", adapterId: "input-contract" };
  assert.doesNotThrow(() => checkPlanningInputAdmission(plan, architecture));
  item.verification = { stage: "development", owner: "generated-code", adapterId: "action" };
  plan.application!.actions.push({ ...action, id: "another" });
  assert.doesNotThrow(() => checkPlanningInputAdmission(plan, architecture));
});
function fixture(managed = false) {
  const architecture = developmentArchitecture();
  Object.assign(architecture.design, { schemaVersion: managed ? 3 : 2, connections: [], interaction: { page: false },
    ...(managed ? { execution: { language: "python", hosting: "managed" } } : {}) });
  const plan = developmentPlan(architecture), runtime = managed ? "managed-service" : "node-action", entrypoint = managed ? "main.py" : "main.mjs";
  Object.assign(plan, { schemaVersion: managed ? 3 : 2, runtime, entrypoint,
    application: { protocolVersion: managed ? 3 : 2, runtime, entrypoint, page: null,
      actions: [{ id: "run", title: "处理", inputSchema: valueSchema(), outputSchema: valueSchema(), connectionIds: [] }], stateVersion: 1, evidenceIds: [],
      ...(managed ? { service: { schemaVersion: 1, language: "python", host: "managed", entrypoint, dataVersion: 1,
        operations: [{ id: "run", inputSchema: valueSchema(), outputSchema: valueSchema(), connectionIds: [] }] } } : {}) } });
  plan.tasks.forEach((task) => { task.files = [entrypoint]; });
  plan.cases.forEach((item) => Object.assign(item, { kind: "action", actionId: "run", mocks: [], input: "{}" }));
  return { architecture, plan, schema: managed ? PLAN_V3_SCHEMA : PLAN_V2_SCHEMA };
}
function rejected(plan: unknown, architecture: ReturnType<typeof developmentArchitecture>, schema: ToolSchema) {
  let error;
  try { validatePlan(plan, { architecture }); } catch (failure) { error = failure; }
  assert.ok(error, "固定错误必须由真实契约拒绝");
  return submissionIssues(plan, schema, { root: "plan", error });
}

test("开发改动声明越权只返回固定字段诊断，不回传错误路径或原始异常", () => {
  const work = developmentWork(developmentPlan().tasks[0]!, { changedFiles: ["PRIVATE_FILE.mjs"] });
  const error = Object.assign(new InputError("PRIVATE_ERROR_BODY"), { reason: "work_file_unauthorized" });
  const issues = submissionIssues(work, WORK_SCHEMA, { root: "work", error });
  assert.equal(issues[0]!.path, "work.changedFiles"); assert.equal(issues[0]!.reason, "work_file_unauthorized");
  assert.match(issues[0]!.remedy, /task\.files.*原会话/);
  assert.doesNotMatch(JSON.stringify(issues), /PRIVATE_/);
});

test("误传损坏的容器文本时先要求对应原生结构，并只用数值定位语法错误", () => {
  const inputs = { plan: '{\n"PRIVATE_FIELD": "PRIVATE_VALUE",\n"n":\n}', cases: '[\n"PRIVATE_CASE",\n]' };
  const schema = { type: "object", properties: { plan: { type: "object" }, cases: { type: ["array"] } } };
  const issues = submissionIssues(inputs, schema, { root: "submission", sdk: true });
  for (const [field, type, label, line] of [["plan", "object", "对象", 4], ["cases", "array", "数组", 3]] as const) {
    const entry = issues.find(issue => issue.path === `submission.${field}`)!;
    assert.equal(entry.reason, "invalid_json");
    assert.equal(entry.expectedType, type);
    assert.equal(entry.receivedType, "string");
    const offset = inputs[field].length - 1;
    assert.deepEqual(entry.location, { offset, line, column: 1 });
    assert.match(entry.remedy.split("。")[0]!, new RegExp(`原生 JSON ${label}.*不要编码成字符串`));
    assert.match(entry.remedy, new RegExp(`第 ${line} 行.*第 1 列.*字符偏移 ${offset}`));
    assert.doesNotMatch(JSON.stringify(entry), /PRIVATE_/);
  }
});

test("真实规划契约拒绝映射具体字段及固定修复建议，不再只有plan/contract_invalid", () => {
  const mutations: [ (plan: DevelopmentPlan) => void, string, string ][] = [
    [(plan) => { delete plan.cases[0]!.mocks; }, "plan.cases[0].mocks", "required"],
    [(plan) => { plan.cases[0]!.acceptanceId = plan.tasks[1]!.acceptanceIds[0]!; }, "plan.cases[].acceptanceId", "task_acceptance_mismatch"],
    [(plan) => { plan.tasks[0]!.dependsOn = [plan.tasks[1]!.id]; }, "plan.tasks[].dependsOn", "dependency_cycle"],
    [(plan) => { plan.application!.entrypoint = "other.mjs"; }, "plan.application.entrypoint", "entrypoint_mismatch"],
  ];
  for (const [mutate, path, reason] of mutations) {
    const { plan, architecture, schema } = fixture(); mutate!(plan);
    const issues = rejected(plan, architecture, schema);
    assert.equal(issues[0]!.path, path); assert.equal(issues[0]!.reason, reason); assert.ok(issues[0]!.remedy.length > 10);
  }
});

test("规划在展开测试数据前识别错用设计能力编号，并反馈具体位置和真实可模拟范围", () => {
  const { architecture, plan, schema } = fixture();
  const testCase = plan.cases[0]!;
  testCase.mocks = [{ capability: "workflow_execution", argsJson: "{}", resultJson: "{}" },
    { capability: "invented.tool", argsJson: "{}", resultJson: "{}" }];
  testCase.input = "not JSON";
  let failure: unknown;
  try { validatePlan(plan, { architecture }); } catch (error) { failure = error; }
  const issues = submissionIssues(plan, schema, { root: "plan", error: failure, architecture });
  assert.deepEqual(issues.map(row => [row.path, row.reason]), [
    ["plan.cases[0].mocks[0].capability", "mock_capability_invalid"],
    ["plan.cases[0].mocks[1].capability", "mock_capability_invalid"],
  ]);
  assert.match(issues[0]!.remedy, /workflow_execution.*待开发代码/);
  assert.match(issues[1]!.remedy, /invented\.tool.*不支持/);
  assert.match(issues[0]!.remedy, /web\.fetch/);
  assert.match(issues[0]!.remedy, /规划/);
  testCase.input = "{}"; testCase.mocks = [{ capability: "web.fetch", argsJson: "{}", resultJson: "{}" }];
  assert.doesNotThrow(() => validatePlan(plan, { architecture }));
});

test("规划误把平台独立检查分给研发任务时，一次指出全部错配且保留真实验证责任", () => {
  const { plan, architecture, schema } = fixture(true);
  const reviews = ["delivery_review", "routing_review"];
  for (const id of reviews) architecture.design.acceptance.push({ id, kind: "success", input: "检查交付",
    expected: "平台独立检查", requirementIds: [architecture.requirements[0]!.id],
    verification: { stage: "development", owner: "platform", adapterId: "delivery-review" } });
  assert.doesNotThrow(() => validatePlanningFragment({ ...plan, cases: [] }, { architecture }));
  for (const [index, id] of reviews.entries()) plan.tasks[index]!.acceptanceIds.push(id);
  let error;
  try { validatePlanningFragment({ ...plan, cases: [] }, { architecture }); } catch (caught) { error = caught; }
  assert.ok(error);
  const issues = submissionIssues(plan, schema, { root: "plan", error, architecture });
  assert.deepEqual(issues.map(({ path, reason, referenceId }) => ({ path, reason, referenceId })), reviews.map((referenceId, index) => ({
    path: `plan.tasks[${index}].acceptanceIds[${plan.tasks[index]!.acceptanceIds.length - 1}]`,
    reason: "acceptance_owner_mismatch", referenceId,
  })));
  assert.ok(issues.every(row => /delivery-review/.test(row.remedy) && /保留/.test(row.remedy)));
  for (const [index, id] of reviews.entries()) plan.tasks[index]!.acceptanceIds = plan.tasks[index]!.acceptanceIds.filter(value => value !== id);
  assert.doesNotThrow(() => validatePlanningFragment({ ...plan, cases: [] }, { architecture }));
  assert.deepEqual(architecture.design.acceptance.slice(-2).map(row => row.id), reviews);
});

test("应用及服务动作结构用现有校验器定位inputSchema/outputSchema，不输出动态字段或参数", () => {
  for (const managed of [false, true]) {
    const { plan, architecture, schema } = fixture(managed);
    const target = managed ? plan.application!.service!.operations[0] : plan.application!.actions[0];
    Reflect.set(target!, "outputSchema", { type: "object", properties: { PRIVATE_FIELD: { type: "string", pattern: "PRIVATE_PATTERN" } },
      required: [], additionalProperties: false });
    const issues = rejected(plan, architecture, schema);
    assert.equal(issues[0]!.path, managed ? "plan.application.service.operations[0].outputSchema" : "plan.application.actions[0].outputSchema");
    assert.equal(issues[0]!.reason, "schema_rule_unsupported"); assert.doesNotMatch(JSON.stringify(issues), /PRIVATE_/);
  }
  const { plan, architecture, schema } = fixture(); Reflect.set(plan.application!.actions[0]!.inputSchema, "additionalProperties", true);
  const issues = rejected(plan, architecture, schema);
  assert.equal(issues[0]!.path, "plan.application.actions[0].inputSchema"); assert.equal(issues[0]!.reason, "schema_object_invalid");
});

test("声明式夹具的真实输入拒绝定位到用例，不回显动态输入字段", () => {
  const { plan, architecture, schema } = fixture();
  plan.cases[0]!.input = { fixture: { op: "object", fields: { PRIVATE_INPUT_FIELD: { op: "value", value: "PRIVATE_INPUT_VALUE" } } } };
  const issues = rejected(plan, architecture, schema);
  assert.equal(issues[0]!.path, "plan.cases[0].input");
  assert.equal(issues[0]!.reason, "action_input_invalid");
  assert.doesNotMatch(JSON.stringify(issues), /PRIVATE_/);
});

test("动作完整入参为对象而用例展开成字符串时，反馈根类型而不泄漏字段或业务值", () => {
  for (const input of [JSON.stringify("PRIVATE_BUSINESS_JSON"), { fixture: { op: "value" as const, value: "PRIVATE_BUSINESS_JSON" } }]) {
    const { plan, architecture, schema } = fixture();
    plan.application!.actions[0]!.inputSchema = { type: "object", properties: { PRIVATE_FIELD: { type: "string" } }, required: ["PRIVATE_FIELD"], additionalProperties: false };
    plan.cases[0]!.input = input;
    const [result] = rejected(plan, architecture, schema);
    assert.equal(result!.path, "plan.cases[0].input"); assert.equal(result!.reason, "action_input_invalid");
    assert.equal(result!.expectedType, "object"); assert.equal(result!.receivedType, "string");
    assert.match(result!.remedy, /完整动作入参对象.*不能把对象内某个业务JSON文本字段的字符串作为整个input/);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_/);
  }
});

test("真实用例JSON值文本错误定位input、替身和预期字段，不重放展开或回显内容", () => {
  const mutations: [ (item: DevelopmentCase) => void, string ][] = [
    [(item) => { item.input = "PRIVATE_NOT_JSON"; }, "input"],
    [(item) => { item.mocks = [{ capability: "files.write", argsJson: "PRIVATE_NOT_JSON", resultJson: "{}" }]; }, "mocks[0].argsJson"],
    [(item) => { item.mocks = [{ capability: "files.write", argsJson: "{}", resultJson: "PRIVATE_NOT_JSON" }]; }, "mocks[0].resultJson"],
    [(item) => { item.assertions[0]!.expectedJson = "PRIVATE_NOT_JSON"; }, "assertions[0].expectedJson"],
  ];
  for (const [mutate, field] of mutations) {
    const { plan, architecture, schema } = fixture(); mutate!(plan.cases[0]!);
    let error; try { validatePlan(plan, { architecture }); } catch (failure) { error = failure; }
    assert.equal(failureFields(error).reason, "fixture_json_required"); assert.equal(failureFields(error).fixtureCaseIndex, 0); assert.equal(failureFields(error).fixtureField, field);
    const [result] = submissionIssues(plan, schema, { root: "plan", error });
    assert.equal(result!.path, `plan.cases[0].${field}`); assert.equal(result!.reason, "invalid_json");
    assert.match(result!.remedy, /字符串预期需JSON字符串编码.*fixture.*原输入与断言/);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_NOT_JSON/);
  }
  const { plan, architecture, schema } = fixture();
  const error = Object.assign(new InputError("PRIVATE_ERROR"), { reason: "fixture_json_required", fixtureCaseIndex: 0, fixtureField: "PRIVATE_FIELD" });
  assert.doesNotMatch(JSON.stringify(submissionIssues(plan, schema, { root: "plan", error })), /PRIVATE_/);
});

test("正式提交与文件诊断定位到出错的夹具算子和操作数，并隐藏不安全字段与值", () => {
  const literal = { op: "value", value: "PRIVATE_VALUE" } as const;
  const examples: [string, FixtureNode, string, RegExp][] = [
    ["html", { op: "concat", items: [literal, { op: "repeat", count: 2, value: literal }] }, "fixture.fields.html.items[1]", /字符串.*join.*text/],
    ["html", { op: "join", separator: ",", value: { op: "value", value: ["PRIVATE_VALUE", 1] } }, "fixture.fields.html.value", /字符串数组/],
    ["unsafe/PRIVATE_KEY", { op: "measure", kind: "sha256", value: { op: "array", items: [literal] } }, "fixture.fields[*].value", /value.*字符串/],
  ];
  for (const [key, node, suffix, guidance] of examples) {
    const { plan, schema, architecture } = fixture();
    plan.cases[0]!.assertions[0]!.expectedJson = { fixture: { op: "object", fields: { [key]: node } } };
    const path = `plan.cases[0].assertions[0].expectedJson.${suffix}`;
    const issues = rejected(plan, architecture, schema);
    assert.equal(issues.length, 1);
    const detailed = diagnosePlanningPlan(plan, schema, { architecture, sources: [{ path: "cases.json", localIndex: 0, caseId: plan.cases[0]!.id }] })
      .issues.filter(row => row.fixtureReason === "fixture_node_shape");
    assert.equal(detailed.length, 1);
    for (const row of [issues[0]!, detailed[0]!]) {
      assert.equal(row.path, path); assert.equal(row.fixtureOp, node.op); assert.match(row.remedy, guidance);
      assert.doesNotMatch(JSON.stringify(row), /PRIVATE_/); assert.ok(row.remedy.length < 140);
    }
  }
});

test("材料问题保留用例归属，只回传最多十二个不同字段及宿主修正指引", () => {
  for (const group of ["cases", "activationCases"] as const) {
    const { architecture, plan, schema } = fixture(true);
    const example = { ...plan.cases[0]!, id: "broken_material", mocks: [
      { capability: "files.write", argsJson: "{}", resultJson: '{"saved":true}' },
      ...Array.from({ length: 14 }, () => ({ capability: "files.write", argsJson: '{"content":"PRIVATE_TEXT"}',
        resultJson: '{"integrity":{"sha256":"PRIVATE_HASH"}}' }))] };
    if (group === "cases") plan.cases.push(example);
    else plan.activationCases = [example];
    const index = plan[group]!.length - 1;
    let error;
    try { validatePlan(plan, { architecture }); } catch (caught) { error = failureFields(caught); }
    assert.ok(error && Array.isArray(error.materialIssues));
    assert.equal(error.fixtureCaseIndex, index); assert.equal(error.fixtureCaseGroup, group);
    const [first] = error.materialIssues;
    error.materialIssues = [{ ...first, remedy: "PRIVATE_RAW_ERROR", path: "PRIVATE_PATH" }, { ...first, remedy: "PRIVATE_RAW_ERROR" }, ...error.materialIssues];
    const issues = submissionIssues(plan, schema, { root: "plan", error });
    assert.equal(issues.length, 12); assert.equal(new Set(issues.map(row => row.path)).size, 12);
    assert.equal(issues[0]!.path, `plan.${group}[${index}].mocks[0].argsJson.content`);
    assert.match(issues[0]!.remedy, /files.write.*argsJson.*字符串.*content/);
    assert.equal(issues[1]!.path, `plan.${group}[${index}].mocks[1].resultJson.integrity.sha256`);
    assert.match(issues[1]!.remedy, /fixture.*measure.*sha256.*utf8-bytes.*utf16-units/);
    assert.doesNotMatch(JSON.stringify(issues), /PRIVATE_/);
  }
});

test("入口拒绝用例若实际通过输入契约，反馈要求真实运行业务错误检查", () => {
  for (const input of ["{}", { fixture: { op: "object", fields: {} } }]) {
    const { plan, architecture, schema } = fixture();
    Object.assign(plan.cases[0]!, { kind: "input-rejection", input });
    const issues = rejected(plan, architecture, schema);
    assert.equal(issues[0]!.path, "plan.cases[0].kind");
    assert.equal(issues[0]!.reason, "input_rejection_not_rejected");
    assert.match(issues[0]!.remedy, /实际运行/);
  }
});

test("无页面交付的页面检查使用当前静态契约错误定位用例种类", () => {
  const { plan, architecture, schema } = fixture();
  const item = plan.cases[0]!;
  Object.assign(item, { kind: "node-check", entrypoint: "check.mjs" });
  delete item!.actionId; delete item!.mocks;
  plan.tasks[0]!.files.push("check.mjs");
  const issues = rejected(plan, architecture, schema);
  assert.equal(issues[0]!.path, "plan.cases[].kind");
  assert.equal(issues[0]!.reason, "node_check_invalid");
});

test("服务固定错误码保留数值范围诊断，未知异常和伪造详细路径不泄露原文", () => {
  const { plan, architecture, schema } = fixture(true); Reflect.set(plan.application!.service!, "resources", { memoryMiB: 1 });
  const issues = rejected(plan, architecture, schema);
  assert.equal(issues[0]!.path, "plan.application.service.resources.memoryMiB"); assert.equal(issues[0]!.reason, "invalid_service_limits");
  assert.equal(issues[0]!.minimum, 32); assert.equal(issues[0]!.maximum, 8192);
  const error = Object.assign(new Error("PRIVATE_ERROR_BODY"), { reason: "PRIVATE_REASON", developmentIssue: { path: "plan.PRIVATE_FIELD", reason: "invalid_reference" } });
  const safe = submissionIssues(developmentPlan(), PLAN_SCHEMA, { root: "plan", error });
  assert.equal(safe[0]!.path, "plan"); assert.equal(safe[0]!.reason, "contract_invalid"); assert.doesNotMatch(JSON.stringify(safe), /PRIVATE_/);
});

test("JSON验收文本超限建议保留规模并使用夹具，普通文案及Node检查不提供无效修复入口", () => {
  const { plan, schema } = fixture();
  plan.summary = "文".repeat(4001); plan.cases[0]!.input = " ".repeat(12001);
  plan.cases[0]!.assertions[0]!.expectedJson = " ".repeat(60001);
  const issues = submissionIssues(plan, schema, { root: "plan", sdk: true });
  assert.match(issues.find((item) => item.path === "plan.summary")!.remedy, /缩短/);
  for (const path of ["plan.cases[0].input", "plan.cases[0].assertions[0].expectedJson"]) {
    const result = issues.find((item) => item.path === path && item.reason === "maxLength");
    assert.match(result!.remedy, /保留测试规模与预期.*声明式夹具.*不删减边界数据/);
  }
  plan.cases[0]!.kind = "node-check";
  const nodeIssues = submissionIssues(plan, schema, { root: "plan", sdk: true });
  assert.doesNotMatch(nodeIssues.find((item) => item.path === "plan.cases[0].input" && item.reason === "maxLength")!.remedy, /夹具/);
});

test("覆盖检查给出批准需求与验收编号，规划预检可以一次定位缺失映射", () => {
  const architecture = developmentArchitecture(), plan = developmentPlan(architecture);
  const removed = plan.cases.shift();
  let rejection;
  try { validatePlan(plan, { architecture }); } catch (error) { rejection = error; }
  assert.ok(rejection);
  const issues = submissionIssues(plan, PLAN_SCHEMA, { root: "plan", error: rejection, architecture });
  assert.ok(issues.some((item) => item.reason === "missing_coverage" && item.path === "plan.cases" && item.remedy.includes(removed!.acceptanceId)));
  const withoutArchitecture = submissionIssues(plan, PLAN_SCHEMA, { root: "plan", error: rejection });
  assert.equal(withoutArchitecture[0]!.reason, "missing_coverage");
});

test("规划JSON诊断只传解析器行列数字，不回显文件内容且拒绝伪造位置", () => {
  const error = Object.assign(new InputError("PRIVATE_BODY"), { reason: "planning_artifact_invalid",
    artifactIssue: { indexField: "caseFiles", fileIndex: 1, parseError: "json", location: { offset: 1433, line: 25, column: 17, extra: "PRIVATE_BODY" } } });
  const [result] = submissionIssues({}, PLAN_V2_SCHEMA, { root: "plan", error });
  assert.deepEqual(result!.location, { offset: 1433, line: 25, column: 17 });
  assert.equal(result!.path, "planningFiles.caseFiles[1]");
  assert.match(result!.remedy, /第 25 行.*第 17 列.*save_plan_json/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_BODY/);
  for (const location of [{ offset: "1433", line: 25, column: 17 }, { offset: -1, line: 25, column: 17 }, { offset: 1433, line: Infinity, column: 17 }]) {
    Reflect.set(error.artifactIssue, "location", location);
    assert.equal(submissionIssues({}, PLAN_V2_SCHEMA, { root: "plan", error })[0]!.location, undefined);
  }
});

test("结构化规划工具拒绝参数时反馈具体字段与收到的类型，隐藏参数正文", () => {
  const schema = { type: "object", properties: { path: { type: "string" }, value: { anyOf: [{ type: "object" }, { type: "array" }, { type: "string" }] } }, required: ["path", "value"], additionalProperties: false };
  const save = planningToolIssues({ path: "index.json", value: 7 }, schema, "save_plan_json");
  assert.equal(save.length, 1); assert.equal(save[0]!.path, "save_plan_json.value"); assert.equal(save[0]!.receivedType, "number");
  assert.match(save[0]!.remedy, /不接受数值/); assert.doesNotMatch(JSON.stringify(save), /PRIVATE_JSON_BODY/);
  const casesSchema = { type: "object", properties: { path: { type: "string" }, cases: PLAN_V2_SCHEMA.properties.cases }, required: ["path", "cases"], additionalProperties: false };
  const [batch] = planningToolIssues({ path: "cases.json", cases: "PRIVATE_JSON_BODY" }, casesSchema, "save_plan_cases");
  assert.equal(batch!.path, "save_plan_cases.cases"); assert.equal(batch!.receivedType, "string");
  assert.match(batch!.remedy, /cases须直接传非空JSON数组.*不要JSON.stringify成字符串/);
  assert.doesNotMatch(JSON.stringify(batch), /PRIVATE_JSON_BODY/);
  const updateSchema = { type: "object", properties: { path: { type: "string" }, updates: { type: "array", items: {
    type: "object", properties: { pointer: { type: "string" }, value: {} }, required: ["pointer", "value"], additionalProperties: false } } }, required: ["path", "updates"], additionalProperties: false };
  const variations: [unknown,string,string,RegExp][] = [
    ["PRIVATE_JSON_BODY", "update_plan_json.updates", "string", /更新数组/],
    [[{ pointer: 1, value: "safe" }], "update_plan_json.updates[0].pointer", "number", /JSON Pointer字符串/],
    [[{ pointer: "/0/input" }], "update_plan_json.updates[0].value", "missing", /必须提供value/],
    [["PRIVATE_JSON_BODY"], "update_plan_json.updates[0]", "string", /包含pointer和value的JSON对象/],
  ];
  for (const [updates, path, type, remedy] of variations) {
    const [result] = planningToolIssues({ path: "case.json", updates }, updateSchema, "update_plan_json");
    assert.equal(result!.path, path); assert.equal(result!.receivedType, type); assert.match(result!.remedy, remedy);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_JSON_BODY/);
  }
});

test("研发结构诊断提供当前字段类型、枚举和上限，联合结构保留嵌套位置", () => {
  const submit = { type: "object", properties: { indexPath: { type: "string" } }, required: ["indexPath"], additionalProperties: false };
  const [index] = submissionIssues({ indexPath: 7 }, submit, { root: "plan", sdk: true });
  assert.equal(index!.path, "plan.indexPath"); assert.equal(index!.expectedType, "string"); assert.equal(index!.receivedType, "number");
  const extra = submissionIssues({ indexPath: "index.json", schemaVersion: 3 }, submit, { root: "plan", sdk: true });
  assert.equal(extra[0]!.path, "plan"); assert.equal(extra[0]!.reason, "additionalProperties");
  assert.deepEqual(extra[0]!.allowedFields, ["indexPath"], "文件引用提交不能误按完整计划应用清单解释");
  const edit = { type: "object", properties: { changes: { type: "array", items: { type: "object", properties: {
    op: { type: "string", enum: ["add", "replace", "remove", "move"] }, localIndex: { type: "integer", maximum: 199 },
  }, required: ["op"], additionalProperties: false } } }, required: ["changes"], additionalProperties: false };
  const problems = planningToolIssues({ changes: [{ op: "PRIVATE_INVALID_OP", localIndex: 200 }] }, edit, "edit_plan_cases");
  assert.deepEqual(objectFields(problems.find((entry) => entry.reason === "enum")).allowedValues, ["add", "replace", "remove", "move"]);
  const maximum = problems.find((entry) => entry.path === "edit_plan_cases.changes[0].localIndex");
  assert.equal(maximum!.reason, "maximum"); assert.equal(objectFields(objectFields(maximum).constraints).maximum, 199);
  const branch = { type: "object", properties: { value: { anyOf: [{ type: "string" }, { type: "object", properties: {
    fixture: { type: "object", properties: { count: { type: "integer", minimum: 1 } }, required: ["count"], additionalProperties: false },
  }, required: ["fixture"], additionalProperties: false }] } }, required: ["value"], additionalProperties: false };
  const nested = planningToolIssues({ value: { fixture: { count: "PRIVATE_INVALID_COUNT" } } }, branch, "save_plan_json");
  assert.ok(nested.some((entry) => entry.path === "save_plan_json.value.fixture.count" && entry.expectedType === "integer" && entry.receivedType === "string"));
  assert.doesNotMatch(JSON.stringify([...problems, ...nested]), /PRIVATE_/u);
});

test("提交工具向模型反馈同份安全诊断，同时保存拒绝且不泄露原始异常或放宽预算", async () => {
  let options: ExecutionOptions | undefined;
  const architecture = developmentArchitecture(), record = { id: "dev_diagnostics", agentId: "diagnostics", architecture,
    architectureRef: { version: architecture.version, candidateHash: architecture.candidateHash }, phase: "planning", revision: 0 };
  const controller = Reflect.construct(DevelopmentController, [{ config: {}, cwd: "/tmp", dataDir: "/tmp",
    workspace: { workspacePath: async () => "/tmp" }, storage: { directory: async () => "/tmp" },
    store: { save: async (value: object) => ({ ...value, revision: Number(objectFields(value).revision) + 1, updatedAt: "fixture" }) },
    sessionFactory: async (input: ExecutionOptions) => { options = input; return { subscribe: () => () => {}, dispose() {} }; } }]);
  assert.ok(controller instanceof DevelopmentController);
  const ctx = { record, signal: new AbortController().signal, writes: Promise.resolve(), handles: new Set() };
  callFixture(controller.active.set, controller.active, [record.agentId, ctx]);
  const counter = { turns: 3 };
  const handle = await callFixture(controller.role, controller, [ctx, { kind: "planner", scope: {}, counter, limit: 12, validate() { throw new InputError("PRIVATE_ERROR_BODY"); } }]);
  handle.accepting = true;
  const tool = fixtureTools(options!.customTools).submit_development_plan!;
  await assert.rejects(tool.execute("rejected", developmentPlan()), (error) => {
    assert.ok(error instanceof InputError); assert.match(error.message, /plan \[contract_invalid\]/);
    assert.doesNotMatch(error.message, /PRIVATE_|Received arguments/); return true;
  });
  assert.equal(objectFields(objectFields(objectFields(record).submissionCounts).planner).rejected, 1); assert.equal(handle.submitted, false); assert.equal(counter.turns, 3);
  assert.doesNotMatch(JSON.stringify(objectFields(record).submissionAttempts), /PRIVATE_/);
  callFixture(controller.dispose, controller, [ctx, handle]);
  const semantic = fixture(); record.architecture = semantic.architecture;
  delete semantic.plan.cases[0]!.mocks; semantic.plan.summary = "PRIVATE_SUBMITTED_VALUE";
  Reflect.set(controller, "artifacts", { submit: async () => ({ plan: semantic.plan, snapshot: {} }), diagnose: async () => ({ diagnostics: { total: 0 } }) });
  const tools = ["save_plan_cases", "save_plan_json", "edit_plan_cases", "update_plan_json", "read_plan_diagnostics"].map(name => ({
    name, label: name, description: name, parameters: valueSchema(), async execute() { throw new Error("提交诊断不应改写规划材料"); },
  }));
  const next = await callFixture(controller.role, controller, [ctx, { kind: "planner", scope: {}, tools, counter, limit: 12,
    validate: (value: unknown) => validatePlan(value, { architecture: semantic.architecture }) }]);
  next.accepting = true;
  const semanticTool = fixtureTools(options!.customTools).submit_development_plan!;
  await assert.rejects(semanticTool.execute("semantic-rejected", { indexPath: "index.json" }), (error) => {
    assert.match(failureFields(error).message!, /plan\.cases\[0\]\.mocks \[required\]/);
    assert.match(failureFields(error).message!, /必填字段/); assert.doesNotMatch(failureFields(error).message!, /PRIVATE_/); return true;
  });
  assert.equal(objectFields(objectFields(objectFields(record).submissionCounts).planner).rejected, 2); assert.equal(next.submitted, false); assert.equal(counter.turns, 3);
  callFixture(controller.dispose, controller, [ctx, next]);
});

test("分组规划的应用字段错误保留原反馈，结构修好后内容退回独立计数", async t => {
  const { architecture, plan } = fixture(true);
  const record = { id: "dev_nested_diagnostics", agentId: "nested_diagnostics", architecture,
    architectureRef: { version: architecture.version, candidateHash: architecture.candidateHash }, phase: "planning", revision: 0,
    budgets: { corrections: 0, planRevisions: 0, integrationRepairs: 0 }, tasks: [], planAttempts: [] };
  const policy = callFixture(ensureDevelopmentPolicy, undefined, [record]);
  let options: ExecutionOptions | undefined;
  const controller = Reflect.construct(DevelopmentController, [{ config: {}, cwd: "/tmp", dataDir: "/tmp",
    workspace: { workspacePath: async () => "/tmp" }, storage: { directory: async () => "/tmp" },
    store: { save: async (value: object) => ({ ...value, revision: Number(objectFields(value).revision) + 1 }) },
    sessionFactory: async (input: ExecutionOptions) => { options = input; return { subscribe: () => () => {}, dispose() {} }; } }]);
  assert.ok(controller instanceof DevelopmentController);
  const ctx = { record, signal: new AbortController().signal, writes: Promise.resolve(), handles: new Set() };
  callFixture(controller.active.set, controller.active, [record.agentId, ctx]);
  const role = { kind: "planner", scope: { work: "planning_outline" }, counter: { turns: 1 }, limit: null,
    submission: { name: "submit_development_plan_part", schema: { type: "object", properties: { plan: PLAN_V3_SCHEMA }, required: ["plan"], additionalProperties: false }, instruction: "提交规划骨架" },
    validate: (input: unknown) => validatePlanningFragment(objectFields(input).plan, { architecture }) };
  let handle = await callFixture(controller.role, controller, [ctx, role]);
  t.after(() => { callFixture(controller.dispose, controller, [ctx, handle]); });
  const invalid = await callFixture(options!.rawInputValidators!.submit_development_plan_part!, undefined,
    [{ args: { plan: 42 }, toolCallId: "malformed" }]);
  assert.equal(invalid.valid, false); assert.equal(handle.reference.formatRecovery!.episodes[0]!.failures.length, 1);
  const { operations: _operations, ...serviceWithoutOperations } = plan.application!.service!;
  const incompletePlan = { ...plan, application: { ...plan.application!, service: serviceWithoutOperations } };
  handle.accepting = true;
  await assert.rejects(fixtureTools(options!.customTools).submit_development_plan_part!.execute("missing-operations", { plan: incompletePlan }), error => {
    assert.ok(error instanceof InputError);
    assert.match(error.message, /plan\.application\.service\.operations \[required\]/);
    assert.doesNotMatch(error.message, /plan\.application\.service \[additionalProperties\]/);
    return true;
  });
  assert.equal(handle.reference.formatRecovery!.episodes[0]!.failures.length, 2);
  assert.equal(handle.reference.formatRecovery!.episodes[0]!.corrections.length, 0);
  assert.deepEqual(policy.content, {}, "应用字段错误不能计入内容退回，也不能清除前一次格式错误");
  const reference = structuredClone(handle.reference);
  callFixture(controller.dispose, controller, [ctx, handle]);
  handle = await callFixture(controller.role, controller, [ctx, { ...role, counter: { turns: 0 } }]);
  assert.deepEqual(handle.reference, reference, "重开同一责任会话沿用已发生的计数");
  handle.accepting = true;
  const submit = fixtureTools(options!.customTools).submit_development_plan_part!;
  const wrongAssignment = structuredClone(plan);
  wrongAssignment.cases[0]!.taskId = plan.tasks[1]!.id;
  await assert.rejects(submit.execute("wrong-assignment", { plan: wrongAssignment }), /task_acceptance_mismatch/);
  assert.equal(policy.content.plan!.count, 1); assert.ok(handle.reference.formatRecovery!.episodes[0]!.closed);
  await submit.execute("corrected", { plan });
  assert.equal(handle.submitted, true); assert.equal(policy.content.plan!.count, 1);
});

test("验收覆盖契约冲突在研发诊断中透传缺失需求编号与处置方向，不吞成泛化的contract_invalid或泄露原文", () => {
  const { plan, architecture, schema } = fixture();
  architecture.requirements = [{ id: "task", text: "核心任务" }, { id: "deliverable", text: "交付物" }];
  Object.assign(architecture.design, { interaction: { page: false, operations: true },
    acceptance: [{ id: "acc_1", kind: "success", input: "x", expected: "y",
      requirementIds: ["task", "deliverable"], verification: { stage: "runtime", owner: "conversation", adapterId: "conversation" } }] });
  plan.tasks = [{ id: "t1", title: "任务", description: "执行", requirementIds: ["task", "deliverable"], acceptanceIds: ["acc_1"], dependsOn: [], files: ["main.mjs"] }];
  plan.cases = [{ id: "c1", taskId: "t1", acceptanceId: "acc_1", kind: "action", actionId: "run", mocks: [], input: "{}", assertions: [{ path: "", expectedJson: "{}" }] }];
  let coverageError: unknown;
  try { validatePlan(plan, { architecture }); } catch (error) { coverageError = error; }
  assert.ok(coverageError);
  const coverageIssues = submissionIssues(plan, schema, { root: "plan", error: coverageError, architecture });
  assert.equal(coverageIssues[0]!.path, "plan");
  assert.equal(coverageIssues[0]!.reason, "architecture_acceptance_conflict");
  assert.deepEqual(coverageIssues[0]!.missingReferences, ["task", "deliverable"]);
  assert.match(coverageIssues[0]!.remedy, /task.*deliverable/);
  assert.match(coverageIssues[0]!.remedy, /submit_development_blocker/);

  const pageArch = structuredClone(architecture);
  Object.assign(pageArch.design, { interaction: { page: true, operations: false },
    acceptance: [{ id: "acc_page", kind: "success", input: "x", expected: "y",
      requirementIds: ["task", "deliverable"], verification: { stage: "development", owner: "generated-code", adapterId: "page-resources" } }] });
  const pagePlan = structuredClone(plan);
  pagePlan.application!.page = { entrypoint: "ui/index.html", resources: [{ path: "ui/index.html", sha256: "" }],
    browserChecks: [{ kind: "click", selector: "#go" }, { kind: "assert-visible", selector: "#out" }] };
  pagePlan.tasks[0]!.acceptanceIds = ["acc_page"];
  pagePlan.tasks[0]!.files = ["main.mjs", "ui/index.html", "checks/page.mjs"];
  pagePlan.cases = [{ id: "c1", taskId: "t1", acceptanceId: "acc_page", kind: "node-check", entrypoint: "checks/page.mjs", input: "", assertions: [{ path: "", expectedJson: "true" }] }];
  let pageActionError: unknown;
  try { validatePlanningFragment({ ...pagePlan, cases: [] }, { architecture: pageArch }); } catch (error) { pageActionError = error; }
  assert.ok(pageActionError);
  const pageActionIssues = submissionIssues(pagePlan, schema, { root: "plan", error: pageActionError, architecture: pageArch });
  assert.equal(pageActionIssues[0]!.path, "plan.application.actions");
  assert.equal(pageActionIssues[0]!.reason, "acceptance_action_missing");
  assert.match(pageActionIssues[0]!.remedy, /actions.*\[\]/);
  assert.match(pageActionIssues[0]!.remedy, /submit_development_blocker/);

  const pageDodgedArch = structuredClone(pageArch);
  pageDodgedArch.design.acceptance[0]!.verification = { stage: "runtime", owner: "conversation", adapterId: "conversation" };
  let pageDodgedError: unknown;
  try { validatePlanningFragment({ ...pagePlan, cases: [] }, { architecture: pageDodgedArch }); } catch (error) { pageDodgedError = error; }
  assert.ok(pageDodgedError);
  const pageDodgedIssues = submissionIssues(pagePlan, schema, { root: "plan", error: pageDodgedError, architecture: pageDodgedArch });
  assert.equal(pageDodgedIssues[0]!.path, "plan");
  assert.equal(pageDodgedIssues[0]!.reason, "architecture_acceptance_conflict");
  assert.deepEqual(pageDodgedIssues[0]!.missingReferences, ["task", "deliverable"]);
  assert.match(pageDodgedIssues[0]!.remedy, /page-resources.*action/);
  assert.match(pageDodgedIssues[0]!.remedy, /submit_development_blocker/);

  const forged = Object.assign(new InputError("验收验证契约无效：实际操作及其任务、交付要求必须有研发动作验收，不能全部转成宿主或运行期待验"), {
    validationIssue: { path: "PRIVATE_PATH", reason: "missing_coverage", missingReferences: ["task", "PRIVATE_FORGED_ID"] },
  });
  const sanitized = submissionIssues(plan, schema, { root: "plan", error: forged, architecture });
  assert.equal(sanitized[0]!.reason, "architecture_acceptance_conflict");
  assert.deepEqual(sanitized[0]!.missingReferences, ["task"]);
  assert.doesNotMatch(JSON.stringify(sanitized), /PRIVATE_/);
});
