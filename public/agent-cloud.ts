import type { VmAgent, VmRemoteAgent, VmRemoteGateway, VmView } from "../src/contracts/vm-hosting.mjs";
import type { FormDocument, FormElement } from "./form-dom.js";

const activityLabels: Record<string, string> = {
  idle: "空闲",
  running: "正在执行任务",
  queued: "排队中",
  complete: "上次已完成",
  failed: "上次失败",
  interrupted: "上次中断",
  cancelled: "上次已取消",
};

const gatewayStatusLabels: Record<string, string> = {
  disabled: "未开启",
  running: "已开启",
  outdated: "需更新",
  failed: "异常",
  suspended: "已暂停",
};

export interface AgentCloudApi {
  status(): Promise<VmView>;
  reconnect(bindingId: string): Promise<VmView>;
  deploy(bindingId: string, id: string, revision: number): Promise<VmView>;
  configureGateway?(bindingId: string, id: string, actionIds: string[], includeConversation: boolean): Promise<VmView>;
  revokeGateway?(bindingId: string, id: string): Promise<VmView>;
}

async function defaultVmPost(body: Record<string, unknown>): Promise<VmView> {
  const response = await fetch("/api/vm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "无法获取云端托管状态。");
  return result as VmView;
}

export function createAgentCloudApi(): AgentCloudApi {
  return {
    status: () => defaultVmPost({ action: "status" }),
    reconnect: (bindingId) => defaultVmPost({ action: "reconnect", bindingId }),
    deploy: (bindingId, id, revision) => defaultVmPost({ action: "deploy", bindingId, id, revision }),
    configureGateway: (bindingId, id, actionIds, includeConversation) =>
      defaultVmPost({ action: "gateway_configure", bindingId, id, actionIds, includeConversation }),
    revokeGateway: (bindingId, id) => defaultVmPost({ action: "gateway_revoke", bindingId, id }),
  };
}

function canAutoReconnect(view: VmView): boolean {
  const binding = view.binding;
  if (!binding) return false;
  return !binding.auth || binding.auth === "system" || binding.remembered === true;
}

function syncTimeText(syncedAt: number): string {
  const date = new Date(syncedAt);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
}

function mcpConfigSnippet(agentId: string, mcpUrl: string, token: string): string {
  return JSON.stringify({
    mcpServers: {
      [`neuma-${agentId}`]: {
        url: mcpUrl,
        headers: {
          Authorization: `Bearer ${token || "<填入云端 API Key>"}`,
        },
      },
    },
  }, null, 2);
}

export interface AgentCloudViewOptions<E extends FormElement<E> = HTMLElement> {
  document: FormDocument<E>;
  container: E;
  api?: AgentCloudApi | undefined;
  localPort?: string | undefined;
  clipboard?: Pick<Clipboard, "writeText"> | undefined;
  confirm?: ((options: { title: string; subject: string; message: string; action: string; tone: "warning" | "danger" }) => Promise<boolean>) | undefined;
  onVmChanged?: ((view: VmView) => void) | undefined;
  onOpenVmSettings?: (() => void) | undefined;
  onOpenSchedule?: ((agentId: string) => void) | undefined;
}

export function createAgentCloudView<E extends FormElement<E> = HTMLElement>({
  document,
  container,
  api = createAgentCloudApi(),
  localPort = "",
  clipboard,
  confirm = async (options) => (await import("./confirm-dialog.js")).confirmAction(options),
  onVmChanged = () => {},
  onOpenVmSettings = () => {},
  onOpenSchedule = () => {},
}: AgentCloudViewOptions<E>) {
  let currentId: string | null = null;
  let vmView: VmView | null = null;
  let busy = false;
  let loading = false;
  let generation = 0;
  let feedbackText = "";
  let feedbackError = false;
  let gatewayToken = "";
  let tokenVisible = false;
  let selectionDirty = false;
  let selectedConversation = false;
  let selectedActions = new Set<string>();

  const node = (tag: string, className = "", text = "") => {
    const el = document.createElement(tag);
    el.className = className;
    el.textContent = text;
    return el;
  };
  const button = (text: string, onClick: () => unknown, className = "secondary") => {
    const el = node("button", className, text);
    el.type = "button";
    el.addEventListener("click", onClick);
    return el;
  };
  const link = (text: string, href: string, className = "secondary") => {
    const el = node("a", className, text);
    el.setAttribute("href", href);
    el.setAttribute("target", "_blank");
    el.setAttribute("rel", "noopener noreferrer");
    return el;
  };

  function resetGatewayDraft(gateway?: VmRemoteGateway) {
    selectionDirty = false;
    if (!gateway) {
      selectedConversation = false;
      selectedActions = new Set();
      return;
    }
    if (gateway.enabled) {
      selectedConversation = gateway.conversationEnabled;
      selectedActions = new Set(gateway.actionIds);
    } else {
      selectedConversation = Boolean(gateway.availableConversationVersion);
      selectedActions = new Set(gateway.availableActions.map((item) => item.id));
    }
  }

  async function copyText(value: string, successMessage: string) {
    if (!clipboard?.writeText) {
      feedbackText = "无法自动复制，请手动选中文本复制。";
      feedbackError = true;
      render();
      return;
    }
    try {
      await clipboard.writeText(value);
      feedbackText = successMessage;
      feedbackError = false;
    } catch {
      feedbackText = "复制失败，请手动选中文本复制。";
      feedbackError = true;
    }
    render();
  }

  function renderGatewayBlock(id: string, gateway: VmRemoteGateway, publicUrl?: string): E {
    if (!selectionDirty) resetGatewayDraft(gateway);
    const block = node("div", "agent-cloud-gateway");
    const heading = node("div", "service-heading agent-cloud-subhead");
    const statusBadge = node("span", "service-gateway-status", gatewayStatusLabels[gateway.status] || gateway.status);
    statusBadge.setAttribute("data-state", gateway.status);
    heading.append(node("h4", "", "云端对外接口（API / MCP）"), statusBadge);
    block.append(heading);

    const hasConversation = Boolean(gateway.availableConversationVersion);
    const hasCapabilities = hasConversation || gateway.availableActions.length > 0;
    const desc = node("p", "service-description",
      gateway.status === "outdated"
        ? "云端助手已升级，请重新开启或更新接口以绑定最新版本（旧 Key 会失效）。"
        : gateway.enabled
          ? "供本机 Coding Agent（走 SSH 隧道）或其他机器凭 API Key 调用。更新接口会生成新 Key 并作废旧 Key。"
          : hasCapabilities
            ? "勾选允许外部 Coding Agent 或程序调用的能力，开启后获取一次性 API Key。"
            : "当前云端助手暂无可开放的对话或动作能力。");
    block.append(desc);

    if (hasCapabilities) {
      const list = node("fieldset", "service-action-list");
      list.append(node("legend", "sr-only", "允许云端接口调用的能力"));
      if (hasConversation) {
        const row = node("label", "service-permission");
        const input = node("input");
        input.type = "checkbox";
        input.checked = selectedConversation;
        input.disabled = busy;
        input.addEventListener("change", () => {
          selectionDirty = true;
          selectedConversation = Boolean(input.checked);
          render();
        });
        const copy = node("span");
        copy.append(node("strong", "", "允许自然语言对话（ask_agent）"), node("small", "", "让 Coding Agent 用自然语言委派任务并读取回复与产物。"));
        row.append(input, copy);
        list.append(row);
      }
      for (const action of gateway.availableActions) {
        const row = node("label", "service-permission");
        const input = node("input");
        input.type = "checkbox";
        input.checked = selectedActions.has(action.id);
        input.disabled = busy;
        input.addEventListener("change", () => {
          selectionDirty = true;
          if (input.checked) selectedActions.add(action.id);
          else selectedActions.delete(action.id);
          render();
        });
        const copy = node("span");
        copy.append(node("strong", "", action.title || action.id));
        row.append(input, copy);
        list.append(row);
      }
      block.append(list);

      const canSubmit = !busy && (selectedConversation || selectedActions.size > 0);
      const actions = node("div", "service-actions");
      const saveBtn = button(
        gateway.enabled ? "更新接口（轮换 Key）" : "开启云端接口",
        () => configureGateway(id),
        gateway.enabled ? "secondary" : "primary",
      );
      saveBtn.disabled = !canSubmit;
      actions.append(saveBtn);
      if (gateway.enabled) {
        const revokeBtn = button("停用云端接口", () => revokeGateway(id), "ghost-button");
        revokeBtn.disabled = busy;
        actions.append(revokeBtn);
      }
      block.append(actions);
    }

    if (gatewayToken) {
      const tokenBox = node("div", "service-token");
      const row = node("div", "service-control-row");
      const label = node("label", "connection-field", "云端 API Key（Bearer Token）");
      const input = node("input");
      input.type = tokenVisible ? "text" : "password";
      input.readOnly = true;
      input.autocomplete = "off";
      input.value = gatewayToken;
      label.append(input);
      const controls = node("div", "service-actions");
      controls.append(
        button(tokenVisible ? "隐藏" : "显示", () => { tokenVisible = !tokenVisible; render(); }, "ghost-button"),
        button("复制 API Key", () => copyText(gatewayToken, "已复制云端 API Key。"), "secondary"),
      );
      row.append(label, controls);
      tokenBox.append(row, node("p", "service-hint", "Key 仅显示一次，离开此面板后不再展示；遗忘可点「更新接口（轮换 Key）」重新签发。"));
      block.append(tokenBox);
    }

    if (gateway.enabled && gateway.status === "running") {
      const port = localPort || "3000";
      const localMcpUrl = `http://127.0.0.1:${port}/cloud/gateway/mcp/${encodeURIComponent(id)}`;
      const localApiUrl = `http://127.0.0.1:${port}/cloud/gateway/v1/agents/${encodeURIComponent(id)}`;

      const addresses = node("dl", "service-addresses");
      const addEndpoint = (labelText: string, valueText: string) => {
        const item = node("div");
        item.append(node("dt", "", labelText), node("dd", "", valueText));
        addresses.append(item);
      };
      addEndpoint("本机 MCP", localMcpUrl);
      addEndpoint("本机 API", localApiUrl);
      if (publicUrl) {
        addEndpoint("跨机 MCP", `${publicUrl}/gateway/mcp/${encodeURIComponent(id)}`);
        addEndpoint("跨机 API", `${publicUrl}/gateway/v1/agents/${encodeURIComponent(id)}`);
      }
      block.append(addresses);

      const copyActions = node("div", "service-actions");
      copyActions.append(button(
        "复制本机 MCP 配置",
        () => copyText(mcpConfigSnippet(id, localMcpUrl, gatewayToken), "已复制本机 Coding Agent MCP 配置（通过 SSH 隧道转发）。"),
        "secondary",
      ));
      if (publicUrl) {
        const publicMcpUrl = `${publicUrl}/gateway/mcp/${encodeURIComponent(id)}`;
        copyActions.append(button(
          "复制跨机 MCP 配置",
          () => copyText(mcpConfigSnippet(id, publicMcpUrl, gatewayToken), "已复制跨机器公网 MCP 配置。"),
          "secondary",
        ));
      }
      block.append(copyActions);

      if (!publicUrl) {
        block.append(node("p", "service-hint",
          "本机入口自动复用 SSH 隧道，零公网暴露。如需其他机器凭 Key 跨网调用，请在云服务器运行 neuma vm setup --public-url https://你的域名，并用 Nginx / Caddy / Cloudflare Tunnel 仅反代 /gateway/ 路径。"));
      }
    }

    return block;
  }

  function render() {
    if (!currentId) {
      container.replaceChildren();
      return;
    }
    const id = currentId;
    const section = node("section", "service-section agent-cloud-section");
    const heading = node("div", "service-heading");
    const badge = node("span", "service-gateway-status");
    heading.append(node("h3", "", "云端托管"), badge);
    section.append(heading);

    if (loading && !vmView) {
      badge.textContent = "读取中";
      badge.setAttribute("data-state", "disabled");
      section.append(node("p", "service-description", "正在检查云端虚拟机状态…"));
      container.replaceChildren(section);
      return;
    }

    if (!vmView) {
      badge.textContent = "暂不可用";
      badge.setAttribute("data-state", "failed");
      section.append(node("p", "service-description", feedbackText || "无法读取云端托管状态。"));
      const actions = node("div", "service-actions");
      actions.append(button("重新检查", () => load()));
      section.append(actions);
      container.replaceChildren(section);
      return;
    }

    if (vmView.hostOnly) {
      container.replaceChildren();
      return;
    }

    const { binding, online, cachedOnline, local } = vmView;
    const localAgent: VmAgent | undefined = local.find((agent) => agent.id === id);
    const remoteAgent: VmRemoteAgent | undefined = online?.agents.find((agent) => agent.id === id);
    const cachedAgent: VmRemoteAgent | undefined = cachedOnline?.agents.find((agent) => agent.id === id);
    const actions = node("div", "service-actions");
    const desc = node("p", "service-description");
    let warning: E | null = null;
    let gatewayBlock: E | null = null;

    if (!binding) {
      badge.textContent = "未绑定云端";
      badge.setAttribute("data-state", "disabled");
      desc.textContent = "将已交付助手部署到 Linux 虚拟机后，电脑关机也可继续运行和执行定时任务。";
      actions.append(button("前往绑定虚拟机", () => onOpenVmSettings(), "primary"));
    } else if (!online) {
      const stamp = cachedOnline?.syncedAt ? `（上次同步 ${syncTimeText(cachedOnline.syncedAt)}）` : "";
      badge.textContent = cachedAgent ? `云端 v${cachedAgent.revision} · 离线` : "云端未连接";
      badge.setAttribute("data-state", "suspended");
      desc.textContent = cachedAgent
        ? `目标主机 ${binding.host} 当前未连接${stamp}。断开连接不会停止云端助手运行，重连后可查看最新状态或升级。`
        : `目标主机 ${binding.host} 当前未连接${stamp}。连接后可将当前助手部署到云端运行。`;
      if (canAutoReconnect(vmView)) {
        const connectBtn = button("立即连接", () => reconnect(), "primary");
        connectBtn.disabled = busy;
        actions.append(connectBtn);
      } else {
        actions.append(button("前往重连", () => onOpenVmSettings(), "primary"));
      }
      actions.append(button("管理虚拟机", () => onOpenVmSettings(), "ghost-button"));
    } else {
      const remoteBase = `http://127.0.0.1:${online.port}/?vm=1${localPort ? `&from=${encodeURIComponent(localPort)}` : ""}`;
      if (!online.configured) {
        warning = node("p", "agent-cloud-warning", `云端 ${binding.host} 尚未配置模型，部署后的助手和定时任务需先配置云端模型才能运行。`);
        warning.append(node("span", "", " "), link("去配置云端模型 ↗", `${remoteBase}#settings`, "inline-button"));
      }
      if (!remoteAgent) {
        if (!localAgent) {
          badge.textContent = "待交付";
          badge.setAttribute("data-state", "disabled");
          desc.textContent = `已连接 ${binding.host}。当前助手尚未生成可交付版本，请先完成生成与验收后再部署到云端。`;
        } else if (localAgent.blocked) {
          badge.textContent = "暂不可部署";
          badge.setAttribute("data-state", "outdated");
          desc.textContent = `当前版本 ${localAgent.revision} 暂不可部署：${localAgent.blocked}`;
        } else {
          badge.textContent = "仅本机";
          badge.setAttribute("data-state", "disabled");
          desc.textContent = `已连接 ${binding.host}。本机当前为版本 ${localAgent.revision}，部署仅同步能力与指令，不同步私聊、记忆和密钥。`;
          const deployBtn = button("部署到云端", () => deploy(localAgent, false), "primary");
          deployBtn.disabled = busy;
          actions.append(deployBtn);
        }
      } else {
        const canUpgrade = Boolean(localAgent && !localAgent.blocked && localAgent.revision > remoteAgent.revision);
        const remoteBusy = remoteAgent.activity === "running" || remoteAgent.activity === "queued";
        const activityText = remoteAgent.blocked || activityLabels[remoteAgent.activity] || "已就绪";
        if (canUpgrade && localAgent) {
          badge.textContent = `可升级 · v${remoteAgent.revision} → v${localAgent.revision}`;
          badge.setAttribute("data-state", "outdated");
          desc.textContent = remoteBusy
            ? `云端（${binding.host}）正在执行任务（版本 ${remoteAgent.revision}），完成后可升级至本机版本 ${localAgent.revision}。`
            : `云端（${binding.host}）运行版本 ${remoteAgent.revision}，本机已有新版 ${localAgent.revision}。升级会保留云端记忆、文件、连接和定时任务。`;
          const upgradeBtn = button(`升级至版本 ${localAgent.revision}`, () => deploy(localAgent, true), "primary");
          upgradeBtn.disabled = busy || remoteBusy;
          actions.append(upgradeBtn);
        } else {
          badge.textContent = remoteBusy ? "云端运行中" : `云端 v${remoteAgent.revision}`;
          badge.setAttribute("data-state", "running");
          desc.textContent = `已在 ${binding.host} 运行版本 ${remoteAgent.revision}（${activityText}）。本机迭代出更高版本后可在此一键升级。`;
        }
        const scheduleBtn = button("设云端定时任务", () => onOpenSchedule(id), "secondary");
        scheduleBtn.disabled = busy;
        actions.append(scheduleBtn, link("打开云端 ↗", `${remoteBase}#agent/${encodeURIComponent(id)}`, "ghost-button"));
        if (remoteAgent.gateway) {
          gatewayBlock = renderGatewayBlock(id, remoteAgent.gateway, online.publicUrl);
        }
      }
    }

    section.append(desc);
    if (warning) section.append(warning);
    if (feedbackText) {
      const fb = node("p", "service-feedback", feedbackText);
      fb.setAttribute("role", "status");
      fb.setAttribute("data-error", String(feedbackError));
      section.append(fb);
    }
    section.append(actions);
    if (gatewayBlock) section.append(gatewayBlock);
    container.replaceChildren(section);
  }

  async function load(silent = false) {
    if (!currentId || busy) return;
    const seq = ++generation;
    loading = true;
    if (!silent) render();
    try {
      const next = await api.status();
      if (seq !== generation) return;
      vmView = next;
      feedbackText = next.problem || "";
      feedbackError = Boolean(next.problem);
      onVmChanged(next);
    } catch (caught) {
      if (seq !== generation) return;
      feedbackText = caught instanceof Error ? caught.message : "无法读取云端托管状态。";
      feedbackError = true;
    } finally {
      if (seq === generation) {
        loading = false;
        render();
      }
    }
  }

  async function reconnect() {
    if (!vmView?.binding || busy) return;
    busy = true;
    generation++;
    feedbackText = "正在连接虚拟机…";
    feedbackError = false;
    render();
    try {
      const next = await api.reconnect(vmView.binding.bindingId);
      vmView = next;
      feedbackText = next.problem || "";
      feedbackError = Boolean(next.problem);
      onVmChanged(next);
    } catch (caught) {
      feedbackText = caught instanceof Error ? caught.message : "连接虚拟机失败，请前往设置页检查。";
      feedbackError = true;
    } finally {
      busy = false;
      render();
    }
  }

  async function deploy(agent: VmAgent, upgrading: boolean) {
    if (!vmView?.binding || busy) return;
    const host = vmView.binding.host;
    const confirmed = await confirm(upgrading ? {
      tone: "warning",
      title: `升级 ${host} 上的助手？`,
      subject: `${agent.name} · 升级至版本 ${agent.revision}`,
      action: "确认升级",
      message: "将把本机最新已交付版本推送到云端替换当前运行版本。云端已有的记忆、私聊历史、工作文件、连接配置和定时任务会保留（定时任务需在新版下重新确认）。",
    } : {
      tone: "warning",
      title: `部署到 ${host}？`,
      subject: `${agent.name} · 版本 ${agent.revision}`,
      action: "确认部署",
      message: "将发送需求、工作指令、设计和验收记录，以及应用代码。请确认这些内容适合存放在该虚拟机。不会复制助手记忆、私聊记录、工作文件和连接凭据。",
    });
    if (!confirmed || !vmView?.binding) return;
    busy = true;
    generation++;
    feedbackText = upgrading ? "正在推送新版本到云端…" : "正在部署到云端…";
    feedbackError = false;
    render();
    try {
      const next = await api.deploy(vmView.binding.bindingId, agent.id, agent.revision);
      vmView = next;
      gatewayToken = "";
      tokenVisible = false;
      selectionDirty = false;
      feedbackText = upgrading ? `已升级至版本 ${agent.revision}。如有云端定时任务或对外接口，请核对更新。` : "已部署到云端，现在可安排云端定时任务或开启对外接口。";
      feedbackError = false;
      onVmChanged(next);
    } catch (caught) {
      feedbackText = caught instanceof Error ? caught.message : "部署未完成，请刷新后重试。";
      feedbackError = true;
    } finally {
      busy = false;
      render();
    }
  }

  async function configureGateway(agentId: string) {
    if (!vmView?.binding || !api.configureGateway || busy) return;
    busy = true;
    generation++;
    feedbackText = "正在为云端助手签发对外接口与 API Key…";
    feedbackError = false;
    render();
    try {
      const next = await api.configureGateway(vmView.binding.bindingId, agentId, [...selectedActions], selectedConversation);
      vmView = next;
      gatewayToken = next.gatewayToken || "";
      tokenVisible = false;
      selectionDirty = false;
      feedbackText = gatewayToken ? "云端接口已开启，请立即复制下方一次性 API Key。" : "云端接口已更新。";
      feedbackError = false;
      onVmChanged(next);
    } catch (caught) {
      feedbackText = caught instanceof Error ? caught.message : "开启云端接口失败，请重试。";
      feedbackError = true;
    } finally {
      busy = false;
      render();
    }
  }

  async function revokeGateway(agentId: string) {
    if (!vmView?.binding || !api.revokeGateway || busy) return;
    const confirmed = await confirm({
      tone: "danger",
      title: "停用云端对外接口？",
      subject: vmView.binding.host,
      action: "确认停用",
      message: "停用后当前 API Key 会立即失效，所有本机与外部 Coding Agent 将无法继续调用该云端助手。不会删除助手或云端数据。",
    });
    if (!confirmed || !vmView?.binding) return;
    busy = true;
    generation++;
    feedbackText = "正在停用云端对外接口…";
    feedbackError = false;
    render();
    try {
      const next = await api.revokeGateway(vmView.binding.bindingId, agentId);
      vmView = next;
      gatewayToken = "";
      tokenVisible = false;
      selectionDirty = false;
      feedbackText = "云端对外接口已停用，原 API Key 已失效。";
      feedbackError = false;
      onVmChanged(next);
    } catch (caught) {
      feedbackText = caught instanceof Error ? caught.message : "停用云端接口失败，请重试。";
      feedbackError = true;
    } finally {
      busy = false;
      render();
    }
  }

  return {
    async show(agentId: string) {
      const changed = currentId !== agentId;
      currentId = agentId;
      if (changed) {
        feedbackText = "";
        feedbackError = false;
        gatewayToken = "";
        tokenVisible = false;
        selectionDirty = false;
      }
      render();
      await load(Boolean(vmView));
    },
    hide() {
      currentId = null;
      gatewayToken = "";
      tokenVisible = false;
      selectionDirty = false;
      generation++;
      container.replaceChildren();
    },
    sync(next: VmView) {
      vmView = next;
      if (currentId && !busy) render();
    },
    remove(agentId: string) {
      if (currentId === agentId) {
        currentId = null;
        gatewayToken = "";
        tokenVisible = false;
        selectionDirty = false;
        container.replaceChildren();
      }
    },
  };
}

if (typeof document !== "undefined" && typeof location !== "undefined") {
  const remoteWorkspace = new URLSearchParams(location.search).get("vm") === "1";
  const container = document.getElementById("agent-cloud-content");
  if (container && !remoteWorkspace) {
    const view = createAgentCloudView({
      document,
      container,
      localPort: location.port,
      clipboard: globalThis.navigator?.clipboard,
      onVmChanged: (next) => document.dispatchEvent(new CustomEvent("neuma:vm-changed", { detail: { view: next, source: "agent-cloud" } })),
      onOpenVmSettings: () => document.dispatchEvent(new CustomEvent("neuma:open-vm-settings", { detail: { focus: true } })),
      onOpenSchedule: (agentId) => document.dispatchEvent(new CustomEvent("neuma:open-schedule-create", { detail: { agentId, location: "cloud" } })),
    });
    document.addEventListener("neuma:agent-services-view", (event) => {
      if (event.detail.active && event.detail.agentId) void view.show(event.detail.agentId);
      else view.hide();
    });
    document.addEventListener("neuma:agent-removed", (event) => view.remove(event.detail.id));
    document.addEventListener("neuma:vm-changed", (event) => {
      if (event.detail?.source !== "agent-cloud" && event.detail?.view) view.sync(event.detail.view);
    });
  }
}
