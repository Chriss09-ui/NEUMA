import type { ServiceRunOptions, IsolationProbe, ProgressOptions } from "../services/service-port.mjs";
import type { DevelopmentCase, DevelopmentApplication, DevelopmentService, FixtureMetadata } from "../contracts/development.mjs";
import type { JsonValue, UnknownRecord } from "../contracts/json.mjs";
import type { DevelopmentSnapshot } from "./development-workspace.mjs";
import type { DevelopmentExecutor, IsolationAvailability } from "./development-executor.mjs";
import { objectFields, errorField } from "../runtime/type-boundary.mjs";
import { repairableDevelopmentResult } from "./development-failures.mjs";
export interface ManagedVerificationRunner {
  probe(options: { language: string; host: string; signal?: AbortSignal | undefined }): Promise<IsolationProbe>;
  prepare(options: ProgressOptions & { agentId: string; deliveryVersion: string; manifest: DevelopmentService; codeDir: string }): Promise<unknown>;
  getRecord?(options: { agentId: string; deliveryVersion: string }): Promise<{ sourceHash: string; manifestHash: string }>;
  run(options: ServiceRunOptions): Promise<{ status: string; output?: unknown; reason?: string | undefined }>;
  stop(options: { agentId: string; deliveryVersion: string; scopeId: string; persist?: boolean }): Promise<unknown>;
}
interface ManagedCaseResult { caseId: string; status: string; reason: string | undefined; [key: string]: unknown }
interface ManagedVerificationReport { status: string; codeHash: string | null; results: ManagedCaseResult[]; stateful: boolean; evidenceMode: string;
  connectionVerified: boolean; browserVerified: boolean; pageResourcesChecked: boolean; pageResourceIssues?: PageResourceFormIssue[]; servicePrepared: boolean; summary: string | undefined; reason?: string;
  runtime?: { language: string; host: string; manifestHash: string } }
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { inspectDevelopmentCode } from "./development-workspace.mjs";
import { pageResourceFormFailure, type PageResourceFormIssue } from "./page-resource-forms.mjs";
import { validateApplicationManifest, validateActionInput, validateActionOutput } from "../applications/application-contract.mjs";
import { hashServiceManifest } from "../services/service-contract.mjs";
import { WorkflowController } from "../services/workflow-controller.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveTestJson, resolveCaseValues, inputContractRejection, inputContractMeasurement } from "./development-fixtures.mjs";

const matches = (actual: unknown, assertion: { path: string; value: unknown }) => {
  if (assertion.path !== "") for (const part of assertion.path.split(".")) {
    if (["__proto__", "prototype", "constructor"].includes(part) || actual === null
      || typeof actual !== "object" || !Object.hasOwn(actual, part)) return false;
    actual = objectFields(actual)[part];
  }
  return isDeepStrictEqual(actual, assertion.value);
};
export { matches as matchesDevelopmentAssertion };

export async function verifyManagedApplication({ services, executor, agentId, snapshot, application: applicationInput, cases,
  validateResources = true, stateful = false, signal, reviewProbe, allowNetwork, beforeDownload }: ProgressOptions & { services: ManagedVerificationRunner; executor?: Partial<Pick<DevelopmentExecutor, "run">>; agentId: string; snapshot: Pick<DevelopmentSnapshot, "path" | "hash" | "files">; application?: unknown; cases: DevelopmentCase[]; validateResources?: boolean; stateful?: boolean; reviewProbe?: true }): Promise<ManagedVerificationReport> {
  let application: DevelopmentApplication & { service: DevelopmentService };
  const report: ManagedVerificationReport = { status: "not_run", codeHash: snapshot?.hash ?? null, results: [], stateful,
    evidenceMode: "mock_capabilities", connectionVerified: false, browserVerified: false,
    pageResourcesChecked: validateResources, servicePrepared: false, summary: "没有实际执行服务验收" };
  const scopes = new Set<string>();
  const cleanupFailures: unknown[] = [];
  let deliveryVersion: string | undefined, workflowDirectory: string | undefined;
  const controllers: WorkflowController[] = [];
  try {
    validateApplicationManifest(applicationInput, { ...(validateResources ? { snapshot } : {}), allowUnverified: true });
    if (objectFields(applicationInput).runtime !== "managed-service") throw new Error("invalid_service_application");
    application = applicationInput as DevelopmentApplication & { service: DevelopmentService };
    const code = snapshot && await inspectDevelopmentCode(snapshot.path);
    if (!code || code.hash !== snapshot.hash) throw new Error("snapshot_changed");
    if (!Array.isArray(cases) || !cases.length || cases.length > 200
      || new Set(cases.map((item) => item.id)).size !== cases.length) throw new Error("invalid_cases");
    if (validateResources || cases.some(item => item.kind === "node-check")) {
      const failure = pageResourceFormFailure(application.page, code.contents);
      if (failure) return { ...report, status: "failed", ...failure };
    }
    const resolvedCases = new Map<string, { input?: unknown; mocks?: { capability: string; args: JsonValue; value: JsonValue }[]; assertions: { path: string; value: JsonValue }[]; fixtures?: (FixtureMetadata & { field: string })[] }>(), fixtureBudget = { bytes: 0 };
    for (const item of cases) {
      if (item.kind !== undefined && !["action", "node-check", "input-rejection"].includes(item.kind)) throw new Error("invalid_case_kind");
      if (!Array.isArray(item.assertions) || (!reviewProbe && !item.assertions.length) || item.assertions.length > 100) throw new Error("invalid_assertions");
      for (const assertion of item.assertions) {
        if (typeof assertion.path !== "string" || assertion.path.split(".").some((part) => ["__proto__", "prototype", "constructor"].includes(part)))
          throw new Error("invalid_assertion_path");
        if (item.kind === "node-check" && typeof assertion.expectedJson !== "string") throw new Error("invalid_node_check");
      }
      resolvedCases.set(item.id, item.kind === "node-check"
        ? { assertions: item.assertions.map(({ path, expectedJson }) => ({ path, value: resolveTestJson(expectedJson, { signal }).value })) }
        : resolveCaseValues(item, { maxInputBytes: 1024 * 1024, signal, fixtureBudget }));
      if (item.workflowInputs !== undefined) {
        if (!Array.isArray(item.workflowInputs) || item.workflowInputs.length > 100 || new Set(item.workflowInputs.map((reply) => reply.stepId)).size !== item.workflowInputs.length) throw new Error("invalid_workflow_inputs");
        for (const reply of item.workflowInputs) {
          if (!reply || typeof reply.stepId !== "string" || typeof reply.inputJson !== "string" || Object.keys(reply).some((key) => !["stepId", "inputJson"].includes(key))) throw new Error("invalid_workflow_inputs");
          JSON.parse(reply.inputJson);
        }
      }
    }
    deliveryVersion = "verification_" + snapshot.hash + "_" + hashServiceManifest(application.service).slice(0, 24);
    if (cases.some((item) => !["input-rejection", "node-check"].includes(item.kind ?? ""))) {
      const availability = await services.probe({ language: application.service.language, host: application.service.host, signal });
      if (!availability.available) return { ...report, summary: availability.reason,
        results: cases.map((item) => ({ caseId: item.id, status: "not_run", reason: availability.reason })) };
      if (reviewProbe) {
        const prepared = await services.getRecord?.({ agentId, deliveryVersion }).catch((error: unknown) => {
          if (errorField(error, "reason") === "service_not_prepared") return undefined;
          throw error;
        });
        if (prepared?.sourceHash !== snapshot.hash || prepared.manifestHash !== hashServiceManifest(application.service))
          return { ...report, reason: "probe_service_not_prepared", summary: "缺少与冻结快照匹配的本地验证工件" };
      } else await services.prepare({ agentId, deliveryVersion, manifest: application.service, codeDir: snapshot.path, signal, allowNetwork, beforeDownload });
      report.servicePrepared = true;
    }
    const sharedScope = "verification:" + randomUUID();
    for (const item of cases) {
      signal?.throwIfAborted();
      let run: { status: string; output?: unknown; reason?: string | undefined }, workflowEvidence: UnknownRecord | undefined, rejectionEvidence: UnknownRecord | undefined; const mockCalls: { capability: string; mocked: boolean }[] = [];
      const resolved = resolvedCases.get(item.id)!;
      if (item.kind === "node-check") {
        if (!application.page || typeof item.input !== "string" || Object.hasOwn(item, "actionId") || Object.hasOwn(item, "mocks")
          || !snapshot.files.some((file) => file.path === item.entrypoint)
          || application.page.resources.some((resource) => resource.path === item.entrypoint)
          || item.entrypoint === application.entrypoint) throw new Error("invalid_node_check");
        run = await executor!.run!({ codeDir: snapshot.path, entrypoint: item.entrypoint!, input: item.input, signal });
      } else {
        const action = application.service.operations.find((entry) => entry.id === item.actionId);
        if (!action || Object.hasOwn(item, "entrypoint") || !Array.isArray(item.mocks)) throw new Error("invalid_action_case");
        if (item.kind === "input-rejection") {
          if (item.mocks.length || item.workflowInputs?.length) throw new Error("invalid_input_rejection_case");
          const output = inputContractRejection(action, resolved.input, { target: item.inputTarget });
          run = { status: output.rejected ? "passed" : "failed", output, reason: output.rejected ? "" : "input_was_accepted" };
          rejectionEvidence = { kind: "input-rejection", stage: "input-validation", actionExecuted: false, evidenceMode: "input_contract",
            admission: inputContractMeasurement(action, resolved.input, { target: item.inputTarget }) };
        } else {
        const input = validateActionInput(action, resolved.input);
        const remaining = structuredClone(resolved.mocks!);
        let unexpected = false;
        const scopeId = stateful ? sharedScope : "verification:" + randomUUID();
        scopes.add(scopeId);
        const capabilityHandler = async (capability: string, args: unknown) => {
            const index = remaining.findIndex((mock) => mock.capability === capability && isDeepStrictEqual(mock.args, args));
            if (index < 0) { unexpected = true; throw new Error("unconfigured_test_capability"); }
            const [mock] = remaining.splice(index, 1);
            mockCalls.push({ capability, mocked: true });
            return structuredClone(mock!.value);
          };
        if (application.service.workflow?.entryActionId === item.actionId) {
          workflowDirectory ??= await mkdtemp(join(tmpdir(), "neuma-workflow-verification-"));
          const workflow = new WorkflowController({ rootDir: workflowDirectory,
            runAction: (request) => services.run({ ...request, signal, capabilityHandler, persist: false }) });
          controllers.push(workflow);
          const replies = structuredClone(item.workflowInputs ?? []);
          let record = await workflow.start({ agentId, deliveryVersion, scopeId, definition: application.service.workflow, input, signal });
          while (record.status === "waiting_input" && replies.length) {
            const reply = replies.shift();
            if (!reply || reply.stepId !== record.waiting!.stepId) throw new Error("workflow_input_order_mismatch");
            record = await workflow.resume({ id: record.id, input: JSON.parse(reply.inputJson), signal });
          }
          workflowEvidence = { definitionHash: record.definitionHash, status: record.status, completedSteps: record.steps.filter((step) => step.status === "completed").map((step) => step.id), batchItems: record.steps.reduce((sum, step) => sum + step.items.length, 0) };
          if (record.status === "completed" && !replies.length) {
            const entries = await Promise.all(application.service.workflow!.outputs.map(async (id) => [id, await workflow.readResult(record, record.resultRefs[id])]));
            run = { status: "passed", output: entries.length === 1 ? entries[0]![1] : Object.fromEntries(entries) };
          } else run = { status: ["interrupted", "needs_review"].includes(record.status) ? "error" : "failed", output: null,
            reason: replies.length ? "unused_workflow_input_fixtures" : record.status === "waiting_input" ? "workflow_input_fixture_missing" : record.reason ?? `workflow_${record.status}` };
        } else {
          if (item.workflowInputs?.length) throw new Error("unexpected_workflow_input_fixtures");
          run = await services.run({ agentId, deliveryVersion, scopeId, actionId: item.actionId!, input, signal, persist: false, capabilityHandler });
        }
        if (!stateful) {
          try { await services.stop({ agentId, deliveryVersion, scopeId, persist: false }); scopes.delete(scopeId); }
          catch (error) { cleanupFailures.push(error); }
        }
        if (run.status === "passed") {
          try { validateActionOutput(action, run.output); }
          catch { run = { ...run, status: "failed", reason: "action_output_schema_mismatch" }; }
          if (remaining.length || unexpected) run = { ...run, status: "failed", reason: unexpected ? "unconfigured_test_capability" : "unused_capability_mocks" };
        }
        }
      }
      const result: ManagedCaseResult = { caseId: item.id, ...(item.taskId === undefined ? {} : { taskId: item.taskId }), acceptanceId: item.acceptanceId,
        ...(item.actionId === undefined ? {} : { actionId: item.actionId }), status: run.status, reason: run.reason ?? "", mockCalls, ...(workflowEvidence ? { workflow: workflowEvidence } : {}),
        ...(item.kind === "node-check" ? { kind: "node-check", entrypoint: item.entrypoint!, evidenceMode: "node_check", browserVerified: false } : {}),
        ...rejectionEvidence, ...(!rejectionEvidence && item.kind !== "node-check" && run.status === "passed" ? { actionExecuted: true } : {}),
        ...(resolved.fixtures ? { fixtures: resolved.fixtures } : {}),
        ...(run.output === undefined ? {} : { actual: run.output }), expected: resolved.assertions };
      if (run.status === "passed" && resolved.assertions.some((assertion) => !matches(run.output, assertion))) {
        result.status = "failed"; result.reason = "assertion_mismatch";
      }
      report.results.push(result);
    }
    signal?.throwIfAborted();
    if ((await inspectDevelopmentCode(snapshot.path)).hash !== snapshot.hash) throw new Error("snapshot_changed");
    signal?.throwIfAborted();
    report.status = report.results.some((item) => item.status === "error") ? "error"
      : report.results.some((item) => item.status === "failed") ? "failed"
        : report.results.some((item) => item.status !== "passed") ? "not_run" : "passed";
    report.summary = report.results.filter((item) => item.status === "passed").length + "/" + cases.length + " 条服务验收通过";
    report.runtime = { language: application.service.language, host: application.service.host, manifestHash: hashServiceManifest(application.service) };
    return report;
  } catch (error) {
    const reason = /^[a-z_]{1,80}$/.test(String(errorField(error, "reason") ?? "")) ? String(errorField(error, "reason")) : "service_verification_failed";
    if (!signal?.aborted && repairableDevelopmentResult({ status: "error", reason }) && !report.results.length)
      return { ...report, status: "error", reason, summary: "生成服务代码未完成本轮执行，需要修复后重新验收",
        results: cases.map(item => ({ caseId: item.id, ...(item.taskId === undefined ? {} : { taskId: item.taskId }), status: "error", reason })) };
    return { ...report, status: "error", summary: signal?.aborted ? "服务验收已取消" : "服务验收未完成；运行环境、契约或执行结果需要检查",
      reason };
  } finally {
    const closed = await Promise.allSettled(controllers.map(async (controller) => controller.close({ permanent: true })));
    for (const result of closed) if (result.status === "rejected") cleanupFailures.push(result.reason);
    if (deliveryVersion) {
      const version = deliveryVersion;
      const stopped = await Promise.allSettled([...scopes].map(async (scopeId) => services.stop({ agentId, deliveryVersion: version, scopeId, persist: false })));
      for (const result of stopped) if (result.status === "rejected") cleanupFailures.push(result.reason);
    }
    try { if (workflowDirectory) await rm(workflowDirectory, { recursive: true, force: true }); }
    catch (error) { cleanupFailures.push(error); }
    if (cleanupFailures.length) throw cleanupFailures[0];
  }
}
