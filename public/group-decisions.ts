import type { CollaborationApi, GroupDecision, GroupView } from "./ui-api-types.js";
import { pageElement, type PageElements } from "./page-elements.js";
import { errorInfo } from "./ui-types.js";
import { confirmAction } from "./confirm-dialog.js";
import { button, node, notice } from "./group-view.js";

const localDay = (time: string) => {
  const date = new Date(time);
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
};

interface DecisionEditor {
  groupId: string; version: number; item?: GroupDecision | undefined; trigger: HTMLButtonElement;
  retry?: { fingerprint: string; mutationId: string } | undefined; saving?: boolean;
}

export function createGroupDecisions(api: CollaborationApi, current: () => GroupView | null, refresh: (groupId: string) => Promise<void>) {
  const get = <K extends keyof PageElements>(id: K) => pageElement(document, id);
  const add = get("group-decision-add"), list = get("group-decisions"), status = get("group-decisions-status");
  const dialog = get("group-decision-dialog"), source = get("group-decision-source"), quote = get("group-decision-quote");
  const input = get("group-decision-text"), expiry = get("group-decision-expiry"), save = get("group-decision-save"), error = get("group-decision-error");
  let editing: DecisionEditor | null = null, stamp = "";
  const originals = (view: GroupView) => view.messages.filter((entry) => entry.id && entry.sender?.type === "user" && entry.visibility !== "internal");
  function showSource() {
    const view = current();
    const original = view && originals(view).find((entry) => entry.id === source.value);
    quote.textContent = original?.content || ""; quote.hidden = !original;
    save.disabled = !original || !!editing?.saving;
  }
  function close(restore = true) {
    const previous = editing; editing = null;
    if (dialog.open) dialog.close();
    source.replaceChildren(); quote.textContent = ""; input.value = ""; expiry.value = ""; notice(error, "");
    if (restore && previous) (list.contains(previous.trigger) ? previous.trigger : add).focus({ preventScroll: true });
  }
  function open(trigger: HTMLButtonElement, item?: GroupDecision) {
    const view = current(); if (!view || view.group.archived || dialog.open) return;
    editing = { groupId: view.group.id, version: view.group.version, item, trigger };
    get("group-decision-title").textContent = item ? "编辑群决定" : "添加群决定";
    save.textContent = item ? "保存更改" : "确认决定";
    const placeholder = node("option", "", "选择一条我发过的群消息"); placeholder.value = "";
    source.replaceChildren(placeholder);
    const used = new Set(view.decisions?.map((entry) => entry.sourceMessageId));
    for (const entry of originals(view).reverse()) {
      if (item ? entry.id !== item.sourceMessageId : used.has(entry.id!)) continue;
      const day = entry.createdAt ? localDay(entry.createdAt) + "　" : "";
      const label = entry.content.replace(/\s+/gu, " ");
      const option = node("option", "", day + (label.length > 70 ? label.slice(0, 70) + "…" : label));
      option.value = entry.id!; source.append(option);
    }
    source.disabled = Boolean(item); source.value = item?.sourceMessageId || "";
    input.value = item?.text || ""; expiry.value = item?.expiresAt ? localDay(item.expiresAt) : "";
    expiry.min = localDay(new Date().toISOString());
    notice(error, ""); showSource(); dialog.showModal(); (item ? input : source).focus();
  }
  async function submit() {
    const draft = editing;
    if (!draft || draft.saving || !source.value || current()?.group.id !== draft.groupId) return;
    const text = input.value.trim();
    if (!text || text.length > 500) return notice(error, "请输入 1 到 500 字的决定。", true);
    const expiresAt = expiry.value ? new Date(expiry.value + "T23:59:59.999") : undefined;
    if (expiresAt && !(expiresAt.getTime() > Date.now())) return notice(error, "请选择今天或更晚的日期。", true);
    const decision = { ...(draft.item ? { action: "edit", id: draft.item.id } : { action: "confirm", sourceMessageId: source.value }),
      text, ...(expiresAt ? { expiresAt: expiresAt.toISOString() } : {}) };
    const fingerprint = JSON.stringify(decision);
    if (draft.retry?.fingerprint !== fingerprint) draft.retry = { fingerprint, mutationId: crypto.randomUUID() };
    draft.saving = true; save.disabled = true; notice(error, "");
    try {
      const result = await api.updateGroup(draft.groupId, { decision, expectedVersion: draft.version, mutationId: draft.retry.mutationId });
      if (result.group?.id !== draft.groupId) throw new Error("尚未确认保存结果，请重试。");
      if (editing !== draft) return;
      close(); await refresh(draft.groupId);
    } catch (caught) {
      if (editing === draft) notice(error, errorInfo(caught).message + " 本次填写的内容已保留。", true);
    } finally { draft.saving = false; if (editing === draft) showSource(); }
  }
  async function revoke(item: GroupDecision, trigger: HTMLButtonElement) {
    const view = current(); if (!view || trigger.disabled) return;
    const { id, version } = view.group;
    if (!await confirmAction({ tone: "warning", title: "撤回群决定？", subject: item.text, action: "撤回",
      message: "后续协作不再使用这条决定。原始发言和已生成的答复会保留。" }) || current()?.group.id !== id) return;
    trigger.disabled = true;
    try {
      const result = await api.updateGroup(id, { decision: { action: "revoke", id: item.id }, expectedVersion: version, mutationId: crypto.randomUUID() });
      if (result.group?.id !== id) throw new Error("撤回尚未确认，请重试。");
      if (current()?.group.id === id) await refresh(id);
    } catch (caught) { if (current()?.group.id === id) notice(status, errorInfo(caught).message, true); }
    finally { trigger.disabled = false; }
  }
  function render(view: GroupView) {
    const decisions = view.decisions ?? [], messages = originals(view);
    const used = new Set(decisions.map((item) => item.sourceMessageId));
    add.disabled = !!view.group.archived || decisions.length >= 12 || !messages.some((entry) => !used.has(entry.id!));
    const next = JSON.stringify([view.group.id, view.group.version, add.disabled, decisions, decisions.map((item) => Date.parse(item.expiresAt || "") <= Date.now())]);
    if (next === stamp) return;
    stamp = next; list.replaceChildren(); notice(status, "");
    if (!decisions.length) list.append(node("p", "muted-note small", messages.length ? "还没有确认的决定。" : "先在群里发一条消息，再从这里确认。"));
    for (const item of decisions) {
      const entry = messages.find((entry) => entry.id === item.sourceMessageId);
      const card = node("article", "group-decision"), details = node("details");
      const validity = item.expiresAt ? (Date.parse(item.expiresAt) <= Date.now() ? "已过期" : "有效至 " + localDay(item.expiresAt)) : "长期有效";
      const info = node("summary", "muted-note small", `${localDay(item.confirmedAt)} 确认 · ${validity} · 原话`);
      details.append(info, node("blockquote", "group-decision-quote", entry?.content || "原消息已移除"));
      const actions = node("div", "panel-actions");
      const edit = button("编辑", () => open(edit, item), "text-link link-button");
      const undo = button("撤回", () => void revoke(item, undo), "text-link link-button");
      edit.disabled = !!view.group.archived || !entry;
      actions.append(edit, undo); card.append(node("p", "", item.text), details, actions); list.append(card);
    }
  }
  add.addEventListener("click", () => open(add));
  source.addEventListener("change", showSource);
  get("group-decision-close").addEventListener("click", () => { if (!editing?.saving) close(); });
  get("group-decision-form").addEventListener("submit", (event) => { event.preventDefault(); void submit(); });
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); if (!editing?.saving) close(); });
  document.addEventListener("neuma:route", () => { close(false); stamp = ""; list.replaceChildren(); notice(status, ""); });
  return { render };
}
