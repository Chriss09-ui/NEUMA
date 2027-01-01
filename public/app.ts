import type { VmView } from "../src/contracts/vm-hosting.mjs";
import type { AgentProfile, AgentRequirement, Message, RequirementDraft, RequirementSession, ReplyResult } from "./ui-types.js";
import type { UiRoute } from "./browser-events.js";
interface LocalAgent extends AgentRequirement { localBackup?: boolean | undefined }
interface RequirementReply extends ReplyResult { draft: RequirementDraft; status: string; requirementSessionId: string; requirementVersion: number; confirmed: boolean; systemReviewPending?: boolean; question?: string | undefined; confirmationQuestion?: string | undefined; jev: RequirementSession["jev"]; summary: string;
  displayFields?: RequirementSession["displayFields"] }
import { pageElement, type PageElements } from "./page-elements.js";
import { confirmAction } from "./confirm-dialog.js";
import { errorInfo } from "./ui-types.js";
import { agentDisplayDescription, agentDisplayName, blankSession, clearSession, deleteAgentConversationBackups, deleteAgentPreview, deleteRequirement, initializeSession, loadSavedRequirements,
  loadSavedAgentConversation, loadSession, normalizeAgentRequirement, recentUserMessages, saveAgentConversationBackup, saveRequirement, saveSession, startNewConversation,
  upsertConfirmedRequirement } from "./state.js";
import { addUserMessage, createReplyView, mountWelcome, readReply, renderUserMessage } from "./chat-ui.js";
import { agentSourceKey, createAgentRuntime } from "./agent-runtime.js";
import { renderAgentAvatar } from "./agent-avatar.js";
import { createLibrarySelection } from "./library-selection.js";

let browserStorage: Storage | null;
try { browserStorage = window.localStorage; } catch { browserStorage = null; }
const initial = initializeSession(browserStorage);
let session = initial.session;
let hasSavedCopy = initial.hasSavedCopy;
let pendingLegacy = initial.legacySession.messages.length || initial.legacySession.draft
  ? initial.legacySession : null;
const browserRequirements = loadSavedRequirements(browserStorage);
let agents: LocalAgent[] = browserRequirements.map((item) => ({ ...item, persisted: false, localBackup: true }));
let vmSnapshot: VmView | null = null;
let vmLoaded = false;
const profileMap = new Map<string, AgentProfile & { id: string }>();
const requirementSaves = new Map<string, { sourceKey: string; promise: Promise<boolean> }>(), removedAgentIds = new Set<string>(), removingAgentIds = new Set<string>();
const agentApi = createAgentRuntime();
let libraryReady: Promise<void> | undefined;
let activeAgentId: string | null = null;
let busy = false;
let pendingReply: Message | null = null, replyView: ReturnType<typeof createReplyView> | null = null, activeController: AbortController | null = null;
let diagnosticTurns: unknown[] = [];

const messagesEl = pageElement(document, "messages");
const draftEl = pageElement(document, "draft-content");
const statusEl = pageElement(document, "draft-status");
const jevEl = pageElement(document, "jev-status");
const errorEl = pageElement(document, "error");
const agentsErrorEl = pageElement(document, "agents-error");
const inputEl = pageElement(document, "message");
const sendEl = pageElement(document, "send");
const cancelEl = pageElement(document, "cancel-reply");
const exportEl = pageElement(document, "export");
const diagnosticsEl = pageElement(document, "diagnostics");
const saveEl = pageElement(document, "save");
const restoreEl = pageElement(document, "restore");
const deleteSavedEl = pageElement(document, "delete-saved");
const storageNoteEl = pageElement(document, "storage-note");
const agentsEl = pageElement(document, "agents-list");
const agentCountEl = pageElement(document, "agent-count");
const agentsSearch = pageElement(document, "agents-search");
const agentsBatchDelete = pageElement(document, "agents-batch-delete");
const agentSelection = createLibrarySelection(document, "agents", renderAgentCards, (selected, disabled) => {
  agentsBatchDelete.disabled = disabled || !selected.size;
});
const migrationIssues: string[] = [];
const resetEl = pageElement(document, "reset");
const modifyEl = pageElement(document, "modify");

const SOURCE_LABEL: Record<string, string> = { user: "用户说明", inferred: "直接推导", default: "系统暂定", unknown: "未明确" };
const CHOICE_FIELDS = new Set(["每次输入", "核心任务与处理方式", "输出结果", "完成标准"]);
const AGENT_TYPE_LABEL: Record<string, string> = {
  "Knowledge Agent": "知识类", "Analysis Agent": "分析类",
  "Generation Agent": "生成类", "Data Agent": "数据类", "Workflow Agent": "流程类",
};
const SUGGESTIONS = [
  ["整理会议", "从转写到结论与待办", "帮我做一个会议纪要 Agent。我会给它会议转写文字，它提炼结论和待办。", "meeting"],
  ["写好周报", "把零散记录变成进展", "帮我做一个周报 Agent。我每周把工作记录发给它，它整理成进展、问题和下周计划。", "report"],
  ["回复客户", "先起草，再由你把关", "帮我做一个客服回复 Agent。我贴客户的问题，它起草回复，由我审核后再发。", "reply"],
] as const;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(className: string, text: string, onClick: () => unknown, label = "") {
  const node = element("button", className, text);
  node.type = "button";
  node.disabled = busy;
  if (label) node.setAttribute("aria-label", label);
  node.addEventListener("click", onClick);
  return node;
}

function navigate(detail: Partial<UiRoute>) {
  document.dispatchEvent(new CustomEvent("neuma:navigate", { detail }));
}

function showError(message: string) {
  errorEl.textContent = message;
  errorEl.hidden = !message;
}

function showAgentsError(message: string) {
  agentsErrorEl.textContent = message;
  agentsErrorEl.hidden = !message;
}

function renderMessages(scrollToEnd = true) {
  const scrollTop = messagesEl.scrollTop;
  replyView = null;
  messagesEl.replaceChildren();
  {
    const welcome = element("div", "welcome");
    welcome.append(element("span", "welcome-eyebrow", "留点时间，给更重要的事"));
    const title = element("h2", "welcome-title", "把重复的工作，");
    title.append(element("br"), element("span", "", "交给你的智能体。"));
    welcome.append(title);
    welcome.append(element("p", "welcome-description", "说说你想完成什么。我会帮你理清需求，\n一步步建立专属的工作助手。"));
    const chips = element("div", "suggestions");
    for (const [label, description, text, icon] of SUGGESTIONS) {
      const suggestion = button("suggestion", "", () => {
        inputEl.value = text;
        inputEl.dispatchEvent(new Event("input"));
        inputEl.focus();
      });
      const mark = element("span", `suggestion-icon icon-${icon}`);
      mark.setAttribute("aria-hidden", "true");
      suggestion.append(mark, element("strong", "", label), element("small", "", description));
      chips.append(suggestion);
    }
    welcome.append(chips);
    mountWelcome(messagesEl, welcome, session.messages.length > 0);
    if (session.messages.length === 0) return;
  }
  for (const message of session.messages) {
    if (message.role === "user") { messagesEl.append(renderUserMessage(message, inputEl)); continue; }
    const view = createReplyView("NEUMA");
    view.update({ ...message, status: message.status || "complete" });
    messagesEl.append(view.row);
    if (message === pendingReply) replyView = view;
  }
  const delivered = session.confirmed && agents.find((item) => item.id === activeAgentId);
  if (delivered) {
    const needsSave = delivered.dirty || !delivered.persisted;
    const card = element("div", "delivery-card");
    const avatar = element("span", "agent-avatar");
    renderAgentAvatar(avatar, delivered);
    card.append(avatar,
      element("span", "agent-type", "独立对话入口"), element("strong", "", agentDisplayName(delivered)),
      element("p", "", agentDisplayDescription(delivered)),
      element("p", "muted-note", "需求已确认。进入助手可查看设计与检查结果；通过并生成后即可对话，未通过时会说明原因。"));
    card.append(button("primary", needsSave ? "保存需求并进入助手" : "进入助手", async () => {
      if (needsSave && !await saveAgent(delivered.id)) return;
      navigate({ page: "agent", agentId: delivered.id });
    }));
    card.append(button("secondary", "回到主助理", () => navigate({ page: "chat" })));
    messagesEl.append(card);
  }
  messagesEl.scrollTop = scrollToEnd ? messagesEl.scrollHeight : scrollTop;
}

function appendField(label: string, value: string | undefined, source = "", emptyLabel = "尚未明确") {
  const row = element("div", "draft-field");
  const heading = element("div", "field-label");
  heading.append(element("span", "", label));
  if (source) heading.append(element("span", "source", source === "inferred" && CHOICE_FIELDS.has(label)
    ? "建议，待核对" : SOURCE_LABEL[source] ?? ""));
  row.append(heading);
  row.append(element("div", `field-value${value ? "" : " empty"}`, value || emptyLabel));
  draftEl.append(row);
}

function renderDraft() {
  draftEl.replaceChildren();
  const draft = session.draft;
  statusEl.className = `status ${session.status}`;
  statusEl.textContent = session.confirmed ? "需求已确认"
    : session.status === "ready" ? (session.lastQuestion ? "等你确认" : "等待修改")
    : session.status === "needs_input" ? (session.systemReviewPending ? "系统待复查" : session.lastQuestion ? "等你选择" : "讨论中") : "等待描述";
  exportEl.disabled = !draft || busy;
  const currentStep = session.confirmed ? "preview" : session.status === "ready" ? "confirm" : "describe";
  for (const step of ["describe", "confirm", "preview"]) {
    const item = pageElement(document, `brief-step-${step}` as "brief-step-describe" | "brief-step-confirm" | "brief-step-preview");
    if (step === currentStep) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
  }
  if (!draft) {
    const empty = element("div", "brief-empty");
    const illustration = element("div", "brief-illustration");
    illustration.setAttribute("aria-hidden", "true");
    illustration.append(element("span"), element("span"), element("span"));
    empty.append(illustration, element("h3", "", "想法在这里成形"),
      element("p", "", "聊过的目标、材料和预期结果，\n会整理成一份清晰的需求说明。"));
    draftEl.append(empty);
    return;
  }
  appendField("Agent 名称", draft.name?.value, draft.name?.source);
  appendField("初步类型", AGENT_TYPE_LABEL[draft.agentType?.value] || draft.agentType?.value,
    draft.agentType?.source, "待判断");
  appendField("核心目标", draft.goal?.value, draft.goal?.source);
  appendField("使用场景", draft.scenario?.value, draft.scenario?.source);
  appendField("每次输入", draft.inputSource?.value, draft.inputSource?.source);
  appendField("核心任务与处理方式", session.displayFields?.task ?? draft.task?.value, session.displayFields?.task ? "user" : draft.task?.source);
  appendField("输出结果", session.displayFields?.deliverable ?? draft.deliverable?.value, session.displayFields?.deliverable ? "user" : draft.deliverable?.source);
  appendField("完成标准", draft.successCriteria?.value, draft.successCriteria?.source, "暂无额外标准");
  appendField("工作限制", draft.constraints?.map((item) => item.text).join("；"));
  appendField("建议调用场景", draft.routingCondition?.value, draft.routingCondition?.source);
  appendField("使用方式", draft.usage?.detail, draft.usage?.source);
  const action = draft.externalAction;
  const actionText = action?.mode === "none" ? "不执行对外动作"
    : action?.mode === "possible" ? "是否执行对外动作仍需明确"
      : [action?.operation, action?.target, action?.scope, action?.trigger].filter(Boolean).join("；");
  appendField("对外动作", actionText, action?.source);
  appendField("能力连接状态", "运行原型支持文字任务和专属目录文件读写；其他外部能力需后续连接");
  appendField("能力依赖", draft.capabilityDependencies?.join("；"), "", "暂无已知依赖");
  appendField("未解决事项", draft.unresolved?.join("；"), "", "暂无");
}

const jevLabels: Record<string, string> = {
  not_needed: "本轮已有明确处理方式，无需额外判断",
  no_matched_point: "本轮没有需要单独核对的回答",
  not_configured: "未配置 JEV，沿用需求检查结果",
  unavailable: "JEV 暂不可用，按原话和需求规则继续",
  sufficient: "这项回答已经明确",
  accepted: "仅采纳有明确依据的建议",
  rejected: "已排除这条建议",
  conditional: "仅保留明确接受的部分和条件",
  unclear: "尚未明确是否采纳，保留原约束",
  reask: "还有一处影响交付的分歧，需要你选择",
  waived: "这项回答无需再追问",
  review_unavailable: "追问复核未完成，保留原有依据和限制",
};

function renderJev() {
  jevEl.textContent = jevLabels[session.jev?.reason ?? ""] ?? (session.jev?.used ? "已核对本轮回答" : "尚未进行单项判断");
}

function formatTime(value: string | undefined) {
  const date = new Date(value!);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function renderAgentCards() {
  const query = agentsSearch.value.trim().toLocaleLowerCase();
  const matches = query ? agents.filter((agent) =>
    [agentDisplayName(agent), agentDisplayDescription(agent)].some((value) => value.toLocaleLowerCase().includes(query))) : agents;
  agentSelection.sync(matches.map((agent) => agent.id), busy);
  agentsEl.replaceChildren();
  pageElement(document, "agents-search-status").textContent = query ? `找到 ${matches.length} 个智能体` : "";
  if (agents.length && !matches.length) {
    const empty = element("div", "empty-state");
    empty.append(element("h2", "", "没有找到匹配的智能体"), button("secondary", "清除搜索", () => {
      agentsSearch.value = "";
      renderAgentCards();
      agentsSearch.focus();
    }));
    agentsEl.append(empty);
  }
  if (!agents.length) {
    const empty = element("div", "empty-state");
    empty.append(element("span", "empty-symbol", "✳"), element("h2", "", "给自己添一位工作助手"));
    empty.append(element("p", "", "从一项重复的工作开始。确认需求后，你的智能体就会出现在这里。"));
    empty.append(button("primary", "创建第一个智能体", () => pageElement(document, "agents-create").click()));
    agentsEl.append(empty);
  }
  for (const agent of matches) {
    const name = agentDisplayName(agent);
    const card = element("article", `card agent-card${agent.id === activeAgentId ? " active" : ""}`);
    const top = element("div", "agent-card-top");
    const avatar = element("span", "agent-avatar");
    renderAgentAvatar(avatar, agent);
    avatar.setAttribute("aria-hidden", "true");
    const identity = element("div", "agent-card-identity");
    const title = element("h2", "", name);
    title.id = `agent-card-title-${agent.id}`;
    card.setAttribute("aria-labelledby", title.id);
    identity.append(element("span", "agent-type", AGENT_TYPE_LABEL[agent.draft.agentType?.value] || "智能体"), title);
    top.append(avatar, identity);
    if (agentSelection.active) top.append(agentSelection.checkbox(agent.id, name));
    else {
      const more = element("button", "agent-card-more", "···");
      more.type = "button";
      more.disabled = busy;
      more.title = "更多操作";
      more.setAttribute("aria-label", `${name}的更多操作`);
      const menu = element("div", "agent-card-menu");
      menu.popover = "auto";
      more.popoverTargetElement = menu;
      const exportButton = button("ghost-button", "导出", () => downloadJson(`${name}.json`,
        { name: agent.name, draft: agent.draft, updatedAt: agent.updatedAt, exportedAt: new Date().toISOString() }));
      const deleteButton = button("ghost-button danger", "删除", () => removeAgent(agent.id, more), `删除 ${name} 的需求`);
      for (const item of [exportButton, deleteButton]) {
        item.popoverTargetElement = menu;
        item.popoverTargetAction = "hide";
        menu.append(item);
      }
      top.append(more, menu);
    }
    card.append(top, element("p", "agent-description", agentDisplayDescription(agent)));
    const meta = element("div", "agent-meta");
    const saved = agent.persisted && !agent.dirty;
    const status = saved ? "需求已保存" : agent.persisted ? "修改未保存" : agent.localBackup ? "仅浏览器备份" : "仅当前页";
    meta.append(element("span", `agent-save-state${saved ? "" : " attention"}`, status));
    const cloud = vmSnapshot && !vmSnapshot.hostOnly ? cloudBadgeFor(agent.id, vmSnapshot) : null;
    if (cloud) {
      if (cloud.upgradable && !agentSelection.active) {
        const badge = button("agent-cloud-badge upgradable", cloud.label, () => {
          navigate({ page: "agent", agentId: agent.id });
          document.dispatchEvent(new CustomEvent("neuma:agent-services-open", { detail: { agentId: agent.id } }));
        }, `升级 ${name} 到云端最新版本`);
        meta.append(badge);
      } else {
        meta.append(element("span", `agent-cloud-badge${cloud.offline ? " offline" : ""}`, cloud.label));
      }
    }
    if (!saved && !agentSelection.active) meta.append(button("inline-button", agent.persisted ? "保存修改" : "保存", () => saveAgent(agent.id),
      `保存 ${name} 的需求`));
    const time = formatTime(agent.updatedAt);
    if (agent.id === activeAgentId) meta.append(element("span", "agent-updated", "正在编辑需求"));
    else if (time) meta.append(element("span", "agent-updated", `更新于 ${time}`));
    card.append(meta);
    if (!agentSelection.active) {
      const actions = element("div", "agent-actions");
      actions.append(button("secondary", "进入对话", () => navigate({ page: "agent", agentId: agent.id }),
        `进入 ${name} 的对话`));
      actions.append(button("ghost-button", "让 NEUMA 迭代", () => openAgent(agent.id), `让 NEUMA 迭代 ${name}`));
      card.append(actions);
    }
    agentsEl.append(card);
  }
}

function renderAgents() {
  agentCountEl.textContent = String(agents.length);
  renderAgentCards();
  const pending = agents.filter((agent) => agent.pendingSync).map(agentDisplayName);
  const notice = pageElement(document, "agents-notice");
  notice.hidden = !migrationIssues.length && !pending.length;
  pageElement(document, "agents-notice-title").textContent = migrationIssues.length ? "旧记录同步需要处理" : "有需求尚未同步";
  pageElement(document, "agents-notice-body").textContent = [
    ...migrationIssues,
    ...(pending.length ? [`请在${pending.join("、")}的卡片上点击「保存」或「保存修改」。`] : []),
  ].join("\n");
  document.dispatchEvent(new CustomEvent("neuma:agents-changed", { detail: { items: agents, busy } }));
}

agentsSearch.addEventListener("input", renderAgentCards);
agentsBatchDelete.addEventListener("click", removeSelectedAgents);

function openAgent(id: string) {
  if (busy) return;
  const agent = agents.find((item) => item.id === id);
  if (!agent) return;
  if (agent.id !== activeAgentId) {
    session = blankSession();
    diagnosticTurns = [];
    session.draft = structuredClone(agent.draft);
    session.status = "ready";
    session.confirmed = true;
    activeAgentId = id;
    pendingLegacy = null;
    inputEl.value = "";
  }
  showError("");
  showAgentsError("");
  render();
  document.dispatchEvent(new CustomEvent("neuma:main-requirements", { detail: { agentId: id } }));
}

async function loadAgentLibrary() {
  try {
    const result = await agentApi.listRequirements();
    if (!Array.isArray(result.requirements)) throw new Error("智能体需求列表尚未确认");
    const durable = new Map(result.requirements.map((item) => normalizeAgentRequirement(item)).filter((item): item is NonNullable<typeof item> => Boolean(item)).map((item) => [item.id, item] as const));
    const failures = new Map<string, Set<string>>();
    function reportIssue(name: string, reason: string) {
      const affected = failures.get(reason) ?? new Set<string>();
      affected.add(name);
      failures.set(reason, affected);
    }
    for (const backup of browserRequirements) {
      if (removedAgentIds.has(backup.id)) continue;
      const name = agentDisplayName(durable.get(backup.id) ?? backup);
      if (backup.pendingSync) {
        try {
          const state = await agentApi.listConversations(backup.id);
          if (state.deleted) {
            removedAgentIds.add(backup.id);
            const requirementRemoved = deleteRequirement(browserStorage, backup.id), conversationRemoved = deleteAgentPreview(browserStorage, backup.id), historyRemoved = deleteAgentConversationBackups(browserStorage, backup.id);
            if (!requirementRemoved || !conversationRemoved || !historyRemoved) reportIssue(name, "已删除条目的浏览器备份未能清理");
            continue;
          }
        } catch (caught) { const error = errorInfo(caught); reportIssue(name, error.message || "未同步条目的删除状态尚未确认"); }
        continue;
      }
      if (durable.has(backup.id)) continue;
      try {
        const imported = await agentApi.saveRequirements(backup.id, {
          name: backup.name, draft: backup.draft, updatedAt: backup.updatedAt, importOnly: true,
        });
        if (imported.deleted) {
          removedAgentIds.add(backup.id);
          const requirementRemoved = deleteRequirement(browserStorage, backup.id), conversationRemoved = deleteAgentPreview(browserStorage, backup.id), historyRemoved = deleteAgentConversationBackups(browserStorage, backup.id);
          if (!requirementRemoved || !conversationRemoved || !historyRemoved) {
            reportIssue(name, "已删除条目的浏览器备份未能清理");
          }
          continue;
        }
        const requirement = normalizeAgentRequirement(imported.requirement);
        if (!requirement || requirement.id !== backup.id) throw new Error("旧需求迁移尚未确认");
        durable.set(backup.id, requirement);
        saveRequirement(browserStorage, requirement);
      } catch (caught) { const error = errorInfo(caught); reportIssue(name, error.message || "旧记录未迁移"); }
    }
    for (const [id, requirement] of durable) {
      if (removedAgentIds.has(id)) continue;
      const legacy = loadSavedAgentConversation(browserStorage, id);
      if (!legacy) continue;
      const name = agentDisplayName(requirement);
      const conversationId = legacy.pendingSync ? "legacy-browser-pending" : "legacy-saved";
      try {
        const current = await agentApi.getHistoryConversation(id, conversationId);
        if (current.deleted) {
          if (!deleteAgentPreview(browserStorage, id)) reportIssue(name, "已删除对话的旧浏览器备份未能清理");
          continue;
        }
        if (legacy.pendingSync && !current.conversation) {
          const disk = await agentApi.getHistoryConversation(id, "legacy-saved");
          if (disk.conversation && JSON.stringify(disk.conversation.messages) === JSON.stringify(legacy.messages)) {
            if (!saveAgentConversationBackup(browserStorage, id, disk.conversation)) reportIssue(name, "旧对话已迁入文件夹，但浏览器备份未能保存");
            if (!deleteAgentPreview(browserStorage, id)) reportIssue(name, "旧对话已迁入文件夹，但浏览器旧备份未能清理");
            continue;
          }
        }
        const saved = current.conversation ? current : await agentApi.saveHistoryConversation(id, conversationId, {
          schemaVersion: 3, messages: legacy.messages, expectedVersion: 0,
          mutationId: `import-${conversationId}`, importOnly: true,
        });
        if (saved.deleted) {
          if (!deleteAgentPreview(browserStorage, id)) reportIssue(name, "已删除对话的旧浏览器备份未能清理");
          continue;
        }
        if (saved.conversation?.schemaVersion !== 3 || saved.conversation.id !== conversationId
          || !Array.isArray(saved.conversation.messages)) throw new Error("旧对话迁移尚未确认");
        if (!saveAgentConversationBackup(browserStorage, id, saved.conversation)) {
          reportIssue(name, "旧对话已迁入文件夹，但浏览器备份未能保存");
        }
        if (!deleteAgentPreview(browserStorage, id)) reportIssue(name, "旧对话已迁入文件夹，但浏览器旧备份未能清理");
      } catch (caught) { const error = errorInfo(caught);
        if (error.reason === "conversation_deleted") {
          if (!deleteAgentPreview(browserStorage, id)) reportIssue(name, "已删除对话的旧浏览器备份未能清理");
        } else reportIssue(name, error.message || "旧对话未迁移");
      }
    }
    const currentItems = new Map(agents.map((item) => [item.id, item]));
    for (const [id, requirement] of durable) {
      if (removedAgentIds.has(id)) continue;
      const current = currentItems.get(id);
      if (current?.dirty || (current?.persisted && String(current.updatedAt || "") > String(requirement.updatedAt || ""))) {
        currentItems.set(id, { ...current, persisted: true });
      }
      else {
        const localBackup = saveRequirement(browserStorage, requirement);
        currentItems.set(id, { ...requirement, localBackup, ...(profileMap.has(id) ? { profile: profileMap.get(id) } : {}) });
      }
    }
    agents = [...currentItems.values()].filter((item) => !removedAgentIds.has(item.id))
      .sort((left, right) => String(right.updatedAt || "").localeCompare(String(left.updatedAt || "")));
    for (const [reason, names] of failures) migrationIssues.push(`${reason}\n涉及智能体 · ${[...names].join("、")}`);
    renderAgents();
  } catch (caught) { const error = errorInfo(caught);
    showAgentsError(`Agent 文件夹暂时无法读取，浏览器备份保留：${error.message || "服务未响应"}`);
  }
}

async function saveAgent(id: string): Promise<boolean> {
  if (busy) return false;
  await libraryReady;
  const agent = agents.find((item) => item.id === id);
  if (!agent || removedAgentIds.has(id) || removingAgentIds.has(id)) return false;
  const sourceKey = agentSourceKey(agent), pending = requirementSaves.get(id);
  if (pending?.sourceKey === sourceKey) return pending.promise;
  const backupSaved = saveRequirement(browserStorage, { ...agent, pendingSync: true });
  agents = agents.map((item) => item.id === id ? { ...item, dirty: true, pendingSync: true, localBackup: backupSaved || item.localBackup } : item);
  if (pending) {
    await pending.promise;
    return saveAgent(id);
  }
  let saving!: Promise<boolean>;
  saving = (async () => {
    try {
      const result = await agentApi.saveRequirements(id, { name: agent.name, draft: agent.draft, updatedAt: agent.updatedAt,
        ...(agent.requirementSessionId ? { requirementSessionId: agent.requirementSessionId } : {}) });
      const requirement = normalizeAgentRequirement(result.requirement);
      if (!requirement || requirement.id !== id || agentSourceKey(requirement) !== sourceKey) throw new Error("Agent 需求保存尚未确认");
      let currentSaved = false;
      agents = agents.map((item) => {
        if (item.id !== id) return item;
        if (agentSourceKey(item) !== sourceKey) return { ...item, persisted: true, dirty: true };
        const confirmed = { ...item, persisted: true, dirty: false, pendingSync: false };
        confirmed.localBackup = saveRequirement(browserStorage, confirmed);
        currentSaved = true;
        return confirmed;
      });
      if (!currentSaved || removingAgentIds.has(id)) { render(); return false; }
      showAgentsError("");
      showError("");
      render();
      document.dispatchEvent(new CustomEvent("neuma:agent-saved", { detail: { id, ok: true } }));
      return true;
    } catch (caught) { const error = errorInfo(caught);
      const message = `Agent 需求未保存到文件夹：${error.message || "服务未响应"}。${backupSaved ? "浏览器备份已保留，请重试保存。" : "浏览器也无法备份，请先导出。"}`;
      showAgentsError(message);
      showError(message);
      render();
      document.dispatchEvent(new CustomEvent("neuma:agent-saved", { detail: { id, ok: false, message } }));
      return false;
    } finally { if (requirementSaves.get(id)?.promise === saving) requirementSaves.delete(id); }
  })();
  requirementSaves.set(id, { sourceKey, promise: saving });
  return saving;
}

async function removeAgent(id: string, trigger: HTMLButtonElement) {
  if (busy) return;
  await libraryReady;
  if (busy || removingAgentIds.has(id)) return;
  const agent = agents.find((item) => item.id === id);
  if (!agent) return;
  trigger.focus({ preventScroll: true });
  if (!await confirmAction({
    tone: "danger", title: "删除智能体？", subject: agentDisplayName(agent), action: "删除智能体",
    message: `将停止它的任务，删除相关需求和已保存的对话。${activeAgentId === id ? "当前打开的对话也会清空。" : ""}\n专属目录中的文件会保留。`,
  }) || busy || removingAgentIds.has(id) || removedAgentIds.has(id)) return;
  const { failures, backupWarnings } = await removeAgentRecords([agent]);
  showAgentsError(failures[0]?.message ?? (backupWarnings.length ? "Agent 已删除，但浏览器未能清理旧需求备份。" : ""));
  if (!failures.length) render();
}

async function removeSelectedAgents() {
  await libraryReady;
  if (busy || !agentSelection.active || agentSelection.pending) return;
  const targets = agents.filter((agent) => agentSelection.selected.has(agent.id));
  if (!targets.length) return;
  const names = targets.map((agent) => {
    const time = formatTime(agent.updatedAt);
    return `• ${agentDisplayName(agent)}${time ? `（更新于 ${time}）` : ""}`;
  });
  if (!await confirmAction({
    tone: "danger", title: `删除 ${targets.length} 个智能体？`, action: "批量删除",
    message: ["将停止这些智能体的任务，删除相关需求和已保存的对话。",
      ...(targets.some((agent) => agent.id === activeAgentId) ? ["当前编辑的需求对话也会清空。"] : []), "", ...names].join("\n"),
  }) || !agentSelection.active || agentSelection.pending) return;
  if (busy || targets.some(({ id }) => !agentSelection.selected.has(id) || removingAgentIds.has(id) || removedAgentIds.has(id))) {
    agentSelection.report("选中的智能体已变化，请核对后重试。", true);
    return;
  }
  agentSelection.setPending(true);
  agentSelection.report(`正在删除 ${targets.length} 个智能体…`);
  const { failures, backupWarnings } = await removeAgentRecords(targets);
  agentSelection.setPending(false);
  render();
  const removed = targets.length - failures.length;
  agentSelection.report([
    `已删除 ${removed} 个智能体${failures.length ? `，${failures.length} 个未删除` : ""}。`,
    ...failures.map(({ name, message }) => `${name} · ${message}`),
    ...backupWarnings.map((name) => `${name} · 浏览器未能清理旧需求备份。`),
  ].join("\n"), Boolean(failures.length || backupWarnings.length));
}

async function removeAgentRecords(targets: LocalAgent[]) {
  const failures: { name: string; message: string }[] = [], backupWarnings: string[] = [];
  for (const { id } of targets) removingAgentIds.add(id);
  try {
    for (const agent of targets) {
      try {
        if (!await removeAgentRecord(agent.id)) backupWarnings.push(agentDisplayName(agent));
      } catch (caught) {
        failures.push({ name: agentDisplayName(agent), message: errorInfo(caught).message || "智能体未能删除，请重试" });
      }
    }
  } finally {
    for (const { id } of targets) removingAgentIds.delete(id);
  }
  return { failures, backupWarnings };
}

async function removeAgentRecord(id: string) {
  await requirementSaves.get(id)?.promise;
  const response = await fetch(`/api/agents/${encodeURIComponent(id)}/remove`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result?.error || "智能体未能删除，请重试");
  if (result?.id !== id || result.filesKept !== true) throw new Error("智能体删除尚未确认，请重试");
  const requirementRemoved = deleteRequirement(browserStorage, id), legacyRemoved = deleteAgentPreview(browserStorage, id), historyRemoved = deleteAgentConversationBackups(browserStorage, id);
  const backupRemoved = requirementRemoved && legacyRemoved && historyRemoved;
  removedAgentIds.add(id);
  agents = agents.filter((item) => item.id !== id);
  profileMap.delete(id);
  document.dispatchEvent(new CustomEvent("neuma:agent-removed", { detail: { id } }));
  if (activeAgentId === id) {
    session = blankSession();
    diagnosticTurns = [];
    activeAgentId = null;
    inputEl.value = "";
  }
  return backupRemoved;
}

function render(scrollToEnd = true) {
  renderMessages(scrollToEnd);
  renderDraft();
  renderJev();
  renderAgents();
  const editingAgent = agents.find((item) => item.id === activeAgentId);
  pageElement(document, "iteration-context").hidden = !editingAgent;
  pageElement(document, "iteration-agent-name").textContent = editingAgent ? agentDisplayName(editingAgent) : "";
  sendEl.disabled = busy;
  sendEl.hidden = busy;
  cancelEl.hidden = !busy;
  cancelEl.disabled = activeController?.signal.aborted === true;
  inputEl.disabled = false;
  resetEl.disabled = busy;
  modifyEl.disabled = busy || !session.draft;
  saveEl.disabled = !session.draft || busy;
  diagnosticsEl.disabled = busy || (!diagnosticTurns.length && !session.messages.length);
  restoreEl.disabled = busy || (!hasSavedCopy && !pendingLegacy);
  deleteSavedEl.disabled = busy || (!hasSavedCopy && !pendingLegacy);
  storageNoteEl.textContent = hasSavedCopy
    ? "浏览器中有一份手动保存的对话。刷新后仍从空白开始，点击“恢复已存对话”才会使用它。"
    : pendingLegacy
      ? "旧版记录已从本地存储移除，仅在本页暂存；需要继续时请手动恢复。"
      : "默认不保存对话，刷新后从空白开始。";
}

pageElement(document, "chat-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;
  const message = inputEl.value.trim();
  if (!message) return;
  const startedAt = performance.now();
  const userMessages = recentUserMessages(session.messages);
  const diagnosticTurn: { at: string; request: unknown; result?: unknown; durationMs?: number } = {
    at: new Date().toISOString(),
    request: { message, lastQuestion: session.lastQuestion, userMessages,
      draftBefore: structuredClone(session.draft) },
  };
  let stage = "request";
  let httpStatus: number | null = null;
  let serverDiagnostic: unknown = null;
  let buildId: string | null = null;
  const user = addUserMessage(session.messages, message);
  const reply: Message = { role: "assistant", content: "", status: "thinking", label: "正在整理需求…" };
  const controller = new AbortController();
  activeController = controller;
  pendingReply = reply;
  session.messages.push(reply);
  inputEl.value = "";
  inputEl.dispatchEvent(new Event("input"));
  busy = true;
  showError("");
  render();
  try {
    session.requirementSessionId ??= `req_${crypto.randomUUID()}`;
    session.requirementVersion ??= 0;
    if (session.pendingRequest?.message !== message) session.pendingRequest = { id: `turn_${crypto.randomUUID()}`, message };
    saveSession(browserStorage, session);
    const response = await fetch("/api/requirements/turn", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/x-ndjson" },
      body: JSON.stringify({ message, draft: session.draft, lastQuestion: session.lastQuestion,
        userMessages, requirementSessionId: session.requirementSessionId, requirementVersion: session.requirementVersion,
        requestId: session.pendingRequest.id, ...(activeAgentId ? { agentId: activeAgentId } : {}) }),
      signal: controller.signal,
    });
    httpStatus = response.status;
    stage = "parse_response";
    const payload = await readReply<RequirementReply>(response, (progress) => {
      if (controller.signal.aborted) return;
      const atBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
      if (progress.type === "text-start") { reply.content = ""; reply.status = "thinking"; reply.label = ""; }
      if (progress.type === "text-delta" && typeof progress.delta === "string") {
        reply.content += progress.delta; reply.status = "writing";
      }
      if (progress.type === "status") { reply.status = "thinking"; reply.label = progress.label || "正在整理需求…"; }
      replyView?.update(reply);
      if (atBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
    }, { incompleteMessage: "连接中断，回复尚未完成。需求说明仍保留本轮开始前的内容。" });
    controller.signal.throwIfAborted();
    serverDiagnostic = payload.diagnostic ?? null;
    if (!response.ok) throw new Error(payload.error || "需求整理失败，请重试");
    stage = "update_session";
    session.draft = payload.draft;
    session.displayFields = payload.displayFields;
    session.requirementSessionId = payload.requirementSessionId;
    session.requirementVersion = payload.requirementVersion;
    delete session.pendingRequest;
    session.status = payload.status;
    session.systemReviewPending = payload.systemReviewPending === true;
    session.confirmed = payload.confirmed === true;
    session.lastQuestion = payload.question || payload.confirmationQuestion || "";
    session.jev = payload.jev;
    user.delivery = "sent";
    const assistantMessage = typeof payload.reply === "string" ? payload.reply : payload.confirmed
      ? `需求已确认。\n${payload.summary}\n\n保存成功后将提交制作，请在智能体工作区查看进度。`
      : payload.status === "ready"
        ? [`我整理出的需求是：\n${payload.summary}`, payload.confirmationQuestion].filter(Boolean).join("\n\n")
        : `${payload.summary}\n\n${payload.question}`;
    Object.assign(reply, { content: assistantMessage, status: "complete" });
    diagnosticTurn.result = {
      outcome: "success", httpStatus, status: payload.status,
      question: payload.question, confirmationQuestion: payload.confirmationQuestion,
      assistantMessage, draftAfter: structuredClone(payload.draft),
      diagnostic: serverDiagnostic,
    };
    session.messages = session.messages.slice(-80);
    if (session.confirmed) {
      const updated = upsertConfirmedRequirement(agents, activeAgentId, session.draft!, crypto.randomUUID());
      agents = updated.items;
      activeAgentId = updated.activeId;
      agents = agents.map((item) => item.id === activeAgentId ? { ...item, requirementSessionId: session.requirementSessionId } : item);
      buildId = activeAgentId;
    }
    pendingLegacy = null;
  } catch (caught) { const error = errorInfo(caught);
    const stopped = controller.signal.aborted || error.reason === "cancelled";
    let currentSummary = "";
    if (error.reason === "requirement_conflict" && session.requirementSessionId) {
      try {
        const response = await fetch(`/api/requirements/sessions/${encodeURIComponent(session.requirementSessionId)}`);
        const latest = await response.json();
        if (response.ok) {
          Object.assign(session, { draft: latest.draft, displayFields: latest.displayFields, status: latest.status, confirmed: latest.confirmed, systemReviewPending: latest.systemReviewPending === true, jev: latest.jev,
            lastQuestion: latest.question || latest.confirmationQuestion || "", requirementVersion: latest.requirementVersion });
          currentSummary = ["已载入最新需求，请重新核对。", latest.summary, session.lastQuestion].filter(Boolean).join("\n\n");
          delete session.pendingRequest; saveSession(browserStorage, session);
        }
      } catch { /* The current draft stays available if recovery cannot reach the local server. */ }
    }
    user.delivery = stopped ? "stopped" : "failed";
    reply.status = stopped ? "stopped" : "error";
    if (!stopped && !inputEl.value.trim()) { inputEl.value = message; inputEl.dispatchEvent(new Event("input")); }
    const errorMessage = currentSummary || (caught instanceof Error ? caught.message : "请求失败，请重试");
    reply.error = stopped ? "本轮未完成，需求说明未更新。" : errorMessage;
    if (!stopped) showError(errorMessage);
    diagnosticTurn.result = { outcome: stopped ? "cancelled" : "error", stage, httpStatus,
      message: stopped ? "已停止回复" : errorMessage, diagnostic: error.diagnostic ?? serverDiagnostic };
  } finally {
    diagnosticTurn.durationMs = Math.round(performance.now() - startedAt);
    diagnosticTurns = [...diagnosticTurns, diagnosticTurn].slice(-40);
    busy = false;
    pendingReply = replyView = activeController = null;
    render(false);
    if (buildId) {
      if (await saveAgent(buildId)) document.dispatchEvent(new CustomEvent("neuma:agent-build", { detail: { id: buildId } }));
    }
    if (!pageElement(document, "page-create").hidden) inputEl.focus({ preventScroll: true });
  }
});

cancelEl.addEventListener("click", () => {
  if (!busy || !activeController || activeController.signal.aborted) return;
  pendingReply!.status = "stopping";
  replyView?.update(pendingReply!);
  cancelEl.disabled = true;
  activeController.abort();
});

modifyEl.addEventListener("click", () => {
  inputEl.placeholder = "例如：不要自动发送；以后只生成供我审核的草稿。";
  inputEl.focus();
});

saveEl.addEventListener("click", () => {
  if (!session.draft) return;
  if (!saveSession(browserStorage, session)) {
    showError("浏览器无法保存记录，请导出 JSON");
    return;
  }
  hasSavedCopy = true;
  pendingLegacy = null;
  showError("");
  render();
});

restoreEl.addEventListener("click", async () => {
  if (busy || (!hasSavedCopy && !pendingLegacy)) return;
  if ((session.draft || session.messages.length || inputEl.value) && !await confirmAction({
    tone: "warning", title: "恢复已存对话？", action: "恢复并替换",
    message: "已保存的记录将替换当前对话和草稿，未保存的内容会丢失。",
  })) return;
  if (busy) return;
  const restored = hasSavedCopy ? loadSession(browserStorage) : pendingLegacy;
  if (!restored || (!restored.draft && !restored.messages.length)) {
    showError("已保存记录无法读取，请删除后重新开始");
    return;
  }
  session = restored;
  diagnosticTurns = [];
  activeAgentId = null;
  if (session.confirmed && session.draft) {
    const existing = agents.find((item) => JSON.stringify(item.draft) === JSON.stringify(session.draft));
    if (existing) activeAgentId = existing.id;
    else {
      const updated = upsertConfirmedRequirement(agents, null, session.draft, crypto.randomUUID());
      agents = updated.items;
      activeAgentId = updated.activeId;
    }
  }
  pendingLegacy = null;
  inputEl.value = "";
  showError("");
  render();
});

deleteSavedEl.addEventListener("click", async () => {
  if (busy || (!hasSavedCopy && !pendingLegacy)) return;
  if (!await confirmAction({
    tone: "danger", title: "删除已存对话？", action: "删除已存对话",
    message: "将删除此浏览器中保存的对话和需求草稿。\n当前页面上的内容会保留。",
  }) || busy) return;
  if (!clearSession(browserStorage)) {
    showError("浏览器无法删除已保存记录");
    return;
  }
  hasSavedCopy = false;
  pendingLegacy = null;
  showError("");
  render();
});

function downloadJson(filename: string, data: unknown) {
  const content = JSON.stringify(data, null, 2);
  const url = URL.createObjectURL(new Blob([content], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

exportEl.addEventListener("click", () => {
  if (!session.draft) return;
  downloadJson("neuma-agent-requirements.json", { status: session.status, draft: session.draft,
    exportedAt: new Date().toISOString() });
});

diagnosticsEl.addEventListener("click", () => {
  if (!diagnosticTurns.length && !session.messages.length) return;
  downloadJson("neuma-diagnostics.json", {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    session: { status: session.status, draft: session.draft,
      lastQuestion: session.lastQuestion, messages: session.messages },
    turns: diagnosticTurns,
  });
});

resetEl.addEventListener("click", async () => {
  if (busy) return;
  if ((session.draft || session.messages.length || inputEl.value) && !await confirmAction({
    tone: "warning", title: "开启新对话？", action: "清空并新建",
    message: "当前对话和草稿会清空，手动保存的记录会保留。",
  })) return;
  if (busy) return;
  const fresh = startNewConversation(browserStorage);
  pendingLegacy = null;
  session = fresh.session;
  diagnosticTurns = [];
  activeAgentId = null;
  hasSavedCopy = fresh.hasSavedCopy;
  inputEl.value = "";
  showError("");
  render();
  inputEl.focus();
});

pageElement(document, "agents-create").addEventListener("click", () => {
  document.dispatchEvent(new CustomEvent("neuma:main-requirements"));
});

function mergeProfiles(profiles: (AgentProfile & { id: string })[] | undefined, onlyMissing = false) {
  if (!Array.isArray(profiles)) return;
  let changed = false;
  for (const profile of profiles) {
    if (!profile || typeof profile.id !== "string" || typeof profile.name !== "string" || !profile.name.trim()
      || (onlyMissing && profileMap.has(profile.id))) continue;
    if (JSON.stringify(profileMap.get(profile.id)) === JSON.stringify(profile)) continue;
    profileMap.set(profile.id, structuredClone(profile));
    if (agents.some((agent) => agent.id === profile.id)) changed = true;
  }
  if (!changed) return;
  agents = agents.map((agent) => profileMap.has(agent.id) ? { ...agent, profile: profileMap.get(agent.id)! } : agent);
  render(false);
}

function cloudBadgeFor(id: string, snapshot: VmView): { label: string; upgradable?: boolean; offline?: boolean } | null {
  if (!snapshot.binding) return null;
  const localAgent = snapshot.local.find((item) => item.id === id);
  const remoteAgent = snapshot.online?.agents.find((item) => item.id === id);
  if (remoteAgent) {
    if (localAgent && !localAgent.blocked && localAgent.revision > remoteAgent.revision) {
      return { label: `云端可升级 · v${remoteAgent.revision}→v${localAgent.revision}`, upgradable: true };
    }
    return { label: `云端 v${remoteAgent.revision}` };
  }
  const cachedAgent = !snapshot.online ? snapshot.cachedOnline?.agents.find((item) => item.id === id) : undefined;
  if (cachedAgent) return { label: `云端 v${cachedAgent.revision} · 离线`, offline: true };
  return null;
}

async function refreshVmSnapshot() {
  if (vmLoaded || typeof fetch !== "function") return;
  if (typeof location !== "undefined" && new URLSearchParams(location.search).get("vm") === "1") return;
  vmLoaded = true;
  try {
    const response = await fetch("/api/vm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "status" }),
    });
    if (!response.ok) return;
    const next = await response.json() as VmView;
    if (next && typeof next === "object" && "binding" in next) {
      vmSnapshot = next;
      renderAgentCards();
    }
  } catch { /* Ignore optional VM status probe failure on agent library view. */ }
}

document.addEventListener("neuma:vm-changed", (event) => {
  if (!event.detail?.view) return;
  vmSnapshot = event.detail.view;
  vmLoaded = true;
  renderAgentCards();
});
document.addEventListener("neuma:route", (event) => {
  if (event.detail?.page === "agents") void refreshVmSnapshot();
});
document.addEventListener("neuma:agent-profile-changed", (event) => {
  const { id, profile } = event.detail ?? {};
  if (typeof id === "string" && profile && typeof profile === "object") mergeProfiles([{ ...profile, id }]);
});
document.addEventListener("neuma:agent-profiles-loaded", (event) => mergeProfiles(event.detail?.profiles, true));
document.addEventListener("neuma:agents-request", renderAgents);
document.addEventListener("neuma:main-requirement-saved", (event) => {
  const requirement = normalizeAgentRequirement(event.detail?.requirement);
  if (!requirement || removedAgentIds.has(requirement.id)) return;
  const previous = agents.find((item) => item.id === requirement.id);
  const profile = profileMap.get(requirement.id) || requirement.profile || previous?.profile;
  const item: LocalAgent = { ...requirement, ...(profile ? { profile } : {}) };
  item.localBackup = saveRequirement(browserStorage, item);
  agents = [item, ...agents.filter((entry) => entry.id !== item.id)];
  renderAgents();
  if (event.detail.build) document.dispatchEvent(new CustomEvent("neuma:agent-build", { detail: { id: item.id } }));
});
document.addEventListener("neuma:agent-action", (event) => {
  const { action, id } = event.detail ?? {};
  if (action === "edit") openAgent(id);
  if (action === "save") return saveAgent(id);
  if (action === "create") pageElement(document, "agents-create").click();
});
pageElement(document, "iteration-back").addEventListener("click", () => {
  if (activeAgentId) navigate({ page: "agent", agentId: activeAgentId });
});

render();
libraryReady = loadAgentLibrary();
if (!initial.legacyCleared) showError("无法清除旧版自动保存记录，请在浏览器中清除本站数据");
