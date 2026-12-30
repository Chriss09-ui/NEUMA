import { createQueuePanel, mergeQueue } from "./conversation-queue.js";
import type { OperationReference } from "./operation-view.js";
import type { AgentProfile, AgentRequirement, Message, RuntimeOperation, RuntimeResult, RuntimeState } from "./ui-types.js";
import type { HistoryItem } from "./agent-conversations.js";
import type { UiRoute } from "./browser-events.js";
interface AgentOperation extends RuntimeOperation { reference?: OperationReference; background?: boolean; cancelRequested?: boolean; kind: string; sourceKey: string; cancelPromise?: Promise<RuntimeResult> | undefined; development?: boolean | undefined }
interface AgentInspection { sequence: number; sourceKey: string; controller: AbortController; promise?: Promise<void> }
interface AgentState extends RuntimeState { sourceKey: string; sequence: number; inspection?: AgentInspection | null; needsInspection: boolean; inspectionError: boolean; rebuildRequested: boolean; error: string; buildError: string; label: string; operation: AgentOperation | null }
type SidebarHistory = ReturnType<typeof createSidebarHistory<HistoryItem>>;
import { pageElement, type PageElements } from "./page-elements.js";
import { confirmAction } from "./confirm-dialog.js";
import { errorInfo } from "./ui-types.js";
import { agentDisplayDescription, agentDisplayName, deleteAgentPreview } from "./state.js";
import { AgentConversationHistory } from "./agent-conversations.js";
import { AgentAttachments, createAgentAttachmentView } from "./agent-attachments.js";
import { addUserMessage, createReplyView, recoverInput, renderUserMessage } from "./chat-ui.js";
import { formatQuotedMessage, normalizeChatQuotes, type ChatQuote } from "./chat-quotes.js";
import { chatQuoteGroup, installChatSelection } from "./chat-quote-view.js";
import { agentBuildState, agentDevelopmentState, agentHistory, agentSourceKey, createAgentRuntime, developmentPhases } from "./agent-runtime.js";
import { createDevelopmentView, describeEnvironment, pageCheckDetails } from "./agent-details-view.js";
import type { AgentMakingView } from "./agent-build-view.js";
import { agentMakingState, createAgentMakingView, rememberArchitectureThought } from "./agent-build-view.js";
import { avatarColors, installAvatarMotion, renderAgentAvatar, resolveAgentAvatar, setAgentAvatarActivity } from "./agent-avatar.js";
import { conversationDate } from "./group-view.js";
import { createSidebarHistory } from "./sidebar-history.js";
import { getApplicationContext } from "./application-context.js";

installAvatarMotion(document, window);

let storage: Storage | null;
try { storage = window.localStorage; } catch { storage = null; }
let agents: AgentRequirement[] = [];
let mainBusy = false;
let route: UiRoute = { page: "chat", agentId: null, groupId: null };
const runtimes = new Map<string, AgentState>(), inputs = new Map<string, string>();
const sidebarAvatars = new Map<string, { mark: HTMLElement; status: HTMLElement; restingLabel: string }>(), sidebarHistories = new Map<string, SidebarHistory>(), collapsedAvatars = new Map<string, { link: HTMLAnchorElement; mark: HTMLElement }>();
const avatarActivityLabels: Record<string, string> = { thinking: "正在思考…", working: "正在工作…", queued: "等待开始…" };
const profileVersions = new Map<string, number>(), broadcasting = new Set<string>();
let profilesError = "";
let developmentView: (ReturnType<typeof createDevelopmentView<HTMLElement & {open?:boolean}>> & { agentId: string }) | null = null;
let makingView: (AgentMakingView & { agentId: string }) | null = null;
let inspectionTimer: number | null = null;
let activeInspections = 0;
const inspectionWaiters = new Set<() => void>();
const api = createAgentRuntime();
const attachments = new AgentAttachments({ api, onChange(id, cid) {
  if (!visible(id) || !current() || (cid && conversation(id).id !== cid)) return;
  if (!cid) renderMessages(current()!);
  renderControls(current()!);
} });
const history = new AgentConversationHistory({ api, storage, exists: (id) => agents.some((agent) => agent.id === id),
  hasLocalDraft: (id, cid) => Boolean(inputs.get(cid) || attachments.state(id, cid).items.length),
  onForget(id, cid) { inputs.delete(cid); attachments.clear(id, cid); },
  onChange(id, messagesChanged = false) {
    const agent = agents.find((entry) => entry.id === id);
    if (agent) renderHistory(agent);
    if (!visible(id) || !current()) return;
    if (messagesChanged) renderMessages(current()!);
    renderControls(current()!);
    const item = conversation(id);
    if (messagesChanged && item.loaded && !item.turn) void privateQueue.refresh();
    renderConversationDate(item);
    byId("agent-conversation-title").textContent = item.messages.length || item.saveVersion ? item.title : agentDisplayName(current());
    renderStorageNote(current()!);
  } });
const conversations = history.active;
const switchRequests = new Map<string, number>();
const byId = <K extends keyof PageElements>(id: K) => pageElement(document, id);
const input = byId("agent-message");
const privateQueue = createQueuePanel("agent", input, {
  read() {
    const agent = current(); if (!agent) return null;
    const item = conversation(agent.id);
    if (attachments.blocked(agent.id, item.id)) return null;
    return { message: formatQuotedMessage(input.value.trim(), item.quoteDraft || []),
      attachmentIds: attachments.refs(agent.id, item.id).map(entry => entry.id) };
  },
  consume() {
    const agent = current()!, item = conversation(agent.id);
    attachments.consume(agent.id, item.id); item.quoteDraft = [];
    input.value = ""; input.dispatchEvent(new Event("input")); renderControls(agent);
  },
  restore(entry) {
    const agent = current()!, item = conversation(agent.id);
    input.value = entry.message; input.dispatchEvent(new Event("input"));
    attachments.restore(agent.id, item.id, entry.attachmentIds.map(id => ({ id })));
  },
  update(view) {
    const agent = current();
    if (!agent || agent.id !== view.scope.agentId) return;
    const item = conversation(agent.id);
    if (item.id !== view.scope.conversationId || item.loading || !item.loaded || item.deleting) return;
    if (item.turn) {
      const first = view.runs[0]!;
      if (first.status === "running" && view.sessionId === item.sessionId && !item.turn.controller.signal.aborted) {
        const { reply } = item.turn;
        reply.content = first.reply; reply.label = first.label || "";
        reply.status = first.reply ? "writing" : "thinking";
        item.turn.avatarActivity = first.phase === "queued" ? "queued" : first.phase === "tool" || first.reply ? "working" : "thinking";
        updateReply(agent.id, item);
      }
      return;
    }
    const running = view.runs.at(-1)?.status === "running";
    if (view.sessionId && running) item.sessionId = view.sessionId;
    if (mergeQueue(view, item.messages)) {
      renderMessages(agent);
      if (!running) void history.changed(agent.id, item, { immediate: true });
    }
    renderControls(agent);
  },
});
const iterationButtons = [byId("agent-iterate"), byId("agent-iterate-shortcut")];
const current = () => agents.find((item) => item.id === route.agentId);
const visible = (id: string | null, conversation?: HistoryItem) => route.page === "agent" && route.agentId === id
  && (!conversation || conversations.get(id!) === conversation);
const attachmentView = createAgentAttachmentView({ document, api, attachments, onChange(id) {
  if (visible(id) && current()) renderMessages(current()!);
} });

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text: string | undefined) {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text!;
  return node;
}

function action(action: string, id = route.agentId) {
  document.dispatchEvent(new CustomEvent("neuma:agent-action", { detail: { action, id } }));
}

function conversation(id: string) {
  return history.current(id);
}

function savedInput(id: string, cid = conversation(id).id) {
  return inputs.get(cid) ?? history.state(id).items.get(cid)?.inputDraft ?? "";
}

function rememberInput(id: string, item: HistoryItem, value: string) {
  history.saveInput(id, item, value);
  if (value && item.inputDraft !== value) inputs.set(item.id, value);
  else inputs.delete(item.id);
}

async function loadConversation(agent: AgentRequirement) {
  const state = history.state(agent.id), previous = conversation(agent.id), selection = state.selection;
  await history.load(agent);
  const selected = conversation(agent.id);
  if (history.states.get(agent.id) !== state || state.selection !== selection || selected === previous
    || previous.messages.length || previous.saveVersion) return;
  const draft = visible(agent.id) ? input.value : savedInput(agent.id, previous.id);
  if (draft && !savedInput(agent.id, selected.id)) {
    rememberInput(agent.id, selected, draft);
    inputs.delete(previous.id); history.saveInput(agent.id, previous, "");
    history.pruneEmpty(agent.id, previous);
  }
  if (visible(agent.id)) { input.value = savedInput(agent.id, selected.id); input.dispatchEvent(new Event("input")); }
}

let historyMenu: { agentId: string; conversationId: string; trigger: HTMLButtonElement; row: HTMLElement } | null = null;
const historyActionErrors = new Map<string, string>();

function closeHistoryMenu(restoreFocus = false) {
  if (!historyMenu) return;
  const { trigger, row } = historyMenu;
  historyMenu = null;
  byId("agent-history-menu").hidden = true;
  trigger.setAttribute("aria-expanded", "false");
  row.classList.remove("has-open-menu");
  if (restoreFocus) trigger.focus({ preventScroll: true });
}

function openHistoryMenu(agentId: string, item: HistoryItem, trigger: HTMLButtonElement, row: HTMLElement, focusItem = false) {
  const wasOpen = historyMenu?.trigger === trigger;
  closeHistoryMenu();
  if (wasOpen || item.deleting) return;
  const menu = byId("agent-history-menu"), remove = byId("agent-history-delete");
  historyMenu = { agentId, conversationId: item.id, trigger, row };
  trigger.setAttribute("aria-expanded", "true");
  row.classList.add("has-open-menu");
  const actionLabel = history.isDraft(agentId, item) ? "放弃草稿" : "删除对话";
  remove.querySelector("span")!.textContent = actionLabel;
  remove.setAttribute("aria-label", `${actionLabel}：${historyTitle(agentId, item)}`);
  menu.setAttribute("aria-label", `对话操作：${historyTitle(agentId, item)}`);
  menu.hidden = false;
  const anchor = trigger.getBoundingClientRect(), height = menu.getBoundingClientRect().height;
  const below = anchor.bottom + 4;
  menu.style.left = `${Math.max(8, anchor.right - 152)}px`;
  menu.style.top = `${Math.max(8, below + height <= window.innerHeight - 8 ? below : anchor.top - height - 4)}px`;
  if (focusItem) remove.focus({ preventScroll: true });
}

function historyDate(date: Date, today: Date) {
  if (!Number.isFinite(date.getTime())) return { group: "更早", label: "" };
  const day = new Date(date); day.setHours(0, 0, 0, 0);
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  const week = new Date(today); week.setDate(today.getDate() - 6);
  const group = day.getTime() === today.getTime() ? "今天" : day.getTime() === yesterday.getTime() ? "昨天"
    : day >= week && day < today ? "近7天"
      : `${date.getFullYear() === today.getFullYear() ? "" : `${date.getFullYear()}年`}${date.getMonth() + 1}月`;
  const time = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  return { group, label: group === "今天" || group === "昨天" ? time : `${date.getMonth() + 1}/${date.getDate()} ${time}` };
}

function historyTitle(id: string, item: HistoryItem) {
  if (!history.isDraft(id, item)) return item.title;
  const preview = savedInput(id, item.id).trim() || attachments.state(id, item.id).items[0]?.name || "";
  return `草稿 · ${Array.from(preview).slice(0, 30).join("")}`;
}

function renderHistory(agent: AgentRequirement) {
  const view = sidebarHistories.get(agent.id);
  if (!view) return;
  const state = history.state(agent.id), selected = conversation(agent.id);
  const drafts = [...state.items.values()].filter(item => item !== selected && history.isDraft(agent.id, item)).reverse();
  const records = [...drafts, ...history.records(agent.id)];
  view.newChat.disabled = Boolean(selected.deleting);
  if (historyMenu?.agentId === agent.id) closeHistoryMenu(true);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  view.update({ records, active: visible(agent.id), status: state.loading ? "正在读取历史对话…" : state.error
    || historyActionErrors.get(agent.id) || (!records.length ? "还没有对话" : ""),
    renderRow(item) {
      const title = historyTitle(agent.id, item);
      const stamp = historyDate(new Date(item.updatedAt!), today);
      const row = element("div", "agent-history-row", "");
      row.classList.toggle("is-current", visible(agent.id) && item === selected);
      const select = element("button", "agent-history-select", "");
      select.type = "button"; select.dataset.conversationId = item.id;
      select.setAttribute("aria-label", `打开对话：${title}${item.pendingSync ? "，待同步" : ""}`);
      if (visible(agent.id) && item === selected) select.setAttribute("aria-current", "true");
      select.title = `${title}${stamp.label ? ` · ${stamp.label}` : ""}${item.pendingSync ? " · 待同步" : ""}`;
      select.append(element("span", "agent-history-title", title), element("span", "agent-history-time",
        `${stamp.label}${item.pendingSync ? " · 待同步" : ""}`));
      select.disabled = item.deleting;
      select.addEventListener("click", () => selectConversation(agent.id, item.id));
      const more = element("button", "agent-history-more", "");
      more.type = "button"; more.dataset.conversationId = item.id; more.disabled = item.deleting;
      more.setAttribute("aria-label", `对话操作：${title}`); more.title = "更多操作";
      more.setAttribute("aria-haspopup", "menu"); more.setAttribute("aria-expanded", "false");
      more.setAttribute("aria-controls", "agent-history-menu");
      const dots = element("span", "agent-history-more-icon", ""); dots.setAttribute("aria-hidden", "true"); more.append(dots);
      more.addEventListener("click", () => openHistoryMenu(agent.id, item, more, row));
      more.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        if (historyMenu?.trigger === more) byId("agent-history-delete").focus({ preventScroll: true });
        else openHistoryMenu(agent.id, item, more, row, true);
      });
      row.append(select, more); return row;
    },
  });
}

async function stopConversation(id: string, item = conversation(id)) {
  const operation = item.turn;
  if (!operation) return;
  operation.controller.abort();
  operation.reply.status = "stopped";
  operation.reply.error = "本轮任务未完成，已显示的内容保留。";
  const user = item.messages[item.messages.indexOf(operation.reply) - 1];
  if (user?.role === "user") { user.delivery = "stopped"; attachments.restore(id, item.id, user.attachments); }
  item.turn = null;
  syncAvatarActivity(agents.find((agent) => agent.id === id));
  void history.changed(id, item, { immediate: true });
  if (visible(id, item) && current()) { renderMessages(current()!); renderControls(current()!); }
  try { await api.cancel(item.sessionId); }
  catch (caught) { const error = errorInfo(caught); item.error = error.message || "停止请求未确认，请稍后重试。"; }
}

async function selectConversation(id: string, cid: string) {
  if (!agents.some((agent) => agent.id === id)) return;
  if (!visible(id)) document.dispatchEvent(new CustomEvent("neuma:navigate", { detail: { page: "agent", agentId: id } }));
  if (!visible(id)) return;
  if (conversation(id).id === cid) { input.focus({ preventScroll: true }); return; }
  const sequence = (switchRequests.get(id) || 0) + 1;
  switchRequests.set(id, sequence);
  const previous = conversation(id);
  rememberInput(id, previous, input.value);
  if (!privateQueue.enabled) await stopConversation(id, previous);
  if (!visible(id) || switchRequests.get(id) !== sequence) return;
  await history.select(id, cid);
  if (!visible(id) || switchRequests.get(id) !== sequence || conversation(id).id !== cid) return;
  input.value = savedInput(id, cid);
  input.dispatchEvent(new Event("input"));
  renderWorkspace(); input.focus();
}

async function deleteConversation(id: string, cid: string) {
  const item = history.state(id).items.get(cid);
  if (!item || item.deleting) return;
  const draft = history.isDraft(id, item);
  if (!await confirmAction({
    tone: "danger", title: draft ? "放弃草稿？" : "删除对话？", subject: historyTitle(id, item),
    action: draft ? "放弃草稿" : "删除对话",
    message: draft ? "草稿内容和待发送的附件将一并移除。" : "删除后无法恢复这段对话。\n已生成的文件仍可在产物中查看。",
  })) return;
  if (history.states.get(id)?.items.get(cid) !== item || item.deleting || history.isDraft(id, item) !== draft) return;
  historyActionErrors.delete(id);
  const selected = conversation(id) === item;
  await stopConversation(id, item);
  if (!await history.remove(id, cid)) {
    if (history.state(id).items.get(cid) === item) {
      historyActionErrors.set(id, `未能删除“${item.title}”：${item.storageError || "删除失败，请重试。"}`);
      const agent = agents.find((entry) => entry.id === id); if (agent) renderHistory(agent);
    }
    return;
  }
  if (selected && visible(id)) { input.value = savedInput(id); input.dispatchEvent(new Event("input")); input.focus(); }
}

function runtime(agent: AgentRequirement) {
  if (!runtimes.has(agent.id)) runtimes.set(agent.id, {
    status: "unchecked", sourceKey: agentSourceKey(agent), definition: null, architecture: null, development: null, operation: null, inspection: null, sequence: 0,
    error: "", buildError: "", label: "", needsInspection: true, inspectionError: false, rebuildRequested: false, application: null,
  });
  return runtimes.get(agent.id)!;
}

function showError(text = "") {
  byId("agent-error").textContent = text;
  byId("agent-error").hidden = !text;
}

function avatarActivity(agent: AgentRequirement) {
  const state = runtime(agent), turn = conversations.get(agent.id)?.turn;
  if (turn) return turn.controller.signal.aborted || ["complete", "error", "stopped"].includes(turn.reply.status!)
    ? "idle" : turn.avatarActivity || "thinking";
  if (state.operation?.controller.signal.aborted || state.operation?.stopping) return "idle";
  if (agentDevelopmentState(agent, state).active || state.operation?.development || state.operation?.kind?.startsWith("development")) return "working";
  if (state.operation?.kind === "build" || ["building", "designing", "evaluating"].includes(state.status)) return "thinking";
  return "idle";
}

function syncAvatarActivity(agent: AgentRequirement | undefined) {
  if (!agent) return;
  const activity = avatarActivity(agent), sidebar = sidebarAvatars.get(agent.id);
  if (sidebar) {
    setAgentAvatarActivity(sidebar.mark, activity);
    sidebar.status.textContent = avatarActivityLabels[activity] || sidebar.restingLabel;
    sidebar.status.hidden = runtime(agent).status === "ready" && activity === "idle";
  }
  setAgentAvatarActivity(collapsedAvatars.get(agent.id)?.mark, activity);
  if (visible(agent.id)) setAgentAvatarActivity(byId("agent-icon"), activity);
}

function renderCollapsedAgents() {
  const rail = byId("sidebar-agent-rail"), shown = [...sidebarHistories.keys()]
    .map((id) => agents.find((agent) => agent.id === id)).filter((agent): agent is AgentRequirement => Boolean(agent));
  for (const [id, view] of collapsedAvatars) if (!shown.some((agent) => agent.id === id)) {
    if (view.link.contains(document.activeElement)) byId("sidebar-toggle").focus({ preventScroll: true });
    view.link.remove(); collapsedAvatars.delete(id);
  }
  rail.hidden = !shown.length;
  for (const [index, agent] of shown.entries()) {
    let view = collapsedAvatars.get(agent.id);
    if (!view) {
      const link = element("a", "collapsed-agent-link", ""), mark = element("span", "collapsed-agent-avatar agent-avatar", "");
      link.href = `#agent/${encodeURIComponent(agent.id)}`; link.dataset.agentId = agent.id;
      mark.setAttribute("aria-hidden", "true"); link.append(mark);
      link.addEventListener("click", (event) => {
        if (event.defaultPrevented || (event.button ?? 0) !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void inspectOnSelection(agent.id);
        document.dispatchEvent(new CustomEvent("neuma:navigate", { detail: { page: "agent", agentId: agent.id } }));
      });
      view = { link, mark }; collapsedAvatars.set(agent.id, view);
    }
    const name = agentDisplayName(agent);
    view.link.title = name; view.link.setAttribute("aria-label", `打开${name}的对话`);
    if (visible(agent.id)) view.link.setAttribute("aria-current", "page"); else view.link.removeAttribute("aria-current");
    renderAgentAvatar(view.mark, agent, { activity: avatarActivity(agent) });
    if (rail.children[index] !== view.link) {
      const focused = view.link === document.activeElement;
      rail.insertBefore(view.link, rail.children[index] ?? null);
      if (focused) view.link.focus({ preventScroll: true });
    }
  }
}

function renderSidebar() {
  const list = byId("sidebar-agent-list");
  for (const [id, view] of sidebarHistories) if (!agents.some((agent) => agent.id === id)) {
    if (historyMenu?.agentId === id) closeHistoryMenu();
    view.root.remove(); sidebarHistories.delete(id); sidebarAvatars.delete(id);
  }
  byId("sidebar-agents-empty").hidden = agents.length > 0;
  for (const agent of agents) {
    let view = sidebarHistories.get(agent.id);
    const name = agentDisplayName(agent);
    if (!view) {
      const mark = element("span", "agent-avatar", ""); mark.setAttribute("aria-hidden", "true");
      view = createSidebarHistory<HistoryItem>({ document, storage, id: `sidebar-agent-history-${agent.id}`, title: name,
        href: `#agent/${encodeURIComponent(agent.id)}`, icon: mark, className: "sidebar-agent",
        onExpand(open) { if (!open && historyMenu?.agentId === agent.id) closeHistoryMenu(); if (open) return loadConversation(agent); },
        onOpen: () => inspectOnSelection(agent.id),
        onNew: () => newConversation(agent.id),
      });
      sidebarHistories.set(agent.id, view); list.append(view.root);
      const status = element("small", "sidebar-agent-status", "");
      view.link.append(status); sidebarAvatars.set(agent.id, { mark, status, restingLabel: "" });
      if (view.expanded) void loadConversation(agent);
    }
    const avatar = sidebarAvatars.get(agent.id)!, state = runtime(agent);
    renderAgentAvatar(avatar.mark, agent, { activity: avatarActivity(agent) });
    const statusLabel: Record<string, string> = { building: "正在设计与检查", designing: "正在设计", evaluating: "正在评估", developing: "研发进行中",
      needs_changes: "方案待调整", needs_evidence: "待补充依据", needs_connection: "待连接能力",
      needs_development: "需要研发", infeasible: "方案不可行", failed: "处理失败", cancelled: "已停止",
      blocked: "尚未就绪", stale: "需求已更新 · 待生成", unchecked: "正在读取状态", checking: "正在读取状态",
      error: state.inspectionError ? "状态读取失败" : "处理失败" };
    avatar.restingLabel = state.status === "ready" ? "可以运行" : statusLabel[state.status] || "待生成";
    avatar.status.textContent = avatarActivityLabels[avatarActivity(agent)] || avatar.restingLabel;
    avatar.status.hidden = state.status === "ready" && avatarActivity(agent) === "idle";
    view.update({ title: name }); view.link.title = `${name} · ${avatar.status.textContent}`; renderHistory(agent);
  }
  renderCollapsedAgents();
}

function renderConversationDate(item: HistoryItem) {
  const container = byId("agent-messages"), date = item.messages.length ? conversationDate(item.createdAt) : null;
  let label = container.querySelector(".conversation-date");
  if (!date) { label?.remove(); return; }
  if (!label) {
    label = element("time", "conversation-date", date.label);
    container.prepend(label);
  }
  if (label.textContent !== date.label) label.textContent = date.label;
  if (label.getAttribute("datetime") !== date.dateTime) label.setAttribute("datetime", date.dateTime);
}

const messageView: { item: HistoryItem | null; reply: ReturnType<typeof createReplyView> | null; userRow: HTMLElement | null } =
  { item: null, reply: null, userRow: null };
const dismissQuote = installChatSelection(byId("agent-messages"), quote => {
  if (messageView.item) addQuotes(messageView.item, [quote]);
});
let quoteView: { quotes: ChatQuote[]; group: HTMLElement } | undefined;

function renderQuoteDraft(agent: AgentRequirement, item: HistoryItem) {
  const quotes = item.quoteDraft;
  input.placeholder = quotes?.length ? "输入问题，或直接发送让助手解释引用内容…" : `给 ${agentDisplayName(agent)} 发消息…`;
  if (quoteView?.quotes === quotes || (!quoteView && !quotes?.length)) return;
  const messages = byId("agent-messages");
  const atEnd = messages.scrollHeight - messages.scrollTop - messages.clientHeight <= 32;
  quoteView?.group.remove();
  quoteView = undefined;
  if (!quotes?.length) return;
  const group = chatQuoteGroup(quotes, index => {
    if (!visible(agent.id, item) || item.quoteDraft !== quotes) return;
    item.quoteDraft = quotes.filter((_, i) => index !== i);
    rememberInput(agent.id, item, input.value);
    renderQuoteDraft(agent, item);
    input.focus({ preventScroll: true });
  });
  quoteView = { quotes, group };
  byId("agent-chat-form").prepend(group);
  if (atEnd) messages.scrollTop = messages.scrollHeight;
}

function addQuotes(item: HistoryItem, additions: ChatQuote[]) {
  const agent = current();
  if (!agent || !visible(agent.id, item) || input.disabled || item.deleting) return false;
  const quotes = [...(item.quoteDraft || [])];
  for (const entry of additions) {
    if (!quotes.some(other => other.kind === entry.kind && other.text === entry.text
      && (entry.kind !== "step" || (other.kind === "step" && other.title === entry.title)))) quotes.push(entry);
  }
  try { item.quoteDraft = normalizeChatQuotes(quotes); }
  catch (error) { showError(errorInfo(error).message); return false; }
  rememberInput(agent.id, item, input.value);
  renderQuoteDraft(agent, item);
  input.focus({ preventScroll: true });
  return true;
}

function clearMessageView() {
  dismissQuote();
  byId("agent-messages").replaceChildren();
  messageView.item = null;
  messageView.reply = null;
  messageView.userRow = null;
}
function renderMessages(agent: AgentRequirement) {
  const container = byId("agent-messages"), item = conversation(agent.id);
  clearMessageView();
  messageView.item = item;
  renderConversationDate(item);
  attachments.hydrate(agent.id, item.messages.flatMap((message) => message.role === "user" ? message.attachments || [] : []));
  if (!item.messages.length) {
    const welcome = element("div", "welcome", "");
    const mark = element("span", "welcome-mark", "");
    renderAgentAvatar(mark, agent);
    welcome.append(mark,
      element("strong", "", `这里是「${agentDisplayName(agent)}」的对话`),
      element("p", "", agentDisplayDescription(agent)),
      element("p", "muted-note", runtime(agent).status === "ready"
        ? "输入一项任务，让这个智能体开始处理。" : "设计与检查通过，并生成可用的智能体后，就可以在这里执行任务。"));
    container.append(welcome);
  }
  let lastUserRow: HTMLElement | null = null;
  for (const message of item.messages) {
    if (message.role === "user") {
      lastUserRow = userRow(agent.id, item, message);
      container.append(lastUserRow);
    }
    else {
      const view = createReplyView(agentDisplayName(agent), prompt => {
        if (!visible(agent.id, item) || input.disabled) return false;
        if (typeof prompt !== "string") return addQuotes(item, [prompt]);
        if (input.value.trim() && input.value.trim() !== prompt && input.value.length + 2 + prompt.length > input.maxLength) return false;
        recoverInput(input, prompt);
        input.setSelectionRange(input.value.length, input.value.length);
        return true;
      });
      view.update(message);
      container.append(view.row);
      if (message === item.turn?.reply) { messageView.reply = view; messageView.userRow = lastUserRow; }
    }
  }
  container.scrollTop = container.scrollHeight;
}

function userRow(id: string, item: HistoryItem, message: Message) {
  return renderUserMessage(message, input, {
    attachmentLabel: (ref) => attachments.material(id, ref.id)?.name || "已保存的附件",
    attachmentInfo: (ref) => attachments.material(id, ref.id),
    onAttachment: (ref) => { if (visible(id, item)) return attachmentView.showPreview(id, ref.id); },
    onRecover: (user) => {
      if (!visible(id, item)) return;
      attachments.restore(id, item.id, user.attachments);
      if (user.quotes?.length) addQuotes(item, user.quotes);
    },
  });
}

function conversationBusy(agent: AgentRequirement, state: AgentState, item: HistoryItem) {
  const library = history.state(agent.id);
  return Boolean(state.operation || item.turn || serverOperationPending(agent, state) || item.loading
    || (library.loading && library.selection === library.loading.selection) || item.deleting
    || (!item.loaded && item.saveVersion));
}

function renderControls(agent: AgentRequirement) {
  syncAvatarActivity(agent);
  const state = runtime(agent), item = conversation(agent.id), operation = state.operation || item.turn;
  const development = agentDevelopmentState(agent, state);
  const library = history.state(agent.id);
  if (visible(agent.id, item)) privateQueue.select(item.id, agent.id);
  const busy = conversationBusy(agent, state, item) || privateQueue.running();
  byId("agent-runtime-status").textContent = state.status === "building" ? state.label || "正在设计与检查…"
    : state.status === "ready" && item.turn ? "正在处理任务…"
      : state.status === "stale" ? "需求已更新，请重新生成后继续任务。"
        : state.status === "checking" || state.status === "unchecked" ? "正在读取智能体…"
          : state.status === "error" ? "生成未完成，可以重试。" : state.label || "需求已确认，点击生成智能体开始设计与检查。";
  if (profilesError) byId("agent-runtime-status").textContent += " · 名称与图标暂时未加载";
  byId("agent-build").disabled = busy || state.status === "checking" || state.architecture?.designRecovery?.status === "blocked";
  byId("agent-build").textContent = state.status === "building" ? "正在生成…" : state.architecture?.designRecovery
    ? agentMakingState(agent, state).actionLabel : state.definition ? "重新生成智能体" : "生成智能体";
  byId("agent-send").hidden = Boolean(operation || privateQueue.running());
  byId("agent-send").disabled = state.status !== "ready" || busy || attachments.blocked(agent.id, item.id);
  renderQuoteDraft(agent, item);
  attachmentView.setContext({ agentId: agent.id, conversationId: item.id, disabled: state.status !== "ready" || busy && !privateQueue.running() });
  byId("agent-cancel-reply").hidden = !operation && !privateQueue.running() || Boolean(operation?.kind?.startsWith("development") || operation?.development);
  byId("agent-cancel-reply").disabled = Boolean(operation?.controller.signal.aborted);
  byId("agent-chat-form").setAttribute("aria-busy", String(busy));
  byId("agent-chat-save-status").textContent = item.messages.length
    ? item.saving ? "保存中" : item.pendingSync ? "待同步" : item.saved ? "已保存" : "自动保存" : "自动保存";
  byId("agent-chat-save-status").hidden = !item.storageError;
  byId("agent-chat-save-status").dataset.error = String(Boolean(item.storageError));
  byId("agent-chat-retry").hidden = !item.storageError && !library.error;
  byId("agent-chat-retry").disabled = Boolean(item.saving || item.loading || library.loading || item.conflict);
  byId("agent-chat-fork").hidden = !item.conflict;
  byId("agent-chat-fork").disabled = Boolean(item.turn || item.deleting);
  byId("agent-save-actions").hidden = !item.storageError && !library.error && !item.conflict;
  showError(item.error || item.storageError || state.error);
  renderDevelopment(agent, development);
  renderMaking(agent);
  broadcastRuntime(agent);
  scheduleInspection(agent);
}

function renderMaking(agent: AgentRequirement) {
  const state = runtime(agent), active = Boolean(state.activeRuntime), updateAvailable = active && Boolean(state.updateStatus || state.operation);
  const toggle = byId("agent-upgrade-toggle");
  toggle.hidden = !updateAvailable;
  if (!updateAvailable) state.showUpgrade = false;
  toggle.textContent = state.showUpgrade ? "返回当前版本" : "查看更新进度";
  toggle.setAttribute("aria-expanded", String(Boolean(state.showUpgrade)));
  toggle.title = state.operation ? "当前版本保留；更新期间暂时停止提交新任务。" : "查看最近一次更新的进度和结果。";
  const showingUpdate = updateAvailable && Boolean(state.showUpgrade);
  const making = showingUpdate || !active && state.status !== "ready" && !state.application?.pageReady && !conversation(agent.id).turn;
  byId("agent-making-panel").hidden = !making;
  byId("agent-conversation").hidden = making;
  byId("agent-workspace").classList.toggle("is-making", making && !showingUpdate);
  byId("agent-workspace").classList.toggle("showing-update", showingUpdate);
  if (!making) { byId("agent-making-content").replaceChildren(); makingView = null; return; }
  const focused = makingView?.agentId === agent.id
    ? (["stop", "start", "details"] as const).find((key) => makingView![key] === document.activeElement) : null;
  const thoughtsOpen = makingView?.agentId === agent.id ? Boolean(makingView.thoughts?.open) : false;
  const progressState = showingUpdate ? { ...state, ...agentBuildState(agent, { agent: state.definition, architecture: state.architecture, development: state.development }) } : state;
  makingView = { ...createAgentMakingView(agent, progressState, {
    onStop: () => stopMaking(agent.id),
    onStart: () => {
      const development = agentDevelopmentState(agent, state);
      return development.canStart || development.canResume ? developAgent(agent.id)
        : buildAgent(agent.id, false, progressState.architecture?.designRecovery?.request);
    },
    onDetails: () => {
      if (byId("agent-panel-toggle").getAttribute("aria-expanded") !== "true") byId("agent-panel-toggle").click();
      byId("agent-details-profile-tab").click();
      const details = byId("agent-brief").closest?.("details");
      if (details) details.open = true;
    },
    thoughtsOpen,
  }), agentId: agent.id };
  byId("agent-making-content").replaceChildren(makingView.root);
  if (focused) (makingView[focused] || makingView.start || makingView.details).focus({ preventScroll: true });
}

function clearInspectionTimer() {
  if (inspectionTimer !== null) clearTimeout(inspectionTimer);
  inspectionTimer = null;
}

function serverOperationPending(agent: AgentRequirement, state = runtime(agent)) {
  const architecture = state.architecture;
  return architecture?.agentId === agent.id && agentSourceKey(architecture) === state.sourceKey
    && (["designing", "evaluating"].includes(architecture.status) || agentDevelopmentState(agent, state).active);
}

function scheduleInspection(agent: AgentRequirement | undefined) {
  if (!agent || !visible(agent.id)) return;
  clearInspectionTimer();
  const state = runtime(agent);
  if (state.operation || conversations.get(agent.id)?.turn || state.inspection
    || !serverOperationPending(agent, state)) return;
  inspectionTimer = setTimeout(() => {
    inspectionTimer = null;
    const latest = current();
    if (visible(agent.id) && latest) return inspectAgent(latest, true);
  }, 3000);
}

function renderDevelopment(agent: AgentRequirement, development = agentDevelopmentState(agent, runtime(agent))) {
  const container = document.getElementById("agent-development");
  if (!container) return;
  const state = runtime(agent), operation = state.operation?.kind?.startsWith("development") || state.operation?.development ? state.operation : null;
  container.hidden = !development.visible && !operation;
  if (container.hidden) { container.replaceChildren(); developmentView = null; return; }
  const focusedAction = developmentView?.agentId === agent.id
    ? document.activeElement === developmentView.start ? "start" : document.activeElement === developmentView.stop ? "stop" : null : null;
  const tasksOpen = developmentView?.agentId === agent.id ? developmentView.taskDetails?.open : undefined;
  const previous = developmentView?.agentId === agent.id && developmentView.runId === development.record?.id ? developmentView : null;
  developmentView = { ...createDevelopmentView(development, { phase: operation?.phase, label: operation?.label, tasksOpen,
    onLibraryDecision: async approved => {
      const record = development.record;
      if (!record?.pageProposal) return;
      const result = await api.decidePageLibrary(agent.id,{runId:record.id,digest:record.pageProposal.digest,approved});
      if (state.development?.id !== record.id || !result.development) return;
      state.development = result.development;
      state.label = result.development.summary ?? ""; state.error = state.buildError = "";
      if (visible(agent.id)) {
        renderControls(agent);
        makingView?.start?.focus({preventScroll:true});
      }
    },
    busy: Boolean(operation), stopping: Boolean(operation?.stopping || operation?.controller.signal.aborted),
    showActions: false,
    onStart: () => developAgent(agent.id), onStop: () => operation?.kind === "build" ? stopAgent(agent.id) : stopDevelopment(agent.id) }), agentId: agent.id };
  if (previous?.checkDetails && developmentView.checkDetails) {
    if (JSON.stringify(previous.checks) === JSON.stringify(developmentView.checks)) {
      developmentView.checkDetails.replaceWith(previous.checkDetails);
      developmentView.checkDetails = previous.checkDetails;
    } else developmentView.checkDetails.open = previous.checkDetails.open ?? false;
  }
  container.replaceChildren(developmentView.root);
  if (focusedAction) (developmentView[focusedAction] || developmentView.start || developmentView.stop || developmentView.root).focus({ preventScroll: true });
}

function broadcastRuntime(agent = current()) {
  if (!agent || broadcasting.has(agent.id)) return;
  agent = agents.find((entry) => entry.id === agent!.id);
  if (!agent) return;
  const state = runtime(agent), item = conversation(agent.id), development = agentDevelopmentState(agent, state);
  const busy = Boolean(state.operation || item.turn || development.active || item.loading || history.state(agent.id).loading);
  broadcasting.add(agent.id);
  try {
    document.dispatchEvent(new CustomEvent("neuma:agent-runtime-change", { detail: {
      agentId: agent.id, agent: structuredClone(agent), definition: state.definition ? structuredClone(state.definition) : null,
      architecture: state.architecture ? structuredClone(state.architecture) : null,
      development: state.development ? structuredClone(state.development) : null,
      application: state.application ? structuredClone(state.application) : null,
      configurationAction: state.gatewayPending ? "配置本机接口" : null,
      developmentAction: development.canStart || development.canResume ? development.actionLabel : null,
      buildAction: state.architecture?.designRecovery ? agentMakingState(agent, state).actionLabel : null,
      buildBlocked: state.architecture?.designRecovery?.status === "blocked",
      status: state.status, ready: state.status === "ready" && !busy, busy, error: item.error || item.storageError || state.error,
    } }));
  } finally { broadcasting.delete(agent.id); }
}

function syncProfile(id: string, profile: AgentProfile | undefined, version: number) {
  const agent = agents.find((entry) => entry.id === id);
  if (!agent || !profile || typeof profile !== "object" || version !== (profileVersions.get(id) || 0)) return;
  const normalized = { ...profile, id };
  if (JSON.stringify(agent.profile) === JSON.stringify(normalized)) return;
  document.dispatchEvent(new CustomEvent("neuma:agent-profile-changed", { detail: { id, profile: normalized } }));
}

async function loadProfiles() {
  const versions = new Map(profileVersions);
  try {
    const result = await api.listProfiles();
    if (!Array.isArray(result.profiles)) throw new Error("名称与图标暂时无法读取");
    const profiles = result.profiles.filter((profile) => profile && typeof profile.id === "string"
      && (versions.get(profile.id) || 0) === (profileVersions.get(profile.id) || 0));
    document.dispatchEvent(new CustomEvent("neuma:agent-profiles-loaded", { detail: { profiles } }));
    profilesError = "";
  } catch { profilesError = "名称与图标暂时未加载"; }
  if (route.page === "agent" && current()) renderControls(current()!);
}

function renderArchitecture(agent: AgentRequirement, brief: HTMLElement) {
  const record = runtime(agent).architecture;
  if (!record || record.agentId !== agent.id || agentSourceKey(record) !== agentSourceKey(agent)) return;
  const details = element("details", "agent-requirements-details", "");
  details.append(element("summary", "", "方案与检查结果"));
  const profiles: Record<string, string> = { light: "轻量助手", workflow: "流程助手", custom: "专用程序" };
  const capabilities = (Array.isArray(record.design?.capabilities) ? record.design.capabilities : [])
    .filter((item) => item?.status !== "available").map((item) => (item as { reason?: string }).reason)
    .filter((text) => typeof text === "string").join("；");
  const issues = (Array.isArray(record.issues) ? record.issues : []).map((issue) => [issue?.description, issue?.remedy]
    .filter((text) => typeof text === "string" && text.trim()).join(" ")).filter(Boolean).join("；");
  const revision = record.instructionRevision;
  const sampleConclusion = record.status === "passed" && revision && revision.candidateHash === record.candidateHash ? revision.reason : undefined;
  for (const [label, value] of [["方案类型", profiles[record.design?.profile!]], ["方案说明", record.summary],
    ["选择理由", record.design?.rationale], ["检查结论", record.review?.summary], ["样例验证结论", sampleConclusion],
    ["待处理问题", issues], ["待接入能力", capabilities]]) {
    if (typeof value !== "string" || !value.trim()) continue;
    const row = element("div", "draft-field", "");
    row.append(element("div", "field-label", label), element("div", "field-value", value));
    details.append(row);
  }
  brief.append(details);
  const development = agentDevelopmentState(agent, runtime(agent));
  if (development.record) {
    const row = element("div", "draft-field", "");
    row.append(element("div", "field-label", development.label), element("div", "field-value", development.summary));
    details.append(row);
    const checks = pageCheckDetails<HTMLElement>(development.record, element);
    if (checks) brief.append(checks);
    const environment = development.record.environment;
    if (environment) {
      const section = element("details","agent-requirements-details","");
      section.append(element("summary","","运行环境与依赖 · "+environment.packages.length+" 个包"),
        element("div","field-value environment-details",describeEnvironment(environment)));
      brief.append(section);
    }
  }
}

function renderWorkspace({ renderConversation = true } = {}) {
  if (messageView.item && !visible(messageView.item.agentId, messageView.item)) clearMessageView();
  if (route.page !== "agent") return;
  const agent = current();
  byId("agent-missing").hidden = Boolean(agent);
  byId("agent-workspace").hidden = !agent;
  for (const button of iterationButtons) {
    button.hidden = !agent;
    button.disabled = mainBusy;
  }
  byId("agent-title").textContent = agent ? agentDisplayName(agent) : "找不到智能体";
  const identity = byId("agent-panel-toggle");
  identity.disabled = !agent;
  identity.title = agent ? agentDisplayName(agent) : "找不到智能体";
  identity.setAttribute("aria-label", agent ? `${agentDisplayName(agent)}的设置` : "找不到智能体");
  renderAgentAvatar(byId("agent-icon"), agent, { activity: agent ? avatarActivity(agent) : "idle" });
  const avatar = agent && resolveAgentAvatar(agent);
  const color = avatar?.type === "star" ? avatarColors.find((item) => item.id === avatar.color) : null;
  const messageStyle = byId("agent-messages").style;
  messageStyle.setProperty("--user-bubble-background", color?.hex || "var(--text)");
  messageStyle.setProperty("--user-bubble-color", "var(--surface)");
  byId("agent-subtitle").textContent = agent ? agentDisplayDescription(agent) : "请回到 NEUMA 创建或确认需求。";
  byId("agent-subtitle").hidden = Boolean(agent);
  if (!agent) return;
  byId("agent-conversation-title").textContent = conversation(agent.id).messages.length || conversation(agent.id).saveVersion
    ? conversation(agent.id).title : agentDisplayName(agent);
  byId("agent-message-label").textContent = `给 ${agentDisplayName(agent)} 的任务`;
  byId("agent-save-entry").disabled = mainBusy || (agent.persisted && !agent.dirty);
  byId("agent-save-entry").textContent = agent.persisted && !agent.dirty ? "需求已保存" : "保存智能体需求";
  const brief = byId("agent-brief");
  brief.replaceChildren();
  for (const [label, value] of [["使用场景", agent.draft.scenario?.value], ["每次输入", agent.draft.inputSource?.value],
    ["核心任务", agent.draft.task?.value], ["任务结果", agent.draft.deliverable?.value],
    ["完成标准", agent.draft.successCriteria?.value]]) {
    const field = element("div", "draft-field", "");
    field.append(element("div", "field-label", label), element("div", "field-value", value || "暂无额外说明"));
    brief.append(field);
  }
  renderArchitecture(agent, brief);
  renderHistory(agent);
  if (renderConversation || !conversation(agent.id).messages.length) renderMessages(agent);
  renderControls(agent);
  renderStorageNote(agent);
}

function renderStorageNote(agent: AgentRequirement) {
  const item = conversation(agent.id);
  byId("agent-storage-note").textContent = `${agent.persisted ? agent.dirty ? "原需求在 Agent 文件夹，当前修改尚未保存。" : "需求已保存在 Agent 文件夹。" : agent.localBackup ? "需求仅有浏览器备份，请重试保存到 Agent 文件夹。" : "入口仅在当前页面存在，请保存需求以便下次打开。"}${item.loading
    ? "正在读取历史对话。" : item.saved ? "对话已自动保存在 Agent 文件夹。"
      : item.localBackup ? "当前对话的本机备份已保留。" : "发送消息后，对话会自动保存。"}`;
}

function acquireInspectionSlot(signal: AbortSignal) {
  return new Promise<(() => void) | null>((resolve) => {
    const cancel = () => { inspectionWaiters.delete(start); resolve(null); };
    const start = () => {
      inspectionWaiters.delete(start);
      signal.removeEventListener("abort", cancel);
      activeInspections++;
      resolve(() => { activeInspections--; inspectionWaiters.values().next().value?.(); });
    };
    if (signal.aborted) cancel();
    else if (activeInspections < 2) start();
    else { inspectionWaiters.add(start); signal.addEventListener("abort", cancel, { once: true }); }
  });
}

function inspectAgent(agent: AgentRequirement, refresh = false) {
  const state = runtime(agent);
  if (refresh) state.needsInspection = true;
  if (state.inspection?.sequence === state.sequence && state.inspection.sourceKey === state.sourceKey && !state.inspection.controller.signal.aborted) return state.inspection.promise;
  if (!state.needsInspection || state.operation || conversations.get(agent.id)?.turn) return;
  const sequence = ++state.sequence;
  state.inspection?.controller.abort();
  const sourceKey = state.sourceKey, inspection: AgentInspection = { sequence, sourceKey, controller: new AbortController() };
  const valid = () => !inspection.controller.signal.aborted && state.sequence === sequence && runtimes.get(agent.id) === state && state.sourceKey === sourceKey
    && !state.operation && !conversations.get(agent.id)?.turn && agents.some((item) => item.id === agent.id);
  state.inspection = inspection;
  state.inspectionError = false;
  const profileVersion = profileVersions.get(agent.id) || 0;
  if (state.status === "unchecked") state.status = "checking";
  renderSidebar();
  if (visible(agent.id)) renderControls(agent);
  inspection.promise = (async () => {
    const release = await acquireInspectionSlot(inspection.controller.signal);
    try {
      if (!release || !valid()) return;
      const result = await api.inspect(agent.id, { signal: inspection.controller.signal });
      if (!valid()) return;
      applyRuntimeResult(agent, state, result);
      state.error = "";
      if (state.status === "ready" || state.architecture?.status === "passed") state.buildError = "";
      syncProfile(agent.id, result.profile || result.agent?.profile, profileVersion);
      if (result.operationReference?.running) void restoreMaking(agent, state, result.operationReference);
    } catch (caught) { const error = errorInfo(caught);
      if (!valid()) return;
      state.needsInspection = false;
      state.status = "error"; state.inspectionError = true;
      state.error = error.message || "智能体状态暂时无法读取，请刷新后重试。";
    } finally {
      release?.();
      if (state.inspection === inspection) state.inspection = null;
      if (valid()) {
        renderSidebar();
        if (visible(agent.id)) renderWorkspace({ renderConversation: !refresh });
      } else if (release && visible(agent.id)) scheduleInspection(current());
    }
  })();
  return inspection.promise;
}

function inspectOnSelection(id: string) {
  const agent = current();
  if (!agent || !visible(id)) return;
  const state = runtime(agent);
  return inspectAgent(agent, state.status === "stale" || state.updateStatus?.status === "stale" || serverOperationPending(agent, state));
}

async function restoreMaking(agent: AgentRequirement, state: AgentState, reference: OperationReference) {
  if (state.operation) return;
  const operation: AgentOperation = { kind: reference.domain, reference, controller: new AbortController(), sourceKey: state.sourceKey };
  state.operation = operation;
  try {
    const result = await api.watchOperation(reference, { signal: operation.controller.signal, onProgress(progress) {
      if (state.operation !== operation || state.sourceKey !== operation.sourceKey) return;
      operation.phase = progress.phase; operation.label = progress.label; state.label = progress.label || "正在继续查看任务…";
      if (progress.architecture) state.architecture = progress.architecture;
      if (progress.development) state.development = progress.development;
      renderSidebar(); if (visible(agent.id)) renderControls(agent);
    } });
    if (state.operation === operation && state.sourceKey === operation.sourceKey) applyRuntimeResult(agent, state, result);
  } catch (caught) {
    if (state.operation === operation && !operation.controller.signal.aborted) state.error = errorInfo(caught).message || "连接中断，可重新加载查看。";
  } finally {
    await operation.cancelPromise?.catch(() => {});
    if (state.operation === operation) state.operation = null;
    renderSidebar(); if (visible(agent.id)) renderWorkspace();
    await resumeAfterOperation(agent.id, state);
  }
}

async function buildAgent(id: string, queueIfBusy = false, architectureRepair?: unknown) {
  const agent = agents.find((item) => item.id === id);
  if (!agent) return;
  const state = runtime(agent), item = conversation(id);
  if (state.architecture?.designRecovery?.status === "blocked") return;
  if (state.operation || item.turn || agentDevelopmentState(agent, state).active) {
    if (queueIfBusy && (item.turn || state.operation?.sourceKey !== agentSourceKey(agent)
      || state.operation?.controller.signal.aborted)) state.rebuildRequested = true;
    return;
  }
  state.rebuildRequested = false;
  const operation: AgentOperation = { kind: "build", background: true, controller: new AbortController(), sourceKey: agentSourceKey(agent), phase: "designing", label: "正在设计与检查…" };
  const profileVersion = profileVersions.get(id) || 0;
  state.sequence++;
  state.operation = operation;
  state.status = "building";
  state.architecture = null;
  state.development = null;
  if (!state.activeRuntime) state.application = null;
  state.error = item.error = "";
  state.buildError = "";
  state.inspectionError = false;
  state.label = "正在设计与检查…";
  state.architectureThoughts = [];
  renderSidebar();
  if (visible(id)) renderControls(agent);
  try {
    const result = await api.startBuild(agent, { architectureRepair, signal: operation.controller.signal, onProgress(progress) {
      if (operation.controller.signal.aborted || state.operation !== operation) return;
      if (progress.type === "operation") { operation.reference = progress.operation as OperationReference; if (operation.cancelRequested) void stopAgent(id); return; }
      if (progress.type === "architecture_thought") {
        state.architectureThoughts = rememberArchitectureThought(state.architectureThoughts, progress);
        if (visible(id) && makingView?.agentId === id && makingView.syncThoughts) makingView.syncThoughts();
        else if (visible(id)) renderControls(agent);
      } else {
      if (progress.type === "status") {
        operation.phase = progress.phase || operation.phase;
        state.label = operation.label = progress.label || "正在设计与检查…";
      }
      if (progress.architecture?.agentId === id && agentSourceKey(progress.architecture) === operation.sourceKey) state.architecture = progress.architecture;
      if (agentDevelopmentState(agent, { architecture: state.architecture, development: progress.development }).record) {
        state.development = progress.development; operation.development = true;
        operation.phase = progress.phase; operation.label = progress.label;
      }
      if (visible(id)) renderControls(agent);
      }
      syncAvatarActivity(agent);
    } });
    operation.controller.signal.throwIfAborted();
    if (state.sourceKey !== operation.sourceKey || state.operation !== operation) return;
    applyRuntimeResult(agent, state, result);
    state.buildError = "";
    if (state.status === "ready") item.sessionId = crypto.randomUUID();
    syncProfile(id, result.profile || result.agent?.profile, profileVersion);
  } catch (caught) { const error = errorInfo(caught);
    if (state.sourceKey !== operation.sourceKey || state.operation !== operation) return;
    state.status = "error";
    state.error = operation.controller.signal.aborted || error.reason === "cancelled" ? "生成已停止，可以重新生成。" : error.message || "生成失败，请重试。";
    state.buildError = operation.controller.signal.aborted || error.reason === "cancelled" ? "" : state.error;
    try {
      if (operation.cancelPromise) await operation.cancelPromise;
      if (state.operation !== operation || state.sourceKey !== operation.sourceKey) return;
      const snapshot = await api.inspect(id);
      if (state.operation === operation && state.sourceKey === operation.sourceKey) {
        applyRuntimeResult(agent, state, snapshot);
        if (state.status === "ready" || snapshot.architecture?.status === "passed") state.buildError = "";
        if (operation.stopping && !serverOperationPending(agent, state)) state.error = "";
        else if (operation.development && snapshot.development?.status !== "completed") state.error = "研发进度已保存，可以继续。";
      }
    } catch {
      if (state.operation === operation && state.sourceKey === operation.sourceKey && operation.stopping)
        state.error = "生成状态尚未确认，请刷新后核实已保存的进度。";
    }
  } finally {
    await operation.cancelPromise?.catch(() => {});
    if (state.operation === operation) state.operation = null;
    renderSidebar();
    if (visible(id)) renderWorkspace();
    await resumeAfterOperation(id, state);
  }
}

function currentDevelopmentOperation(id: string, state: AgentState, operation: AgentOperation) {
  return runtimes.get(id) === state && state.operation === operation && state.sourceKey === operation.sourceKey
    && agents.some((agent) => agent.id === id);
}

function applyRuntimeResult(agent: AgentRequirement, state: AgentState, result: RuntimeResult) {
  state.needsInspection = false;
  state.definition = result.agent ?? null;
  state.architecture = result.architecture ?? null;
  state.development = result.development ?? null;
  Object.assign(state, agentBuildState(agent, result));
  state.application = state.status === "stale" || state.status === "missing" ? null
    : result.application ?? state.activeRuntime?.application ?? null;
}

async function developAgent(id: string) {
  const agent = agents.find((entry) => entry.id === id);
  if (!agent) return;
  const state = runtime(agent), item = conversation(id), development = agentDevelopmentState(agent, state);
  if (development.canConfigure) {
    document.dispatchEvent(new CustomEvent("neuma:agent-services-open", { detail: { agentId: id } }));
    return;
  }
  if (state.operation || item.turn || (!development.canStart && !development.canResume)) return;
  const operation: AgentOperation = { kind: "development", background: true, controller: new AbortController(), sourceKey: agentSourceKey(agent),
    phase: development.record?.phase || "intake", label: development.canResume ? "正在核实已保存的研发进度…" : "正在接收已通过的设计…" };
  const profileVersion = profileVersions.get(id) || 0;
  state.sequence++; state.operation = operation; state.status = "developing"; state.error = item.error = ""; state.buildError = "";
  state.label = operation.label!;
  renderSidebar(); if (visible(id)) renderControls(agent);
  try {
    const result = await api.startDevelopment(id, { resume: development.canResume, signal: operation.controller.signal, onProgress(progress) {
      if (!currentDevelopmentOperation(id, state, operation) || operation.controller.signal.aborted) return;
      if (progress.type === "operation") { operation.reference = progress.operation as OperationReference; if (operation.cancelRequested) void stopAgent(id); return; }
      if (progress.type !== "status") return;
      if (developmentPhases.some(([phase]) => phase === progress.phase)) operation.phase = progress.phase;
      if (typeof progress.label === "string") state.label = operation.label = progress.label;
      if (agentDevelopmentState(agent, { architecture: state.architecture, development: progress.development }).record)
        state.development = progress.development;
      if (visible(id)) renderControls(agent);
    } });
    operation.controller.signal.throwIfAborted();
    if (!currentDevelopmentOperation(id, state, operation)) return;
    applyRuntimeResult(agent, state, result);
    if (state.status === "ready") item.sessionId = crypto.randomUUID();
    syncProfile(id, result.profile || result.agent?.profile, profileVersion);
  } catch (caught) { const error = errorInfo(caught);
    if (!currentDevelopmentOperation(id, state, operation)) return;
    state.error = operation.stopping ? "" : error.message || "研发未完成，正在核实已保存的进度。";
    try {
      // Reconcile from durable server state after the stream ends; a lost response is not a successful build.
      if (operation.cancelPromise) await operation.cancelPromise;
      const result = await api.inspect(id);
      if (!currentDevelopmentOperation(id, state, operation)) return;
      if (operation.stopping && result.development?.status === "completed") {
        state.status = "needs_development"; state.error = "停止请求后的结果尚未确认，请刷新页面核实研发状态。";
      } else applyRuntimeResult(agent, state, result);
    } catch (caught) { const recoveryError = errorInfo(caught);
      if (!currentDevelopmentOperation(id, state, operation)) return;
      state.status = "needs_development";
      state.error = recoveryError.message || "研发状态暂时无法确认，请刷新页面读取已保存的进度。";
    }
  } finally {
    await operation.cancelPromise?.catch(() => {});
    if (state.operation === operation) state.operation = null;
    renderSidebar(); if (visible(id)) renderWorkspace();
    await resumeAfterOperation(id, state);
  }
}

async function stopDevelopment(id: string) {
  const agent = agents.find((entry) => entry.id === id);
  if (!agent) return;
  const state = runtime(agent), local = state.operation?.kind === "development";
  if (state.operation?.stopping || (!local && (state.operation || !agentDevelopmentState(agent, state).active))) return;
  const operation: AgentOperation = local ? state.operation! : { kind: "development-stop", controller: new AbortController(), sourceKey: agentSourceKey(agent) };
  if (operation.background && !operation.reference) { operation.cancelRequested = true; state.label = "请求正在保存，接受后将停止。"; if (visible(id)) renderControls(agent); return; }
  operation.stopping = true; state.sequence++; state.operation = operation;
  operation.cancelPromise = operation.reference ? api.cancelOperation(operation.reference) : api.cancelDevelopment(id);
  operation.controller.abort();
  if (visible(id)) renderControls(agent);
  try {
    const result = await operation.cancelPromise;
    if (!currentDevelopmentOperation(id, state, operation)) return;
    if (result.development?.agentId === id && result.development.status !== "completed") state.development = result.development;
    if (!local) {
      const snapshot = await api.inspect(id);
      if (!currentDevelopmentOperation(id, state, operation)) return;
      if (snapshot.development?.status !== "completed") applyRuntimeResult(agent, state, snapshot);
      else { state.status = "needs_development"; state.error = "停止请求后的结果尚未确认，请刷新页面核实研发状态。"; }
    }
  } catch (caught) { const error = errorInfo(caught);
    if (currentDevelopmentOperation(id, state, operation)) state.error = error.message || "停止研发尚未确认，请稍后重试。";
  } finally {
    if (!local && state.operation === operation) state.operation = null;
    if (visible(id)) renderControls(agent);
    await resumeAfterOperation(id, state);
  }
}

async function resumeAfterOperation(id: string, state: AgentState) {
  const agent = agents.find((entry) => entry.id === id);
  if (!agent || runtimes.get(id) !== state || state.operation || conversations.get(id)?.turn) return;
  if (!state.rebuildRequested) {
    if (state.needsInspection) void inspectAgent(agent);
    return;
  }
  state.rebuildRequested = false;
  await buildAgent(id);
}

function updateReply(id: string, item: HistoryItem) {
  syncAvatarActivity(agents.find((agent) => agent.id === id));
  if (!visible(id, item)) return;
  const container = byId("agent-messages");
  const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 80;
  if (messageView.item === item && item.turn) messageView.reply?.update(item.turn.reply);
  if (atBottom) container.scrollTop = container.scrollHeight;
}

async function stopAgent(id: string) {
  const agent = agents.find((entry) => entry.id === id);
  if (!agent) return;
  const state = runtime(agent), item = conversation(id), operation = state.operation || item.turn;
  if (operation?.kind?.startsWith("development")) return stopDevelopment(id);
  if (privateQueue.running()) { await privateQueue.stop(); return; }
  if (item.turn) return stopConversation(id, item);
  return stopMaking(id);
}

async function stopMaking(id: string) {
  const agent = agents.find((entry) => entry.id === id);
  if (!agent) return;
  const state = runtime(agent);
  if (state.operation?.kind?.startsWith("development") || (!state.operation && agentDevelopmentState(agent, state).active))
    return stopDevelopment(id);
  if (state.operation?.stopping || (!state.operation && !serverOperationPending(agent, state))) return;
  const operation: AgentOperation = state.operation || { kind: "build-stop", controller: new AbortController(), sourceKey: agentSourceKey(agent) };
  const valid = () => runtimes.get(id) === state && state.operation === operation && state.sourceKey === operation.sourceKey
    && agents.some((entry) => entry.id === id);
  if (operation.background && !operation.reference) { operation.cancelRequested = true; state.label = "请求正在保存，接受后将停止。"; if (visible(id)) renderControls(agent); return; }
  operation.stopping = true; state.sequence++; state.rebuildRequested = false; state.operation = operation;
  operation.cancelPromise = operation.reference ? api.cancelOperation(operation.reference) : api.cancelBuild(id);
  operation.controller.abort();
  if (visible(id)) renderControls(agent);
  try {
    const result = await operation.cancelPromise;
    if (!valid()) return;
    const snapshot = Object.hasOwn(result, "architecture") ? result : await api.inspect(id);
    if (!valid()) return;
    applyRuntimeResult(agent, state, snapshot);
    state.error = serverOperationPending(agent, state) ? "终止请求尚未完成，正在核实后台状态。" : "";
  } catch (caught) { const error = errorInfo(caught);
    if (!valid()) return;
    state.error = error.message || "终止请求未确认，请稍后重试。";
    try {
      const snapshot = await api.inspect(id);
      if (valid()) applyRuntimeResult(agent, state, snapshot);
    } catch {}
  } finally {
    await operation.cancelPromise?.catch(() => {});
    if (state.operation === operation) state.operation = null;
    renderSidebar(); if (visible(id)) renderWorkspace();
    await resumeAfterOperation(id, state);
  }
}

async function sendMessage() {
  const agent = current(), draft = input.value.trim();
  if (!agent) return;
  const state = runtime(agent), item = conversation(agent.id);
  const quotes = item.quoteDraft || [];
  const message = draft || (quotes.length ? "请解释引用的内容。" : "");
  const attachmentRefs = attachments.refs(agent.id, item.id);
  if ((!message && !attachmentRefs.length) || attachments.blocked(agent.id, item.id)) return;
  if (state.status !== "ready" || conversationBusy(agent, state, item)) return;
  if (message.length > 4000) return showError("任务输入需为 1～4000 字。");
  const applicationContext = getApplicationContext(agent.id);
  const task = { agentId: agent.id, sessionId: item.sessionId, message: formatQuotedMessage(message, quotes),
    ...(applicationContext ? { applicationContext } : {}),
    ...(attachmentRefs.length ? { attachments: attachmentRefs } : {}) };
  const turnHistory = agentHistory(item.messages, state.definition!.revision, quotes.length ? task : undefined);
  const user = addUserMessage(item.messages, message, attachmentRefs, quotes);
  user.revision = String(state.definition!.revision);
  const reply: Message = { role: "assistant", content: "", status: "thinking", label: "正在处理任务…", revision: user.revision };
  const operation = { controller: new AbortController(), reply, avatarActivity: "thinking" };
  const runId = crypto.randomUUID();
  item.turn = operation;
  document.dispatchEvent(new CustomEvent("neuma:agent-message-started", { detail: { agentId: agent.id, sessionId: item.sessionId } }));
  item.loaded = true;
  item.messages.push(reply);
  item.saved = false;
  item.error = "";
  attachments.consume(agent.id, item.id);
  item.quoteDraft = [];
  input.value = "";
  inputs.delete(item.id);
  input.dispatchEvent(new Event("input"));
  renderWorkspace();
  void history.changed(agent.id, item, { immediate: true });
  try {
    const result = await api.turn({ ...task, history: turnHistory,
      ...privateQueue.start(runId, { offset: item.messages.length - 2, definition: String(user.revision) }) }, {
      signal: operation.controller.signal, onProgress(progress) {
        if (operation.controller.signal.aborted) return;
        if (progress.type === "text-start") { reply.content = ""; reply.status = "thinking"; operation.avatarActivity = "thinking"; }
        if (progress.type === "text-delta" && typeof progress.delta === "string") {
          reply.content += progress.delta; reply.status = "writing"; operation.avatarActivity = "working";
        }
        if (progress.type === "status") {
          reply.status = "thinking"; reply.label = progress.label || "正在处理任务…";
          operation.avatarActivity = progress.phase === "tool" ? "working" : progress.phase === "queued" ? "queued" : "thinking";
        }
        updateReply(agent.id, item);
        history.changed(agent.id, item);
      },
    });
    operation.controller.signal.throwIfAborted();
    user.delivery = "sent";
    Object.assign(reply, { content: result.reply, status: "complete" });
  } catch (caught) { const error = errorInfo(caught);
    const stopped = operation.controller.signal.aborted || error.reason === "cancelled";
    user.delivery = stopped ? "stopped" : "failed";
    reply.status = stopped ? "stopped" : "error";
    reply.error = stopped ? "本轮任务未完成，已显示的内容保留。" : error.message || "任务失败，请重试。";
    item.error = stopped ? item.error : reply.error;
    if (item.turn === operation && history.states.get(agent.id)?.items.get(item.id) === item)
      attachments.restore(agent.id, item.id, attachmentRefs);
    if (!stopped && conversations.get(agent.id) === item && !item.quoteDraft?.length) {
      const here = visible(agent.id, item);
      if (!(here ? input.value : savedInput(agent.id, item.id)).trim()) {
        item.quoteDraft = quotes;
        if (here) { input.value = draft; input.dispatchEvent(new Event("input")); }
        else rememberInput(agent.id, item, draft);
      }
    }
  } finally {
    if (visible(agent.id, item)) {
      updateReply(agent.id, item);
      if (user.delivery !== "sent" && item.turn === operation && messageView.item === item)
        messageView.userRow?.replaceWith(userRow(agent.id, item, user));
    }
    if (item.turn === operation) {
      item.turn = null;
      if (messageView.item === item) { messageView.reply = null; messageView.userRow = null; }
    }
    privateQueue.settled(runId);
    document.dispatchEvent(new CustomEvent("neuma:agent-turn-finished", { detail: { agentId: agent.id } }));
    syncAvatarActivity(agent);
    await history.changed(agent.id, item, { immediate: true });
    if (visible(agent.id, item)) {
      const restoreInput = [input, byId("agent-send"), byId("agent-cancel-reply")].includes(document.activeElement as HTMLButtonElement | HTMLTextAreaElement);
      renderControls(agent);
      if (restoreInput) input.focus();
    }
    await resumeAfterOperation(agent.id, state);
  }
}

document.addEventListener("neuma:agents-changed", (event) => {
  agents = event.detail.items;
  mainBusy = event.detail.busy;
  const ids = new Set(agents.map(agent => agent.id));
  for (const [id, state] of runtimes) if (!ids.has(id)) state.inspection?.controller.abort();
  for (const agent of agents) {
    const state = runtime(agent), sourceKey = agentSourceKey(agent);
    if (state.sourceKey === sourceKey) continue;
    state.sourceKey = sourceKey;
    state.sequence++;
    state.needsInspection = true;
    if (state.operation?.reference) state.operation.cancelPromise = api.cancelOperation(state.operation.reference);
    else if (state.operation?.background) state.operation.cancelRequested = true;
    state.operation?.controller.abort();
    if (state.activeRuntime) Object.assign(state, agentBuildState(agent, { ...state, agent: state.definition }));
    else { state.status = "unchecked"; state.application = null; state.label = ""; }
    state.error = "";
    state.buildError = "";
    state.inspectionError = false;
  }
  renderSidebar();
  renderWorkspace();
  for (const agent of agents) if (runtime(agent).needsInspection) void inspectAgent(agent);
  if (route.page === "agent" && current()) return Promise.all([inspectAgent(current()!), loadConversation(current()!)]);
});
document.addEventListener("neuma:route", (event) => {
  dismissQuote();
  clearInspectionTimer();
  attachmentView.close();
  closeHistoryMenu();
  if (route.page === "agent" && current()) rememberInput(route.agentId!, conversation(route.agentId!), input.value);
  const previousPage = route.page, previousId = route.agentId;
  route = event.detail;
  if (route.page !== "agent") attachmentView.setContext(null);
  if (route.page === "agent" && previousId !== route.agentId) {
    input.value = savedInput(route.agentId!);
    input.dispatchEvent(new Event("input"));
  }
  renderSidebar();
  if (route.page === "agent" && current() && (previousPage !== "agent" || previousId !== route.agentId))
    sidebarHistories.get(route.agentId!)?.openInitially();
  renderWorkspace();
  const agent = current();
  if (route.page === "agent" && agent) {
    if ((previousPage !== "agent" || previousId !== route.agentId) && runtime(agent).status === "ready") input.focus();
    return Promise.all([inspectOnSelection(agent.id), loadConversation(agent)]);
  }
});
function refreshVisibleAgents() {
  if (document.hidden) return;
  for (const agent of agents) if (visible(agent.id) || runtime(agent).status === "stale") void inspectAgent(agent, true);
}
document.addEventListener("visibilitychange", refreshVisibleAgents);
window.addEventListener?.("focus", refreshVisibleAgents);
document.addEventListener("neuma:agent-build", (event) => {
  const agent = agents.find(item => item.id === event.detail.id);
  if (agent) return buildAgent(agent.id, true, runtime(agent).architecture?.designRecovery?.request);
});
document.addEventListener("neuma:agent-develop", (event) => developAgent(event.detail.id));
document.addEventListener("neuma:agent-development-stop", (event) => stopDevelopment(event.detail.id));
document.addEventListener("neuma:agent-runtime-request", (event) => {
  const agent = agents.find((item) => item.id === (event.detail?.agentId ?? route.agentId));
  if (agent) broadcastRuntime(agent);
});
document.addEventListener("neuma:agent-application-loaded", (event) => {
  const { agentId, application, revision } = event.detail;
  const agent = agents.find((item) => item.id === agentId);
  if (!agent) return;
  const state = runtime(agent);
  if (state.definition?.revision !== revision || state.operation || ["unchecked", "checking", "stale"].includes(state.status)) return;
  state.application = application;
  if (visible(agentId)) renderControls(agent);
});
document.addEventListener("neuma:agent-connections-changed", (event) => {
  const agent = agents.find((item) => item.id === event.detail.agentId);
  if (agent) void inspectAgent(agent, true);
});
document.addEventListener("neuma:agent-services-changed", (event) => {
  const agent = agents.find((item) => item.id === event.detail.agentId);
  if (agent) void inspectAgent(agent, true);
});
document.addEventListener("neuma:agent-profile-changed", (event) => {
  const { id } = event.detail ?? {};
  if (typeof id === "string") profileVersions.set(id, (profileVersions.get(id) || 0) + 1);
});
document.addEventListener("neuma:agent-removed", (event) => {
  const id = event.detail.id, item = conversations.get(id);
  runtimes.get(id)?.inspection?.controller.abort();
  if (messageView.item?.agentId === id) clearMessageView();
  if (id === route.agentId) clearInspectionTimer();
  runtimes.get(id)?.operation?.controller.abort();
  item?.loading?.controller.abort();
  item?.saving?.controller.abort();
  if (item?.turn) { item.turn.controller.abort(); api.cancel(item.sessionId).catch(() => {}); }
  for (const entry of history.state(id).items.values()) inputs.delete(entry.id);
  history.clear(id);
  attachments.clear(id);
  runtimes.delete(id);
  inputs.delete(id);
  profileVersions.delete(id);
  if (!deleteAgentPreview(storage, id)) showError("入口已移除，但浏览器未能删除保存的对话。");
});
document.addEventListener("neuma:agent-saved", (event) => {
  if (event.detail.id === route.agentId) showError(event.detail.ok ? "" : event.detail.message || "Agent 需求尚未保存到文件夹，请重试保存。");
});

for (const button of iterationButtons) button.addEventListener("click", () => action("edit"));
byId("agent-save-entry").addEventListener("click", () => action("save"));
byId("agent-build").addEventListener("click", () => {
  const agent = current();
  if (agent) return buildAgent(agent.id, false, runtime(agent).architecture?.designRecovery?.request);
});
byId("agent-upgrade-toggle").addEventListener("click", () => {
  const agent = current(); if (!agent) return;
  const state = runtime(agent); state.showUpgrade = !state.showUpgrade; renderControls(agent);
});
byId("agent-cancel-reply").addEventListener("click", () => stopAgent(route.agentId!));
byId("agent-chat-retry").addEventListener("click", async () => {
  const agent = current();
  if (!agent) return;
  const state = history.state(agent.id), item = conversation(agent.id);
  if (state.error) { state.loaded = false; return loadConversation(agent); }
  if (!item.loaded && item.saveVersion) return history.read(agent.id, item);
  return history.save(agent.id, item);
});
byId("agent-chat-fork").addEventListener("click", async () => {
  const agent = current();
  if (!agent) return;
  await stopConversation(agent.id);
  await history.fork(agent.id);
  if (visible(agent.id)) renderWorkspace();
});
byId("agent-history-delete").addEventListener("click", () => {
  const target = historyMenu;
  closeHistoryMenu(true);
  if (target && agents.some((agent) => agent.id === target.agentId)) return deleteConversation(target.agentId, target.conversationId);
});
for (const id of ["sidebar-scroll", "sidebar-agent-list", "sidebar-group-list"] as const) {
  byId(id).addEventListener("scroll", () => closeHistoryMenu(true));
}
window.addEventListener?.("resize", () => closeHistoryMenu(true));
document.addEventListener("click", (event) => {
  if (historyMenu && !historyMenu.trigger.contains(event.target as Node | null) && !byId("agent-history-menu").contains(event.target as Node | null)) closeHistoryMenu();
});
document.addEventListener("keydown", (event) => {
  if (!historyMenu) return;
  if (event.key === "Escape") { event.preventDefault(); closeHistoryMenu(true); }
  else if (event.key === "Tab") closeHistoryMenu(true);
  else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) && byId("agent-history-menu").contains(event.target as Node | null)) {
    event.preventDefault(); byId("agent-history-delete").focus({ preventScroll: true });
  }
});
async function newConversation(id = route.agentId) {
  if (!visible(id)) document.dispatchEvent(new CustomEvent("neuma:navigate", { detail: { page: "agent", agentId: id } }));
  const agent = current();
  if (!agent || !visible(id) || conversation(agent.id).deleting) return;
  const sequence = (switchRequests.get(agent.id) || 0) + 1;
  switchRequests.set(agent.id, sequence);
  const previous = conversation(agent.id);
  rememberInput(agent.id, previous, input.value);
  if (!privateQueue.enabled) await stopConversation(agent.id, previous);
  if (!visible(agent.id) || switchRequests.get(agent.id) !== sequence) return;
  history.blank(agent.id);
  input.value = "";
  renderWorkspace();
  input.dispatchEvent(new Event("input"));
  if (byId("agent-conversation").inert) {
    const assistant = byId("agent-assistant-toggle");
    if (!assistant.hidden && !assistant.disabled) assistant.click();
    else byId("agent-view-chat").click();
  }
  input.focus();
}
input.addEventListener("input", () => { if (route.page === "agent" && current()) rememberInput(route.agentId!, conversation(route.agentId!), input.value); });
byId("agent-chat-form").addEventListener("submit", (event) => { event.preventDefault(); return sendMessage(); });
window.addEventListener?.("pagehide", () => {
  if (route.page === "agent" && current()) rememberInput(route.agentId!, conversation(route.agentId!), input.value);
  history.checkpoint();
});

document.dispatchEvent(new CustomEvent("neuma:agents-request"));
void loadProfiles();
