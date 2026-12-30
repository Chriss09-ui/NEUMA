import { createQueuePanel } from "./conversation-queue.js";
import { observeOperation, type OperationReference } from "./operation-view.js";
import type { AgentRequirement } from "./ui-types.js";
import type { GroupMessageView, MainConversation, MainPanelContext } from "./ui-api-types.js";
interface MainObservation { id: string; controller: AbortController; reply?: GroupMessageView | undefined; reference?: OperationReference; cancelRequested?: boolean }
interface MutationRequest { mutationId: string; [key: string]: unknown }
import { pageElement, type PageElements } from "./page-elements.js";
import { confirmAction } from "./confirm-dialog.js";
import { errorInfo } from "./ui-types.js";
import { createCollaborationApi } from "./collaboration-api.js";
import { createMainMaterials } from "./main-materials.js";
import { createMainContext } from "./main-context.js";
import { button, messageRow, node, notice } from "./group-view.js";

const api = createCollaborationApi(), byId = <K extends keyof PageElements>(id: K) => pageElement(document, id);
const messageInput = byId("main-message"), idlePlaceholder = messageInput.placeholder;
let selected: MainConversation | null = null, records: MainConversation[] = [], operation: MainObservation | null = null, loading: false | "history" | "change" = false, loaded = false, sequence = 0;
let openingIteration: string | null = null;
let retryRequest: { id: string; fingerprint: string; body: MutationRequest } | null = null, page = "chat", listing: Promise<void> | null = null, activationSequence = 0, activationRetry: { key: string; body: MutationRequest } | null = null;
let needsConversationReload = false, needsHistoryReload = false;
let removing: string | null = null, historyRevision = 0;
let historyNavigation = 0, pendingHistoryNavigation = false;
const removedIds = new Set<string>(), removalRetries = new Map<string, { confirm: boolean; expectedVersion: number; mutationId: string }>();
const drafts = new Map<string, string>();
const ACTIVE_KEY = "neuma.main.active-conversation.v1";
const materials = createMainMaterials({ api, current: () => selected, create, changed: controls,
  onError: (message) => notice(byId("main-error"), message, true) });
const mainQueue = createQueuePanel("main", messageInput, {
  read: () => materials.busy() ? null : { message: messageInput.value.trim(), attachmentIds: materials.refs() },
  consume() { messageInput.value = ""; messageInput.dispatchEvent(new Event("input")); materials.consume(); },
  restore(item) { messageInput.value = item.message; materials.restore(item.attachmentIds); },
  update(view) {
    const id = view.scope.conversationId;
    if (selected?.id !== id || operation || loading || page !== "chat") return;
    controls();
    const run = view.runs.at(-1)!;
    if (view.runs.length === 1 && !run.steering.length && !view.waiting.length) return;
    if (selected.requests?.at(-1)?.mutationId === run.id && run.status === "complete" && selected.requests.at(-1)?.status === "complete") return;
    void api.conversation(id).then(({ conversation }) => {
      if (selected?.id !== id || operation || !conversation || conversation.version < selected.version) return;
      selected = conversation; applyContext(selected.context, { syncRequirement: true }); render();
      if (run.status !== "running") void list();
    }).catch(() => showRecovery("未能同步排队回复，请重新加载。"));
  },
});
const contextPanel = createMainContext({ api, current: () => selected,
  submit(message) { if (operation || loading || removing) return; void send({ message }); },
  edit(message) { if (!byId("main-message").value.trim()) byId("main-message").value = message; byId("main-message").focus(); },
  build: buildRequirement });
const HISTORY_KEY = "neuma.main.history-collapsed.v1";
let historyCollapsed = false;
try { historyCollapsed = localStorage.getItem(HISTORY_KEY) === "true"; } catch { /* Current layout remains usable. */ }
function historyLayout() {
  byId("main-history").classList.toggle("history-collapsed", historyCollapsed);
  byId("main-history-body").inert = historyCollapsed; byId("main-history-body").setAttribute("aria-hidden", String(historyCollapsed));
  byId("sidebar-main-link").setAttribute("aria-expanded", String(!historyCollapsed));
}
function setHistoryCollapsed(value: boolean) {
  historyCollapsed = value;
  if (historyCollapsed && byId("main-history-body").contains?.(document.activeElement)) byId("sidebar-main-link").focus();
  historyLayout(); try { localStorage.setItem(HISTORY_KEY, String(historyCollapsed)); } catch { /* Only persistence is unavailable. */ }
}
async function openHistoryConversation(id: string) {
  if (busy() || removedIds.has(id)) return;
  const token = ++historyNavigation; pendingHistoryNavigation = true;
  try {
    if (page !== "chat") document.dispatchEvent(new CustomEvent("neuma:navigate", { detail: { page: "chat" } }));
    if (!loaded) await list();
    if (token === historyNavigation) await select(id);
  } finally { if (token === historyNavigation) pendingHistoryNavigation = false; }
}
function buildRequirement(agentId: string | undefined, requirement: AgentRequirement | undefined) {
  const record = requirement || selected?.context?.requirement;
  if (!record || record.id !== agentId) return showRecovery("需求保存记录尚未确认，请重新加载后重试制作。");
  document.dispatchEvent(new CustomEvent("neuma:main-requirement-saved", { detail: { requirement: record, build: true } }));
  document.dispatchEvent(new CustomEvent("neuma:navigate", { detail: { page: "agent", agentId } }));
}
function applyContext(value: MainPanelContext | null | undefined, { reveal = false, force = false, syncRequirement = false } = {}) {
  if (selected && value !== undefined) selected.context = value;
  contextPanel.set(value ?? selected?.context ?? null, { reveal, force });
  const requirement = value?.requirement;
  if (syncRequirement && requirement) document.dispatchEvent(new CustomEvent("neuma:main-requirement-saved", { detail: { requirement } }));
}
const storage = { read() { try { return localStorage.getItem(ACTIVE_KEY); } catch { return null; } },
  write(id: string) { try { localStorage.setItem(ACTIVE_KEY, id); } catch { /* Server history remains authoritative. */ } } };

function showRecovery(message: string | undefined, error = true, target: "main-error" | "main-history-status" = "main-error") {
  if (target === "main-history-status") needsHistoryReload = true;
  else needsConversationReload = true;
  notice(byId(target), message, error); controls();
}
function busy() { return Boolean(loading || openingIteration || operation || removing || materials.busy()); }
function setComposerProgress(text: string) {
  const status = byId("main-progress");
  if (status.textContent === text) return;
  status.textContent = text;
  messageInput.placeholder = text || idlePlaceholder;
}
function controls() {
  if (selected) mainQueue.select(selected.id);
  byId("main-send").disabled = busy() || mainQueue.running();
  byId("sidebar-main-new-chat").disabled = busy();
  byId("main-refresh").disabled = busy();
  byId("main-refresh").hidden = !(needsConversationReload || needsHistoryReload);
  byId("main-recovery").hidden = byId("main-refresh").hidden;
  for (const item of byId("main-history-list").querySelectorAll("button")) item.disabled = busy();
  byId("main-send").hidden = Boolean(operation || mainQueue.running());
  byId("main-cancel").hidden = !operation && !mainQueue.running();
  byId("main-message").disabled = Boolean(loading || openingIteration || removing);
  materials.setDisabled(busy() && !(operation && mainQueue.enabled));
  if (!operation) setComposerProgress("");
}
function render({ sending = false } = {}) {
  const target = byId("main-messages"), wasBottom = sending || target.scrollHeight - target.scrollTop - target.clientHeight < 100;
  byId("main-agent-title").textContent = selected?.iterationAgentId ? selected.title : "主对话";
  target.replaceChildren();
  if (!selected?.messages?.length) {
    const welcome = node("div", "collaboration-empty main-welcome");
    const mark = node("span", "brand-mark main-welcome-mark"); mark.setAttribute("aria-hidden", "true");
    const image = node("img"); image.src = "/assets/brand/neuma-mark.png"; image.alt = "";
    image.width = 52; image.height = 52; image.draggable = false; mark.append(image);
    if (selected?.iterationAgentId) {
      welcome.append(mark, node("h2", "", selected.title), node("p", "muted-note", "你希望这位助手怎么改？"));
    } else {
      welcome.append(mark, node("h2", "", "今天，想先完成什么？"),
        node("p", "muted-note", "说说你的想法，或把材料发过来。\n整理资料、写文案、分析问题，都可以从这里开始。"));
      const actions = node("div", "main-welcome-actions");
      const groups = node("a", "secondary collaboration-action-link", "查看群组"); groups.href = "#groups";
      actions.append(groups); welcome.append(actions);
    }
    target.append(welcome);
  }
  const pending = selected?.context?.pendingPreference;
  for (const message of selected?.messages || []) {
    const options = { bubble: true, attachmentLink: materials.attachmentLink };
    const row = messageRow(message, options);
    if (pending && pending.messageId === message.id && message.role === "assistant") {
      const suggestion = messageRow({ ...message, content: `这次只需更新助手偏好：${pending.text}` }, options);
      const save = button("只保存这项偏好", () => void send({ message: "只保存这项偏好", expectedReplyId: pending.messageId }), "secondary");
      save.disabled = busy(); const actions = node("div", "panel-actions"); actions.append(save);
      const original = node("details", "panel-disclosure"); original.append(node("summary", "", "查看原回复"), row);
      suggestion.append(actions, original); target.append(suggestion);
    } else target.append(row);
  }
  if (operation?.reply) target.append(messageRow(operation.reply, { bubble: true }));
  if (wasBottom) target.scrollTop = target.scrollHeight;
  const list = byId("main-history-list"), focused = document.activeElement as HTMLElement | null;
  const scrollTop = list.scrollTop;
  const focusedId = list.contains(focused) ? focused?.dataset?.conversationId : null;
  const focusedDelete = focused?.classList.contains("main-history-delete");
  list.replaceChildren();
  for (const record of records) {
    const row = node("div", "main-history-row"); row.dataset.conversationId = record.id;
    row.classList.toggle("is-current", record.id === selected?.id);
    const item = button(record.title || "新对话", () => openHistoryConversation(record.id), "collaboration-history-item");
    item.title = record.title || "新对话"; item.dataset.conversationId = record.id;
    item.setAttribute("aria-label", `打开对话：${item.title}`);
    item.disabled = busy(); item.setAttribute("aria-current", record.id === selected?.id ? "true" : "false");
    const remove = button("", () => removeConversation(record.id), "main-history-delete");
    remove.dataset.conversationId = record.id; remove.title = "删除对话";
    remove.setAttribute("aria-label", `删除对话：${item.title}`);
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    icon.setAttribute("viewBox", "0 0 24 24"); icon.setAttribute("aria-hidden", "true");
    path.setAttribute("d", "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5");
    icon.append(path); remove.append(icon);
    row.append(item, remove); list.append(row);
    if (record.id === focusedId && !busy()) (focusedDelete ? remove : item).focus({ preventScroll: true });
  }
  list.scrollTop = scrollTop;
  materials.render(); controls();
}
function displayConversation(conversation: MainConversation, input: string) {
  selected = conversation; storage.write(conversation.id); retryRequest = null; materials.reset(); contextPanel.reset(conversation.context);
  messageInput.value = input; needsConversationReload = false;
  notice(byId("main-error"), ""); render();
}
async function select(id: string) {
  if (busy() || removedIds.has(id)) return;
  const unboundDraft = selected ? "" : byId("main-message").value;
  if (selected) drafts.set(selected.id, byId("main-message").value);
  const current = ++sequence; loading = "history"; controls();
  try {
    const result = await api.conversation(id);
    if (current !== sequence) return;
    if (result.conversation?.id !== id) throw new Error("主助理对话身份尚未确认，请重试。");
    displayConversation(result.conversation, drafts.get(id) ?? unboundDraft);
  } catch (caught) { if (current === sequence) showRecovery(errorInfo(caught).message); }
  finally { if (current === sequence) { loading = false; render(); restoreObservation(); } }
}
async function readList() {
  const revision = historyRevision;
  try {
    const result = await api.conversations();
    if (revision !== historyRevision) return;
    if (!Array.isArray(result.conversations)) throw new Error("主助理历史尚未确认。");
    records = result.conversations.filter((record) => !removedIds.has(record.id)); loaded = true; needsHistoryReload = false;
    if (selected && !records.some((record) => record.id === selected!.id) && !busy()) {
      drafts.delete(selected.id); selected = null; storage.write(""); retryRequest = null;
      activationRetry = null; byId("main-message").value = "";
      materials.reset(); contextPanel.reset(null);
    }
    notice(byId("main-history-status"), records.length ? "" : "新的对话会自动保存。");
    render();
    if (!selected && records.length && !pendingHistoryNavigation) await select(records.find((record) => record.id === storage.read())?.id || records[0]!.id);
  } catch (caught) { const error = errorInfo(caught); if (revision === historyRevision) showRecovery(`${error.message} 重新加载后重试。`, true, "main-history-status"); }
}
function list() {
  if (!listing) {
    const request = readList().finally(() => { if (listing === request) listing = null; }); listing = request;
  }
  return listing;
}
async function removeConversation(id: string) {
  if (busy()) return;
  const originalFocus = document.activeElement;
  const restoreFocus = () => document.activeElement === originalFocus || document.activeElement === document.body;
  const record = records.find((item) => item.id === id);
  if (!record) return;
  const version = selected?.id === id ? selected.version : record.version;
  if (!Number.isSafeInteger(version)) return showRecovery("对话版本尚未确认，请重新加载后删除。", true, "main-history-status");
  if (!await confirmAction({
    tone: "danger", title: "删除对话？", subject: record.title || "新对话", action: "删除对话",
    message: "这段对话的消息和未确认的需求草稿将一并删除。\n已创建的智能体、群组和成果不受影响。",
  }) || busy() || removedIds.has(id)) return;
  const request = removalRetries.get(id)?.expectedVersion === version ? removalRetries.get(id)!
    : { confirm: true, expectedVersion: version, mutationId: crypto.randomUUID() };
  removalRetries.set(id, request); removing = id; historyRevision++; sequence++; activationSequence++;
  notice(byId("main-history-status"), "正在删除对话…"); render();
  let removed = false;
  try {
    const result = await api.removeConversation(id, request);
    if (result.removed !== true || result.conversationId !== id) throw new Error("删除结果尚未确认，请重试。");
    removed = true; removedIds.add(id); historyRevision++; removalRetries.delete(id); drafts.delete(id);
    records = records.filter((item) => item.id !== id);
    if (selected?.id === id) {
      materials.consume(); selected = null; storage.write(""); retryRequest = null; activationRetry = null;
      needsConversationReload = false; byId("main-message").value = "";
      materials.reset(); contextPanel.reset(null); notice(byId("main-error"), "");
    }
    notice(byId("main-history-status"), "");
  } catch (caught) { const error = errorInfo(caught);
    if ([400, 409].includes(error.status!)) removalRetries.delete(id);
    showRecovery(`删除未完成：${error.message} 可重试或重新加载。`, true, "main-history-status");
  } finally { removing = null; render(); }
  if (removed) {
    if (listing) await listing;
    await list();
    if (page === "chat" && restoreFocus()) byId("main-message").focus();
  } else if (restoreFocus() && !byId("sidebar-scroll").inert) {
    const row = ([...byId("main-history-list").children] as HTMLElement[]).find((item) => item.dataset.conversationId === id);
    const retry = row?.querySelector<HTMLButtonElement>(".main-history-delete");
    const target = !byId("main-history-body").inert && retry ? retry : byId("sidebar-main-link");
    target.focus({ preventScroll: true });
  }
}
async function create({ preserveInput = true } = {}) {
  if (busy()) return;
  const originalFocus = document.activeElement;
  const input = byId("main-message").value;
  if (selected) drafts.set(selected.id, input);
  loading = "change"; historyRevision++; controls();
  try {
    const result = await api.createConversation();
    if (!result.conversation?.id) throw new Error("新对话尚未保存，请重试。");
    selected = result.conversation; storage.write(selected.id); retryRequest = null; materials.reset(); contextPanel.reset(null);
    byId("main-message").value = preserveInput ? input : ""; drafts.set(selected.id, byId("main-message").value);
    needsConversationReload = false;
    notice(byId("main-error"), "");
    if (listing) await listing;
    await list();
    byId("main-history-list").scrollTop = 0;
  } catch (caught) { const error = errorInfo(caught); showRecovery(error.message); }
  finally {
    loading = false; render();
    if (page === "chat" && (document.activeElement === originalFocus || document.activeElement === document.body)) byId("main-message").focus();
  }
}
async function followMain(reference: OperationReference, running: MainObservation) {
  running.reference = reference;
  return observeOperation(cursor => api.mainOperation(reference.ownerId, reference.operationId, cursor, { signal: running.controller.signal }), reference, {
    signal: running.controller.signal,
    disconnected: () => { if (operation === running) setComposerProgress("连接中断，正在重新连接；后台任务继续执行。"); },
    update(snapshot) {
      if (operation !== running || selected?.id !== reference.ownerId) return true;
      selected = snapshot.conversation; running.reply = undefined;
      applyContext(snapshot.context, { syncRequirement: true }); render();
      setComposerProgress(snapshot.status === "running" ? "正在处理，进度已保存…" : "");
      return snapshot.status !== "running";
    },
  });
}
function detachObservation() {
  const current = operation; operation = null; current?.controller.abort(); controls();
}
function restoreObservation() {
  if (operation || loading || page !== "chat") return;
  const request = selected?.requests?.findLast(item => item.status === "running");
  if (!selected || !request) return;
  const reference: OperationReference = { version: 1, domain: "main", ownerId: selected.id, operationId: request.mutationId, generation: request.assistantId };
  const running: MainObservation = { id: selected.id, controller: new AbortController(), reference };
  operation = running; controls();
  setComposerProgress("正在处理，进度已保存…");
  void followMain(reference, running).catch(caught => {
    if (operation === running && !running.controller.signal.aborted) showRecovery(`${errorInfo(caught).message} 后台任务继续保留，可重新加载查看。`);
  }).finally(() => { if (operation === running) { operation = null; render(); void list(); void mainQueue.refresh(); } });
}
function prepareSendMotion(includeText: boolean) {
  if (typeof messageInput.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const text = includeText ? messageInput.getBoundingClientRect() : null;
  const files = [...byId("main-pending-materials").children].map(chip => chip.getBoundingClientRect());
  return (row: Element) => {
    const move = (element: Element, from: DOMRect) => {
      const to = element.getBoundingClientRect();
      if (!to.width || !from.width) return;
      const x = from.left - to.left, y = from.bottom - to.bottom;
      element.animate([
        { transform: `translate(${x}px, ${y}px) scale(.96)`, opacity: .4 },
        { transform: "none", opacity: 1 },
      ], { duration: 320, easing: "cubic-bezier(.22,.8,.25,1)" });
    };
    row.querySelectorAll(".material-chip").forEach((chip, index) => {
      if (files[index]) move(chip, files[index]);
    });
    const bubble = row.querySelector(".bubble");
    if (bubble && text) move(bubble, text);
  };
}
async function send({ message: shortcutMessage, expectedReplyId }: { message?: string | undefined; expectedReplyId?: string } = {}) {
  const shortcut = shortcutMessage !== undefined;
  const original = messageInput.value;
  const attachmentIds = expectedReplyId ? [] : materials.refs(), supplied = (shortcutMessage ?? original).trim();
  const message = supplied || (attachmentIds.length ? "请处理这些材料，任务目标不明确时先向我提问。" : "");
  if (!message || busy()) return;
  if (Array.from(message).length > 12_000) return notice(byId("main-error"), "单条要求最多 12000 字，请拆分后发送。", true);
  if (!selected) { await create(); if (!selected) return; }
  const id = selected.id;
  const previousContext = structuredClone(selected.context ?? null), previousPanel = contextPanel.capture();
  const displayed = previousContext?.type === "requirements" && previousContext.agentId && previousContext.version
    ? { expectedRequirementAgentId: previousContext.agentId, expectedRequirementVersion: previousContext.version } : {};
  const input = { message, ...displayed, ...(attachmentIds.length ? { attachmentIds } : {}), ...(expectedReplyId ? { expectedReplyId } : {}) }, fingerprint = JSON.stringify(input);
  const request = retryRequest?.id === id && retryRequest.fingerprint === fingerprint
    ? retryRequest.body : { ...input, mutationId: crypto.randomUUID() };
  retryRequest = { id, fingerprint, body: request };
  const running: MainObservation & { reply: GroupMessageView } = { id, controller: new AbortController(), reply: { role: "assistant", content: "", status: "running" } };
  const animateSend = shortcut ? undefined : prepareSendMotion(Boolean(supplied));
  operation = running;
  setComposerProgress("正在处理…");
  selected.messages ||= [];
  const previous = selected.messages.length;
  const user: GroupMessageView = { role: "user", content: message, ...(attachmentIds.length ? { attachments: materials.attachments() } : {}) };
  selected.messages.push(user);
  if (!shortcut) messageInput.value = "";
  if (attachmentIds.length) materials.consume();
  needsConversationReload = false; notice(byId("main-error"), ""); render({ sending: true });
  const log = byId("main-messages");
  animateSend?.(log.children[previous]!);
  try {
    const result = await api.mainTurnBackground(id, { ...request, ...mainQueue.start(request.mutationId) }, { signal: running.controller.signal, onProgress(event) {
      if (operation !== running || running.controller.signal.aborted) return;
      if (event.type === "operation") { running.reference = event.operation as OperationReference; if (running.cancelRequested) void api.stopMainOperation(running.reference).catch(caught => showRecovery(`停止尚未确认：${errorInfo(caught).message}`)); return; }
      if (event.type === "text-start") running.reply.content = "";
      if (event.type === "text-delta") {
        running.reply.content += event.delta || "";
        // 保持刚发出的气泡和图片原位，只更新最后一条回复。
        const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 100;
        log.children[previous + 1]?.remove();
        log.append(messageRow(running.reply, { bubble: true }));
        if (atBottom) log.scrollTop = log.scrollHeight;
      }
      if (event.type === "status") setComposerProgress(event.label ?? "正在联系智能体、整理工作…");
      if (event.type === "context") applyContext(event.context as MainPanelContext | null | undefined, { reveal: true });
    } });
    running.controller.signal.throwIfAborted();
    if (result.conversation?.id !== id) throw new Error("主助理回复身份尚未确认。");
    selected = result.conversation;
    applyContext(result.context ?? selected.context, { reveal: true, syncRequirement: true });
    if (result.actions?.length && selected.messages?.length) selected.messages.at(-1)!.actions = result.actions;
    for (const action of result.actions || []) {
      if (action.type === "open_agent" && action.agentId === selected.context?.agentId && selected.context?.buildSubmission?.submitted !== false)
        document.dispatchEvent(new CustomEvent("neuma:navigate", { detail: { page: "agent", agentId: action.agentId } }));
      else if (action.type === "build_agent") buildRequirement(action.agentId, action.requirement || selected.context?.requirement);
    }
    if (result.sources?.some((source) => source.groupId && (source.type === "group_task"
      || (source.type === "group" && ["created", "updated", "archived"].includes(source.operation!))))) {
      document.dispatchEvent(new CustomEvent("neuma:groups-changed"));
    }
    retryRequest = null;
  } catch (caught) { if (operation !== running) return; const error = errorInfo(caught);
    const stopped = running.controller.signal.aborted || error.reason === "cancelled";
    if (stopped || error.reason) retryRequest = null;
    selected.context = previousContext; contextPanel.restore(previousPanel);
    selected!.messages!.splice(previous);
    if (attachmentIds.length) materials.restore(attachmentIds);
    if (!stopped && error.status === 409) {
      if (!shortcut && original && messageInput.value !== original)
        messageInput.value = messageInput.value ? `${original}\n${messageInput.value}` : original;
      retryRequest = null;
      showRecovery(error.message || "草稿已变化，请重新加载。");
      return;
    }
    if (!stopped && error.status === 400) {
      selected.messages!.push(user, { role: "assistant", content: "", status: "failed",
        diagnostic: { stage: "input", message: error.message || "这条请求未生效，请核对输入。" } });
      retryRequest = null;
      return;
    }
    if (running.reply.content) selected!.messages!.push(user, { ...running.reply, status: stopped ? "cancelled" : "error" });
    if (!shortcut && !byId("main-message").value.trim()) byId("main-message").value = message;
    showRecovery(stopped ? "本轮已停止，已保存的内容可重新加载查看。" : `${error.message} 当前输入已保留，可重试或重新加载。`, !stopped);
  } finally {
    mainQueue.settled(request.mutationId);
    if (operation !== running) return;
    operation = null;
    render(); await list();
    if (page === "chat") byId("main-message").focus();
  }
}
async function openIteration(agentId: string) {
  if (openingIteration === agentId) return;
  const errorTarget = byId(page === "agent" ? "agent-error" : page === "agents" ? "agents-error" : "main-error");
  if (removing || operation || materials.busy() || loading === "change")
    return notice(errorTarget, "请等当前操作完成，再打开迭代对话。", true);
  const token = ++activationSequence, key = `iteration:${agentId}`;
  const body = activationRetry?.key === key ? activationRetry.body : { mutationId: crypto.randomUUID() };
  activationRetry = { key, body }; openingIteration = agentId; notice(errorTarget, ""); controls();
  try {
    const { conversation } = await api.createConversation({ iterationAgentId: agentId, mutationId: body.mutationId });
    if (activationSequence !== token) return;
    if (!conversation?.id || removedIds.has(conversation.id) || conversation.iterationAgentId !== agentId
      || conversation.context?.type !== "requirements" || conversation.context.agentId !== agentId)
      throw new Error("返回的对话与这位助手不匹配，请重试。");
    if (selected) drafts.set(selected.id, messageInput.value);
    sequence++; historyRevision++; openingIteration = null; loading = "change";
    try {
      displayConversation(conversation, drafts.get(conversation.id) ?? "");
      document.dispatchEvent(new CustomEvent("neuma:navigate", { detail: { page: "chat" } }));
      applyContext(conversation.context, { reveal: true, force: true });
    } finally { loading = false; }
    activationRetry = null; render(); restoreObservation();
    if (page === "chat") messageInput.focus();
    if (listing) await listing;
    if (token === activationSequence) await list();
  } catch (caught) {
    if (token === activationSequence) {
      const error = errorInfo(caught);
      if (error.status === 400 || error.status === 409) activationRetry = null;
      notice(errorTarget, `迭代对话未打开。${error.message}`, true);
    }
  } finally {
    if (token === activationSequence) { openingIteration = null; controls(); }
  }
}
async function activateRequirements(agentId?: string) {
  if (agentId) return openIteration(agentId);
  if (!loaded) await list();
  if (busy()) return notice(byId("main-error"), "请等当前操作完成，再继续整理需求。", true);
  if (!selected || selected.iterationAgentId) { await create({ preserveInput: !selected }); if (!selected || selected.iterationAgentId) return; }
  const id = selected.id, token = ++activationSequence, key = `${id}:new`;
  const body = activationRetry?.key === key ? activationRetry.body : { mutationId: crypto.randomUUID() };
  activationRetry = { key, body }; loading = "change"; controls();
  document.dispatchEvent(new CustomEvent("neuma:navigate", { detail: { page: "chat" } }));
  try {
    const result = await api.activateRequirements(id, body);
    if (token !== activationSequence || selected?.id !== id) return;
    if (result.conversation?.id !== id) throw new Error("需求对话身份尚未确认。");
    selected = result.conversation; applyContext(result.context || selected.context, { reveal: true, force: true, syncRequirement: true }); activationRetry = null;
    needsConversationReload = false;
    notice(byId("main-error"), ""); render();
  } catch (caught) { const error = errorInfo(caught); if (token === activationSequence) showRecovery(`${error.message} 原对话与输入已保留。`); }
  finally { if (token === activationSequence) { loading = false; controls(); byId("main-message").focus(); } }
}
byId("main-chat-form").addEventListener("submit", (event) => { event.preventDefault(); void send(); });
byId("sidebar-main-new-chat").addEventListener("click", () => {
  if (busy()) return;
  const pending = create({ preserveInput: false });
  if (page !== "chat") document.dispatchEvent(new CustomEvent("neuma:navigate", { detail: { page: "chat" } }));
  return pending;
});
byId("sidebar-main-link").addEventListener("click", (event) => {
  if (!historyCollapsed) event.preventDefault();
  setHistoryCollapsed(!historyCollapsed);
});
byId("sidebar-main-link").addEventListener("keydown", (event) => {
  if (event.key !== " ") return;
  event.preventDefault();
  if (!event.repeat) byId("sidebar-main-link").click();
});
byId("sidebar-main-heading").addEventListener("click", (event) => {
  if (event.target === byId("sidebar-main-heading")) byId("sidebar-main-link").click();
});
byId("main-refresh").addEventListener("click", async () => { if (selected) await select(selected.id); await list(); });
byId("main-cancel").addEventListener("click", async () => {
  if (mainQueue.running()) { await mainQueue.stop(); return; }
  const current = operation; if (!current) return;
  byId("main-cancel").disabled = true;
  try { if (current.reference) await api.stopMainOperation(current.reference); else { current.cancelRequested = true; setComposerProgress("请求正在保存，接受后将停止。"); } }
  catch (caught) { const error = errorInfo(caught); showRecovery(`停止尚未确认：${error.message}`); }
  finally { byId("main-cancel").disabled = false; }
});
document.addEventListener("neuma:route", (event) => {
  if (openingIteration) { openingIteration = null; activationSequence++; controls(); }
  page = event.detail.page;
  contextPanel.route(page);
  if (page !== "chat") detachObservation();
  else if (!loaded) void list();
  else if (selected && !loading && !pendingHistoryNavigation) void select(selected.id);
});
document.addEventListener("neuma:main-requirements", (event) => void activateRequirements(event.detail?.agentId));
document.addEventListener("neuma:agent-runtime-change", (event) => contextPanel.runtime(event.detail));
historyLayout();
void list();

window.addEventListener?.("pagehide", detachObservation);
