import type { ChatQuote } from "./chat-quotes.js";
import { node } from "./project-view.js";

export function chatQuoteGroup(quotes: readonly ChatQuote[], remove?: (index: number) => void) {
  const group = node("div", "chat-quotes");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", remove ? "待发送引用" : "已发送引用");
  const count = node("span", "chat-quote-count", `已引用 ${quotes.length} 条`);
  if (remove) count.setAttribute("role", "status");
  const list = node("div", "chat-quote-list");
  quotes.forEach((quote, index) => {
    const row = node("div", "chat-quote-row");
    const detail = node("details");
    const heading = node("summary");
    const source = quote.kind === "step" ? "流程图" : quote.kind === "user" ? "我" : "助手";
    const preview = quote.kind === "step" ? quote.text.split("\n", 1)[0] : quote.text;
    heading.append(node("span", "chat-quote-source", source), node("span", "chat-quote-preview", preview));
    detail.append(heading);
    if (quote.kind === "step") detail.append(node("div", "chat-quote-title", quote.title));
    detail.append(node("div", "chat-quote-text", quote.text));
    row.append(detail);
    if (remove) {
      const button = node("button", "chat-quote-remove", "×");
      button.type = "button";
      button.setAttribute("aria-label", `移除第 ${index + 1} 条引用`);
      button.title = "移除引用";
      button.addEventListener("click", () => remove(index));
      row.append(button);
    }
    list.append(row);
  });
  group.append(count, list);
  return group;
}

function selectedQuote(messages: HTMLElement) {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  const root = range.commonAncestorContainer;
  if (!messages.contains(root)) return;
  const origin = root instanceof Element ? root : root.parentElement;
  const bubble = origin?.closest(".message > .bubble");
  if (!bubble || bubble.classList.contains("streaming")) return;
  // 只引用同一个消息气泡中的正文，跳过图形、按钮和操作栏。
  for (const control of bubble.querySelectorAll("button, svg, textarea, input, summary")) {
    if (range.intersectsNode(control)) return;
  }
  const text = selection.toString().trim();
  if (!text) return;
  const quote: ChatQuote = { kind: bubble.parentElement?.classList.contains("user") ? "user" : "assistant", text };
  return { selection, range, quote, dialog: origin?.closest("dialog[open]") as HTMLDialogElement | null };
}

export function installChatSelection(messages: HTMLElement, add: (quote: ChatQuote) => void) {
  const action = node("button", "chat-quote-action", "引用");
  action.type = "button";
  const dismiss = () => action.remove();
  let selecting = false;
  const show = () => {
    if (selecting) return;
    const selected = selectedQuote(messages);
    if (!selected) return dismiss();
    const { range, selection, dialog } = selected;
    const rects = range.getClientRects();
    const backwards = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset;
    const rect = rects[backwards ? 0 : rects.length - 1];
    const viewport = (dialog || messages).getBoundingClientRect();
    if (!rect || !rect.height || rect.bottom <= viewport.top || rect.top >= viewport.bottom
      || rect.right <= viewport.left || rect.left >= viewport.right) return dismiss();
    const host = dialog || document.body;
    if (action.parentElement !== host) host.append(action);
    const { width, height } = action.getBoundingClientRect();
    const left = (backwards ? rect.left : rect.right) - width / 2;
    action.style.left = Math.max(8, Math.min(left, window.innerWidth - width - 8)) + "px";
    action.style.top = (rect.top >= viewport.top + height + 14 ? rect.top - height - 7 : rect.bottom + 7) + "px";
  };
  action.addEventListener("mousedown", event => event.preventDefault());
  action.addEventListener("click", () => {
    const selected = selectedQuote(messages);
    dismiss();
    if (!selected) return;
    selected.selection.removeAllRanges();
    selected.dialog?.close();
    add(selected.quote);
  });
  messages.addEventListener("pointerdown", event => {
    if (event.target !== action) { selecting = true; dismiss(); }
  });
  document.addEventListener("pointerup", () => {
    if (selecting) { selecting = false; show(); }
  });
  document.addEventListener("pointercancel", () => { selecting = false; dismiss(); });
  document.addEventListener("selectionchange", show);
  document.addEventListener("keydown", event => { if (event.key === "Escape") dismiss(); });
  document.addEventListener("scroll", () => { if (action.isConnected) show(); }, true);
  window.addEventListener("resize", dismiss);
  return dismiss;
}
