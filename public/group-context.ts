import type { GroupBudget, GroupPolicy, GroupContextView, GroupCall } from "../src/contracts/collaboration.mjs";
import type { CollaborationApi, GroupView, GroupContextChange } from "./ui-api-types.js";
import { pageElement, type PageElements } from "./page-elements.js";
import { errorInfo } from "./ui-types.js";
import { button, node, notice } from "./group-view.js";
import { contextItems, contextTitle, disclosure, materialPicker, selectList, type Preview } from "./group-context-items.js";

const policies: Record<GroupPolicy, string> = {
  auto: "自动整理", extract: "自动整理 · 仅原句摘录", select: "按需读取 · 手动整理", legacy: "兼容模式 · 旧版读取"
};
const budgets: GroupBudget[] = [64000, 128000, 256000, 512000, "model"];
const targetName = (target: GroupBudget) => target === "model" ? "随模型可用上限" : target / 1000 + "K";
const fmt = (n: number | undefined) => n === undefined ? "未返回" : n.toLocaleString("zh-CN");
const totalInput = ({ usage }: GroupCall) => usage?.input === undefined ? undefined :
  usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
const callStatus: Record<GroupCall["status"], string> = {
  reserved: "已预留", completed: "完成", failed: "失败", denied: "拒绝", cancelled: "已取消", unknown: "用量待核实"
};

function stats(view: GroupContextView) {
  const panel = node("section", "context-section");
  const last = view.calls.findLast(row => row.purpose === "agent" && row.phase !== "routing") ?? view.calls.at(-1);
  const head = node("div", "context-metrics");
  const metric = (label: string, value: string) => {
    const box = node("div"); box.append(node("span", "", label), node("strong", "", value)); return box;
  };
  head.append(metric("群目标", targetName(view.target)), metric("最近有效预算", last ? fmt(last.input) : "待请求"),
    metric("最近输入估算", last ? fmt(last.estimated) : "待请求"), metric("系统与工具估算", last ? fmt(last.fixed) : "待请求"));
  panel.append(head);
  if (last) {
    const progress = node("progress", "context-meter");
    progress.max = last.input; progress.value = last.estimated;
    progress.setAttribute("aria-label", "请求占用预算");
    panel.append(progress, node("p", "muted-note small",
      `单位为 token · 模型窗口 ${fmt(last.window)} · 输出预留 ${fmt(last.output)} · 实际输入合计 ${fmt(totalInput(last))} · 输出 ${fmt(last.usage?.output)} · 其中缓存读 ${fmt(last.usage?.cacheRead)} / 写 ${fmt(last.usage?.cacheWrite)}`));
    const attempts = [...view.calls].reverse().map(row => node("p", "", [
      new Date(row.createdAt).toLocaleString(), contextTitle(row.phase), row.purpose === "compaction" ? "摘要" : "工作",
      callStatus[row.status], `预估 ${fmt(row.before)} → ${fmt(row.estimated)}`, "实际输入合计 " + fmt(totalInput(row)),
      "输出 " + fmt(row.usage?.output), "整理级别 " + row.level, "移出回执组 " + row.omitted,
      "补读 " + row.reads, "重试序号 " + row.retry, "图片 " + row.images].join(" · ")));
    const known = view.calls.filter(row => totalInput(row) !== undefined && row.usage?.output !== undefined);
    const used = known.reduce((sum, row) => sum + totalInput(row)! + row.usage!.output!, 0);
    const summary = known.length ? ` · 已回传 ${known.length} 次共 ${fmt(used)} token（含缓存和输出）` : "";
    panel.append(disclosure(`本任务共 ${view.calls.length} 次请求记录${summary}`, ...attempts));
  } else panel.append(node("p", "muted-note small", "还没有请求记录。实际可用空间会按成员的模型和本轮工具重新计算。"));
  const protectedRows = view.items.filter(i => i.protected || i.mode === "locked" || i.mode === "restored");
  const protectedCost = protectedRows.reduce((total, row) => total + row.estimated, 0);
  panel.append(node("p", "muted-note small", `可选记录中有 ${protectedRows.length} 项受保护，原文合计约 ${fmt(protectedCost)} token。只统计下方来源，不代表全部进入了最近请求。`));
  return panel;
}

export function createGroupContext(api: CollaborationApi, current: () => GroupView | null, refresh: (id: string) => Promise<void>) {
  const get = <K extends keyof PageElements>(id: K) => pageElement(document, id);
  const dialog = get("group-context-dialog"), body = get("group-context-body"), status = get("group-context-status");
  const title = get("group-context-title"), settings = get("group-context-settings"), summary = get("group-context-current");
  let sequence = 0, groupId = "", taskId = "", agentId = "";
  function close() {
    sequence++; groupId = taskId = agentId = "";
    body.replaceChildren(); notice(status, "");
    if (dialog.open) dialog.close();
  }
  function show(name: string, group: string) {
    sequence++; groupId = group;
    title.textContent = name; body.replaceChildren(); notice(status, "");
    if (!dialog.open) dialog.showModal();
  }
  const active = (n: number) => n === sequence && current()?.group.id === groupId && dialog.open;
  function render(data: GroupView) {
    if (dialog.open && (data.group.id !== groupId || taskId && (!data.tasks.some(t => t.id === taskId)
      || !data.group.memberIds.includes(agentId)))) close();
    summary.textContent = `每位成员 ${targetName(data.group.contextBudget ?? 256000)} · ${policies[data.group.contextPolicy ?? "auto"]}。在「任务」中查看各成员的工作记录。`;
    settings.disabled = data.group.archived;
  }

  function configure() {
    const group = current()?.group;
    if (!group || group.archived) return;
    taskId = agentId = "";
    show("工作上下文设置", group.id);
    const stamp = sequence;
    const budget = selectList("输入目标", budgets.map(value => [String(value), targetName(value) + (value === 256000 ? "（默认）" : "")]), String(group.contextBudget ?? 256000));
    const policy = selectList("整理方式", Object.entries(policies), group.contextPolicy ?? "auto");
    const section = node("div", "context-section");
    const save = button("保存设置", async () => {
      const selected = budgets.find(value => String(value) === budget.value);
      if (!selected || !Object.hasOwn(policies, policy.value) || !active(stamp)) return;
      save.disabled = true;
      try {
        await api.updateGroup(group.id, { contextBudget: selected, contextPolicy: policy.value,
          expectedVersion: group.version, mutationId: crypto.randomUUID() });
        if (active(stamp)) { close(); await refresh(group.id); }
      } catch (error) {
        if (active(stamp)) { notice(status, errorInfo(error).message, true); save.disabled = false; }
      }
    }, "primary");
    section.append(node("h3", "", "每位成员的输入目标"), budget,
      node("p", "muted-note", "1K 为 1,000 token。系统、工具和图片都计入输入。实际可用空间还取决于模型窗口和输出预留。"),
      node("h3", "", "整理方式"), policy,
      node("p", "muted-note", "自动整理优先去重和提取原句，必要时另发摘要请求。仅原句摘录不调用模型做摘要。手动整理保留分段补读。兼容模式使用旧版首包与读取工具，暂不应用个人整理。"),
      node("p", "muted-note", "设置从下一次准备请求时生效。已发送的请求与已用轮次不变。"), save);
    body.append(section);
  }

  async function open(id: string, member = "", success = "") {
    const group = current(), task = group?.tasks.find(t => t.id === id);
    if (!group || !task) return;
    const available = task.participants.filter(m => group.group.memberIds.includes(m.id));
    taskId = id; agentId = member || available[0]?.id || "";
    show("工作上下文", group.group.id);
    if (!available.some(item => item.id === agentId)) { notice(status, "任务成员已不在本群。"); return; }
    const stamp = sequence, selected = agentId;
    const selector = selectList("选择成员", available.map(m => [m.id, m.name || m.id]), selected);
    selector.addEventListener("change", () => void open(id, selector.value));
    const header = node("div", "context-actions");
    header.append(selector, button("刷新", () => void open(id, selected)), node("span", "muted-note", policies[group.group.contextPolicy ?? "auto"]));
    body.append(header);
    notice(status, "正在读取工作记录…");
    try {
      const view = await api.memberContext(groupId, id, selected);
      if (!active(stamp) || view.taskId !== id || view.agentId !== selected) return;
      notice(status, success);
      const readOnly = group.group.archived || view.policy === "legacy";
      const area = node("div", "context-section"), confirmation = node("section", "context-confirm");
      let request = 0;
      const preview: Preview = async (action, ids) => {
        if (readOnly || !active(stamp)) return;
        const n = ++request;
        const change: GroupContextChange = { revision: view.revision, action, ...(ids && { ids }) };
        notice(status, "正在核对所选原件…");
        try {
          const plan = await api.previewContext(groupId, id, selected, change);
          if (!active(stamp) || request !== n) return;
          notice(status, "");
          const cancel = button("取消预览", () => { request++; confirmation.hidden = true; area.hidden = false; notice(status, "没有修改工作记录。"); });
          const apply = button("确认应用", async () => {
            if (!active(stamp) || request !== n || apply.disabled) return;
            apply.disabled = cancel.disabled = true;
            try {
              await api.applyContext(groupId, id, selected, { ...change, confirmation: plan.confirmation });
              if (active(stamp)) await open(id, selected, "已更新该成员的工作上下文。未重新执行任何操作。");
            } catch (error) {
              if (active(stamp)) { notice(status, errorInfo(error).message + " 请刷新后重新预览。", true); cancel.disabled = false; }
            }
          }, "primary");
          apply.disabled = !plan.count && action !== "undo";
          const labels = { compact: "局部压缩", restore: "恢复原文", lock: "锁定", unlock: "解除锁定", undo: "撤销上次整理" };
          const effect = action === "undo" ? "按原件重建" : plan.savings === 0 ? "预计用量不变" : `预计${plan.savings >= 0 ? "减少" : "增加"}约 ${fmt(Math.abs(plan.savings))} token`;
          const foot = node("div", "context-actions"); foot.append(cancel, apply);
          confirmation.replaceChildren(node("h3", "", labels[action] + "预览"),
            node("p", "", `处理 ${plan.count} 项 · 跳过 ${plan.skipped.length} 项 · ${effect}`),
            node("p", "muted-note", "只影响这位成员后续使用的内容。原始消息、文件和工作状态保持不变。"),
            ...plan.samples.map(text => node("blockquote", "group-decision-quote", text)),
            ...plan.skipped.map(text => node("p", "muted-note", text)));
          if (plan.temporary) confirmation.append(node("p", "group-task-wait", `${plan.temporary} 个临时回执仅本次会话可恢复。`));
          confirmation.append(foot);
          area.hidden = true; confirmation.hidden = false; dialog.scrollTop = 0; cancel.focus();
        } catch (error) { if (active(stamp) && n === request) notice(status, errorInfo(error).message + " 请刷新后重新预览。", true); }
      };
      confirmation.hidden = true;
      area.append(stats(view), disclosure("本任务的共享资料目录", node("pre", "", view.directory)));
      if (readOnly) area.append(node("p", "muted-note", group.group.archived ? "群组已归档，仅供查阅。" : "兼容模式下仅供查阅。"));
      if (!readOnly && view.materials.length) area.append(materialPicker(api, groupId, view, preview));
      area.append(contextItems(view, group, preview, readOnly));
      body.append(area, confirmation);
    } catch (error) { if (active(stamp)) notice(status, errorInfo(error).message, true); }
  }
  settings.addEventListener("click", configure);
  get("group-context-close").addEventListener("click", close);
  dialog.addEventListener("cancel", close);
  return { open, render, close };
}
