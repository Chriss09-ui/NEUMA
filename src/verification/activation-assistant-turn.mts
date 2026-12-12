import type { ApplicationService } from "../applications/application-service.mjs";
import type { ExecutionOptions, ExecutionSession } from "../runtime/execution-port.mjs";
import { InputError } from "../requirements/core.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";

export const ASSISTANT_TIMEOUT_MS = 45_000;
export class CandidateAssistantMismatch extends InputError {}
export type CandidateSessionFactory = (options: Pick<ExecutionOptions, "cwd" | "dataDir" | "customTools" | "onModelCall">) => Promise<ExecutionSession>;

export async function runCandidateAssistant(application: ApplicationService, id: string, prompt: string, envelope: unknown,
  directory: string, openSession: CandidateSessionFactory, signal: AbortSignal, candidateActionFailed: () => boolean) {
  signal.throwIfAborted();
  const { context, prompt: pageContext } = await application.conversationContext(id, envelope);
  if (!context || ![context.snapshot.title, context.snapshot.summary, context.snapshot.viewId].some(text => text.trim()))
    throw new CandidateAssistantMismatch("候选页面尚未发布当前视图快照，请由页面调用 assistant.setContext。");
  const workspace = await application.agents.storage.directory(id, "workspace", { create: true });
  const tools = await application.tools({ id }, { workspaceRoot: workspace, allowNetwork: () => false, getApplicationContext: () => context });
  let requests = 0, actions = 0;
  signal.throwIfAborted();
  const session = await openSession({ cwd: workspace, dataDir: directory,
    onModelCall: () => {
      signal.throwIfAborted();
      if (++requests > 2) throw new InputError("一轮对话最多两次模型请求，含动作后的回复。");
    },
    customTools: tools.filter(tool => tool.name === "run_application_action").map(tool => ({ ...tool,
      execute: (callId, args, toolSignal) => {
        signal.throwIfAborted();
        if (++actions > 1) throw new InputError("一轮对话只能执行一次应用动作。");
        return tool.execute(callId, args, toolSignal ? AbortSignal.any([signal, toolSignal]) : signal);
      } })),
  });
  const abort = () => { void Promise.resolve(session.abort()).catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    session.setAutoCompactionEnabled?.(false);
    await session.prompt(`${pageContext}\n用户本轮任务：${prompt}`);
    signal.throwIfAborted();
    const last = session.messages?.findLast(row => row.role === "assistant");
    if (requests > 2 || actions > 1 || session.messages?.some(row => row.isError || row.stopReason === "error" || row.stopReason === "aborted")
      || last && last.stopReason !== "stop") throw new InputError("候选助手的模型或动作调用报错，或未正常结束本轮回复。");
    const reply = session.getLastAssistantText?.()?.trim();
    if (!reply || !/[\p{L}\p{N}]/u.test(reply)) {
      if (last?.stopReason !== "stop") throw new InputError("候选助手的模型未返回完整回执。");
      throw new CandidateAssistantMismatch("候选助手未返回有内容的回复。");
    }
    const tasks = (await application.store.list(id)).filter(task => task.source.kind === "conversation");
    if (tasks.some(task => task.status !== "completed")) {
      if (candidateActionFailed()) throw new CandidateAssistantMismatch("候选助手发起的应用动作执行失败。");
      throw new InputError("候选助手发起的应用动作没有成功完成。");
    }
    const task = tasks[0], binding = objectFields(task?.source.applicationContext);
    return { reply, instanceId: context.instanceId, deliveryVersion: context.deliveryVersion, revision: context.revision,
      viewId: context.snapshot.viewId, modelRequests: requests, ...(task && binding.instanceId === context.instanceId
        && binding.revision === context.revision && binding.deliveryVersion === context.deliveryVersion
        ? { taskId: task.id, actionId: task.actionId } : {}) };
  } finally {
    signal.removeEventListener("abort", abort);
    await session.dispose();
  }
}
