import type { Frequency, Schedule, ScheduleRun, ScheduleSummary, ScheduleView } from "../src/contracts/schedules.mjs";
import { confirmAction } from "./confirm-dialog.js";
import { pageElement, type PageElements } from "./page-elements.js";

const el = <K extends keyof PageElements>(id: K) => pageElement(document, id);
const page = el("page-schedules"), dialog = el("schedule-dialog"), list = el("schedule-list");
const remote = new URLSearchParams(location.search).get("vm") === "1";
const workspace = remote ? "虚拟机" : "本机";
const labels: Record<ScheduleRun["status"], string> = {
  running: "执行中", complete: "已完成", failed: "失败", missed: "已错过", cancelled: "已停止", interrupted: "已中断"
};
const frequency: Record<Frequency, string> = { once: "仅一次", daily: "每天", weekly: "每周", weekdays: "周一至周五" };
let view: ScheduleView | undefined, editing: Schedule | undefined;
let inbox = false, writing = false, generation = 0, timer = 0, lastRender = "";
let dismissed: string | null = null;
const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
el("schedule-scope").textContent = remote ? "虚拟机工作空间 · 只要远端后台在线，本机关机后计划仍会执行。"
  : "本机工作空间 · 计划需要本机后台在线。关机后仍要执行的计划，请在虚拟机工作台创建。";
el("schedule-policy").textContent = "将在" + workspace + "按计划自动执行，使用助手现有权限和记忆，每次开启新对话，可能产生模型费用。结果仅在此工作空间内提醒。";

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") {
  const item = document.createElement(tag);
  item.textContent = text;
  item.className = className;
  return item;
}
function button(label: string, click: () => void) {
  const control = node("button", label, "secondary");
  control.type = "button";
  control.addEventListener("click", click);
  return control;
}
function dateLabel(at: number, timeZone = browserZone) {
  return new Date(at).toLocaleString("zh-CN", { timeZone, dateStyle: "medium", timeStyle: "short", hourCycle: "h23" });
}
function error(text = "") {
  const element = dialog.open ? el("schedule-form-error") : el("schedule-error");
  element.hidden = !text;
  element.textContent = text;
}
function notify({ unread, latest }: ScheduleSummary) {
  const badge = el("schedule-badge"), alert = el("schedule-alert");
  badge.hidden = !unread;
  badge.textContent = String(unread);
  el("schedule-nav").title = unread ? "定时任务 · " + unread + " 条未读通知" : "定时任务";
  el("schedule-inbox").textContent = unread ? "通知与记录 · " + unread : "通知与记录";
  alert.hidden = !page.hidden || !latest || latest === dismissed;
  if (!alert.hidden) {
    el("schedule-open").textContent = workspace + "有 " + unread + " 条未读任务通知，点击查看";
    el("schedule-dismiss").onclick = () => { dismissed = latest; alert.hidden = true; };
  }
}

function edit(job?: Schedule) {
  if (!view || writing) return;
  editing = job;
  el("schedule-heading").textContent = job ? "编辑计划" : "新建计划";
  el("schedule-name").value = job?.title ?? "";
  el("schedule-message").value = job?.message ?? "";
  el("schedule-frequency").value = job?.frequency ?? "once";
  const next = new Date(Date.now() + 10 * 60000);
  const local = new Date(next.getTime() - next.getTimezoneOffset() * 60000).toISOString();
  el("schedule-date").value = job?.date ?? local.slice(0, 10);
  el("schedule-time").value = job?.time ?? local.slice(11, 16);
  const zone = job?.zone ?? browserZone;
  const zones = new Set([zone, browserZone, "Asia/Shanghai", "UTC", ...Intl.supportedValuesOf("timeZone")]);
  el("schedule-zone").replaceChildren(...[...zones].map(value => new Option(value, value)));
  const agent = el("schedule-agent");
  agent.replaceChildren(new Option("选择已交付的助手", ""));
  for (const target of view.agents) {
    const option = new Option(target.agentName + " · 版本 " + target.delivery.split(":")[0], target.agentId);
    option.dataset.delivery = target.delivery;
    agent.add(option);
    if (job?.agentId === target.agentId && job.delivery === target.delivery) agent.value = target.agentId;
  }
  dialog.showModal();
  error(job && !agent.value ? "原助手或版本不可用，请重新选择并核对指令。" : "");
}

async function remove(job: Schedule) {
  if (await confirmAction({ tone: "danger", title: "删除定时计划？", subject: job.title,
    message: "之后将不再执行这个计划。历史通知和已产生的结果会保留。", action: "删除" }))
    await change({ action: "delete", id: job.id });
}

function planRow(job: Schedule, state: ScheduleView) {
  const item = node("article", "", "schedule-row");
  const text = node("div"), actions = node("div", "", "schedule-actions");
  const running = state.runs.find(r => r.scheduleId === job.id && r.status === "running");
  const valid = state.agents.some(a => a.agentId === job.agentId && a.delivery === job.delivery);
  const expired = !job.nextAt && job.frequency === "once" && state.runs.some(r => r.scheduleId === job.id);
  const status = running ? "执行中" : !valid ? "待核对" : job.nextAt ? "已启用" : expired ? "已结束" : "已暂停";
  const title = node("h3", job.title);
  title.append(node("span", status, "status " + (!valid ? "warn" : job.nextAt || running ? "running" : "")));
  const weekly = job.frequency === "weekly" ? "日一二三四五六"[new Date(job.date).getUTCDay()] : "";
  const recurrence = job.frequency === "once" ? job.date : frequency[job.frequency] + weekly;
  text.append(title, node("p", job.agentName + " · " + recurrence + " " + job.time + " · " + job.zone, "muted-note"));
  if (job.nextAt) text.append(node("p", "下次执行  " + dateLabel(job.nextAt, job.zone), "muted-note"));
  const details = node("details");
  details.dataset.key = job.id;
  details.append(node("summary", "查看指令"), node("p", job.message, "schedule-result"));
  text.append(details);
  if (running) actions.append(button("停止本次", () => void change({ action: "cancel", id: running.id })));
  else {
    if (job.nextAt || valid && !expired) actions.append(button(job.nextAt ? "暂停" : "恢复",
      () => void change({ action: job.nextAt ? "pause" : "resume", id: job.id })));
    actions.append(button("编辑", () => edit(job)), button("删除", () => void remove(job)));
  }
  item.append(text, actions);
  return item;
}

function runRow(run: ScheduleRun) {
  const details = node("details", "", "schedule-run");
  details.dataset.key = run.id;
  const heading = node("summary"), info = node("div");
  const status = run.status === "failed" ? "failed" : ["interrupted", "missed"].includes(run.status) ? "warn" : "ok";
  const unread = run.ended !== null && !run.read;
  info.append(node("h3", run.title), node("p", run.agentName + " · " + dateLabel(run.ended ?? run.due), "muted-note"));
  heading.append(info, node("span", labels[run.status], "status " + status));
  details.append(heading, node("p", run.result || "任务执行中，完成后会在这里显示结果。", "schedule-result"));
  if (unread) {
    details.classList.add("unread");
    details.addEventListener("toggle", () => {
      if (details.open && details.isConnected) void change({ action: "read", ids: [run.id] });
    });
  }
  return details;
}

function render(state: ScheduleView) {
  view = state;
  notify(state);
  el("schedule-new").disabled = !state.agents.length;
  el("schedule-read").hidden = !inbox || !state.unread;
  el("schedule-plans").setAttribute("aria-pressed", String(!inbox));
  el("schedule-inbox").setAttribute("aria-pressed", String(inbox));
  const stamp = JSON.stringify([inbox, state]);
  if (lastRender === stamp) return;
  lastRender = stamp;
  const open = new Set([...list.querySelectorAll("details[open]")].map(d => d.getAttribute("data-key")));
  const rows = inbox ? state.runs.map(runRow) : state.schedules.map(job => planRow(job, state));
  list.replaceChildren(...rows);
  for (const details of list.querySelectorAll("details")) if (open.has(details.dataset.key!)) details.open = true;
  if (!rows.length) {
    const empty = node("div", "", "schedule-empty");
    empty.append(node("h3", inbox ? "暂无任务通知" : state.agents.length ? "还没有定时计划" : "先准备一位助手"),
      node("p", inbox ? "任务结束后，结果和异常提醒都会出现在这里。" : state.agents.length
        ? "选择一个助手，写下指令，再安排执行时间。" : "创建助手或从本机部署已交付的助手，即可安排定时任务。", "muted-note"));
    if (!inbox && !state.agents.length) {
      const link = node("a", "前往 NEUMA 创建助手 →"); link.href = "#chat"; empty.append(link);
    }
    list.append(empty);
  }
  el("schedule-foot").textContent = inbox ? "保留最近 60 次运行。时间按当前设备的时区显示，展开通知可查看结果。"
    : "错过 15 分钟以内的任务会补跑一次。超过 15 分钟会跳过并通知你。";
}

function later() {
  clearTimeout(timer);
  if (!document.hidden) timer = window.setTimeout(() => void refresh(), page.hidden ? 15000 : 5000);
}
async function refresh() {
  if (writing || document.hidden) return;
  const current = ++generation, summary = page.hidden;
  try {
    const response = await fetch("/api/schedules" + (summary ? "?summary=1" : ""));
    const data = await response.json();
    if (current !== generation) return;
    if (!response.ok) throw new Error(data.error || "读取定时任务失败。");
    if (summary) notify(data);
    else { render(data); if (!dialog.open && el("schedule-error").dataset.source === "load") error(); }
  } catch (reason) {
    if (!page.hidden && !dialog.open && current === generation) {
      el("schedule-error").dataset.source = "load";
      error(reason instanceof Error ? reason.message : "定时任务暂时不可用。");
    }
  } finally { if (current === generation) later(); }
}

async function change(body: Record<string, unknown>) {
  if (writing) return;
  ++generation;
  writing = true;
  el("schedule-save").disabled = true;
  el("schedule-error").dataset.source = "change";
  error();
  try {
    const response = await fetch("/api/schedules", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "操作失败，请刷新后重试。");
    if (body.action === "create" || body.action === "edit") { dialog.close(); inbox = false; }
    render(data);
  } catch (reason) {
    error(reason instanceof Error && !(reason instanceof TypeError) ? reason.message : "没有收到回执，请刷新核对后再操作。");
  } finally { writing = false; el("schedule-save").disabled = false; later(); }
}

el("schedule-form").addEventListener("submit", event => {
  event.preventDefault();
  const agent = el("schedule-agent");
  void change({ action: editing ? "edit" : "create", id: editing?.id,
    title: el("schedule-name").value, message: el("schedule-message").value,
    agentId: agent.value, delivery: agent.selectedOptions[0]?.dataset.delivery,
    frequency: el("schedule-frequency").value, date: el("schedule-date").value,
    time: el("schedule-time").value, zone: el("schedule-zone").value });
});
el("schedule-new").onclick = () => edit();
el("schedule-close").onclick = () => dialog.close();
el("schedule-read").onclick = () => void change({ action: "read", ids: view?.runs.filter(r => !r.read && r.ended !== null).map(r => r.id) });
el("schedule-plans").onclick = () => { inbox = false; if (view) render(view); };
el("schedule-inbox").onclick = () => { inbox = true; if (view) render(view); };
el("schedule-open").onclick = () => { inbox = true; };
document.addEventListener("neuma:route", () => {
  if (dialog.open) dialog.close();
  if (!page.hidden) el("schedule-alert").hidden = true;
  void refresh();
});
document.addEventListener("visibilitychange", () => { clearTimeout(timer); void refresh(); });
