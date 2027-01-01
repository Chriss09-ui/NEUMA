import type { CloudScheduleSummary, CloudScheduleView, CombinedScheduleSummary, CombinedScheduleView, Frequency, Schedule, ScheduleRun, ScheduleTarget } from "../src/contracts/schedules.mjs";
import type { VmAgent, VmView } from "../src/contracts/vm-hosting.mjs";
import { confirmAction } from "./confirm-dialog.js";
import { pageElement, type PageElements } from "./page-elements.js";

type Location = "local" | "cloud";
type Filter = "all" | Location;
interface EditingJob { job: Schedule; location: Location }
interface PendingCreate { agentId?: string | undefined; location?: Location | undefined }

const el = <K extends keyof PageElements>(id: K) => pageElement(document, id);
const page = el("page-schedules"), dialog = el("schedule-dialog"), list = el("schedule-list");
const remote = new URLSearchParams(location.search).get("vm") === "1";
const labels: Record<ScheduleRun["status"], string> = {
  running: "执行中", complete: "已完成", failed: "失败", missed: "已错过", cancelled: "已停止", interrupted: "已中断"
};
const frequency: Record<Frequency, string> = { once: "仅一次", daily: "每天", weekly: "每周", weekdays: "周一至周五" };
let view: CombinedScheduleView | undefined;
let vmView: VmView | null = null;
let editing: EditingJob | undefined;
let dialogLocation: Location = "local";
let filter: Filter = "all";
let pendingCreate: PendingCreate | null = null;
let inbox = false, writing = false, deploying = false, reconnecting = false, generation = 0, timer = 0, lastRender = "";
let dismissed: string | null = null;
const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") {
  const item = document.createElement(tag);
  item.textContent = text;
  item.className = className;
  return item;
}
function button(label: string, click: () => void, disabled = false, title = "") {
  const control = node("button", label, "secondary");
  control.type = "button";
  control.disabled = disabled;
  if (title) control.title = title;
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
function remoteBaseUrl(port: number) {
  return "http://127.0.0.1:" + port + "/?vm=1" + (location.port ? "&from=" + encodeURIComponent(location.port) : "");
}
function hasBoundCloud(state?: { cloud?: CloudScheduleSummary | null }): state is { cloud: CloudScheduleSummary } {
  return !remote && Boolean(state?.cloud?.bound);
}
function cloudWritable(cloud?: CloudScheduleSummary | null): boolean {
  return Boolean(!remote && cloud?.bound && cloud.connected && cloud.supported && !cloud.error);
}
function canAutoReconnect(snapshot: VmView | null): boolean {
  const binding = snapshot?.binding;
  if (!binding) return false;
  return !binding.auth || binding.auth === "system" || binding.remembered === true;
}

function notify(summary: CombinedScheduleSummary) {
  const cloud = !remote ? summary.cloud ?? null : null;
  const localUnread = summary.unread;
  const cloudUnread = cloud?.unread ?? 0;
  const totalUnread = localUnread + cloudUnread;
  const latestKey = [summary.latest ?? "", cloud?.latest ?? ""].filter(Boolean).join("|") || null;
  const badge = el("schedule-badge"), alert = el("schedule-alert");
  badge.hidden = !totalUnread;
  badge.textContent = String(totalUnread);
  el("schedule-nav").title = totalUnread ? "定时任务 · " + totalUnread + " 条未读通知" : "定时任务";
  el("schedule-inbox").textContent = totalUnread ? "通知与记录 · " + totalUnread : "通知与记录";
  alert.hidden = !page.hidden || !latestKey || latestKey === dismissed;
  if (!alert.hidden) {
    const scopeText = remote ? "虚拟机"
      : localUnread && cloudUnread ? "本机与云端共有"
        : cloudUnread ? "云端有"
          : "本机有";
    el("schedule-open").textContent = `${scopeText} ${totalUnread} 条未读任务通知，点击查看`;
    el("schedule-dismiss").onclick = () => { dismissed = latestKey; alert.hidden = true; };
  }
}

function updateScopeCopy(state?: CombinedScheduleView) {
  if (remote) {
    el("schedule-scope").textContent = "云端托管节点 · 只要服务器后台在线，本机关机后计划仍会执行。";
    return;
  }
  el("schedule-scope").textContent = hasBoundCloud(state)
    ? "统一管理本机与云端定时计划及任务通知；云端计划在本机关机后仍会照常执行。"
    : "本机计划需要电脑在线。在设置中绑定 Linux 虚拟机后，可在这里统一安排关机不中断的云端计划。";
}

function renderCloudBar(cloud: CloudScheduleView | null | undefined) {
  const bar = el("schedule-cloud-bar");
  if (remote || !cloud?.bound) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const status = el("schedule-cloud-status");
  const note = el("schedule-cloud-note");
  const connectBtn = el("schedule-cloud-connect");
  const openLink = el("schedule-cloud-open");
  connectBtn.hidden = true;
  connectBtn.disabled = reconnecting;
  openLink.hidden = true;
  openLink.removeAttribute("href");

  if (!cloud.connected) {
    const stamp = cloud.syncedAt ? `（上次同步 ${dateLabel(cloud.syncedAt)}）` : "";
    status.textContent = "云端未连接";
    status.className = "status off";
    note.textContent = `主机 ${cloud.host} 当前离线${stamp}。以下云端计划与通知为上次同步快照，重连后可同步最新结果或修改。`;
    connectBtn.hidden = false;
    connectBtn.textContent = reconnecting ? "正在重连…" : canAutoReconnect(vmView) ? "立即重连" : "前往重连";
  } else if (!cloud.supported) {
    status.textContent = "需升级远端";
    status.className = "status warn";
    note.textContent = `已连接 ${cloud.host}，但远端 NEUMA 版本较旧，暂不支持在本机直接管理云端计划。请升级远端或打开远端工作台操作。`;
    if (cloud.remotePort) {
      openLink.hidden = false;
      openLink.textContent = "打开远端工作台 ↗";
      openLink.href = remoteBaseUrl(cloud.remotePort) + "#schedules";
    }
  } else if (cloud.error) {
    status.textContent = "云端异常";
    status.className = "status failed";
    note.textContent = `已连接 ${cloud.host}，但云端定时任务不可用：${cloud.error}`;
  } else if (!cloud.configured) {
    status.textContent = "待配置模型";
    status.className = "status warn";
    note.textContent = `已连接 ${cloud.host}，但云端尚未配置模型，云端计划到点会执行失败。`;
    if (cloud.remotePort) {
      openLink.hidden = false;
      openLink.textContent = "去配置云端模型 ↗";
      openLink.href = remoteBaseUrl(cloud.remotePort) + "#settings";
    }
  } else {
    status.textContent = "云端已连接";
    status.className = "status ok";
    note.textContent = `主机 ${cloud.host} 在线 · 云端计划将在本机关机后继续执行，结果自动同步至此收件箱。`;
    if (cloud.remotePort) {
      openLink.hidden = false;
      openLink.textContent = "打开远端工作台 ↗";
      openLink.href = remoteBaseUrl(cloud.remotePort) + "#agents";
    }
  }
}

async function fetchVmStatus(): Promise<VmView | null> {
  if (remote) return null;
  try {
    const response = await fetch("/api/vm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "status" }),
    });
    if (!response.ok) return vmView;
    const data = await response.json() as VmView;
    vmView = data;
    document.dispatchEvent(new CustomEvent("neuma:vm-changed", { detail: { view: data, source: "schedules" } }));
    return data;
  } catch {
    return vmView;
  }
}

function undeployedLocalCandidates(cloud: CloudScheduleView | null | undefined): VmAgent[] {
  if (!vmView?.local || !cloud?.bound) return [];
  const deployedIds = new Set(cloud.agents.map(a => a.agentId));
  return vmView.local.filter(agent => !agent.blocked && !deployedIds.has(agent.id));
}

function updateDialogPolicyAndDeploy() {
  const cloud = !remote ? view?.cloud ?? null : null;
  const agentSelect = el("schedule-agent");
  const selected = agentSelect.selectedOptions[0];
  const needsDeploy = dialogLocation === "cloud" && selected?.dataset.deployed === "0";
  const deployPrompt = el("schedule-deploy-prompt");
  const deployNote = el("schedule-deploy-note");
  const deployBtn = el("schedule-deploy-now");

  if (needsDeploy && selected) {
    deployPrompt.hidden = false;
    deployNote.textContent = `「${selected.dataset.name || selected.textContent}」当前仅在本机（版本 ${selected.dataset.revision}），部署到云端后即可创建云端计划。`;
    deployBtn.disabled = deploying || writing || !cloudWritable(cloud);
    deployBtn.textContent = deploying ? "正在部署…" : "先部署到云端";
  } else {
    deployPrompt.hidden = true;
  }

  const locationHint = el("schedule-location-hint");
  if (dialogLocation === "cloud") {
    if (!cloud?.bound) {
      locationHint.textContent = "尚未绑定虚拟机，请先在「设置 → 虚拟机托管」中绑定。";
    } else if (!cloud.connected) {
      locationHint.textContent = `云端 ${cloud.host} 当前未连接，请先重连后再创建云端计划。`;
    } else if (!cloud.supported) {
      locationHint.textContent = `远端 ${cloud.host} 版本较旧，请升级远端 NEUMA 后再从本机创建云端计划。`;
    } else if (!cloud.configured) {
      locationHint.textContent = `注意：云端 ${cloud.host} 尚未配置模型，保存后请前往云端设置模型，否则到点会执行失败。`;
    } else {
      locationHint.textContent = `将在云端 ${cloud.host} 独立执行，电脑关机也不中断。`;
    }
    el("schedule-policy").textContent = "将在云端虚拟机按计划自动执行，使用云端助手的独立记忆、连接和模型配置，每次开启新对话。结果会同步到本机通知收件箱。";
  } else {
    locationHint.textContent = "计划保存在本机，执行时需要电脑保持开机且 NEUMA 在后台运行。";
    el("schedule-policy").textContent = remote
      ? "将在云端按计划自动执行，使用助手现有权限和记忆，每次开启新对话，可能产生模型费用。结果仅在此工作空间内提醒。"
      : "将在本机按计划自动执行，使用助手现有权限和记忆，每次开启新对话，可能产生模型费用。结果会显示在通知与记录中。";
  }

  const canSaveCloud = dialogLocation !== "cloud" || (cloudWritable(cloud) && !needsDeploy);
  el("schedule-save").disabled = writing || deploying || !canSaveCloud;
}

function populateDialogAgents(preferredAgentId?: string, preferredDelivery?: string) {
  const select = el("schedule-agent");
  select.replaceChildren();
  const cloud = !remote ? view?.cloud ?? null : null;

  if (dialogLocation === "cloud") {
    select.add(new Option("选择云端执行助手", ""));
    const deployed: ScheduleTarget[] = cloud?.agents ?? [];
    const undeployed = cloudWritable(cloud) ? undeployedLocalCandidates(cloud) : [];

    if (deployed.length) {
      const group = document.createElement("optgroup");
      group.label = "已部署到云端";
      for (const target of deployed) {
        const option = new Option(target.agentName + " · 版本 " + target.delivery.split(":")[0], target.agentId);
        option.dataset.delivery = target.delivery;
        option.dataset.deployed = "1";
        option.dataset.name = target.agentName;
        group.append(option);
      }
      select.append(group);
    }
    if (!editing && undeployed.length) {
      const group = document.createElement("optgroup");
      group.label = "仅在本机（可一键部署后使用）";
      for (const agent of undeployed) {
        const option = new Option(agent.name + " · 版本 " + agent.revision + "（未部署）", "undeployed:" + agent.id);
        option.dataset.deployed = "0";
        option.dataset.agentId = agent.id;
        option.dataset.revision = String(agent.revision);
        option.dataset.name = agent.name;
        group.append(option);
      }
      select.append(group);
    }

    if (preferredAgentId) {
      const exact = deployed.find(t => t.agentId === preferredAgentId && (!preferredDelivery || t.delivery === preferredDelivery));
      if (exact) {
        select.value = exact.agentId;
      } else if (!editing && undeployed.some(a => a.id === preferredAgentId)) {
        select.value = "undeployed:" + preferredAgentId;
      }
    }
  } else {
    select.add(new Option("选择已交付的助手", ""));
    for (const target of view?.agents ?? []) {
      const option = new Option(target.agentName + " · 版本 " + target.delivery.split(":")[0], target.agentId);
      option.dataset.delivery = target.delivery;
      option.dataset.deployed = "1";
      option.dataset.name = target.agentName;
      select.add(option);
      if (preferredAgentId && target.agentId === preferredAgentId && (!preferredDelivery || target.delivery === preferredDelivery)) {
        select.value = target.agentId;
      }
    }
  }

  updateDialogPolicyAndDeploy();
}

function setDialogLocation(loc: Location, preferredAgentId?: string, preferredDelivery?: string) {
  dialogLocation = loc;
  el("schedule-location-cloud").setAttribute("aria-pressed", String(loc === "cloud"));
  el("schedule-location-local").setAttribute("aria-pressed", String(loc === "local"));
  populateDialogAgents(preferredAgentId, preferredDelivery);
}

async function edit(entry?: EditingJob, preset?: PendingCreate) {
  if (!view || writing) return;
  editing = entry;
  const cloud = !remote ? view.cloud ?? null : null;
  if (!remote && cloud?.bound && !vmView) {
    await fetchVmStatus();
  }

  const job = entry?.job;
  el("schedule-heading").textContent = job ? (entry!.location === "cloud" ? "编辑云端计划" : "编辑本机计划") : "新建计划";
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

  const showLocationPicker = !remote && Boolean(cloud?.bound);
  el("schedule-location-field").hidden = !showLocationPicker;
  el("schedule-location-cloud").disabled = Boolean(job);
  el("schedule-location-local").disabled = Boolean(job);

  const initialLocation: Location = job ? entry!.location
    : preset?.location ? (preset.location === "cloud" && showLocationPicker ? "cloud" : "local")
      : (showLocationPicker && cloudWritable(cloud) && (cloud!.agents.length > 0 || undeployedLocalCandidates(cloud).length > 0) ? "cloud" : "local");

  setDialogLocation(initialLocation, job?.agentId ?? preset?.agentId, job?.delivery);
  dialog.showModal();
  const select = el("schedule-agent");
  error(job && !select.value ? "原助手或版本不可用，请重新选择并核对指令。" : "");
}

async function deploySelectedAgent() {
  if (deploying || !view?.cloud?.bound) return;
  const select = el("schedule-agent");
  const option = select.selectedOptions[0];
  if (!option || option.dataset.deployed !== "0") return;
  const agentId = option.dataset.agentId;
  const revision = Number(option.dataset.revision);
  const agentName = option.dataset.name || agentId || "";
  if (!agentId || !Number.isInteger(revision)) return;

  const host = view.cloud.host;
  const ok = await confirmAction({
    tone: "warning",
    title: `部署到 ${host}？`,
    subject: `${agentName} · 版本 ${revision}`,
    action: "确认部署",
    message: "将发送需求、工作指令、设计和验收记录，以及应用代码。请确认这些内容适合存放在该虚拟机。不会复制助手记忆、私聊记录、工作文件和连接凭据。",
  });
  if (!ok) return;

  deploying = true;
  error();
  updateDialogPolicyAndDeploy();
  try {
    const response = await fetch("/api/vm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "deploy", bindingId: view.cloud.bindingId, id: agentId, revision }),
    });
    const nextVm = await response.json();
    if (!response.ok) throw new Error(nextVm.error || "部署到云端失败。");
    vmView = nextVm as VmView;
    document.dispatchEvent(new CustomEvent("neuma:vm-changed", { detail: { view: vmView, source: "schedules" } }));
    const schedResp = await fetch("/api/schedules");
    const schedData = await schedResp.json();
    if (!schedResp.ok) throw new Error(schedData.error || "已部署，但刷新云端助手列表失败。");
    view = schedData as CombinedScheduleView;
    render(view);
    populateDialogAgents(agentId);
  } catch (caught) {
    error(caught instanceof Error ? caught.message : "部署到云端失败，请重试。");
  } finally {
    deploying = false;
    updateDialogPolicyAndDeploy();
  }
}

async function reconnectCloud() {
  if (reconnecting || !view?.cloud?.bound) return;
  if (!vmView) await fetchVmStatus();
  if (!canAutoReconnect(vmView)) {
    document.dispatchEvent(new CustomEvent("neuma:open-vm-settings", { detail: { focus: true } }));
    return;
  }
  reconnecting = true;
  renderCloudBar(view.cloud);
  error();
  try {
    const response = await fetch("/api/vm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "reconnect", bindingId: view.cloud.bindingId }),
    });
    const nextVm = await response.json();
    if (!response.ok) throw new Error(nextVm.error || "连接云端虚拟机失败。");
    vmView = nextVm as VmView;
    document.dispatchEvent(new CustomEvent("neuma:vm-changed", { detail: { view: vmView, source: "schedules" } }));
    await refresh();
  } catch (caught) {
    error(caught instanceof Error ? caught.message : "连接云端虚拟机失败，请前往设置页检查。");
  } finally {
    reconnecting = false;
    if (view) renderCloudBar(view.cloud);
  }
}

async function remove(job: Schedule, location: Location) {
  if (await confirmAction({ tone: "danger", title: location === "cloud" ? "删除云端定时计划？" : "删除定时计划？", subject: job.title,
    message: "之后将不再执行这个计划。历史通知和已产生的结果会保留。", action: "删除" }))
    await change({ action: "delete", id: job.id }, location);
}

function locationTag(location: Location) {
  return node("span", location === "cloud" ? "云端" : "本机", "schedule-location-tag " + location);
}

function planRow(job: Schedule, location: Location, agents: ScheduleTarget[], runs: ScheduleRun[], showTag: boolean, editable: boolean) {
  const item = node("article", "", "schedule-row" + (!editable ? " offline" : ""));
  const text = node("div"), actions = node("div", "", "schedule-actions");
  const running = runs.find(r => r.scheduleId === job.id && r.status === "running");
  const valid = agents.some(a => a.agentId === job.agentId && a.delivery === job.delivery);
  const expired = !job.nextAt && job.frequency === "once" && runs.some(r => r.scheduleId === job.id);
  const status = running ? "执行中" : !valid ? "待核对" : job.nextAt ? "已启用" : expired ? "已结束" : "已暂停";
  const title = node("h3", job.title);
  if (showTag) title.append(locationTag(location));
  title.append(node("span", status, "status " + (!valid ? "warn" : job.nextAt || running ? "running" : "")));
  const weekly = job.frequency === "weekly" ? "日一二三四五六"[new Date(job.date).getUTCDay()] : "";
  const recurrence = job.frequency === "once" ? job.date : frequency[job.frequency] + weekly;
  text.append(title, node("p", job.agentName + " · " + recurrence + " " + job.time + " · " + job.zone, "muted-note"));
  if (job.nextAt) text.append(node("p", "下次执行  " + dateLabel(job.nextAt, job.zone), "muted-note"));
  const details = node("details");
  details.dataset.key = location + ":" + job.id;
  details.append(node("summary", "查看指令"), node("p", job.message, "schedule-result"));
  text.append(details);

  const disabledHint = editable ? "" : "云端未连接，重连后可修改";
  if (running) actions.append(button("停止本次", () => void change({ action: "cancel", id: running.id }, location), !editable, disabledHint));
  else {
    if (job.nextAt || valid && !expired) actions.append(button(job.nextAt ? "暂停" : "恢复",
      () => void change({ action: job.nextAt ? "pause" : "resume", id: job.id }, location), !editable, disabledHint));
    actions.append(
      button("编辑", () => void edit({ job, location }), !editable, disabledHint),
      button("删除", () => void remove(job, location), !editable, disabledHint),
    );
  }
  item.append(text, actions);
  return item;
}

function runRow(run: ScheduleRun, location: Location, showTag: boolean, canMarkRead: boolean) {
  const details = node("details", "", "schedule-run");
  details.dataset.key = location + ":" + run.id;
  const heading = node("summary"), info = node("div");
  const status = run.status === "failed" ? "failed" : ["interrupted", "missed"].includes(run.status) ? "warn" : "ok";
  const unread = run.ended !== null && !run.read;
  const h3 = node("h3", run.title);
  if (showTag) h3.append(locationTag(location));
  info.append(h3, node("p", run.agentName + " · " + dateLabel(run.ended ?? run.due), "muted-note"));
  heading.append(info, node("span", labels[run.status], "status " + status));
  details.append(heading, node("p", run.result || "任务执行中，完成后会在这里显示结果。", "schedule-result"));
  if (unread) {
    details.classList.add("unread");
    if (canMarkRead) {
      details.addEventListener("toggle", () => {
        if (details.open && details.isConnected) void change({ action: "read", ids: [run.id] }, location);
      });
    }
  }
  return details;
}

function render(state: CombinedScheduleView) {
  view = state;
  notify(state);
  updateScopeCopy(state);
  const cloud = !remote ? state.cloud ?? null : null;
  const bound = hasBoundCloud(state);
  renderCloudBar(cloud);

  if (!bound) filter = "all";
  el("schedule-filter").hidden = !bound;
  el("schedule-filter-all").setAttribute("aria-pressed", String(filter === "all"));
  el("schedule-filter-cloud").setAttribute("aria-pressed", String(filter === "cloud"));
  el("schedule-filter-local").setAttribute("aria-pressed", String(filter === "local"));

  const canCreateCloud = cloudWritable(cloud) && ((cloud?.agents.length ?? 0) > 0 || undeployedLocalCandidates(cloud).length > 0);
  el("schedule-new").disabled = !state.agents.length && !canCreateCloud;

  const unreadLocal = state.runs.some(r => !r.read && r.ended !== null);
  const unreadCloud = cloudWritable(cloud) && Boolean(cloud?.runs.some(r => !r.read && r.ended !== null));
  el("schedule-read").hidden = !inbox || (!unreadLocal && !unreadCloud);
  el("schedule-plans").setAttribute("aria-pressed", String(!inbox));
  el("schedule-inbox").setAttribute("aria-pressed", String(inbox));

  const stamp = JSON.stringify([inbox, filter, state]);
  if (lastRender === stamp) return;
  lastRender = stamp;

  const open = new Set([...list.querySelectorAll("details[open]")].map(d => d.getAttribute("data-key")));
  const showTag = bound;
  const canEditCloud = cloudWritable(cloud);
  let rows: HTMLElement[];

  if (inbox) {
    const merged: { run: ScheduleRun; location: Location }[] = [];
    if (filter !== "local" && bound && cloud) {
      for (const run of cloud.runs) merged.push({ run, location: "cloud" });
    }
    if (filter !== "cloud") {
      for (const run of state.runs) merged.push({ run, location: "local" });
    }
    merged.sort((a, b) => (b.run.ended ?? b.run.due) - (a.run.ended ?? a.run.due));
    rows = merged.map(({ run, location: loc }) => runRow(run, loc, showTag, loc === "local" || canEditCloud));
  } else {
    rows = [];
    if (filter !== "local" && bound && cloud) {
      for (const job of cloud.schedules) {
        rows.push(planRow(job, "cloud", cloud.agents, cloud.runs, showTag, canEditCloud));
      }
    }
    if (filter !== "cloud") {
      for (const job of state.schedules) {
        rows.push(planRow(job, "local", state.agents, state.runs, showTag, true));
      }
    }
  }

  list.replaceChildren(...rows);
  for (const details of list.querySelectorAll("details")) if (open.has(details.dataset.key!)) details.open = true;

  if (!rows.length) {
    const empty = node("div", "", "schedule-empty");
    const hasAnyTarget = state.agents.length > 0 || canCreateCloud;
    empty.append(
      node("h3", inbox ? "暂无任务通知" : hasAnyTarget ? "还没有定时计划" : "先准备一位助手"),
      node("p", inbox
        ? (filter === "cloud" ? "云端任务结束后，结果和异常提醒会自动同步到这里。" : "任务结束后，结果和异常提醒都会出现在这里。")
        : hasAnyTarget
          ? (filter === "cloud" ? "点击右上角「＋ 新建计划」，选择云端托管即可安排关机不中断的任务。" : "选择一个助手，写下指令，再安排执行时间。")
          : "创建助手或从本机部署已交付的助手，即可安排定时任务。", "muted-note"),
    );
    if (!inbox && !hasAnyTarget) {
      const link = node("a", "前往 NEUMA 创建助手 →");
      link.href = "#chat";
      empty.append(link);
    }
    list.append(empty);
  }
  el("schedule-foot").textContent = inbox
    ? "每个工作空间保留最近 60 次运行。时间按当前设备的时区显示，展开通知可查看结果。"
    : "错过 15 分钟以内的任务会补跑一次。超过 15 分钟会跳过并通知你。";
}

function later() {
  clearTimeout(timer);
  if (!document.hidden) timer = window.setTimeout(() => void refresh(), page.hidden ? 15000 : 5000);
}

async function refresh() {
  if (writing || deploying || document.hidden) return;
  const current = ++generation, summary = page.hidden;
  try {
    const response = await fetch("/api/schedules" + (summary ? "?summary=1" : ""));
    const data = await response.json();
    if (current !== generation) return;
    if (!response.ok) throw new Error(data.error || "读取定时任务失败。");
    if (summary) notify(data as CombinedScheduleSummary);
    else {
      if (!remote && data.cloud?.bound && !vmView) void fetchVmStatus().then(() => { if (view) render(view); });
      render(data as CombinedScheduleView);
      if (!dialog.open && el("schedule-error").dataset.source === "load") error();
      if (pendingCreate && !dialog.open) {
        const nextPreset = pendingCreate;
        pendingCreate = null;
        void edit(undefined, nextPreset);
      }
    }
  } catch (reason) {
    if (!page.hidden && !dialog.open && current === generation) {
      el("schedule-error").dataset.source = "load";
      error(reason instanceof Error ? reason.message : "定时任务暂时不可用。");
    }
  } finally { if (current === generation) later(); }
}

async function change(body: Record<string, unknown>, location: Location = "local") {
  if (writing) return;
  ++generation;
  writing = true;
  el("schedule-save").disabled = true;
  el("schedule-error").dataset.source = "change";
  error();
  try {
    const payload: Record<string, unknown> = location === "cloud"
      ? { ...body, location: "cloud", bindingId: view?.cloud?.bindingId }
      : { ...body, location: "local" };
    const response = await fetch("/api/schedules", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "操作失败，请刷新后重试。");
    if (body.action === "create" || body.action === "edit") { dialog.close(); inbox = false; }
    render(data as CombinedScheduleView);
  } catch (reason) {
    error(reason instanceof Error && !(reason instanceof TypeError) ? reason.message : "没有收到回执，请刷新核对后再操作。");
  } finally { writing = false; updateDialogPolicyAndDeploy(); later(); }
}

async function markAllRead() {
  if (!view || writing) return;
  const localIds = view.runs.filter(r => !r.read && r.ended !== null).map(r => r.id);
  const cloud = !remote ? view.cloud ?? null : null;
  const cloudIds = cloudWritable(cloud) ? (cloud?.runs.filter(r => !r.read && r.ended !== null).map(r => r.id) ?? []) : [];
  if (localIds.length) await change({ action: "read", ids: localIds }, "local");
  if (cloudIds.length) await change({ action: "read", ids: cloudIds }, "cloud");
}

el("schedule-form").addEventListener("submit", event => {
  event.preventDefault();
  const agent = el("schedule-agent");
  const selected = agent.selectedOptions[0];
  if (dialogLocation === "cloud" && selected?.dataset.deployed === "0") {
    error("请先点击「先部署到云端」完成部署后再保存计划。");
    return;
  }
  void change({
    action: editing ? "edit" : "create",
    id: editing?.job.id,
    title: el("schedule-name").value,
    message: el("schedule-message").value,
    agentId: agent.value,
    delivery: selected?.dataset.delivery,
    frequency: el("schedule-frequency").value,
    date: el("schedule-date").value,
    time: el("schedule-time").value,
    zone: el("schedule-zone").value,
  }, editing?.location ?? dialogLocation);
});

el("schedule-location-cloud").onclick = () => { if (!editing) setDialogLocation("cloud"); };
el("schedule-location-local").onclick = () => { if (!editing) setDialogLocation("local"); };
el("schedule-agent").addEventListener("change", () => { error(); updateDialogPolicyAndDeploy(); });
el("schedule-deploy-now").onclick = () => void deploySelectedAgent();
el("schedule-cloud-connect").onclick = () => void reconnectCloud();
el("schedule-new").onclick = () => void edit();
el("schedule-close").onclick = () => dialog.close();
el("schedule-read").onclick = () => void markAllRead();
el("schedule-plans").onclick = () => { inbox = false; if (view) render(view); };
el("schedule-inbox").onclick = () => { inbox = true; if (view) render(view); };
el("schedule-filter-all").onclick = () => { filter = "all"; if (view) render(view); };
el("schedule-filter-cloud").onclick = () => { filter = "cloud"; if (view) render(view); };
el("schedule-filter-local").onclick = () => { filter = "local"; if (view) render(view); };
el("schedule-open").onclick = () => { inbox = true; };

document.addEventListener("neuma:vm-changed", event => {
  if (!event.detail?.view) return;
  vmView = event.detail.view;
  if (!page.hidden && event.detail.source !== "schedules") void refresh();
});
document.addEventListener("neuma:open-schedule-create", event => {
  pendingCreate = { agentId: event.detail?.agentId, location: event.detail?.location ?? "cloud" };
  inbox = false;
  document.dispatchEvent(new CustomEvent("neuma:navigate", { detail: { page: "schedules" } }));
  if (!page.hidden && view) {
    const preset = pendingCreate;
    pendingCreate = null;
    void edit(undefined, preset);
  }
});
document.addEventListener("neuma:route", () => {
  if (dialog.open) dialog.close();
  if (!page.hidden) el("schedule-alert").hidden = true;
  void refresh();
});
document.addEventListener("visibilitychange", () => { clearTimeout(timer); void refresh(); });
updateScopeCopy();
