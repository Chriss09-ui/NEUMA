import type { GroupContextView, GroupContextItem } from "../src/contracts/collaboration.mjs";
import type { GroupContextChange, GroupView, CollaborationApi } from "./ui-api-types.js";
import { button, node, notice } from "./group-view.js";
import { errorInfo } from "./ui-types.js";

export type Preview = (action: GroupContextChange["action"], ids?: string[]) => void;

export function selectList(label: string, choices: [string, string][], initial: string) {
  const select = node("select");
  select.setAttribute("aria-label", label);
  for (const [key, name] of choices) {
    const option = node("option", "", name);
    option.value = key;
    select.append(option);
  }
  select.value = initial;
  return select;
}
export function disclosure(title: string, ...children: HTMLElement[]) {
  const panel = node("details", "context-disclosure");
  panel.append(node("summary", "", title), ...children);
  return panel;
}
function field(label: string, type: string) {
  const input = node("input");
  input.type = type;
  input.placeholder = label;
  input.setAttribute("aria-label", label);
  return input;
}

const titles: Record<string, string> = {
  conversation: "对话", discussion: "讨论", delivery: "交付", material: "材料原文", tool: "工具回执", summary: "总结",
  reply: "答复", clarification: "待确认", user: "用户", main: "主 Agent", agent: "成员", system: "系统",
  intent: "交互判断", routing: "选答", integration: "整合", work: "执行", answer: "回应", claim: "认领", review: "审阅",
  message: "消息", task: "任务", question: "提问", followup: "追问", update: "进展", public_reply: "接话",
  default: "原文", locked: "已锁定", restored: "已恢复", compact: "已压缩", negotiation: "协商"
};
export const contextTitle = (key: string) => titles[key] ?? key;
const distinct = (rows: GroupContextItem[], field: "kind" | "phase") =>
  [...new Set(rows.map(item => item[field]))].map((key): [string, string] => [key, contextTitle(key)]);

function matchesSequence(ranges: string, seq?: number) {
  if (!ranges.trim()) return true;
  const groups = ranges.trim().split(/[,，\s]+/);
  return seq !== undefined && groups.some(part => {
    const match = /^#?(\d+)(?:[-–—~至]#?(\d+))?$/.exec(part);
    return match && seq >= Number(match[1]) && seq <= Number(match[2] ?? match[1]);
  });
}

export function contextItems(view: GroupContextView, group: GroupView, preview: Preview, readOnly: boolean) {
  const chosen = new Set<string>(), pane = node("section", "context-section");
  const phase = selectList("按阶段", [["", "所有阶段"], ...distinct(view.items, "phase")], "");
  const kind = selectList("按类型", [["", "所有类型"], ...distinct(view.items, "kind")], "");
  const seq = field("序号如 8-20,32-40", "text"), from = field("起始时间", "datetime-local"), to = field("截至时间", "datetime-local");
  const filters = node("div", "context-filters");
  filters.append(phase, kind, seq, from, to);
  const list = node("div", "context-list"), bar = node("div", "context-actions context-apply");
  const count = node("span", "muted-note"), all = button("选中筛选结果", () => {
    for (const item of filtered()) if (item.version) chosen.add(item.id);
    render();
  }, "text-link link-button");
  const clear = button("清空", () => { chosen.clear(); render(); }, "text-link link-button");
  function filtered() {
    return view.items.filter(row => (!phase.value || row.phase === phase.value) && (!kind.value || row.kind === kind.value)
      && matchesSequence(seq.value, row.seq) && (!from.value || Date.parse(row.createdAt) >= Date.parse(from.value))
      && (!to.value || Date.parse(row.createdAt) < Date.parse(to.value) + 60000));
  }
  const actions = (["compact", "lock", "unlock", "restore"] as const).map((key, i) =>
    button(["整理选中内容", "锁定", "解锁", "恢复原文"][i]!, () => preview(key, [...chosen]), i === 0 ? "primary" : "secondary"));
  const updateCount = () => {
    count.textContent = `选中 ${chosen.size} 项 · 筛选后 ${filtered().length} 项`;
    clear.disabled = !chosen.size;
    for (const action of actions) action.disabled = !chosen.size;
  };
  bar.append(count);
  if (!readOnly) {
    bar.append(all, clear, ...actions);
    if (view.undo) bar.append(button("撤销上次整理", () => preview("undo")));
  }
  function render() {
    list.replaceChildren();
    for (const row of filtered()) {
      const line = node("div", "context-row");
      const check = field("选择 " + (row.seq ? "#" + row.seq : row.name), "checkbox");
      check.disabled = readOnly || !row.version;
      check.checked = chosen.has(row.id);
      check.addEventListener("change", () => { if (check.checked) chosen.add(row.id); else chosen.delete(row.id); updateCount(); });
      const summary = node("label", "context-choice");
      const meta = node("span", "context-meta");
      const title = (row.seq ? "#" + row.seq + "　" : "") + row.name;
      meta.append(node("strong", "", title), node("span", "", [
        contextTitle(row.phase), new Date(row.createdAt).toLocaleString(), "约 " + row.estimated.toLocaleString() + " token",
        ...(row.mode !== "default" ? [contextTitle(row.mode)] : []), ...(row.protected ? [row.protected] : []),
        ...(row.temporary ? ["仅本次可恢复"] : [])].join(" · ")));
      summary.append(check, meta);
      line.append(summary);
      const original = row.seq ? group.messages.find(m => m.id === row.id)?.content : undefined;
      if (original) line.append(disclosure("查看原话", node("pre", "", original)));
      else if (row.preview) line.append(node("p", "muted-note small", row.preview));
      list.append(line);
    }
    if (!list.children.length) list.append(node("p", "muted-note", "没有符合条件的记录。"));
    updateCount();
  }
  for (const element of [seq, phase, kind, from, to]) element.addEventListener(element === seq ? "input" : "change", render);
  pane.append(node("h3", "", "选择工作记录"), filters, bar, list);
  render();
  return pane;
}

// Textarea selection normalizes CRLF. The material store uses the original UTF-16 offsets.
function originalOffset(text: string, target: number) {
  let offset = 0;
  for (let i = 0; i < target && offset < text.length; i++) {
    if (text[offset] === "\r" && text[offset + 1] === "\n") offset++;
    offset++;
  }
  return offset;
}

export function materialPicker(api: CollaborationApi, groupId: string, view: GroupContextView, preview: Preview) {
  const select = selectList("任务材料", view.materials.map(row => [row.id, row.name]), view.materials[0]!.id);
  const input = node("textarea", "context-text"), info = node("p", "muted-note small"), line = node("div", "context-actions");
  input.readOnly = true; input.rows = 7; input.setAttribute("aria-label", "选中要锁定的原文");
  let page = "", offset = 0, next: number | null = null, request = 0;
  const first = button("读取首页", () => void read(0), "secondary");
  const more = button("下一页", () => { if (next !== null) void read(next); });
  const pin = button("锁定选段", () => {
    if (input.selectionStart === input.selectionEnd) { notice(info, "请先在原文里选中一段。", true); return; }
    const start = offset + originalOffset(page, input.selectionStart);
    const end = offset + originalOffset(page, input.selectionEnd);
    preview("lock", [`range:${select.value}:${start}:${end}`]);
  }, "secondary");
  pin.disabled = more.disabled = true;
  async function read(start: number) {
    const stamp = ++request;
    input.value = ""; pin.disabled = more.disabled = true;
    notice(info, "正在读取原件…");
    try {
      const result = await api.materialPreview(groupId, select.value, start);
      if (stamp !== request) return;
      page = result.text ?? ""; offset = start; next = result.nextOffset ?? null;
      input.value = page;
      more.disabled = next === null; pin.disabled = !page;
      notice(info, page ? `原文 [${offset}, ${offset + page.length}) · 在文本中选中需要保留的部分。`
        + (result.truncated ? " 这是部分预览。" : "") + (result.warnings?.join(" ") ?? "") : "此材料没有可选文本。");
    } catch (error) { if (stamp === request) notice(info, errorInfo(error).message, true); }
  }
  select.addEventListener("change", () => void read(0));
  line.append(select, first, more, pin);
  return disclosure("锁定任务材料中的一段原文", line, input, info);
}
