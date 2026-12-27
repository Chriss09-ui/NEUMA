import type { DisplayAgent } from "./ui-types.js";
import type { GroupArtifact, GroupMention, GroupMessageView, GroupTaskView, GroupConversationView, LinkAction, MemberView } from "./ui-api-types.js";
type MemberIdentity = DisplayAgent & { id: string };
import { renderRichText } from "./rich-text.js";
import { renderAgentAvatar, resolveAgentAvatar } from "./agent-avatar.js";

export const taskLabels: Record<string, string> = { queued: "等待认领", pending: "等待认领", running: "协作中", responding: "成员回应中", discussing: "正在讨论", planning: "正在分工",
  working: "正在处理", completed: "已完成", complete: "已完成", partial: "部分交付", failed: "失败", blocked: "等待处理", cancelled: "已停止", interrupted: "已中断",
  negotiating: "正在协商", negotiation: "成员协商", conversation: "对话", execution: "执行任务", integration: "整合成果", delivery: "交付成果",
  waiting: "等待成员回应", needs_input: "待你补充", declined: "未认领" };
export const terminalTask = (task: { status?: string | undefined } | null | undefined) => ["completed", "complete", "partial", "failed", "cancelled", "interrupted"].includes(task?.status!);

export function groupConversations(tasks: readonly GroupTaskView[] = []) {
  const conversations = new Map<string, GroupConversationView>();
  for (const [index, task] of tasks.entries()) {
    const id = task.conversationId || task.id;
    const previous = conversations.get(id);
    conversations.set(id, { ...task, id, taskId: task.id,
      goal: previous?.goal || task.goal, createdAt: previous?.createdAt || task.createdAt,
      tasks: [...(previous?.tasks || []), task], order: index });
  }
  return [...conversations.values()].sort((left, right) => {
    const leftTime = Date.parse(left.updatedAt || left.tasks.at(-1)?.createdAt || "");
    const rightTime = Date.parse(right.updatedAt || right.tasks.at(-1)?.createdAt || "");
    return Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime
      ? leftTime - rightTime : left.order - right.order;
  });
}

export function conversationDate(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return { label: date.toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" }), dateTime: date.toISOString() };
}

export function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") {
  const value = document.createElement(tag); value.className = className; value.textContent = text; return value;
}
export function button(label: string, action: () => unknown, className = "ghost-button") {
  const value = node("button", className, label); value.type = "button"; value.addEventListener("click", action); return value;
}
export function notice(target: HTMLElement, text: string | null | undefined, error = false) {
  target.textContent = text || ""; target.hidden = !text; target.classList.toggle("error", error);
}
export function internalLinks(content: unknown, actions: LinkAction[] = []) {
  const links = new Map<string, string>();
  for (const match of String(content || "").matchAll(/#(group|agent)\/([\w-]+)/g)) links.set(match[0], match[1] === "group" ? "打开群组" : "打开智能体");
  for (const action of actions) {
    const href = typeof action === "string" ? action : action?.href || action?.url || action?.sourceLink;
    if (/^#(?:create|chat|groups|(?:group|agent)\/[\w-]+)$/.test(href || "")) links.set(href!, (typeof action === "string" ? undefined : action?.label || action?.name)
      || (href!.startsWith("#group/") ? "打开群组" : href!.startsWith("#agent/") ? "打开智能体" : "打开工作区"));
    if (["create_agent", "create"].includes((typeof action === "string" ? undefined : action?.type)!)) links.set("#create", "创建智能体");
  }
  const row = node("div", "collaboration-links");
  for (const [href, label] of links) { const link = node("a", "text-link", label); link.href = href; row.append(link); }
  return row;
}
function agentIdentity(target: HTMLElement, agent: MemberIdentity) {
  target.dataset.agentId = agent.id;
  const avatar = resolveAgentAvatar(agent);
  if (avatar.type === "star") target.dataset.avatarColor = avatar.color;
}
function messageAvatar(agent: MemberIdentity, className: string) {
  const avatar = node("span", className);
  avatar.setAttribute("aria-hidden", "true");
  renderAgentAvatar(avatar, agent, { motion: false });
  return avatar;
}
function prependRecipient(body: HTMLElement, agent: MemberIdentity) {
  const mention = node("span", "group-message-mention group-agent-identity");
  agentIdentity(mention, agent); mention.setAttribute("aria-label", `@${agent.name}`); mention.title = `@${agent.name}`;
  mention.append(messageAvatar(agent, "group-mention-avatar"), node("span", "group-mention-name", agent.name));
  const first = body.firstElementChild;
  if (first?.tagName === "P") first.prepend(mention, document.createTextNode(" "));
  else {
    const opening = node("p"); opening.append(mention); body.prepend(opening);
  }
}
function recipientPrefix(content: string, name: string) {
  const prefix = `@${name}`;
  if (!content.startsWith(prefix) || !/^(?:[\s，,：:、]|$)/u.test(content.slice(prefix.length))) return null;
  let remainder = content.slice(prefix.length).replace(/^[\s，,：:、]+/u, "");
  if (remainder.startsWith(name) && /^(?:[\s，,：:、]|$)/u.test(remainder.slice(name.length))) {
    remainder = remainder.slice(name.length).replace(/^[\s，,：:、]+/u, "");
  }
  return remainder;
}
function leadingRecipient(content: string, members: MemberIdentity[]) {
  const matches = members.filter((member): member is MemberIdentity & { name: string } => Boolean(member.id) && member.id !== "main" && typeof member.name === "string"
    && Boolean(member.name) && recipientPrefix(content, member.name) !== null);
  const longest = Math.max(0, ...matches.map((member) => member.name.length));
  const exact = matches.filter((member) => member.name.length === longest);
  return new Set(exact.map((member) => member.id)).size === 1 ? exact[0] : null;
}
function renderUserMentions(body: HTMLElement, content: string, mentions: GroupMention[] | undefined, members: MemberIdentity[]) {
  const ranges = Array.isArray(mentions) ? [...mentions].sort((a, b) => a.start - b.start) : [];
  let cursor = 0;
  for (const mention of ranges) {
    if (!Number.isInteger(mention.start) || !Number.isInteger(mention.end) || mention.start < cursor || mention.end <= mention.start
      || mention.end > content.length || typeof mention.text !== "string" || !mention.text.startsWith("@")
      || content.slice(mention.start, mention.end) !== mention.text) continue;
    const member = members.find((member) => member.id === mention.memberId);
    if (!member) continue;
    body.append(document.createTextNode(content.slice(cursor, mention.start)));
    const identity = node("span", "group-message-mention group-user-mention group-agent-identity");
    agentIdentity(identity, member); identity.title = mention.text; identity.setAttribute("aria-label", mention.text);
    identity.append(messageAvatar(member, "group-mention-avatar"), node("span", "group-mention-name", mention.text));
    body.append(identity); cursor = mention.end;
  }
  if (cursor) body.append(document.createTextNode(content.slice(cursor)));
  else body.textContent = content;
}
export function messageRow(message: GroupMessageView, { attachmentLink, bubble = false, senderAgent, recipientAgent, recipientNames = [], members = [] }: { attachmentLink?: (id: string, name: string) => HTMLAnchorElement; bubble?: boolean | undefined; senderAgent?: MemberIdentity | null | undefined; recipientAgent?: MemberIdentity | null | undefined; recipientNames?: (string | undefined)[] | undefined; members?: MemberIdentity[] | undefined } = {}) {
  const isUser = message.sender?.type === "user" || message.role === "user";
  const showAgent = bubble && !isUser && senderAgent && message.sender?.type === "agent";
  const row = node("article", bubble ? `message ${isUser ? "user" : "assistant"}` : `collaboration-message ${isUser ? "is-user" : ""}`);
  if (showAgent) {
    row.classList.add("group-agent-message");
    const name = node("span", "group-message-sender group-agent-identity", senderAgent.name);
    agentIdentity(name, senderAgent);
    if (message.kind === "summary") name.append(node("span", "group-summary-label", "讨论总结"));
    row.append(messageAvatar(senderAgent, "group-message-avatar"), name);
  }
  row.dataset.messageId = message.id || "";
  if (bubble) {
    row.setAttribute("role", "group"); row.setAttribute("aria-label", isUser ? "发送的消息" : "助理的回复");
  } else {
    const identity = node("div", "collaboration-message-heading");
    identity.append(node("span", "collaboration-message-avatar", isUser ? "我" : Array.from(message.sender?.name || "NEUMA")[0]!),
      node("strong", "", isUser ? "你" : message.sender?.name || "NEUMA"));
    if (message.recipientId) identity.append(node("span", "muted-note small", `→ ${message.recipientId}`));
    if (message.createdAt) { const time = node("time", "muted-note small", new Date(message.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })); time.dateTime = message.createdAt; identity.append(time); }
    row.append(identity);
  }
  let content = (isUser ? String(message.content || "") : String(message.content || "").replace(/#(?:group|agent)\/[\w-]+/g, "")).trim();
  if (showAgent && recipientAgent) {
    const names = [...new Set([recipientAgent.name, ...recipientNames])].filter((name): name is string => Boolean(name)).sort((left, right) => right.length - left.length);
    for (const name of names) {
      const remainder = recipientPrefix(content, name);
      if (remainder !== null) { content = remainder; break; }
    }
  }
  if (message.attachments?.length) {
    const attachments = node("div", attachmentLink ? "message-materials" : "collaboration-links");
    attachments.setAttribute("role", "group"); attachments.setAttribute("aria-label", "消息附件");
    for (const attachment of message.attachments) {
      const label = attachment.name || "已保存材料";
      attachments.append(attachmentLink ? attachmentLink(attachment.id, label) : node("span", "text-link small", `▧ ${label}`));
    }
    row.append(attachments);
  }
  const body = node("div", bubble ? "bubble" : "collaboration-message-body");
  const displayedContent = content || (message.status === "running" ? "正在处理…" : "");
  const showRecipient = showAgent && recipientAgent && Boolean(String(message.content || "").trim());
  if (isUser) renderUserMentions(body, displayedContent, message.mentions, members);
  else renderRichText(body, displayedContent);
  if (showRecipient) prependRecipient(body, recipientAgent);
  if (bubble) {
    body.hidden = !content && !showRecipient && message.status !== "running";
    body.classList.toggle("streaming", message.status === "running" && Boolean(content));
  }
  row.append(body);
  if (["failed", "error", "cancelled", "interrupted"].includes(message.status!)) {
    const hint = message.diagnostic?.stage === "input" && typeof message.diagnostic.message === "string" && message.diagnostic.message;
    row.append(node("p", "muted-note small", hint || taskLabels[message.status!] || "回复未完成"));
  }
  row.append(internalLinks(message.content, [...(message.actions || []), ...(message.sources || [])]));
  return row;
}
type TaskFile = Pick<GroupArtifact, "id" | "name" | "taskId" | "verification">;
interface ChatFiles {
  artifacts: TaskFile[];
  onArtifact: (id: string, origin?: HTMLButtonElement) => void;
  onDownload: (id: string, origin: HTMLButtonElement) => Promise<void>;
}
type Part = NonNullable<GroupTaskView["children"]>[number];
const shortened = (text: string, size: number) => text.length > size ? text.slice(0, size) + "…" : text;
const taskPerson = (task: GroupTaskView, members: MemberIdentity[], id?: string | null) =>
  task.participants?.find((member) => member.id === id)?.name || members.find((member) => member.id === id)?.name || "成员";

function partState(part: Part) {
  if (part.status === "completed" && part.reviewDecision === "approve") return "审阅通过";
  if (part.status === "running") return part.reviewOf ? part.reviewDecision === "revise" ? "复审中" : "审阅中" : part.reviewFeedback ? "返修中" : "进行中";
  if (part.status === "waiting") return part.reviewDecision === "revise" ? "等待返修" : "等待中";
  return taskLabels[part.status] || "待认领";
}

function collaborationProgress(task: GroupTaskView, members: MemberIdentity[]) {
  if (terminalTask(task) || task.replyRouting?.format || task.phase === "responding") return;
  const children = task.children || [], integrating = task.phase === "integration", needsInput = task.status === "needs_input";
  if (!children.length && !task.requiresArtifact) return;
  if (task.phase !== "execution" && !integrating && task.phase !== "negotiation") return;
  const panel = node("section", "group-collaboration-card group-progress");
  panel.setAttribute("aria-label", "协作进度"); panel.setAttribute("aria-live", "polite");
  const heading = node("div", "group-card-heading"), done = children.filter((part) => part.status === "completed").length;
  const title = needsInput ? "需要你补充" : integrating ? taskPerson(task, members, task.ownerId) + " 正在整合"
    : !children.length ? "成员正在协商分工" : children.some((part) => part.reviewFeedback && part.status === "running") ? "初审退回，原作者返修中" : "协作进度";
  heading.append(node("strong", "", title));
  if (children.length) heading.append(node("span", "group-card-count", "已完成 " + done + " / " + children.length));
  panel.append(heading);
  const rows = node("ul", "group-progress-list");
  for (const child of children) {
    const row = node("li", "group-progress-step");
    row.dataset.state = child.status;
    const title = child.title.replace(/^我(?:可以|来|将)?负责[：:，\s]*/u, "").split(/[。；\n]/u)[0] || child.title;
    const description = node("span", "group-progress-job", shortened(title, 45)); description.title = child.title;
    row.append(node("strong", "", taskPerson(task, members, child.assigneeId)), description, node("span", "group-progress-state", partState(child)));
    rows.append(row);
  }
  if (children.length) panel.append(rows);
  const returned = children.find((child) => child.reviewFeedback && ["queued", "running"].includes(child.status));
  const note = needsInput ? task.reason || task.requests?.find((item) => item.status === "needs_user")?.capability
    : returned?.reviewFeedback ? "审阅意见　" + returned.reviewFeedback : "";
  if (note) panel.append(node("p", "group-progress-note", shortened(note, 140)));
  return panel;
}

export function deliveryFiles(task: GroupTaskView, artifacts: TaskFile[]) {
  const state = task.replyRelay?.completion?.phase === "delivery" ? task.replyRelay.completion : task;
  if (!["completed", "complete", "partial"].includes(state.status)) return [];
  const old = new Set(task.children?.flatMap((child) => child.supersededArtifactIds ?? []));
  const selected = new Set(task.artifactIds);
  return artifacts.filter((file) => file.taskId === task.id && selected.has(file.id) && !old.has(file.id));
}

function deliveryCard(task: GroupTaskView, files: ChatFiles) {
  const items = deliveryFiles(task, files.artifacts);
  if (!items.length) return;
  const panel = node("section", "group-collaboration-card group-delivery");
  panel.setAttribute("aria-label", "本次交付");
  const heading = node("div", "group-card-heading");
  const partial = task.status === "partial" || task.replyRelay?.completion.status === "partial";
  heading.append(node("strong", "", (partial ? "部分交付" : "已交付") + " · " + items.length + " 份文件"));
  const reviews = task.children?.filter((part) => part.reviewOf) ?? [];
  if (reviews.length) {
    const approved = reviews.every((item) => item.reviewDecision === "approve" && item.status === "completed");
    const label = approved ? task.children?.some((item) => item.reviewFeedback) ? "返修后复审通过" : "独立审阅通过" : "审阅未通过";
    heading.append(node("span", approved ? "group-review-ok" : "group-task-wait", label));
  }
  panel.append(heading);
  for (const file of items) {
    const line = node("div", "group-delivery-file"), name = file.name || "查看成果";
    const preview = button(name, () => files.onArtifact(file.id, preview), "group-delivery-preview");
    preview.setAttribute("aria-label", "预览 " + name);
    const download = button("下载", () => files.onDownload(file.id, download), "text-link link-button");
    download.setAttribute("aria-label", "下载 " + name);
    line.append(preview, download);
    const check = file.verification;
    if (check) {
      const summary: string[] = [];
      if (check.verifiedReferences) summary.push("程序已核对 " + check.verifiedReferences + " 处引文或行号");
      if (check.timing) summary.push("口播 " + check.timing.characters + " 个字符，预计 " + check.timing.seconds + " 秒");
      if (check.uncheckedReferences.length) summary.push("待核对编号 " + check.uncheckedReferences.join("、"));
      if (summary.length) line.append(node("small", "group-file-checks", summary.join(" · ")));
    }
    panel.append(line);
  }
  return panel;
}

export function renderMessages(target: HTMLElement, messages: GroupMessageView[], selectedTask = "", members: MemberView[] = [], tasks: GroupTaskView[] = [], files?: ChatFiles) {
  const atBottom = target.scrollHeight - target.scrollTop - target.clientHeight < 100;
  target.replaceChildren();
  const conversation = groupConversations(tasks).find((item) => item.id === selectedTask
    || item.tasks.some((task) => task.id === selectedTask));
  const taskIds = new Set(conversation?.tasks.map((task) => task.id) || [selectedTask]);
  const visible = messages.filter((message) => message.visibility !== "internal" && (!selectedTask || taskIds.has(message.taskId!)));
  if (!visible.length) {
    const welcome = node("div", "collaboration-empty");
    welcome.append(node("span", "collaboration-empty-mark", "◎"), node("h2", "", "让不同能力在这里相遇"),
      node("p", "muted-note", "可以直接提问，用 @ 点名，或说“各自评价”“一起讨论”。需要交付时，说明要做什么和期望的成果。"));
    target.append(welcome);
  }
  const date = conversationDate(visible[0]?.createdAt);
  if (date) {
    const time = node("time", "conversation-date", date.label);
    time.dateTime = date.dateTime; target.append(time);
  }
  const lastMessages = new Map(visible.map((message) => [message.taskId, message]));
  for (const message of visible) {
    const isUser = message.sender?.type === "user" || message.role === "user";
    const sender = isUser ? "你" : message.sender?.name || members.find((member) => member.id === message.sender?.id)?.name || "NEUMA";
    const senderAgent = message.sender?.type === "agent"
      ? { ...members.find((member) => member.id === message.sender!.id), id: message.sender!.id, name: sender } : null;
    const task = tasks.find((item) => item.id === message.taskId);
    const participants = task?.participants || [];
    const knownMembers = [...members, ...participants];
    const legacyRecipient = !message.recipientId && message.sender?.type === "agent"
      ? leadingRecipient(String(message.content || "").trim(), knownMembers) : null;
    const recipientAgent = !message.recipientId ? legacyRecipient : message.recipientId === "main" ? null
      : members.find((member) => member.id === message.recipientId)
        || participants.find((member) => member.id === message.recipientId)
        || messages.find((item) => item.sender?.type === "agent" && item.sender.id === message.recipientId)?.sender;
    const recipient = recipientAgent?.name || message.recipientId;
    const isMention = !isUser && Boolean(senderAgent);
    const recipientNames = knownMembers.filter((member) => member.id === recipientAgent?.id).map((member) => member.name);
    const row = messageRow(message, { bubble: true, senderAgent, recipientAgent, recipientNames, members: knownMembers });
    row.setAttribute("aria-label", `${sender}${message.kind === "summary" ? "的讨论总结" : "发送的消息"}${recipient ? isMention ? `，提及${recipient}` : `，定向发送给${recipient}` : ""}`);
    row.setAttribute("title", `${sender}${recipient ? isMention ? ` · @${recipient}` : ` → ${recipient}` : ""}`);
    if (message.kind === "delivery" && task && files) {
      const card = deliveryCard(task, files);
      if (card) row.append(card);
    }
    target.append(row);
    if (task && lastMessages.get(task.id) === message) {
      const progress = collaborationProgress(task, members);
      if (progress) target.append(progress);
    }
  }
  if (atBottom) target.scrollTop = target.scrollHeight;
}
export function renderMembers(target: HTMLElement, members: MemberView[]) {
  const opened = new Set(([...target.children] as HTMLDetailsElement[]).filter((card) => card.open).map((card) => card.dataset.memberId));
  target.replaceChildren();
  for (const member of members) {
    const card = node("details", "group-member-card");
    card.dataset.memberId = member.id; card.open = opened.has(member.id);
    const summary = node("summary");
    const avatar = node("span", "collaboration-message-avatar group-member-avatar");
    avatar.setAttribute("aria-hidden", "true"); renderAgentAvatar(avatar, member);
    summary.append(avatar, node("strong", "", member.name),
      node("span", `member-ready ${member.ready ? "" : "unavailable"}`, member.ready ? "可工作" : "未就绪"));
    card.append(summary, node("p", "muted-note small", member.description || "暂无简介"));
    for (const [key, label] of [["task", "擅长"], ["input", "需要输入"], ["output", "交付"], ["boundaries", "范围"]] as const) {
      const value = member[key]; if (!value) continue;
      const item = node("p", "group-capability"); item.append(node("strong", "", `${label}　`), node("span", "", Array.isArray(value) ? value.join("；") : typeof value === "object" ? JSON.stringify(value) : String(value))); card.append(item);
    }
    const link = node("a", "text-link small", "打开私聊"); link.href = `#agent/${encodeURIComponent(member.id)}`; card.append(link); target.append(card);
  }
  if (!members.length) target.append(node("p", "muted-note", "还没有加入成员，请编辑群组。"));
}
interface TaskActions {
  onContext?: (id: string) => void;
  onSelect: (id: string) => unknown; onStop: (id: string) => unknown; members?: MemberIdentity[] | undefined;
  artifacts?: Pick<GroupArtifact, "id" | "name" | "taskId">[] | undefined; onArtifact?: ((id: string) => void) | undefined;
}
export function renderTasks(target: HTMLElement, tasks: GroupTaskView[], selected: string, { onSelect, onStop, members = [], artifacts = [], onArtifact, onContext }: TaskActions) {
  target.replaceChildren();
  if (!tasks.length) target.append(node("p", "muted-note", "从一项明确的任务开始。"));
  for (const task of [...tasks].reverse()) {
    const isSelected = selected === (task.conversationId || task.id);
    const card = node("article", `group-task-card ${isSelected ? "selected" : ""}`);
    const select = button(task.goal || "协作任务", () => onSelect(task.id), "group-task-title");
    select.setAttribute("aria-pressed", String(isSelected));
    const format = task.replyRouting?.format;
    const phase = format === "independent" ? "独立意见" : format === "discussion" ? "讨论" : format === "summary" ? "总结" : taskLabels[task.phase!] || task.phase;
    card.append(select, node("p", "group-task-status", [taskLabels[task.status] || task.status, phase].filter(Boolean).join(" · ")));
    const files = new Set(task.artifactIds);
    for (const child of task.children || []) {
      const assignee = members.find((member) => member.id === child.assigneeId)?.name
        || task.participants?.find((member) => member.id === child.assigneeId)?.name || child.assigneeId;
      const status = partState(child);
      const title = (child.reviewOf ? "审阅 · " : "") + child.title;
      const row = node("div", "group-task-child");
      row.append(node("p", "", `${status} · ${title}${assignee ? `（${assignee}）` : ""}`));
      const waiting = task.children?.filter((item) => item.id && child.dependsOn?.includes(item.id) && item.status !== "completed") ?? [];
      if (waiting.length) row.append(node("p", "group-task-wait", "等待 " + waiting.map((item) => item.title).join("、")));
      if (child.pendingQuestions?.length) row.append(node("p", "group-task-wait", `有 ${child.pendingQuestions.length} 个问题待答复`));
      if (child.expectedOutput) row.append(node("p", "", "预期成果　" + child.expectedOutput));
      if (child.acceptance) row.append(node("p", "", "验收要求　" + child.acceptance));
      if (child.reason && !["completed", "cancelled"].includes(child.status)) row.append(node("p", "group-task-wait", child.reason));
      for (const ref of child.artifactIds ?? []) files.add(ref);
      card.append(row);
    }
    for (const item of task.requests ?? []) if (item.status === "needs_user") card.append(node("p", "group-task-wait", "等待补充　" + item.capability));
    if (onArtifact) for (const id of files) {
      const file = artifacts.find((entry) => entry.id === id && entry.taskId === task.id);
      if (file) card.append(button((task.artifactIds?.includes(id) ? "交付成果　" : "工作文件　") + (file.name || "查看文件"), () => onArtifact(id), "group-task-file text-link link-button"));
    }
    if (task.result) card.append(node("p", "muted-note small", task.result));
    if (task.reason && task.reason !== task.result) card.append(node("p", "group-task-wait", task.reason));
    if (onContext && task.participants?.length) card.append(button("工作上下文", () => onContext(task.id), "text-link link-button"));
    if (!terminalTask(task)) card.append(button("停止任务", () => onStop(task.id), "text-link link-button"));
    target.append(card);
  }
}
