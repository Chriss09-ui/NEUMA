import { pageElement } from "./page-elements.js";

export interface Confirmation {
  tone: "danger" | "warning";
  title: string;
  subject?: string;
  message: string;
  action: string;
}

const dialog = pageElement(document, "confirm-dialog");
const actionButton = pageElement(document, "confirm-action");
let pending: ((accepted: boolean) => void) | null = null;

// 原生 close 事件可能晚于下一次打开。决定和关闭同步完成，迟到的事件不影响新操作。
function finish(accepted = false) {
  const resolve = pending;
  if (!resolve) return;
  pending = null;
  dialog.close();
  resolve(accepted);
}

dialog.addEventListener("submit", event => {
  event.preventDefault();
  finish(event.submitter === actionButton);
});
dialog.addEventListener("keydown", event => {
  if (event.key === "Escape") event.stopPropagation();
});
dialog.addEventListener("cancel", event => {
  event.preventDefault();
  finish();
});
dialog.addEventListener("click", event => {
  if (event.target === dialog) finish();
});
dialog.addEventListener("close", () => {
  if (!dialog.open) finish();
});
document.addEventListener("neuma:route", () => finish());

export async function confirmAction({ tone, title, subject, message, action }: Confirmation): Promise<boolean> {
  if (pending || dialog.open) return false;
  dialog.dataset.tone = tone;
  pageElement(document, "confirm-title").textContent = title;
  const name = pageElement(document, "confirm-subject");
  name.textContent = subject ? `“${subject}”` : "";
  name.hidden = !subject;
  pageElement(document, "confirm-message").textContent = message;
  actionButton.textContent = action;
  dialog.showModal();
  pageElement(document, "confirm-content").scrollTop = 0;
  return new Promise(resolve => { pending = resolve; });
}
