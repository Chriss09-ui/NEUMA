import { confirmAction } from "./confirm-dialog.js";
import { pageElement, type PageElements } from "./page-elements.js";
import type { VmAgent, VmAuth, VmRemoteAgent, VmTarget, VmView } from "../src/contracts/vm-hosting.mjs";

const byId = <K extends keyof PageElements>(id: K) => pageElement(document, id);
const panel = byId("vm-panel"), form = byId("vm-form"), message = byId("vm-message");
const params = new URLSearchParams(location.search);
const remoteWorkspace = params.get("vm") === "1";
const localPort = Number(params.get("from"));
const subtitle = byId("settings-subtitle");
const modelSubtitle = remoteWorkspace ? "正在使用远端工作台，模型配置保存在虚拟机上。" : subtitle.textContent;
const labels: Record<string, string> = { idle: "暂无对话", running: "正在处理", queued: "排队中",
  complete: "上次已完成", failed: "上次失败", interrupted: "上次中断", cancelled: "上次已取消" };
let state: VmView | undefined, busy = false, confirming = false, editingPairSecret = false, timer: number | undefined;
const visible = () => !panel.hidden && !byId("page-settings").hidden && !document.hidden;
function note(text = "", error = false) {
  message.dataset.error = String(error);
  message.textContent = text;
  message.hidden = !text;
}

const authLabels: Record<VmAuth, string> = { system: "系统 SSH 密钥 / 代理", key: "私钥文件", password: "密码登录" };
const authMode = (): VmAuth => byId("vm-key").checked ? "key" : byId("vm-password").checked ? "password" : "system";
const clearLogin = () => {
  byId("vm-secret").value = "";
  byId("vm-file").value = "";
  byId("vm-pair-secret").value = "";
  byId("vm-pair-secret").type = "password";
  byId("vm-pair-reveal").textContent = "显示";
  byId("vm-remember").checked = false;
};
function showLogin(view?: VmView) {
  const binding = view?.binding, auth = binding?.auth ?? authMode();
  const direct = auth !== "system", key = auth === "key";
  const needsLogin = direct && !binding?.remembered && !view?.online;
  const showPairForm = Boolean(binding && !view?.online && editingPairSecret);
  form.hidden = !!binding && !needsLogin && !showPairForm;
  byId("vm-target").hidden = !!binding;
  byId("vm-host").required = !binding;
  byId("vm-user-field").hidden = !direct;
  byId("vm-user").required = direct && !binding;
  byId("vm-address-label").textContent = direct ? "服务器 IP 或域名" : "SSH 目标";
  byId("vm-host").placeholder = direct ? "例如 10.0.0.8" : "例如 alice@10.0.0.8 或 SSH 别名";
  byId("vm-ssh-port").placeholder = direct ? "22" : "按系统配置";
  byId("vm-auth-help").textContent = !direct ? "使用系统已配置的密钥或 SSH 代理。留空 SSH 端口可沿用主机别名中的设置。"
    : key ? "选择与服务器公钥配对的私钥文件。如果文件已加密，请填写私钥口令。"
    : "使用虚拟机上的 Linux 账户和登录密码。服务器必须允许 SSH 密码登录。";
  byId("vm-login").hidden = !needsLogin;
  byId("vm-pair-secret-field").hidden = !!binding && !needsLogin && !showPairForm;
  byId("vm-pair-secret").placeholder = binding?.paired
    ? "留空沿用已保存密钥；远端轮换后在此粘贴新密钥"
    : "在服务器运行 neuma vm status --show-secret 获取（旧版可留空）";
  byId("vm-file-field").hidden = !key;
  byId("vm-file").required = needsLogin && key;
  byId("vm-secret").required = needsLogin && !key;
  byId("vm-secret-label").textContent = key ? "私钥口令（可选）" : "SSH 登录密码";
  byId("vm-secret").placeholder = key ? "未加密请留空" : "输入服务器登录密码";
  byId("vm-save-login").hidden = !!binding || !needsLogin || !view?.canRemember;
  byId("vm-bind").textContent = showPairForm ? "保存密钥并连接" : binding ? "重新连接" : "连接并绑定";
  byId("vm-connect").hidden = !!view?.online || needsLogin || showPairForm;
  const editSecretBtn = byId("vm-edit-secret");
  editSecretBtn.hidden = !binding || !!view?.online || needsLogin;
  editSecretBtn.textContent = showPairForm ? "收起配对密钥" : binding?.paired ? "更新配对密钥" : "填写配对密钥";
  byId("vm-login-note").textContent = showPairForm ? "填入后本机将加密保存该配对密钥，并立即尝试重连。"
    : !direct ? "首次使用请先在终端核对主机指纹。"
    : remoteWorkspace ? "当前在远端工作台，登录信息会交给这台虚拟机处理。"
    : byId("vm-remember").checked ? "本机将加密保存" + (key ? "私钥和口令" : "密码") + "，解绑时删除。"
    : "登录信息不保存，重连时需要重新" + (key ? "选择私钥。" : "输入密码。");
}

async function vmRequest(body: Record<string, unknown>) {
  const response = await fetch("/api/vm", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "无法完成本次操作。");
  return result;
}

async function loginRequest(bind: boolean) {
  const auth = bind ? authMode() : state?.binding?.auth ?? "system";
  const address = byId("vm-host").value.trim(), user = byId("vm-user").value.trim();
  const port = byId("vm-ssh-port").valueAsNumber;
  const hostSecret = byId("vm-pair-secret").value.trim();
  const direct = auth !== "system";
  const target: VmTarget = { host: direct ? user + "@" + address : address, port: byId("vm-port").valueAsNumber,
    auth, ...(Number.isInteger(port) ? { sshPort: port } : {}) };
  const fields = { ...(bind ? target : {}), ...(hostSecret ? { hostSecret } : {}) };
  if (!direct || !bind && state?.binding?.remembered) return fields;
  const file = byId("vm-file").files?.[0];
  if (auth === "key" && (!file || !file.size || file.size > 65536 || /\.pub$/i.test(file.name)))
    throw new Error("请重新选择不超过 64 KiB 的私钥文件，不能使用 .pub 公钥。");
  if (bind) {
    note("正在获取 SSH 主机指纹…");
    const { fingerprint } = await vmRequest({ action: "fingerprint", ...target });
    if (!visible() || !await confirmAction({ tone: "warning", title: "确认 SSH 主机身份？", subject: fingerprint,
      message: target.host + " · SSH 端口 " + (target.sshPort ?? 22)
        + "。请与云服务商控制台或管理员提供的主机指纹核对。一致后再登录。"
        + (remoteWorkspace ? "当前为远端工作台，登录信息会交给当前虚拟机处理。" : ""), action: "指纹一致，继续登录" })) return null;
    target.fingerprint = fingerprint;
  }
  const secret = byId("vm-secret").value;
  const login = auth === "password" ? { password: secret } : { privateKey: await file!.text(), passphrase: secret };
  return { ...(bind ? target : {}), ...(hostSecret ? { hostSecret } : {}), login, remember: bind && !byId("vm-save-login").hidden && byId("vm-remember").checked };
}

function row(agent: VmAgent, status: string, action?: HTMLElement) {
  const item = document.createElement("div"), info = document.createElement("div"), top = document.createElement("div");
  const name = document.createElement("strong"), ver = document.createElement("span"), detail = document.createElement("span");
  item.className = "vm-agent";
  info.className = "vm-agent-info";
  top.className = "vm-agent-title";
  name.textContent = agent.name;
  ver.className = "vm-version-badge";
  ver.textContent = "v" + agent.revision;
  top.append(name, ver);
  detail.className = "field-help";
  detail.textContent = status;
  info.append(top, detail);
  item.append(info);
  if (action) item.append(action);
  return item;
}

function remoteRow(agent: VmRemoteAgent) {
  const link = document.createElement("a");
  link.href = "/api/vm/open?target=" + encodeURIComponent("agent/" + agent.id);
  link.target = "_blank"; link.rel = "noopener noreferrer";
  link.className = "secondary"; link.textContent = "打开 ↗";
  link.setAttribute("aria-label", "打开远端助手 " + agent.name);
  return row(agent, agent.blocked || labels[agent.activity] || "状态未知", link);
}

function localRow(agent: VmAgent, remote?: VmRemoteAgent) {
  if (agent.blocked) return row(agent, agent.blocked);
  if (remote && agent.revision <= remote.revision) return row(agent, "云端已是版本 " + remote.revision);
  if (remote && (remote.activity === "running" || remote.activity === "queued"))
    return row(agent, "云端运行中，完成后可升级至版本 " + agent.revision);
  const upgrading = Boolean(remote);
  const button = document.createElement("button");
  button.type = "button"; button.className = "secondary"; button.textContent = upgrading ? "升级" : "部署";
  button.setAttribute("aria-label", (upgrading ? "升级 " : "部署 ") + agent.name);
  button.addEventListener("click", () => { void confirmOperation(agent, upgrading); });
  return row(agent, upgrading ? "云端为版本 " + remote!.revision + "，可升级" : "可部署", button);
}

function metaTag(text: string, tone: "default" | "secure" = "default") {
  const span = document.createElement("span");
  span.className = "vm-meta-tag" + (tone === "secure" ? " secure" : "");
  span.textContent = text;
  return span;
}

function render(view: VmView) {
  const { binding, online } = view;
  if (online) editingPairSecret = false;
  const status = byId("vm-status");
  status.textContent = online ? "已连接" : binding ? "未连接" : "未绑定";
  status.className = "status vm-status-pill" + (online ? " online" : binding ? " idle" : "");
  byId("vm-host-icon").dataset.state = online ? "online" : binding ? "idle" : "unbound";
  showLogin(view);
  byId("vm-actions").hidden = !binding;
  byId("vm-help").hidden = !!online;
  byId("vm-title").textContent = binding ? binding.host : "绑定 Linux 虚拟机";
  const meta = byId("vm-meta");
  if (binding) {
    const tags = [
      metaTag(authLabels[binding.auth ?? "system"]),
      metaTag("SSH " + (binding.sshPort ?? "系统配置")),
      metaTag("NEUMA " + binding.port),
    ];
    if (binding.paired || online?.hostAuth) tags.push(metaTag("同机配对锁", "secure"));
    if (binding.remembered) tags.push(metaTag("钥匙串已保存", "secure"));
    meta.replaceChildren(...tags);
    meta.hidden = false;
  } else {
    meta.replaceChildren();
    meta.hidden = true;
  }
  byId("vm-hint").textContent = online ? online.configured
    ? (online.hostOnly ? "云端模型已就绪，电脑关机后已部署助手和定时任务仍会继续运行。"
      : "远端已配置模型。断开连接后，虚拟机上的后台任务可继续运行。")
    : "已连上云端，但尚未配置云端模型。请打开远端工作台连接模型。"
    : binding ? "未连接本机隧道；云端已部署助手和定时任务仍会照常运行。"
    : view.receiving ? "当前工作区已开启接收部署，也可以在这里绑定另一台虚拟机。"
    : "通过本机 SSH 加密隧道连接。制作留在本机，云端仅运行已交付助手。";
  byId("vm-preference").hidden = !binding;
  byId("vm-default").textContent = "分工模式 · 本机制作，云端托管运行";
  byId("vm-primary").textContent = "恢复本机优先";
  byId("vm-primary").hidden = !binding?.primary;
  const open = byId("vm-open");
  open.hidden = byId("vm-agents").hidden = !online;
  if (!online) { open.removeAttribute("href"); return; }
  open.href = "/api/vm/open?target=" + (online.configured ? "agents" : "settings");
  byId("vm-updated").textContent = new Date().toLocaleTimeString("zh-CN") + " 更新";
  const remote = byId("vm-remote"), local = byId("vm-local");
  if (JSON.stringify(online) !== JSON.stringify(state?.online)) {
    remote.replaceChildren(...online.agents.map(agent => remoteRow(agent)));
    if (!online.agents.length) {
      const empty = document.createElement("p");
      empty.className = "vm-empty-note";
      empty.textContent = "云端还没有已部署助手，可从下方列表选择部署。";
      remote.replaceChildren(empty);
    }
  }
  const remoteMap = new Map(online.agents.map(agent => [agent.id, agent]));
  const remoteSummary = online.agents.map(agent => [agent.id, agent.revision, agent.activity]);
  const prevSummary = state?.online?.agents.map(agent => [agent.id, agent.revision, agent.activity]);
  if (JSON.stringify([view.local, remoteSummary]) !== JSON.stringify([state?.local, prevSummary])) {
    local.replaceChildren(...view.local.map(agent => localRow(agent, remoteMap.get(agent.id))));
    if (!view.local.length) {
      const empty = document.createElement("p");
      empty.className = "vm-empty-note";
      empty.textContent = "本机还没有已交付的助手。";
      local.replaceChildren(empty);
    }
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
    const fields = action === "connect" || action === "bind" ? await loginRequest(action === "bind") : {};
    if (!fields) { note("已取消连接。"); return; }
    if (action === "bind" || action === "connect") note("正在登录并检查远端 NEUMA…");
    const view: VmView = await vmRequest({ action: action === "connect" ? "reconnect" : action, bindingId: state?.binding?.bindingId,
      ...fields, ...(action === "primary" ? { primary: !state?.binding?.primary } : {}),
      ...(agent ? { id: agent.id, revision: agent.revision } : {}) });
    if (action === "unbind") { editingPairSecret = false; form.reset(); }
    render(view);
    state = view;
    document.dispatchEvent(new CustomEvent("neuma:vm-changed", { detail: { view, source: "vm-hosting" } }));
    if (view.problem) note(view.problem, true);
    else if (action === "primary") note(!view.binding?.primary ? "下次启动将打开本机工作台。"
      : view.binding.auth !== "system" && !view.binding.remembered ? "已设为主工作空间。连接断开后，下次启动需要重新提供登录信息。"
      : "下次启动将自动连接虚拟机。现在可打开远端工作台。");
    else if (action === "unbind") note("已解除绑定。远端助手和数据已保留。");
    else if (agent && view.online) note(agent.name + " 已部署，可从上方打开远端助手。");
    else if (writing) note();
  } catch (error) {
    if (state?.online && action === "status") { state = { ...state, online: null }; render(state); }
    const text = error instanceof Error && !(error instanceof TypeError) ? error.message : "未能连接本机 NEUMA，请检查服务后重试。";
    if ((action === "connect" || action === "bind") && state?.binding && /同机配对锁|节点配对密钥/.test(text)) {
      editingPairSecret = true;
    }
    note(text, true);
  } finally {
    if (writing) for (const el of panel.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input")) el.disabled = false;
    if (action === "bind" || action === "connect") { clearLogin(); showLogin(state); if (editingPairSecret) byId("vm-pair-secret").focus(); }
    busy = false;
    schedule();
  }
}

async function confirmOperation(agent?: VmAgent, upgrading = false) {
  if (busy || confirming || !state?.binding) return;
  confirming = true;
  window.clearTimeout(timer);
  const { host } = state.binding;
  const ok = await confirmAction(agent ? (upgrading ? {
    title: "升级 " + host + " 上的助手？", subject: agent.name + " · 升级至版本 " + agent.revision, tone: "warning", action: "确认升级",
    message: "将把本机最新已交付版本推送到云端替换当前运行版本。云端已有的记忆、私聊历史、工作文件、连接配置和定时任务会保留（定时任务需在新版下重新确认）。"
  } : {
    title: "部署到 " + host + "？", subject: agent.name + " · 版本 " + agent.revision, tone: "warning", action: "确认部署",
    message: "将发送需求、工作指令、设计和验收记录，以及应用代码。请确认这些内容适合存放在该虚拟机。不会复制助手记忆、私聊记录、工作文件和连接凭据。"
  }) : {
    title: "解除虚拟机绑定？", subject: host, tone: "warning", action: "解除绑定",
    message: "本机将关闭 SSH 隧道并删除本次绑定保存的登录信息。远端助手、定时任务和数据将保留。可重新绑定并选择其他登录方式。"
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
  else { editingPairSecret = false; window.clearTimeout(timer); clearLogin(); }
}
byId("settings-model-tab").addEventListener("click", () => selectVm(false));
byId("settings-vm-tab").addEventListener("click", () => selectVm(true));
for (const id of ["vm-system", "vm-key", "vm-password"] as const) {
  byId(id).addEventListener("change", () => {
    clearLogin();
    const [name, host] = byId("vm-host").value.trim().split("@");
    if (authMode() !== "system" && host) { byId("vm-host").value = host; byId("vm-user").value = name!; }
    else if (authMode() === "system" && !host && name && byId("vm-user").value.trim())
      byId("vm-host").value = byId("vm-user").value.trim() + "@" + name;
    showLogin(state);
    note();
  });
}
byId("vm-remember").addEventListener("change", () => showLogin(state));
form.addEventListener("submit", event => { event.preventDefault(); void update(state?.binding ? "connect" : "bind"); });
byId("vm-connect").addEventListener("click", () => { void update("connect"); });
byId("vm-edit-secret").addEventListener("click", () => {
  editingPairSecret = !editingPairSecret;
  showLogin(state);
  if (editingPairSecret) byId("vm-pair-secret").focus();
});
byId("vm-pair-reveal").addEventListener("click", () => {
  const input = byId("vm-pair-secret");
  input.type = input.type === "password" ? "text" : "password";
  byId("vm-pair-reveal").textContent = input.type === "password" ? "显示" : "隐藏";
});
byId("vm-unbind").addEventListener("click", () => { void confirmOperation(); });
byId("vm-primary").addEventListener("click", () => { void update("primary"); });
document.addEventListener("neuma:route", event => { if (event.detail.page !== "settings") selectVm(false); });
document.addEventListener("neuma:vm-changed", event => {
  if (event.detail?.source === "vm-hosting" || !event.detail?.view) return;
  state = event.detail.view;
  if (visible()) render(state);
});
document.addEventListener("neuma:open-vm-settings", () => {
  document.dispatchEvent(new CustomEvent("neuma:navigate", { detail: { page: "settings" } }));
  selectVm(true);
});
document.addEventListener("visibilitychange", () => { if (visible()) void update("status"); else window.clearTimeout(timer); });
if (remoteWorkspace) {
  document.title = "云端托管节点 · NEUMA";
  subtitle.textContent = modelSubtitle;
  const marker = document.createElement("small");
  marker.textContent = "云端托管";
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
