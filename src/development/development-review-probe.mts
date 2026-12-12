import { StringDecoder } from "node:string_decoder";
import type { DevelopmentCase, DevelopmentPlan } from "../contracts/development.mjs";
import type { NeumaTool } from "../runtime/execution-port.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import { validateActionInput } from "../applications/application-contract.mjs";
import { InputError } from "../requirements/core.mjs";
import type { DevelopmentController } from "./development.mjs";
import type { DevelopmentContext, DevelopmentRunRecord } from "./development-controller-types.mjs";
import { hashValue } from "./development-contract.mjs";
import type { DevelopmentSnapshot } from "./development-workspace.mjs";

const inputLimit = 16 * 1024, outputLimit = 4 * 1024, inputExcerptLimit = 512;
const limitFor = (groupId: string) => groupId === "single" ? 6 : 3;
const digest = /^[a-f0-9]{64}$/u;
type Status = "passed" | "failed" | "not_run" | "error" | "rejected";
const statuses = new Set<Status>(["passed", "failed", "not_run", "error", "rejected"]);
interface ProbeBinding { subjectHash: string; groupId: string; codeHash: string }
export interface ReviewProbeReceipt {
  actionId: string | null; inputHash: string; inputBytes: number; inputExcerpt: string;
  status: Status; reason: string; outputBytes: number; outputExcerpt: string | null;
}
export interface ReviewProbeCheckpoint extends ProbeBinding { version: 1; receipts: ReviewProbeReceipt[]; hash: string }
type Observation = Pick<ReviewProbeReceipt, "status" | "reason" | "outputExcerpt" | "outputBytes">;
const emptyObservation = (status: Status, reason: string): Observation => ({ status, reason, outputExcerpt: null, outputBytes: 0 });

export function probeExcerpt(value: string, bytes: number) {
  return Buffer.byteLength(value) <= bytes ? value : new StringDecoder("utf8").write(Buffer.from(value).subarray(0, bytes));
}
export function readReviewProbeCheckpoint(key: string, checkpoint: ReviewProbeCheckpoint) {
  if (!checkpoint || typeof checkpoint !== "object") throw new InputError("研发评审探针记录无效。");
  const { hash, ...body } = checkpoint, { subjectHash, groupId, codeHash, receipts } = body;
  if (body.version !== 1 || Object.keys(body).sort().join() !== "codeHash,groupId,receipts,subjectHash,version" || !digest.test(subjectHash) || !digest.test(codeHash)
    || !/^(?:single|review_(?:0|[1-9]\d?))$/u.test(groupId) || key !== hashValue({ subjectHash, groupId, codeHash })
    || !Array.isArray(receipts) || receipts.length > limitFor(groupId)
    || receipts.some(row => !row || Object.keys(row).sort().join() !== "actionId,inputBytes,inputExcerpt,inputHash,outputBytes,outputExcerpt,reason,status"
      || !statuses.has(row.status) || !digest.test(row.inputHash) || !(row.actionId === null || typeof row.actionId === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/u.test(row.actionId))
      || typeof row.reason !== "string" || Buffer.byteLength(row.reason) > 256
      || !Number.isSafeInteger(row.inputBytes) || row.inputBytes < 0 || row.inputBytes > inputLimit || typeof row.inputExcerpt !== "string"
      || Buffer.byteLength(row.inputExcerpt) > Math.min(inputExcerptLimit, row.inputBytes)
      || !Number.isSafeInteger(row.outputBytes) || row.outputBytes < 0 || !(row.outputExcerpt === null ? row.outputBytes === 0
        : typeof row.outputExcerpt === "string" && Buffer.byteLength(row.outputExcerpt) <= Math.min(outputLimit, row.outputBytes)))
    || new Set(receipts.map(row => JSON.stringify([row.actionId, row.inputHash]))).size !== receipts.length || hash !== hashValue(body))
    throw new InputError("研发评审探针回执与原对象、分组或快照不一致。");
  return receipts;
}

export function reviewerProbeReceipts(record: DevelopmentRunRecord, binding: ProbeBinding) {
  const key = hashValue(binding), saved = record.reviewProbes?.[key];
  return saved ? readReviewProbeCheckpoint(key, saved) : [];
}

function businessStatus({ outputExcerpt, outputBytes }: ReviewProbeReceipt) {
  if (outputExcerpt === null || Buffer.byteLength(outputExcerpt) !== outputBytes) return null;
  let output: unknown;
  try { output = JSON.parse(outputExcerpt); } catch { return null; }
  const fields = objectFields(output);
  const states = ["status", "mode", "outcome"].flatMap(field => {
    const value = fields[field];
    return typeof value === "string" && value.trim() ? [{ field, value }] : [];
  });
  return states.length === 1 ? states[0] : null;
}

export async function developmentReviewTools(controller: DevelopmentController, ctx: DevelopmentContext, mode: string, subjectHash: string,
  groupId: string, plan: DevelopmentPlan, snapshot?: DevelopmentSnapshot): Promise<NeumaTool[]> {
  if (!snapshot) return [];
  const readers = await controller.workspace.snapshotTools(snapshot, ctx.record.agentId);
  if (mode !== "task" && mode !== "integration") return readers;
  const binding = { subjectHash, groupId, codeHash: snapshot.hash }, key = hashValue(binding), textInput = plan.runtime === "node-json";
  const reviewSubject = ctx.record.pendingReview?.subjectHash;
  const result = (status: Status, fields: object) => ({ content: [{ type: "text" as const,
    text: JSON.stringify({ readOnly: true, formalAcceptance: false, codeHash: snapshot.hash, ok: status === "passed", status, ...fields }) }], details: {} });
  const display = (receipt: ReviewProbeReceipt) => result(receipt.status, { ...receipt,
    statusMeaning: "passed 仅表示执行与契约检查通过，本次无业务断言。businessStatus 只展示原始值，null 表示未知。",
    businessStatus: businessStatus(receipt) });
  const persist = async (receipts: ReviewProbeReceipt[]) => {
    controller.guard(ctx);
    const pending = ctx.record.pendingReview;
    if (!pending || pending.subjectHash !== reviewSubject || pending.codeHash !== snapshot.hash || pending.mode !== mode)
      throw new InputError("探针与待完成的代码评审不一致。");
    const body = { version: 1 as const, ...binding, receipts }, hash = hashValue(body);
    (ctx.record.reviewProbes ??= {})[key] = { ...body, hash };
    (pending.probeHashes ??= {})[key] = hash;
    await controller.save(ctx);
  };
  return [...readers, { name: "probe_action", label: "只读探测冻结代码",
    description: `在无网络、无用户数据的隔离环境探测一个输入（最多16 KiB），本组最多${limitFor(groupId)}次。仅为只读评审证据，不是正式验收。`,
    parameters: { type: "object", additionalProperties: false, properties: textInput ? { input: { type: "string" } }
      : { actionId: { type: "string" }, input: { description: "已声明动作的 JSON 输入值" } }, required: textInput ? ["input"] : ["actionId", "input"] },
    executionMode: "sequential", execute: async (_id, value, toolSignal) => {
      controller.guard(ctx);
      const args = objectFields(value), action = plan.application?.actions.find(row => row.id === args.actionId);
      if (Object.keys(args).some(name => name !== "input" && (textInput || name !== "actionId")) || !Object.hasOwn(args, "input"))
        return result("rejected", { reason: "invalid_probe_arguments" });
      if (!textInput && !action) return result("rejected", { reason: "undeclared_action" });
      let input: unknown;
      try { input = textInput ? args.input : JSON.stringify(args.input); }
      catch { return result("rejected", { reason: "invalid_probe_input" }); }
      if (typeof input !== "string") return result("rejected", { reason: "invalid_probe_input" });
      const inputBytes = Buffer.byteLength(input);
      if (inputBytes > inputLimit) return result("rejected", { reason: "input_byte_limit", limitBytes: inputLimit });
      const inputHash = hashValue(input), actionId = action?.id ?? null;
      const receipts = reviewerProbeReceipts(ctx.record, binding);
      const saved = receipts.find(row => row.actionId === actionId && row.inputHash === inputHash);
      if (saved) return display(saved);
      if (receipts.length >= limitFor(groupId)) return result("rejected", { reason: "probe_limit", limit: limitFor(groupId) });
      // Reserve before executing. A crash leaves an explicit unknown outcome and consumes the original slot.
      const receipt: ReviewProbeReceipt = { actionId, inputHash, inputBytes, inputExcerpt: probeExcerpt(input, inputExcerptLimit),
        status: "not_run", reason: "probe_interrupted", outputExcerpt: null, outputBytes: 0 };
      const slot = receipts.length;
      await persist([...receipts, receipt]);
      const deadline = AbortSignal.timeout(8000), signal = AbortSignal.any([ctx.signal, deadline, ...(toolSignal ? [toolSignal] : [])]);
      const sample: DevelopmentCase = { id: "review_probe", acceptanceId: "review_probe", input, assertions: [], mocks: [],
        ...(action ? { kind: "action", actionId: action.id } : {}) };
      const observe = async (): Promise<Observation> => {
        let checked: DevelopmentSnapshot;
        try { checked = await controller.workspace.validateSnapshot(snapshot, ctx.record.agentId); }
        catch { return emptyObservation("error", "probe_snapshot_invalid"); }
        if (action) try { validateActionInput(action, args.input); }
        catch { return emptyObservation("rejected", "action_input_rejected"); }
        try {
          const report = await controller.verifyExecution(ctx, { snapshot: checked, entrypoint: plan.entrypoint, runtime: plan.runtime,
            application: plan.application, cases: [sample], stateful: false, validateResources: false, reviewProbe: true, signal });
          const row = report.results.find(row => row.caseId === sample.id);
          if (report.codeHash !== snapshot.hash) return emptyObservation("error", "snapshot_changed");
          const reason = probeExcerpt(String(objectFields(report).reason || report.summary || "probe_execution_error"), 256);
          if (!row || row.status !== report.status) return emptyObservation(report.status === "not_run" ? "not_run" : "error", reason);
          const status = row.status as Status;
          if (!statuses.has(status)) return emptyObservation("error", "invalid_probe_result");
          const output = JSON.stringify(objectFields(row).actual);
          if (status === "passed" && output === undefined) return emptyObservation("error", "probe_output_missing");
          return { status, reason: probeExcerpt(String(row.reason || (status === "passed" ? "" : reason)), 256),
            outputExcerpt: output === undefined ? null : probeExcerpt(output, outputLimit), outputBytes: output === undefined ? 0 : Buffer.byteLength(output) };
        } catch { return emptyObservation("error", "probe_execution_error"); }
      };
      const observation = await observe();
      ctx.signal.throwIfAborted(); toolSignal?.throwIfAborted();
      const completed = { ...receipt, ...(deadline.aborted ? emptyObservation("error", "probe_timeout") : observation) };
      const updated = [...reviewerProbeReceipts(ctx.record, binding)]; updated[slot] = completed;
      await persist(updated);
      return display(completed);
    } }];
}
