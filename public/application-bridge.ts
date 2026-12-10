import { errorInfo } from "./ui-types.js";
import type { ApplicationContext, ApplicationInstance, TaskNotification } from "./ui-types.js";
import type { ApplicationApi } from "./ui-api-types.js";
interface BridgeParams { actionId: string; taskId: string; input?: unknown; mutationId?: string; after?: number; state?: unknown; expectedVersion: number; snapshot?: unknown }
export interface BridgeMessage { channel?: unknown; protocolVersion?: unknown; instanceId?: unknown; deliveryVersion?: unknown; type?: unknown; requestId?: string | undefined; method?: string | undefined; params?: Partial<BridgeParams> | undefined; [key:string]:unknown }
export interface BridgeEvent {type?:string;data:BridgeMessage;source:unknown;origin:string;ports?:readonly MessagePort[]}
export interface BridgeWindow {addEventListener(type:string,listener:{invoke(event:BridgeEvent):unknown}["invoke"]):unknown;removeEventListener(type:string,listener:{invoke(event:BridgeEvent):unknown}["invoke"]):unknown}
interface HostBridgeOptions { opaqueSandbox?: boolean; window: BridgeWindow; frame: {contentWindow?:{postMessage(message:unknown,origin:string):unknown}|null}; instance: Pick<ApplicationInstance,"instanceId"|"deliveryVersion"|"origin">; agentId: string; api: Partial<Pick<ApplicationApi,"run"|"tasks"|"task"|"events"|"cancel"|"getState"|"saveState"|"materials">>; onTasks?: (() => unknown) | undefined; onSettings?: (() => unknown) | undefined; onArtifacts?: (() => unknown) | undefined; selectMaterials?: ((agentId: string) => Promise<unknown>) | undefined; onAssistantContext?: ((snapshot: unknown) => unknown) | undefined; onAssistantOpen?: (() => unknown) | undefined; getContext?: (() => ApplicationContext | undefined) | undefined }
export const APPLICATION_CHANNEL = "neuma.application";

export function installApplicationHostBridge({ opaqueSandbox = false, window, frame, instance, agentId, api, onTasks = () => {},
  onSettings = () => {}, onArtifacts = () => {}, selectMaterials = async () => [],
  onAssistantContext = () => { throw new Error("当前页面不支持助手上下文。"); },
  onAssistantOpen = () => ({ opened: false }), getContext = () => undefined }: HostBridgeOptions) {
  let active = true, documentGeneration = 0;
  let replyPort: MessagePort | undefined;
  const send = (message: unknown) => {
    if (opaqueSandbox) replyPort?.postMessage(message);
    else frame.contentWindow!.postMessage(message, instance.origin);
  };
  const replies = new Map<string, Promise<{ result: unknown } | { error: { message: string; reason?: string | undefined; status?: number | undefined } }>>();
  const operations: Record<string, (params: BridgeParams, requestId: string) => unknown> = {
    "actions.run": (params, requestId) => api.run!(agentId, params.actionId, params.input ?? {},
      params.mutationId || `${instance.instanceId}-${requestId}`, instance.deliveryVersion, getContext()).then((result) => { onTasks(); return result; }),
    "tasks.list": () => api.tasks!(agentId),
    "tasks.get": (params) => api.task!(agentId, params.taskId),
    "tasks.events": (params) => api.events!(agentId, params.taskId, params.after || 0),
    "tasks.cancel": (params) => api.cancel!(agentId, params.taskId).then((result) => { onTasks(); return result; }),
    "state.get": () => api.getState!(agentId, instance.deliveryVersion),
    "state.save": (params) => api.saveState!(agentId, params.state, params.expectedVersion, instance.deliveryVersion),
    "materials.list": () => api.materials!(agentId),
    "materials.select": () => selectMaterials(agentId),
    "artifacts.open": () => { onArtifacts(); return { opened: true }; },
    "settings.open": () => { onSettings(); return { opened: true }; },
    "assistant.setContext": (params) => onAssistantContext(params.snapshot),
    "assistant.clearContext": () => onAssistantContext(null),
    "assistant.open": () => onAssistantOpen(),
  };
  async function receive(event: BridgeEvent) {
    const message = event.data;
    if (!active || event.source !== frame.contentWindow || event.origin !== (opaqueSandbox ? "null" : instance.origin)
      || !message || message.channel !== APPLICATION_CHANNEL || message.protocolVersion !== 1
      || message.instanceId !== instance.instanceId || message.deliveryVersion !== instance.deliveryVersion) return;
    if (message.type === "document.ready") {
      if (opaqueSandbox) {
        if (event.ports?.length !== 1) return;
        replyPort?.close();
        replyPort = event.ports[0];
      }
      documentGeneration++;
      replies.clear();
      try { onAssistantContext(null); } catch {}
      return;
    }
    if (opaqueSandbox && !replyPort || message.type !== "request" || typeof message.requestId !== "string" || !/^[\w-]{1,60}$/.test(message.requestId)) return;
    const params = message.params;
    const generation = documentGeneration;
    if (params !== undefined && (!params || typeof params !== "object" || Array.isArray(params))) return;
    try { if (JSON.stringify(message).length > 1_048_576) return; } catch { return; }
    const operation = Object.hasOwn(operations, message.method!) ? operations[message.method!] : null;
    if (!replies.has(message.requestId)) {
      const result = Promise.resolve().then(() => {
        if (!operation) throw new Error("此页面能力未开放。");
        return operation((params || {}) as BridgeParams, message.requestId!);
      }).then((value) => ({ result: value }), (caught: unknown) => { const error = errorInfo(caught); return { error: { message: error.message || "操作未完成。", reason: error.reason, status: error.status } }; });
      replies.set(message.requestId, result);
      if (replies.size > 128) replies.delete(replies.keys().next().value!);
    }
    const response = await replies.get(message.requestId);
    if (!active || generation !== documentGeneration) return;
    send({ channel: APPLICATION_CHANNEL, protocolVersion: 1, type: "response",
      instanceId: instance.instanceId, deliveryVersion: instance.deliveryVersion, requestId: message.requestId, ...response });
  }
  window.addEventListener("message", receive);
  const detach = () => { active = false; replyPort?.close(); window.removeEventListener("message", receive); replies.clear(); };
  detach.notifyTask = (task: (Partial<TaskNotification> & Pick<TaskNotification,"deliveryVersion">) | null) => {
    if (!active || !task || task.deliveryVersion !== instance.deliveryVersion) return;
    send({ channel: APPLICATION_CHANNEL, protocolVersion: 1, type: "event",
      instanceId: instance.instanceId, deliveryVersion: instance.deliveryVersion, event: "tasks.changed", data: task });
  };
  return detach;
}
