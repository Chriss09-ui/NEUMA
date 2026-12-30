import type { ChatDomain, ChatInput, ChatScope, QueueView } from "../src/contracts/conversation-queue.mjs";
import type { Message } from "./ui-types.js";

interface Composer {
  read(): { message: string; attachmentIds: string[] } | null;
  consume(): void;
  restore(entry: ChatInput): void;
  update(view: QueueView): void;
}
const last = (view?: QueueView) => view?.runs.at(-1);
const active = (view?: QueueView) => last(view)?.status === "running";
const key = (scope: ChatScope) => ["neuma.queue.v1", scope.domain, scope.agentId, scope.conversationId].join(".");
const label = (entry: ChatInput) => (entry.message || "附件") + (entry.attachmentIds.length ? " · " + entry.attachmentIds.length + " 个附件" : "");

export function mergeQueue(view: QueueView, messages: Message[]) {
  // Keep the existing user/reply pairs so old conversation records remain readable.
  const offset = view.offset ?? 0;
  if (offset > messages.length || messages.length > offset + view.runs.length * 2) return false;
  let changed = false;
  for (const [i, run] of view.runs.entries()) {
    const index = offset + i * 2, user = messages[index], reply = messages[index + 1];
    const revision = view.definition ? { revision: view.definition } : {};
    const additions = run.steering.map(entry => "\n【中途引导】\n" + entry.message).join("");
    let original = run.message;
    if (i === 0 && user) {
      if (user.role !== "user" || reply && reply.role !== "assistant") return false;
      if (user.quotes?.length) {
        const marker = "\n\n本轮问题\n", start = run.message.indexOf(marker);
        if (start < 0) return false;
        original = run.message.slice(start + marker.length);
      }
      if (view.scope.domain === "project" && user.content.startsWith("关于「"))
        original = run.message.replace(/^当前项目：([^\n]+)\n项目路径：[^\n]+\n\n/, "关于「$1」\n");
      if (user.content !== original && !user.content.startsWith(original + "\n【中途引导】\n")) return false;
    }
    const ids = [...new Set([...run.attachmentIds, ...run.steering.flatMap(entry => entry.attachmentIds)])];
    const complete = run.status === "complete", running = run.status === "running";
    const nextUser = { ...user, role: "user", content: original + additions, ...revision,
      delivery: complete ? "sent" : running ? "pending" : run.status === "failed" ? "failed" : "stopped",
      ...(ids.length ? { attachments: ids.map(id => ({ id })) } : {}) };
    const nextReply = { ...reply, role: "assistant", ...revision, content: run.reply || reply?.content || "",
      status: complete ? "complete" : running ? (run.reply ? "writing" : "thinking") : run.status === "failed" ? "error" : "stopped",
      ...(running ? { label: run.label || "" } : {}), error: run.error };
    if (JSON.stringify([user, reply]) === JSON.stringify([nextUser, nextReply])) continue;
    messages.splice(index, 2, nextUser, nextReply);
    changed = true;
  }
  return changed;
}

export function createQueuePanel(domain: ChatDomain, input: HTMLTextAreaElement, composer: Composer) {
  const form = input.form;
  const enabled = form?.dataset?.queue === "enabled";
  if (!enabled) return { enabled, select() {}, refresh: async () => {}, running: () => false,
    stop: async () => false, start: () => ({}), settled() {} };
  let scope: ChatScope | undefined, snapshot: QueueView | undefined, starting = "", error = "", fingerprint = "";
  let timer: ReturnType<typeof setTimeout> | undefined, loading = false, epoch = 0, writing = false;
  let stopTarget = "", reconnecting = false;
  let expected = "", retry: { body: string; id: string } | undefined;
  const panel = document.createElement("div"), list = document.createElement("div"), actions = document.createElement("div");
  const notice = document.createElement("div");
  function button(text: string, onClick: () => void) {
    const button = document.createElement("button");
    button.textContent = text; button.type = "button"; button.className = "ghost-button";
    button.addEventListener("click", onClick); return button;
  }
  const steer = button("立即引导", () => void submit("steer")), follow = button("排队发送", () => void submit("follow_up"));
  function render() {
    const running = active(snapshot) || !!starting;
    panel.hidden = !running && !snapshot?.waiting.length && !error;
    actions.hidden = !running;
    follow.disabled = writing || !snapshot || !active(snapshot);
    steer.disabled = follow.disabled || !snapshot?.canSteer;
    steer.title = steer.disabled && !follow.disabled ? "当前阶段不能中途引导，可排队发送" : "调整本轮任务（⌘ / Ctrl + Enter）";
    notice.textContent = error; notice.hidden = !error;
    const signature = JSON.stringify([snapshot?.generation, snapshot?.revision, snapshot?.canSteer, running]);
    if (fingerprint === signature) return;
    fingerprint = signature;
    list.replaceChildren();
    const run = last(snapshot);
    for (const entry of running ? run?.steering ?? [] : []) {
      const text = document.createElement("div"); text.textContent = "已交给助手 · " + label(entry); list.append(text);
    }
    for (const item of snapshot?.waiting ?? []) {
      const row = document.createElement("div"), text = document.createElement("span");
      const applying = item.mode === "steer" && run?.id === item.target && running && snapshot?.canSteer;
      text.textContent = (applying ? "等待引导" : !running || snapshot?.paused ? "待确认" : "排队中") + " · " + label(item);
      text.title = label(item); row.append(text);
      if (!applying) {
        const edit = button("编辑", () => {
          const field = document.createElement("textarea"); field.value = item.message; field.rows = 2;
          field.setAttribute("aria-label", "编辑排队消息");
          row.replaceChildren(field, button("保存", () => void change({ action: "edit", id: item.id, message: field.value })),
            button("取消", () => { fingerprint = ""; render(); }));
          field.focus();
        });
        row.append(edit);
        if (running && snapshot?.canSteer) row.append(button("改为引导", () => void change({ action: "promote", id: item.id })));
        if (running && item.mode === "steer") row.append(button("改为排队", () => void change({ action: "defer", id: item.id })));
        if (!running) row.append(button("取回", () => {
          if (input.value.trim() || composer.read()?.attachmentIds.length) { error = "请先处理输入框中的内容。"; render(); return; }
          composer.restore(item); input.focus();
          void change({ action: "withdraw", id: item.id });
        }));
        row.append(button("撤回", () => void change({ action: "withdraw", id: item.id })));
      }
      list.append(row);
    }
  }

  function accept(view: QueueView) {
    if (!scope || key(view.scope) !== key(scope) || expected && view.generation !== expected) return;
    if (snapshot && snapshot.generation === view.generation && view.revision < snapshot.revision) return;
    starting = ""; snapshot = view;
    if (reconnecting) { reconnecting = false; error = ""; }
    if (stopTarget && !writing) {
      const target = stopTarget; stopTarget = "";
      if (active(view) && last(view)?.id === target) void change({ action: "stop" });
    }
    render();
    composer.update(view);
    if (active(view)) schedule();
  }
  function schedule(ms = domain === "main" ? 650 : 350) {
    clearTimeout(timer); timer = setTimeout(() => void refresh(), ms);
  }
  async function request(body: object) {
    const response = await fetch("/api/conversation-queue", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...scope, ...body }) });
    const result = await response.json() as { queue?: QueueView; error?: string };
    if (!response.ok) throw new Error(result.error || "队列状态未确认，请重试");
    return result.queue;
  }
  async function refresh() {
    if (!enabled || !scope) return;
    if (loading) { schedule(150); return; }
    const token = epoch; loading = true;
    try {
      const view = await request({ action: "view" });
      if (token !== epoch) return;
      if (view && (!expected || view.generation === expected)) accept(view);
      else if (starting) schedule(200);
      else if (view) { expected = view.generation; accept(view); }
    } catch {
      if (token === epoch) { reconnecting = true; error = "暂时无法读取队列，正在重连。"; render(); schedule(1600); }
    } finally { if (token === epoch) loading = false; }
  }
  async function change(change: Record<string, unknown>) {
    if (writing || !snapshot || !scope) return false;
    const token = epoch, target = last(snapshot)!.id;
    const body = { generation: snapshot.generation, target, ...change };
    const serialized = JSON.stringify(body);
    if (retry?.body !== serialized) retry = { body: serialized, id: crypto.randomUUID() };
    writing = true; error = ""; render();
    try {
      const view = await request({ ...body, mutationId: retry.id });
      if (token !== epoch || !view) return false;
      retry = undefined; accept(view); return true;
    } catch (e) {
      if (token === epoch) { error = e instanceof Error ? e.message : "排队失败"; schedule(300); }
      return false;
    } finally { if (token === epoch) { writing = false; render(); } }
  }
  async function submit(mode: ChatInput["mode"]) {
    if (writing) return;
    if (!snapshot || !active(snapshot)) { error = "正在确认当前任务，请稍后发送。"; render(); return; }
    const value = composer.read();
    if (!value || !value.message && !value.attachmentIds.length) return;
    if (await change({ action: "enqueue", mode, ...value }) && JSON.stringify(composer.read()) === JSON.stringify(value)) composer.consume();
  }
  function select(conversationId: string, agentId?: string) {
    if (!enabled) return;
    const next = { domain, conversationId, ...(agentId ? { agentId } : {}) };
    if (scope && key(scope) === key(next)) return;
    scope = next; epoch++; loading = writing = reconnecting = false; starting = expected = error = stopTarget = ""; snapshot = retry = undefined;
    clearTimeout(timer); render();
    try { expected = localStorage.getItem(key(next)) || ""; } catch {}
    if (expected) schedule(0);
  }
  if (enabled) {
    panel.className = "conversation-queue"; list.className = "queue-list"; actions.className = "queue-actions";
    panel.hidden = true; notice.className = "error"; notice.setAttribute("role", "status");
    follow.title = "当前任务结束后再执行（Enter）";
    actions.append(follow, steer);
    panel.append(list, notice, actions); form.prepend(panel);
    input.addEventListener("keydown", event => {
      if (!active(snapshot) && !starting || event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault(); event.stopImmediatePropagation();
      void submit(event.metaKey || event.ctrlKey ? "steer" : "follow_up");
    }, true);
    form.addEventListener("submit", event => {
      if (active(snapshot) || starting) { event.preventDefault(); event.stopImmediatePropagation(); void submit("follow_up"); }
    }, true);
    window.addEventListener("storage", event => {
      if (scope && event.key === key(scope) && event.newValue) { expected = event.newValue; schedule(50); }
    });
  }
  return {
    enabled, select, refresh,
    running: () => !!starting || active(snapshot),
    async stop() {
      if (starting || writing) {
        stopTarget = starting || last(snapshot)?.id || "";
        schedule(50);
        return true;
      }
      return change({ action: "stop" });
    },
    start(id: string, meta: { offset?: number; definition?: string } = {}) {
      if (!enabled || !scope) return {};
      epoch++; loading = writing = false;
      expected = starting = id; snapshot = undefined; retry = undefined; stopTarget = error = ""; render();
      try { localStorage.setItem(key(scope), id); } catch {}
      schedule(120);
      return { queue: { id, conversationId: scope.conversationId, ...meta } };
    },
    settled(id: string) {
      if (enabled && expected === id) { starting = ""; render(); schedule(0); }
    },
  };
}
