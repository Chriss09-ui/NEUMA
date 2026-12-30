import type { ChatDomain, ChatInput, ChatScope } from "../contracts/conversation-queue.mjs";
import type { Progress } from "./execution-port.mjs";
import { InputError, ProviderError } from "../requirements/core.mjs";
import { isArray, isInteger, objectFields } from "./type-boundary.mjs";
import { ConversationQueue, QueueStore, queueId, queueKey, queueScope, type ConversationRun } from "./conversation-queue.mjs";

export function receipt<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

type Body = Record<string, unknown>;
type Execute = (request: Body, progress: Progress, options: { signal: AbortSignal; conversation: ConversationRun }) => Promise<unknown>;

export class ConversationController {
  private store: QueueStore;
  private queues = new Map<string, ConversationQueue>();
  private workers = new Map<ConversationQueue, { id: string; controller: AbortController }>();
  private jobs = new Map<Promise<void>, ConversationQueue>();
  private removing = new Set<string>();
  private epoch = 0;
  constructor(dataDir: string) { this.store = new QueueStore(dataDir); }
  private queue(scope: ChatScope) {
    const key = queueKey(scope);
    let queue = this.queues.get(key);
    if (!queue) this.queues.set(key, queue = new ConversationQueue(scope, this.store));
    return queue;
  }
  async request(body: Body) {
    const queue = this.queue(queueScope(body.domain, body.conversationId, body.agentId));
    if (body.action === "view") return queue.snapshot();
    return queue.change(body, () => {
      const worker = this.workers.get(queue);
      if (worker && worker.id === body.target) worker.controller.abort();
    });
  }
  async remove(scope: ChatScope, remove: () => unknown) {
    return this.queue(scope).forget(remove);
  }
  async removeAgent(id: string, remove: () => unknown) {
    if (this.removing.has(id)) throw new InputError("工作助手正在移除");
    this.removing.add(id);
    try {
      const pending = [...this.jobs].filter(([, queue]) => queue.scope.agentId === id);
      for (const [, queue] of pending) this.workers.get(queue)?.controller.abort();
      await Promise.allSettled(pending.map(([job]) => job));
      const result = await remove();
      await this.store.removeAgent(id);
      for (const [key, queue] of this.queues) if (queue.scope.agentId === id) this.queues.delete(key);
      return result;
    } finally { this.removing.delete(id); }
  }
  async stop() {
    this.epoch++;
    for (const worker of this.workers.values()) worker.controller.abort();
    await Promise.allSettled(this.jobs.keys());
  }

  async execute(domain: ChatDomain, body: Body, invoke: Execute, progress: Progress = () => {}) {
    const meta = objectFields(body.queue), id = queueId(domain === "main" ? body.mutationId : meta.id);
    const scope = queueScope(domain, domain === "main" ? body.conversationId : domain === "agent" ? meta.conversationId : body.sessionId, body.agentId);
    if (scope.agentId && this.removing.has(scope.agentId)) throw new InputError("工作助手正在移除");
    const queue = this.queue(scope), epoch = this.epoch;
    const refs = domain === "main" ? body.attachmentIds : body.attachments;
    const attachmentIds = isArray(refs) ? refs.map(item => queueId(domain === "main" ? item : objectFields(item).id)) : [];
    if (attachmentIds.length > 10 || domain === "project" && attachmentIds.length || typeof body.message !== "string"
      || body.message.length > 12000 || (!body.message.trim() && !attachmentIds.length)) throw new InputError("请检查消息长度和附件");
    const session = domain === "main" ? {} : { sessionId: queueId(body.sessionId) };
    const definition = typeof meta.definition === "string" ? meta.definition : undefined;
    const first = receipt<unknown>();
    const run = async () => {
      await queue.start({ id, message: body.message as string, attachmentIds, status: "running", reply: "", steering: [] },
        { ...session, ...(definition ? { definition } : {}), ...(isInteger(meta.offset) && meta.offset >= 0 ? { offset: meta.offset } : {}) });
      let input: ChatInput | undefined;
      do {
        const runId = input?.id ?? id, controller = new AbortController();
        this.workers.set(queue, { id: runId, controller });
        const conversation = queue.control(runId);
        if (epoch !== this.epoch || scope.agentId && this.removing.has(scope.agentId)) controller.abort();
        const request = !input ? body : { ...session, message: input.message, mutationId: runId,
          ...(domain === "main" ? { conversationId: scope.conversationId, attachmentIds: input.attachmentIds } : {}),
          ...(domain === "agent" ? { agentId: scope.agentId, attachments: input.attachmentIds.map(id => ({ id })), applicationContext: body.applicationContext } : {}) };
        let result: unknown;
        try {
          controller.signal.throwIfAborted();
          result = await invoke(request, event => {
            queue.progress(event);
            if (!input) progress(event);
          }, { signal: controller.signal, conversation });
        } catch (error) {
          const stopped = controller.signal.aborted || error instanceof ProviderError && error.diagnostic.reason === "cancelled";
          await queue.finish(stopped ? "cancelled" : "failed", undefined, stopped ? "已停止，已执行的操作保留。"
            : error instanceof InputError || error instanceof ProviderError ? error.message : "执行失败，请核对任务记录。");
          if (!input) first.reject(error);
          return;
        }
        const { reply, context } = objectFields(result);
        if (objectFields(context).type === "requirements") conversation.pause();
        const next = await queue.finish("complete", typeof reply === "string" ? reply : "", undefined, epoch !== this.epoch || controller.signal.aborted);
        if (!input) first.resolve(result);
        input = next;
      } while (input);
    };
    const job = run().catch(first.reject).finally(() => {
      if (!queue.active) this.workers.delete(queue);
      this.jobs.delete(job);
    });
    this.jobs.set(job, queue);
    return first.promise;
  }
}
