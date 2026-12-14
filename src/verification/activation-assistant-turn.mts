import type { ApplicationService } from "../applications/application-service.mjs";
import type { ExecutionOptions, ExecutionSession, SessionMessage } from "../runtime/execution-port.mjs";
import { InputError } from "../requirements/core.mjs";
import { safeDiagnosticText } from "../projects/project-diagnostics.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";

export const ASSISTANT_TIMEOUT_MS = 45_000;
const MODEL_REQUEST_LIMIT = 4;
const requestLimitMessage = `一轮对话最多 ${MODEL_REQUEST_LIMIT} 次模型请求，含自动重试和动作后的回复。`;
const actionLimitMessage = "一轮对话只能执行一次应用动作。";
const actionTool = "run_application_action";
export interface CandidateRequestTrace {
  requestIndex: number; retryAttempt: number; tools: (typeof actionTool | "unregistered")[];
  status: "pending" | "stop" | "toolUse" | "length" | "error" | "aborted" | "blocked" | "timeout";
  actionStatus?: "running" | "completed" | "failed" | "incomplete" | "returned" | "aborted" | "timeout";
  actionBlocked?: true;
  toolError?: true;
}
export class CandidateAssistantMismatch extends InputError {}
export type CandidateSessionFactory = (options: Pick<ExecutionOptions, "cwd" | "dataDir" | "customTools" | "onModelCall">) => Promise<ExecutionSession>;

function recordTool(row: CandidateRequestTrace, tool: string) {
  const name = tool === actionTool ? actionTool : "unregistered";
  if (!row.tools.includes(name)) row.tools.push(name);
}

function recordMessage(row: CandidateRequestTrace, message: SessionMessage) {
  const reason = message.stopReason;
  if (reason === "stop" || reason === "toolUse" || reason === "length" || reason === "error" || reason === "aborted") row.status = reason;
  if (Array.isArray(message.content)) for (const part of message.content) {
    if (part.type === "toolCall") recordTool(row, part.name);
  }
}

function taskStatus(status: unknown) {
  return status === "completed" || status === "failed" ? status : "incomplete";
}

// A later model call can fail before the task-store check. Reading the tool receipt for diagnostics must not change its result.
function receiptStatus(text?: string) {
  if (!text) return "returned";
  try { return taskStatus(objectFields(JSON.parse(text)).status); }
  catch { return "returned"; }
}

export async function runCandidateAssistant(application: ApplicationService, id: string, prompt: string, envelope: unknown,
  directory: string, openSession: CandidateSessionFactory, parent: AbortSignal, candidateActionFailed: () => boolean,
  requestTrace: CandidateRequestTrace[] = []) {
  const deadline = AbortSignal.timeout(ASSISTANT_TIMEOUT_MS);
  const signal = AbortSignal.any([parent, deadline]);
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => { stop = () => reject(signal.reason); });
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([executeTurn(application, id, prompt, envelope, directory, openSession, signal, candidateActionFailed, requestTrace, stopped), stopped]);
  } catch (error) {
    const row = requestTrace.at(-1);
    const status = deadline.aborted ? "timeout" : signal.aborted ? "aborted" : "error";
    if (row?.status === "pending") row.status = status;
    if (row?.actionStatus === "running") row.actionStatus = status === "error" ? "failed" : status;
    const message = deadline.aborted ? `候选助手在 ${ASSISTANT_TIMEOUT_MS / 1000} 秒内未完成一轮对话。`
      : error instanceof InputError ? safeDiagnosticText(error.message) : "候选助手未能完成本轮模型回复，请检查工作模型和动作回执。";
    const failure = !signal.aborted && error instanceof CandidateAssistantMismatch ? new CandidateAssistantMismatch(message) : new InputError(message);
    throw Object.assign(failure, { requestTrace: structuredClone(requestTrace) });
  } finally { signal.removeEventListener("abort", stop); }
}

async function executeTurn(application: ApplicationService, id: string, prompt: string, envelope: unknown,
  directory: string, openSession: CandidateSessionFactory, signal: AbortSignal, candidateActionFailed: () => boolean,
  requestTrace: CandidateRequestTrace[], stopped: Promise<never>) {
  signal.throwIfAborted();
  const { context, prompt: pageContext } = await application.conversationContext(id, envelope);
  if (!context || ![context.snapshot.title, context.snapshot.summary, context.snapshot.viewId].some(text => text.trim()))
    throw new CandidateAssistantMismatch("候选页面尚未发布当前视图快照，请由页面调用 assistant.setContext。");
  const workspace = await application.agents.storage.directory(id, "workspace", { create: true });
  const tools = await application.tools({ id }, { workspaceRoot: workspace, allowNetwork: () => false, getApplicationContext: () => context });
  let actions = 0;
  signal.throwIfAborted();
  const session = await openSession({ cwd: workspace, dataDir: directory,
    onModelCall: ({ retryAttempt = 0 } = {}) => {
      signal.throwIfAborted();
      const previous = requestTrace.at(-1);
      if (previous?.status === "blocked") throw new InputError(requestLimitMessage);
      if (previous?.status === "pending" && retryAttempt > 0) previous.status = "error";
      const blocked = requestTrace.length >= MODEL_REQUEST_LIMIT;
      requestTrace.push({ requestIndex: requestTrace.length + 1, retryAttempt, tools: [], status: blocked ? "blocked" : "pending" });
      if (blocked) throw new InputError(requestLimitMessage);
    },
    customTools: tools.filter(tool => tool.name === actionTool).map(tool => ({ ...tool,
      execute: async (callId, args, toolSignal) => {
        signal.throwIfAborted();
        const row = requestTrace.at(-1);
        if (!row || row.status === "blocked") throw new InputError("候选助手缺少有效的模型请求。");
        recordTool(row, actionTool);
        row.status = "toolUse";
        if (++actions > 1) { row.actionBlocked = true; throw new InputError(actionLimitMessage); }
        row.actionStatus = "running";
        try {
          const result = await tool.execute(callId, args, toolSignal ? AbortSignal.any([signal, toolSignal]) : signal);
          signal.throwIfAborted();
          const part = result.content[0];
          row.actionStatus = receiptStatus(part?.type === "text" ? part.text : undefined);
          return result;
        } catch (error) {
          if (!signal.aborted) row.actionStatus = "failed";
          throw error;
        }
      } })),
  });
  // The runtime omits failed attempts from the final context after a retry. Capture only bounded, non-content fields as they arrive.
  const unsubscribe = session.subscribe?.(event => {
    const row = requestTrace.at(-1);
    if (!row || signal.aborted || row.status === "blocked") return;
    if (event.type === "message_end" && event.message?.role === "assistant") recordMessage(row, event.message);
    if (event.type === "tool_execution_end") {
      if (event.toolName) recordTool(row, event.toolName);
      if (event.isError) row.toolError = true;
    }
  });
  try {
    signal.throwIfAborted();
    session.setAutoCompactionEnabled?.(false);
    await Promise.race([session.prompt(`${pageContext}\n用户本轮任务：${prompt}`), stopped]);
    signal.throwIfAborted();
    if (requestTrace.length > MODEL_REQUEST_LIMIT) throw new InputError(requestLimitMessage);
    if (actions > 1) throw new InputError(actionLimitMessage);
    const messages = session.messages, last = messages?.findLast(row => row.role === "assistant");
    const current = requestTrace.at(-1);
    if (current && last) recordMessage(current, last);
    if (messages?.some(row => row.isError || row.stopReason === "error" || row.stopReason === "aborted")
      || last && last.stopReason !== "stop") throw new InputError("候选助手的模型或动作调用报错，或未正常结束本轮回复。");
    const reply = session.getLastAssistantText?.()?.trim();
    if (!reply || !/[\p{L}\p{N}]/u.test(reply)) {
      if (last?.stopReason !== "stop") throw new InputError("候选助手的模型未返回完整回执。");
      throw new CandidateAssistantMismatch("候选助手未返回有内容的回复。");
    }
    const tasks = (await application.store.list(id)).filter(task => task.source.kind === "conversation");
    const action = requestTrace.find(row => row.actionStatus);
    if (action && tasks[0]) action.actionStatus = taskStatus(tasks[0].status);
    if (tasks.some(task => task.status !== "completed")) {
      if (candidateActionFailed()) throw new CandidateAssistantMismatch("候选助手发起的应用动作执行失败。");
      throw new InputError("候选助手发起的应用动作没有成功完成。");
    }
    const task = tasks[0], binding = objectFields(task?.source.applicationContext);
    return { reply, instanceId: context.instanceId, deliveryVersion: context.deliveryVersion, revision: context.revision,
      viewId: context.snapshot.viewId, modelRequests: requestTrace.length, ...(task && binding.instanceId === context.instanceId
        && binding.revision === context.revision && binding.deliveryVersion === context.deliveryVersion
        ? { taskId: task.id, actionId: task.actionId } : {}) };
  } finally {
    unsubscribe?.();
    if (signal.aborted) void Promise.resolve(session.abort()).catch(() => {});
    await session.dispose();
  }
}
