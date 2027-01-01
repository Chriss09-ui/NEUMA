import test from "node:test";
import assert from "node:assert/strict";
import type { VmView } from "../../src/contracts/vm-hosting.mjs";
import { createAgentCloudView } from "../../public/agent-cloud.js";

function dom() {
  const document: { hidden: boolean; createElement?: (tag: string) => Element } = { hidden: false };
  class Element {
    tag: string;
    className = "";
    parent: Element | null = null;
    type = "";
    value = "";
    checked = false;
    readOnly = false;
    autocomplete = "";
    children: Element[] = [];
    attributes = new Map<string, string>();
    listeners = new Map<string, (event: { type: string; preventDefault(): void }) => unknown>();
    hidden = false;
    disabled = false;
    textContent = "";
    constructor(tag: string) { this.tag = tag; }
    get parentElement() { return this.parent; }
    append(...nodes: Element[]) {
      for (const node of nodes) {
        node.remove();
        node.parent = this;
        this.children.push(node);
      }
    }
    replaceChildren(...nodes: Element[]) {
      for (const node of this.children) node.parent = null;
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (this.parent) this.parent.children = this.parent.children.filter((node) => node !== this);
      this.parent = null;
    }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    addEventListener(name: string, callback: (event: { type: string; preventDefault(): void }) => unknown) { this.listeners.set(name, callback); }
    dispatch(name: string) { return this.listeners.get(name)?.({ type: name, preventDefault() {} }); }
    click() { return this.disabled ? undefined : this.dispatch("click"); }
  }
  document.createElement = (tag: string) => new Element(tag);
  return { document: Object.assign(document, { createElement: document.createElement! }), container: new Element("div") };
}

type El = ReturnType<typeof dom>["container"];
const all = (node: El): El[] => [node, ...node.children.flatMap(all)];
const text = (node: El) => all(node).map((item) => item.textContent).join(" ");
const button = (node: El, label: string) => all(node).find((item) => item.tag === "button" && item.textContent === label);

const binding = {
  host: "neuma@10.0.0.8",
  port: 3000,
  auth: "system" as const,
  localPort: 45100,
  workspaceId: "00000000-0000-4000-8000-000000000001",
  bindingId: "00000000-0000-4000-8000-000000000002",
  primary: false,
  remembered: false,
};

test("未绑定虚拟机时展示引导入口并触发打开虚拟机设置", async () => {
  const ui = dom();
  let openedSettings = 0;
  const view = createAgentCloudView({
    ...ui,
    api: {
      status: async () => ({ canRemember: true, receiving: false, binding: null, local: [], online: null }),
      reconnect: async () => { throw new Error("unexpected"); },
      deploy: async () => { throw new Error("unexpected"); },
    },
    onOpenVmSettings: () => { openedSettings++; },
  });
  await view.show("brief");
  assert.match(text(ui.container), /未绑定云端/);
  button(ui.container, "前往绑定虚拟机")!.click();
  assert.equal(openedSettings, 1);
});

test("离线缓存展示上次同步版本并支持系统 SSH 免密原地重连与部署", async () => {
  const ui = dom();
  const events: string[] = [];
  let current: VmView = {
    canRemember: true,
    receiving: false,
    binding,
    local: [{ id: "brief", name: "早报助手", revision: 1, blocked: "" }],
    online: null,
    cachedOnline: {
      syncedAt: Date.parse("2027-01-01T02:00:00Z"),
      configured: true,
      hostOnly: true,
      agents: [],
    },
  };
  const view = createAgentCloudView({
    ...ui,
    localPort: "3000",
    confirm: async () => true,
    api: {
      status: async () => structuredClone(current),
      reconnect: async (id) => {
        events.push("reconnect:" + id);
        current = {
          ...current,
          online: { port: 45100, configured: false, hostOnly: true, agents: [] },
        };
        return structuredClone(current);
      },
      deploy: async (_bindingId, id, revision) => {
        events.push(`deploy:${id}:${revision}`);
        current = {
          ...current,
          online: {
            port: 45100,
            configured: false,
            hostOnly: true,
            agents: [{ id, name: "早报助手", revision, blocked: "", activity: "idle" }],
          },
        };
        return structuredClone(current);
      },
    },
    onOpenSchedule: (id) => events.push("schedule:" + id),
  });

  await view.show("brief");
  assert.match(text(ui.container), /云端未连接/);
  await button(ui.container, "立即连接")!.click();
  assert.equal(events[0], "reconnect:" + binding.bindingId);
  assert.match(text(ui.container), /尚未配置模型/);
  assert.match(text(ui.container), /仅本机/);

  await button(ui.container, "部署到云端")!.click();
  assert.equal(events[1], "deploy:brief:1");
  assert.match(text(ui.container), /云端 v1/);
  button(ui.container, "设云端定时任务")!.click();
  assert.equal(events[2], "schedule:brief");
});

test("本机版本高于云端时高亮升级，云端忙碌时禁用升级，纯托管节点不渲染卡片", async () => {
  const ui = dom();
  let snapshot: VmView = {
    canRemember: true,
    receiving: false,
    binding,
    local: [{ id: "brief", name: "早报助手", revision: 2, blocked: "" }],
    online: {
      port: 45100,
      configured: true,
      hostOnly: true,
      agents: [{ id: "brief", name: "早报助手", revision: 1, blocked: "", activity: "running" }],
    },
  };
  const view = createAgentCloudView({
    ...ui,
    confirm: async () => true,
    api: {
      status: async () => structuredClone(snapshot),
      reconnect: async () => structuredClone(snapshot),
      deploy: async () => structuredClone(snapshot),
    },
  });

  await view.show("brief");
  assert.match(text(ui.container), /可升级 · v1 → v2/);
  const upgradeBusy = button(ui.container, "升级至版本 2")!;
  assert.equal(upgradeBusy.disabled, true);

  snapshot = {
    ...snapshot,
    online: {
      port: 45100,
      configured: true,
      hostOnly: true,
      agents: [{ id: "brief", name: "早报助手", revision: 1, blocked: "", activity: "idle" }],
    },
  };
  view.sync(snapshot);
  assert.equal(button(ui.container, "升级至版本 2")!.disabled, false);

  view.sync({ ...snapshot, hostOnly: true });
  assert.equal(ui.container.children.length, 0);
});

test("云端对外接口支持远程签发一次性 Key、复制本机与跨机 MCP 配置及停用撤销", async () => {
  const ui = dom();
  const copied: string[] = [];
  const fakeToken = "K".repeat(43);
  let enabled = false;
  const makeView = (token?: string): VmView => ({
    canRemember: true,
    receiving: false,
    binding,
    local: [{ id: "brief", name: "早报助手", revision: 1, blocked: "" }],
    online: {
      port: 45100,
      configured: true,
      hostOnly: true,
      publicUrl: "https://agents.example.com",
      agents: [{
        id: "brief",
        name: "早报助手",
        revision: 1,
        blocked: "",
        activity: "idle",
        gateway: {
          enabled,
          status: enabled ? "running" : "disabled",
          actionIds: enabled ? ["summarize"] : [],
          conversationEnabled: enabled,
          availableDeliveryVersion: "v1",
          availableConversationVersion: "v1",
          availableActions: [{ id: "summarize", title: "生成摘要" }],
        },
      }],
    },
    ...(token ? { gatewayToken: token } : {}),
  });

  const view = createAgentCloudView({
    ...ui,
    localPort: "3000",
    clipboard: { writeText: async (value) => { copied.push(value); } },
    confirm: async () => true,
    api: {
      status: async () => makeView(),
      reconnect: async () => makeView(),
      deploy: async () => makeView(),
      configureGateway: async (_bindingId, _id, actionIds, includeConversation) => {
        assert.deepEqual(actionIds, ["summarize"]);
        assert.equal(includeConversation, true);
        enabled = true;
        return makeView(fakeToken);
      },
      revokeGateway: async () => {
        enabled = false;
        return makeView();
      },
    },
  });

  await view.show("brief");
  assert.match(text(ui.container), /云端对外接口（API \/ MCP）/);
  await button(ui.container, "开启云端接口")!.click();
  assert.match(text(ui.container), /http:\/\/127\.0\.0\.1:3000\/cloud\/gateway\/mcp\/brief/);
  assert.match(text(ui.container), /https:\/\/agents\.example\.com\/gateway\/mcp\/brief/);

  await button(ui.container, "复制本机 MCP 配置")!.click();
  await button(ui.container, "复制跨机 MCP 配置")!.click();
  assert.equal(copied.length, 2);
  assert.match(copied[0]!, /127\.0\.0\.1:3000\/cloud\/gateway\/mcp\/brief/);
  assert.match(copied[0]!, new RegExp(`Bearer ${fakeToken}`));
  assert.match(copied[1]!, /https:\/\/agents\.example\.com\/gateway\/mcp\/brief/);

  await button(ui.container, "停用云端接口")!.click();
  assert.match(text(ui.container), /已停用/);
  assert.equal(button(ui.container, "复制跨机 MCP 配置"), undefined);
});
