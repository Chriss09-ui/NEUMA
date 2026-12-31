import { confirmAction } from "./confirm-dialog.js";
import { pageElement, type PageElements } from "./page-elements.js";
import type { VmAgent, VmRemoteAgent, VmView } from "../src/contracts/vm-hosting.mjs";

const byId = <K extends keyof PageElements>(id: K) => pageElement(document, id);
const panel = byId("vm-panel"), form = byId("vm-form"), message = byId("vm-message");
const params = new URLSearchParams(location.search);
const remoteWorkspace = params.get("vm") === "1";
const localPort = Number(params.get("from"));
const subtitle = byId("settings-subtitle");
const modelSubtitle = remoteWorkspace ? "正在使用远端工作台，模型配置保存在虚拟机上。" : subtitle.textContent;
const labels: Record<string, string> = { idle: "暂无对话", running: "正在处理", queued: "排队中",
  complete: "上次已完成", failed: "上次失败", interrupted: "上次中断", cancelled: "上次已取消" };
let state: VmView | undefined, busy = false, confirming = false, timer: number | undefined;
const visible = () => !panel.hidden && !byId("page-settings").hidden && !document.hidden;
function note(text = "", error = false) {
  message.dataset.error = String(error);
  message.textContent = text;
  message.hidden = !text;
}

function row(agent: VmAgent, status: string, action?: HTMLElement) {
  const item = document.createElement("div"), name = document.createElement("strong"), detail = document.createElement("span");
  item.className = "vm-agent";
  name.textContent = agent.name;
  detail.className = "field-help";
  detail.textContent = "版本 " + agent.revision + " · " + status;
  item.append(name, detail);
  if (action) item.append(action);
  return item;
}

function remoteRow(agent: VmRemoteAgent, base: string) {
  const link = document.createElement("a");
  link.href = base + "#agent/" + encodeURIComponent(agent.id);
  link.target = "_blank"; link.rel = "noopener noreferrer";
  link.className = "secondary"; link.textContent = "打开 ↗";
  link.setAttribute("aria-label", "打开远端助手 " + agent.name);
  return row(agent, agent.blocked || labels[agent.activity] || "状态未知", link);
}

function localRow(agent: VmAgent, taken: boolean) {
  if (taken || agent.blocked) return row(agent, taken ? "远端已有此编号" : agent.blocked);
  const button = document.createElement("button");
  button.type = "button"; button.className = "secondary"; button.textContent = "部署";
  button.setAttribute("aria-label", "部署 " + agent.name);
  button.addEventListener("click", () => { void confirmOperation(agent); });
  return row(agent, "可部署", button);
}

function render(view: VmView) {
  const { binding, online } = view;
  const status = byId("vm-status");
  status.textContent = online ? "已连接" : binding ? "未连接" : "未绑定";
  status.className = "status" + (online ? " ok" : binding ? " off" : "");
  form.hidden = !!binding;
  byId("vm-actions").hidden = !binding;
  byId("vm-help").hidden = !!online;
  byId("vm-title").textContent = binding ? binding.host + " · 端口 " + binding.port : "绑定 Linux 虚拟机";
  byId("vm-hint").textContent = online ? online.configured ? "远端已配置模型。断开连接后，虚拟机上的后台任务可继续运行。"
    : "远端尚未配置模型。请打开远端工作台，在设置中连接模型。"
    : binding ? "连接后可查看状态和部署助手。断开连接不会停止远端服务。"
    : view.receiving ? "当前工作区已开启接收部署。也可以在这里绑定另一台虚拟机。"
    : "通过本机 SSH 连接。请使用你信任的专用虚拟机。";
  byId("vm-connect").hidden = !!online;
  byId("vm-preference").hidden = !binding;
  byId("vm-default").textContent = binding?.primary ? "主工作空间 · 虚拟机" : "主工作空间 · 本机";
  byId("vm-primary").textContent = binding?.primary ? "恢复本机优先" : "设虚拟机为主工作空间";
  byId("vm-primary").hidden = !binding?.primary && !online;
  const open = byId("vm-open");
  open.hidden = byId("vm-agents").hidden = !online;
  if (!online) { open.removeAttribute("href"); return; }
  const base = "http://127.0.0.1:" + online.port + "/?vm=1&from=" + location.port;
  open.href = base + (online.configured ? "#agents" : "#settings");
  byId("vm-updated").textContent = new Date().toLocaleTimeString("zh-CN") + " 更新";
  const remote = byId("vm-remote"), local = byId("vm-local");
  if (JSON.stringify(online) !== JSON.stringify(state?.online)) {
    remote.replaceChildren(...online.agents.map(agent => remoteRow(agent, base)));
    if (!online.agents.length) remote.textContent = "远端还没有助手。请从下方选择部署。";
  }
  const ids = online.agents.map(agent => agent.id);
  if (JSON.stringify([view.local, ids]) !== JSON.stringify([state?.local, state?.online?.agents.map(agent => agent.id)])) {
    local.replaceChildren(...view.local.map(agent => localRow(agent, ids.includes(agent.id))));
    if (!view.local.length) local.textContent = "本机还没有已交付的助手。";
  }
}

function schedule() {
  window.clearTimeout(timer);
  if (visible() && state?.online && !confirming) timer = window.setTimeout(() => { void update("status"); }, 5000);
}

async function update(action: "status" | "connect" | "bind" | "deploy" | "unbind" | "primary", agent?: VmAgent) {
  if (busy || confirming) return;
  busy = true;
  window.clearTimeout(timer);
  const writing = action !== "status";
  if (writing) {
    for (const el of panel.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input")) el.disabled = true;
    note(action === "deploy" ? "正在核对并发送交付版本…" : action === "unbind" ? "正在解除绑定…" : "正在连接虚拟机…");
  }
  try {
    const response = await fetch("/api/vm", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: action === "connect" ? "reconnect" : action, bindingId: state?.binding?.bindingId,
        ...(action === "primary" ? { primary: !state?.binding?.primary } : {}),
        ...(action === "bind" ? { host: byId("vm-host").value.trim(), port: byId("vm-port").valueAsNumber } : {}),
        ...(agent ? { id: agent.id, revision: agent.revision } : {}) }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "无法完成本次操作。");
    const view: VmView = result;
    render(view);
    state = view;
    if (view.problem) note(view.problem, true);
    else if (action === "primary") note(view.binding?.primary ? "下次启动将自动连接虚拟机。现在可打开远端工作台。" : "下次启动将打开本机工作台。");
    else if (action === "unbind") { form.reset(); note("已解除绑定。远端助手和数据已保留。"); }
    else if (agent && view.online) note(agent.name + " 已部署，可从上方打开远端助手。");
    else if (writing) note();
  } catch (error) {
    if (state?.online && action === "status") { state = { ...state, online: null }; render(state); }
    note(error instanceof Error && !(error instanceof TypeError) ? error.message : "未能连接本机 NEUMA，请检查服务后重试。", true);
  } finally {
    busy = false;
    if (writing) for (const el of panel.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input")) el.disabled = false;
    schedule();
  }
}

async function confirmOperation(agent?: VmAgent) {
  if (busy || confirming || !state?.binding) return;
  confirming = true;
  window.clearTimeout(timer);
  const { host } = state.binding;
  const ok = await confirmAction(agent ? {
    title: "部署到 " + host + "？", subject: agent.name + " · 版本 " + agent.revision, tone: "warning", action: "确认部署",
    message: "将发送需求、工作指令、设计和验收记录，以及应用代码。请确认这些内容适合存放在该虚拟机。不会复制助手记忆、私聊记录、工作文件和连接凭据。"
  } : {
    title: "解除虚拟机绑定？", subject: host, tone: "warning", action: "解除绑定",
    message: "本机将关闭 SSH 隧道，已打开的远端工作台会断开。虚拟机上的助手、后台任务和数据将保留。"
  });
  confirming = false;
  if (ok) await update(agent ? "deploy" : "unbind", agent);
  else schedule();
}

function selectVm(selected: boolean) {
  byId("settings-model-tab").setAttribute("aria-pressed", String(!selected));
  byId("settings-vm-tab").setAttribute("aria-pressed", String(selected));
  byId("settings-form").hidden = selected; panel.hidden = !selected;
  subtitle.textContent = selected ? "将助手部署到自己的虚拟机，本机关机后仍可在远端运行。" : modelSubtitle;
  if (selected) void update("status");
  else window.clearTimeout(timer);
}
byId("settings-model-tab").addEventListener("click", () => selectVm(false));
byId("settings-vm-tab").addEventListener("click", () => selectVm(true));
form.addEventListener("submit", event => { event.preventDefault(); void update("bind"); });
byId("vm-connect").addEventListener("click", () => { void update("connect"); });
byId("vm-unbind").addEventListener("click", () => { void confirmOperation(); });
byId("vm-primary").addEventListener("click", () => { void update("primary"); });
document.addEventListener("neuma:route", event => { if (event.detail.page !== "settings") selectVm(false); });
document.addEventListener("visibilitychange", () => { if (visible()) void update("status"); else window.clearTimeout(timer); });
if (remoteWorkspace) {
  document.title = "远端工作台 · NEUMA";
  subtitle.textContent = modelSubtitle;
  const marker = document.createElement("small");
  marker.textContent = "虚拟机";
  document.querySelector(".brand-text")?.append(marker);
  if (Number.isInteger(localPort) && localPort > 0 && localPort <= 65535) {
    const back = byId("vm-return");
    back.href = "http://127.0.0.1:" + localPort + "/?local=1#settings";
    back.hidden = false;
  }
} else if (params.get("offline") === "1") {
  selectVm(true);
  note("未能进入虚拟机，当前为本机工作台。请重新连接，或继续使用本机。", true);
  history.replaceState(null, "", "/?local=1#settings");
}
