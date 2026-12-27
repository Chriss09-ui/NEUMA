import type { AttachmentRef, FrontendError, Material, Message, ReplyResult, StreamEvent } from "./ui-types.js";
export interface ReplyOptions<T extends ReplyResult = ReplyResult> { incompleteMessage?: string | undefined; isComplete?: ((result: T | undefined) => boolean) | undefined }
import { node } from "./project-view.js";
import { renderRichText } from "./rich-text.js";
import { splitFlowchartReply } from "./flowchart-data.js";
import { createFlowchart } from "./flowchart.js";
import type { ChatQuote } from "./chat-quotes.js";
import { chatQuoteGroup } from "./chat-quote-view.js";

const attachmentTypes: Record<string, [string, string, string]> = {
  pdf: ["PDF", "PDF 文档", "pdf"], doc: ["DOC", "Word 文档", "document"], docx: ["DOCX", "Word 文档", "document"],
  rtf: ["RTF", "文本文档", "document"], xls: ["XLS", "Excel 表格", "table"], xlsx: ["XLSX", "Excel 表格", "table"],
  csv: ["CSV", "数据表格", "table"], tsv: ["TSV", "数据表格", "table"], ppt: ["PPT", "演示文稿", "slides"], pptx: ["PPTX", "演示文稿", "slides"],
  md: ["MD", "Markdown 文档", "text"], markdown: ["MD", "Markdown 文档", "text"], txt: ["TXT", "文本文档", "text"],
  py: ["PY", "Python 文件", "code"], js: ["JS", "JavaScript 文件", "code"], ts: ["TS", "TypeScript 文件", "code"],
  png: ["PNG", "图片", "image"], jpg: ["JPG", "图片", "image"], jpeg: ["JPG", "图片", "image"],
  webp: ["WEBP", "图片", "image"], gif: ["GIF", "图片", "image"], tif: ["TIFF", "图片", "image"], tiff: ["TIFF", "图片", "image"],
  bmp: ["BMP", "图片", "image"],
};

export interface AttachmentElement<E> {className:string;textContent:string|null;dataset:Record<string,string|undefined>;type?:string;disabled?:boolean;title?:string;append(...children:E[]):unknown;setAttribute(name:string,value:string):unknown;addEventListener(type:string,callback:()=>unknown):unknown}
export interface RecoveryInput {value:string;dispatchEvent(event:Event):unknown;focus():unknown}

function resolveAttachmentType(name: string): [string, string, string] {
  const extension = name.includes(".") ? name.split(".").at(-1)!.toLowerCase() : "";
  return Object.hasOwn(attachmentTypes, extension) ? attachmentTypes[extension]! : (/^[a-z\d]{1,8}$/i.test(extension)
    ? [extension.toUpperCase(), "文件", "file"] : ["FILE", "附件", "file"]);
}

function formatAttachmentSize(size: number | undefined): string {
  if (!Number.isSafeInteger(size) || !size || size <= 0) return "";
  const unit = Math.min(3, Math.floor(Math.log(size) / Math.log(1024)));
  return `${Number((size / 1024 ** unit).toFixed(1))} ${["B", "KB", "MB", "GB"][unit]}`;
}

export function fillMaterialChip<E extends AttachmentElement<E>>(document: { createElement(tag: string): E }, chip: E, attachment: Partial<Material>) {
  const element = (tag:string, className: string, text = "") => {
    const value = document.createElement(tag); value.className = className; value.textContent = text; return value;
  };
  const name = attachment.name || "已选材料";
  const [symbol, type, tone] = resolveAttachmentType(name);
  const size = formatAttachmentSize(attachment.size);
  chip.dataset.tone = tone;
  const icon = element("span", "material-chip-icon", symbol); icon.setAttribute("aria-hidden", "true");
  const body = element("span", "material-chip-body");
  const label = element("span", "material-chip-name", name); label.title = name;
  body.append(label, element("span", "material-chip-meta", size ? `${type} · ${size}` : type));
  chip.append(icon, body);
}

export function createMaterialChip<E extends AttachmentElement<E> = HTMLElement>(document:{createElement(tag:string):E}, attachment: Partial<Material> = {}, onRemove: () => unknown) {
  const chip = document.createElement("div"); chip.className = "material-chip";
  fillMaterialChip(document, chip, attachment);
  const name = attachment.name || "已选材料";
  const remove = document.createElement("button"); remove.className = "material-chip-remove"; remove.textContent = "×";
  remove.type = "button"; remove.title = `移除 ${name}`; remove.setAttribute("aria-label", `移除 ${name}`);
  remove.addEventListener("click", onRemove);
  chip.append(remove);
  return chip;
}

export function createAttachmentCard<E extends AttachmentElement<E> = HTMLElement>(document:{createElement(tag:string):E}, attachment: Partial<Material> = {}, { className = "", status = "", statusText = "", onOpen }: { className?: string | undefined; status?: string | undefined; statusText?: string | undefined; onOpen?: (() => unknown) | undefined } = {}) {
  const element = (tag:string, className: string, text = "") => {
    const value = document.createElement(tag); value.className = className; value.textContent = text; return value;
  };
  const name = attachment.name || "已保存的附件";
  const [symbol, type, tone] = resolveAttachmentType(name);
  const details = [type];
  const size = formatAttachmentSize(attachment.size);
  if (size) details.push(size);
  const card = element("div", `attachment-card ${className}`.trim());
  card.dataset.tone = tone;
  if (status) card.dataset.status = status;
  const open = element("button", "attachment-card-open"); open.type = "button"; open.disabled = !onOpen; open.title = name;
  open.setAttribute("aria-label", onOpen ? `预览 ${name}` : name);
  if (onOpen) open.addEventListener("click", onOpen);
  const icon = element("span", "attachment-card-icon", symbol); icon.setAttribute("aria-hidden", "true");
  const body = element("span", "attachment-card-body");
  body.append(element("span", "attachment-card-name", name), element("span", "attachment-card-meta", details.join(" · ")));
  if (statusText) {
    const state = element("span", "attachment-card-status", statusText); state.setAttribute("role", "status"); body.append(state);
  }
  open.append(icon, body); card.append(open);
  return card;
}

export function mountWelcome<T>(container:{append(child:T):unknown},welcome:T, hasMessages: boolean) {
  if (!hasMessages) container.append(welcome);
}

export function addUserMessage(messages: Message[], content: string, attachments: AttachmentRef[] = [], quotes: ChatQuote[] = []) {
  const last = messages.at(-1);
  const previous = last?.role === "assistant" && ["error", "stopped"].includes(last.status!) ? messages.at(-2) : last;
  if (previous?.role === "user" && ["failed", "stopped"].includes(previous.delivery!) && previous.content === content
    && JSON.stringify(previous.attachments || []) === JSON.stringify(attachments)
    && JSON.stringify(previous.quotes || []) === JSON.stringify(quotes)) {
    if (last !== previous) messages.pop();
    previous.delivery = "pending";
    return previous;
  }
  const message: Message = { role: "user", content, delivery: "pending", ...(attachments.length ? { attachments: attachments.map(({ id }) => ({ id })) } : {}) };
  if (quotes.length) message.quotes = structuredClone(quotes);
  messages.push(message);
  return message;
}

export function recoverInput(input: RecoveryInput, content: string) {
  if (content.trim()) {
    if (!input.value.trim()) input.value = content;
    else if (input.value.trim() !== content) input.value += `\n\n${content}`;
  }
  input.dispatchEvent(new Event("input"));
  input.focus();
}

export function renderUserMessage(message: Message, input: RecoveryInput, { attachmentLabel = () => "已保存的附件", attachmentInfo, onAttachment, onRecover }: { attachmentLabel?: ((attachment: AttachmentRef) => string) | undefined; attachmentInfo?: ((attachment: AttachmentRef) => Partial<Material> | undefined) | undefined; onAttachment?: ((attachment: AttachmentRef) => unknown) | undefined; onRecover?: ((message: Message) => unknown) | undefined } = {}) {
  const row = node("div", "message user");
  row.setAttribute("role", "group");
  row.setAttribute("aria-label", "发送的消息");
  if (message.attachments?.length) {
    const files = node("div", "message-attachments");
    files.setAttribute("role", "group"); files.setAttribute("aria-label", "发送的附件");
    for (const attachment of message.attachments) {
      const file = createAttachmentCard(document, attachmentInfo?.(attachment) || { name: attachmentLabel(attachment) }, {
        className: "message-attachment", onOpen: onAttachment ? () => onAttachment(attachment) : undefined,
      });
      files.append(file);
    }
    row.append(files);
  }
  if (message.quotes?.length) row.append(chatQuoteGroup(message.quotes));
  if (message.content) row.append(node("div", "bubble", message.content));
  if (["failed", "stopped"].includes(message.delivery!)) {
    const footer = node("div", "message-recovery");
    const edit = node("button", "link-button", "重新编辑"); edit.type = "button";
    edit.addEventListener("click", () => { recoverInput(input, message.content); onRecover?.(message); });
    footer.append(node("span", "", message.delivery === "stopped" ? "回复已停止" : "本轮未完成"), edit);
    row.append(footer);
  }
  return row;
}

export function createReplyView(label: string, onPrompt?: (prompt: string | ChatQuote) => boolean) {
  const row = node("div", "message assistant");
  row.setAttribute("role", "group");
  row.setAttribute("aria-label", `${label}的回复`);
  const bubble = node("div", "bubble");
  const activity = node("div", "reply-activity"); activity.setAttribute("role", "status");
  const indicator = node("span", "thinking-indicator"); indicator.setAttribute("aria-hidden", "true");
  const caption = node("span", "thinking-label");
  const error = node("p", "reply-error");
  activity.append(indicator, caption);
  row.append(bubble, activity, error);
  let previousContent: string | undefined;
  let diagram: HTMLElement | undefined;
  let settled = false;
  return {
    row,
    update(message: Pick<Message, "content"> & Partial<Message>) {
      const content = message.content || "";
      const complete = message.status === "complete";
      if (previousContent !== content || settled !== complete) {
        const { body, chart } = complete && onPrompt ? splitFlowchartReply(content) : { body: content, chart: undefined };
        renderRichText(bubble, body);
        diagram?.remove();
        diagram = undefined;
        if (chart !== undefined && onPrompt) {
          diagram = chart ? createFlowchart(chart, onPrompt) : node("div", "reply-error", "流程图数据不完整，请让助手重新绘制。");
          bubble.append(diagram);
        }
        settled = complete;
        previousContent = content;
      }
      bubble.hidden = !message.content;
      const pending = !["complete", "error", "stopped"].includes(message.status!);
      bubble.classList.toggle("streaming", pending && Boolean(message.content));
      bubble.setAttribute("aria-live", pending ? "off" : "polite");
      activity.hidden = message.status === "complete";
      activity.classList.toggle("settled", !pending);
      const text = message.status === "stopped" ? "已停止回复" : message.status === "error" ? "回复未完成"
        : message.status === "stopping" ? "正在停止…" : message.status === "writing" ? "正在回复…"
          : message.label || "正在思考…";
      if (caption.textContent !== text) caption.textContent = text;
      error.textContent = message.error || "";
      error.hidden = !message.error;
    },
  };
}

function replyError(payload: Pick<ReplyResult, "error" | "diagnostic">) {
  const error: FrontendError = new Error(payload.error || "回复中断，请检查连接后重试。");
  error.reason = payload.diagnostic?.reason;
  error.diagnostic = payload.diagnostic ?? null;
  return error;
}

export async function readReply<T extends ReplyResult = ReplyResult>(response: Response, onProgress: (event: StreamEvent) => void, {
  incompleteMessage = "连接中断，回复尚未完成。已执行的项目操作可能保留，请先查看项目状态。",
  isComplete = (result) => typeof result?.reply === "string",
}: ReplyOptions<T> = {}): Promise<T> {
  if (!response.headers.get("content-type")?.includes("application/x-ndjson")) {
    const result = await response.json() as T;
    if (!response.ok) throw replyError(result);
    return result;
  }
  if (!response.body) throw new Error("无法读取回复，请重试。");
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = "", result: T | undefined;
  const processLine = (line: string) => {
    if (!line.trim()) return;
    let event: StreamEvent & { result?: T | undefined };
    try { event = JSON.parse(line); }
    catch { throw new Error("回复数据不完整，请检查连接后重试。"); }
    if (event.type === "error") throw replyError(event);
    if (event.type === "done") result = event.result;
    else onProgress(event);
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        processLine(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
      }
      if (done) break;
    }
    processLine(buffer);
    if (!isComplete(result)) throw new Error(incompleteMessage);
    return result!;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
