import { pageElement } from "./page-elements.js";

export function createLibrarySelection(document: Document, page: "agents" | "groups", render: () => void,
  updateActions: (selected: ReadonlySet<string>, disabled: boolean) => void) {
  const toggle = pageElement(document, `${page}-batch-toggle`), bar = pageElement(document, `${page}-batch-bar`);
  const all = pageElement(document, `${page}-batch-all`), count = pageElement(document, `${page}-batch-count`);
  const feedback = pageElement(document, `${page}-batch-feedback`);
  const selected = new Set<string>(), checkboxes = new Map<string, HTMLInputElement>();
  let visible: readonly string[] = [];
  let active = false, pending = false, blocked = false;

  function update() {
    const disabled = pending || blocked;
    toggle.disabled = pending || (!active && (blocked || !visible.length));
    all.disabled = disabled || !visible.length;
    all.checked = selected.size > 0 && selected.size === visible.length;
    all.indeterminate = selected.size > 0 && !all.checked;
    const summary = `已选 ${selected.size} 项`;
    if (count.textContent !== summary) count.textContent = summary;
    for (const [id, input] of checkboxes) {
      input.checked = selected.has(id);
      input.disabled = disabled;
    }
    updateActions(selected, disabled || !active);
  }

  function report(message: string, error = false) {
    feedback.textContent = message;
    feedback.hidden = !message;
    feedback.classList.toggle("error", error);
  }

  function setActive(value: boolean) {
    active = value;
    selected.clear();
    bar.hidden = !value;
    toggle.setAttribute("aria-expanded", String(value));
    toggle.textContent = value ? "退出批量" : "批量管理";
    if (!pending) report("");
    render();
  }

  toggle.addEventListener("click", () => { if (!toggle.disabled) setActive(!active); });
  all.addEventListener("change", () => {
    if (all.disabled) return;
    selected.clear();
    if (all.checked) for (const id of visible) selected.add(id);
    update();
  });
  document.addEventListener("neuma:route", (event) => {
    if (active && event.detail.page !== page) setActive(false);
  });

  return {
    get active() { return active; },
    get pending() { return pending; },
    selected: selected as ReadonlySet<string>,
    sync(ids: readonly string[], unavailable = false) {
      visible = ids;
      blocked = unavailable;
      checkboxes.clear();
      const inView = new Set(ids);
      for (const id of selected) if (!inView.has(id)) selected.delete(id);
      update();
    },
    checkbox(id: string, name: string) {
      const label = document.createElement("label"), input = document.createElement("input");
      label.className = "library-card-select";
      input.type = "checkbox";
      input.value = id;
      input.checked = selected.has(id);
      input.disabled = pending || blocked;
      input.setAttribute("aria-label", `选择 ${name}`);
      input.addEventListener("change", () => {
        if (input.disabled || checkboxes.get(id) !== input) return;
        if (input.checked) selected.add(id);
        else selected.delete(id);
        update();
      });
      checkboxes.set(id, input);
      label.append(input);
      return label;
    },
    setPending(value: boolean) { pending = value; update(); },
    report,
  };
}
