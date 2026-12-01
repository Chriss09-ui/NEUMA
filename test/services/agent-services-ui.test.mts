import { applicationApiFixture } from "../helpers/ui-api-fixture.mjs";
import type { ApplicationApi, ServicesResult } from "../../public/ui-api-types.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createServiceView } from "../../public/agent-services.js";
import { createApplicationApi } from "../../public/application-api.js";
import { validateActionValue } from "../../src/applications/application-contract.mjs";
import type { ValueSchema } from "../../public/ui-types.js";

function dom() {
  const document: {hidden:boolean;activeElement?:Element;createElement?:(tag:string)=>Element} = { hidden: false };
  class Element {
declare tag: string;
declare className: string;
declare parent: Element | null;
declare type: string;
declare step: string;
declare placeholder: string;
declare readOnly: boolean;
declare autocomplete: string;
    constructor(tag: string) {
      this.tag = tag;
      if (tag === "textarea") Object.defineProperty(this, "type", { get: () => "textarea" });
    }
    children: Element[] = []; attributes = new Map(); listeners = new Map<string,(event:{type:string;preventDefault():void})=>unknown>(); value = ""; checked = false; hidden = false; disabled = false; textContent = "";
    get parentElement() { return this.parent; }
    append(...nodes: Element[]) { for (const node of nodes) { node.remove(); node.parent = this; this.children.push(node); } }
    replaceChildren(...nodes: Element[]) { for (const node of this.children) node.parent = null; this.children = []; this.append(...nodes); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((node: Element) => node !== this); this.parent = null; }
    setAttribute(name:string,value:string) { this.attributes.set(name, value); }
    addEventListener(name:string,callback:(event:{type:string;preventDefault():void})=>unknown) { this.listeners.set(name, callback); }
    dispatch(name: string) { return this.listeners.get(name)?.({ type: name, preventDefault() {} }); }
    click() { return this.disabled ? undefined : this.dispatch("click"); }
    focus() { document.activeElement = this; }
  }
  document.createElement = (tag: string) => new Element(tag);
  return { document: Object.assign(document, {createElement: document.createElement!}), container: new Element("div") };
}
type ServiceElement = ReturnType<typeof dom>["container"];
const all = (node: ServiceElement): ServiceElement[] => [node, ...node.children.flatMap(all)];
const visible = (node: ServiceElement): ServiceElement[] => node.hidden ? [] : [node, ...node.children.flatMap(visible)];
const text = (node: ServiceElement) => all(node).map((item) => item.textContent).join(" ");
const control = (node: ServiceElement, label: string) => all(node).find((item) => item.tag === "button" && item.textContent === label)!;
const data = (): ServicesResult => ({ environment: { managed: { available: true, javascript: { available: true }, python: { available: false } }, docker: { available: false } },
  service: { language: "python", host: "managed", operations: [{ id: "search", title: "查询资料" }] }, deliveryVersion: "v1", workers: [],
  history: [{ deliveryVersion: "v1", active: true }], gateway: { enabled: false, actionIds: [] }, workflowTasks: [] });

function setup(api: Partial<ApplicationApi> = {}) {
  const ui = dom(); let snapshot = data(); const calls: unknown[][] = [];
  const view = createServiceView({ ...ui, schedule: () => 1, unschedule() {}, api: applicationApiFixture({
    services: async () => structuredClone(snapshot), prepareService: async (...args) => calls.push(["prepare", ...args]),
    startService: async (...args) => calls.push(["start", ...args]), ...api,
  }) });
  return { ...ui, view, calls, snapshot: (value: ServicesResult) => { snapshot = value; } };
}

test("首次读取失败时仅显示错误和重试入口，重试后显示实际权限", async () => {
  let available = false;
  const ui = setup({ services: async () => { if (!available) throw new Error("暂时无法读取"); return data(); } });
  await ui.view.show("agent");
  assert.ok(visible(ui.container).some(item => item.textContent === "暂时无法读取"));
  assert.ok(!visible(ui.container).some(item => item.type === "checkbox"));
  available = true; await control(ui.container, "重新读取").click();
  assert.ok(visible(ui.container).some(item => item.type === "checkbox"));
  assert.ok(!visible(ui.container).includes(control(ui.container, "重新读取"))); ui.view.hide();
});

test("运行页面展示真实环境，普通功能不会要求先安装Docker", async () => {
  const ui = setup(); await ui.view.show("agent");
  assert.match(text(ui.container), /Python/); assert.match(text(ui.container), /Docker（可选）/);
  const prepare = all(ui.container).find((item) => item.tag === "button" && item.textContent === "准备环境" && !item.disabled);
  await prepare!.click(); assert.deepEqual(ui.calls[0], ["prepare", "agent", "python", "managed"]);
  await control(ui.container, "启动").click(); assert.deepEqual(ui.calls[1], ["start", "agent", "v1"]); ui.view.hide();
});

test("按实际交付显示启停、记录和版本恢复，保留所选历史版本", async () => {
  const restored: string[] = [];
  const ui = setup({ rollbackService: async (_id, version) => { restored.push(version); } });
  const empty = data(); empty.service = undefined; empty.history = []; empty.deliveryVersion = undefined;
  ui.snapshot(empty); await ui.view.show("agent");
  const titles = () => visible(ui.container).map(item => item.textContent);
  for (const title of ["启动", "恢复所选版本", "运行记录"]) assert.ok(!titles().includes(title), title);
  assert.ok(titles().some(value => /暂无.*服务/.test(value)));
  const archived = { ...empty, history: [{ deliveryVersion: "v0", active: false }] };
  ui.snapshot(archived); await ui.view.reload();
  const select = visible(ui.container).find(item => item.tag === "select")!;
  assert.equal(select.value, "v0");
  const versions = data(); versions.history!.push(...archived.history);
  ui.snapshot(versions); await ui.view.reload();
  assert.ok(titles().includes("运行记录")); assert.match(text(select), /当前 · v1/);
  assert.equal(select.value, "v0");
  await control(ui.container, "恢复所选版本").click(); assert.deepEqual(restored, ["v0"]);
  ui.snapshot(data()); await ui.view.reload();
  assert.equal(select.value, "v1");
  assert.equal(control(ui.container, "启动").disabled, false); ui.view.hide();
});

test("后台状态更新保留未保存的动作选择和焦点", async () => {
  const ui = setup(); await ui.view.show("agent");
  const checkbox = visible(ui.container).find((item) => item.type === "checkbox"); checkbox!.checked = true; checkbox!.focus(); checkbox!.dispatch("change");
  await ui.view.reload();
  assert.equal(visible(ui.container).find((item) => item.type === "checkbox"), checkbox); assert.equal(checkbox!.checked, true);
  assert.equal(ui.document.activeElement, checkbox); ui.view.hide();
});

test("勾选权限才可开启接口，已开启时提供更新和停用，撤销后收起地址", async () => {
  const calls: unknown[][] = [], snapshot = data();
  const endpoints = { apiUrl: "http://127.0.0.1:8000/v1", mcpUrl: "http://127.0.0.1:8000/mcp" };
  let failNextRead = false;
  const ui = setup({
    services: async () => {
      if (failNextRead) { failNextRead = false; throw new Error("状态读取失败"); }
      return structuredClone(snapshot);
    },
    configureGateway: async (...args) => {
      calls.push(args); snapshot.gateway = { enabled: true, actionIds: args[1], deliveryVersion: "v1", ...endpoints };
      failNextRead = true; return { token: "fixture-token" };
    },
    revokeGateway: async () => { snapshot.gateway = { enabled: false, actionIds: [], ...endpoints }; },
  });
  await ui.view.show("agent");
  const open = control(ui.container, "开启接口");
  assert.equal(open.disabled, true); assert.ok(!visible(ui.container).includes(control(ui.container, "停用接口")));
  const checkbox = visible(ui.container).find((item) => item.type === "checkbox"); checkbox!.checked = true; checkbox!.dispatch("change");
  assert.equal(open.disabled, false); await open.click(); assert.deepEqual(calls, [["agent", ["search"], "v1"]]);
  const token = visible(ui.container).find(item => item.type === "password");
  assert.equal(token?.value, "fixture-token", "开启成功后，即使状态刷新失败也应能复制本次令牌");
  await ui.view.reload();
  assert.ok(visible(ui.container).includes(control(ui.container, "更新接口")));
  assert.ok(visible(ui.container).some(item => item.textContent === endpoints.mcpUrl));
  ui.view.hide(); assert.equal(token!.value, ""); await ui.view.show("agent"); assert.equal(token!.value, "");
  await control(ui.container, "停用接口").click();
  assert.ok(!visible(ui.container).some(item => item.textContent.includes(endpoints.apiUrl)));
  assert.equal(control(ui.container, "开启接口").disabled, true); ui.view.hide();
});

test("纯对话智能体可单独授权，刷新保留用户选择", async () => {
  const calls: unknown[][] = [];
  const ui = setup({ configureGateway: async (...args) => { calls.push(args); return {}; } });
  ui.snapshot({ conversationVersion: "runtime-v1", actions: [], gateway: { enabled: false } });
  await ui.view.show("weekly");
  const choice = visible(ui.container).find(item => item.type === "checkbox")!;
  assert.equal(choice.checked, false);
  choice.checked = true; choice.dispatch("change"); await ui.view.reload();
  assert.equal(choice.checked, true);
  await control(ui.container, "开启接口").click();
  assert.deepEqual(calls, [["weekly", [], "runtime-v1", "runtime-v1"]]);
  ui.view.hide();
});

test("切换智能体后迟到状态不能替换当前面板，迟到令牌不再显示", async () => {
  let release: (value: ServicesResult | PromiseLike<ServicesResult>) => void, tokenRelease: (value: { token?: string | undefined; } | PromiseLike<{ token?: string | undefined; }>) => void;
  const ui = setup({ services: async (id: string) => id === "old" ? new Promise((resolve) => { release = resolve; }) : data(),
    configureGateway: async () => new Promise((resolve) => { tokenRelease = resolve; }) });
  const old = ui.view.show("old"); await ui.view.show("new"); const root = ui.container.children[0]; release!(data()); await old;
  assert.equal(ui.container.children[0], root);
  const checkbox = visible(ui.container).find((item) => item.type === "checkbox"); checkbox!.checked = true; checkbox!.dispatch("change");
  const pending = control(ui.container, "开启接口").click(); ui.view.hide(); tokenRelease!({ token: "late-token" }); await pending;
  await ui.view.show("new"); assert.equal(all(ui.container).find((item) => item.type === "password")!.value, ""); ui.view.hide();
});

test("等待输入的流程按字段填写并使用当前版本继续，刷新不丢输入", async () => {
  const calls: Parameters<ApplicationApi["resumeTask"]>[] = [], ui = setup({ resumeTask: async (...args: Parameters<ApplicationApi["resumeTask"]>) => calls.push(args) });
  const snapshot = data(); snapshot.workflowTasks = [{ id: "task", version: 4, status: "waiting_input", waiting: { prompt: "请补充范围", inputSchema: { type: "object", properties: { range: { type: "string", title: "处理范围" } } } } }];
  ui.snapshot(snapshot); await ui.view.show("agent");
  const field = visible(ui.container).find((item) => item.tag === "textarea");
  assert.ok(field, "等待文本输入时应能看到可填写的文本框"); field.value = "最近一周"; field!.focus(); await ui.view.reload();
  assert.equal(field!.value, "最近一周"); assert.equal(ui.document.activeElement, field);
  await all(ui.container).find((item) => item.tag === "form")!.dispatch("submit");
  assert.equal(calls[0]![0], "agent"); assert.equal(calls[0]![1], "task"); assert.deepEqual(calls[0]![2], { range: "最近一周" }); assert.equal(calls[0]![3], 4); ui.view.hide();
});

test("数组表单增删后保留数字类型与顺序，刷新保留草稿并通过真实输入校验", async t => {
  const schema: ValueSchema = { type: "array", items: { type: "number" }, minItems: 1, maxItems: 3 };
  const inputs: unknown[] = [], ui = setup({ resumeTask: async (_id, _taskId, value) => { validateActionValue(value, schema); inputs.push(value); } });
  t.after(() => ui.view.hide());
  const snapshot = data(); snapshot.workflowTasks = [{ id: "task", version: 4, status: "waiting_input", waiting: { inputSchema: schema } }];
  ui.snapshot(snapshot); await ui.view.show("agent");
  const form = all(ui.container).find(item => item.tag === "form")!, add = control(form, "添加一项");
  assert.ok(add, "数组需要能够逐项填写");
  for (const value of [1.25, 9.5, 2.75]) {
    await add.click(); all(form).filter(item => item.type === "number").at(-1)!.value = String(value);
  }
  assert.equal(add.disabled, true, "不能超过数组的条数上限");
  const remove = all(form).filter(item => item.tag === "button" && item.textContent === "移除此项")[1]!;
  await remove.click(); assert.equal(add.disabled, false);
  const field = all(form).find(item => item.type === "number")!; field.focus(); await ui.view.reload();
  assert.equal(ui.document.activeElement, field); assert.equal(field.value, "1.25");
  assert.equal(field.step, "any", "小数输入不能被浏览器默认的整数步长拒绝");
  await form.dispatch("submit"); assert.deepEqual(inputs, [[1.25, 2.75]]);
});

test("同结构的下一步使用空表单，同一步状态刷新保留答案", async () => {
  const ui = setup(), snapshot = data();
  const waiting = { stepId: "quantity", inputSchema: { type: "integer" as const } };
  snapshot.workflowTasks = [{ id: "task", version: 1, status: "waiting_input", waiting }];
  ui.snapshot(snapshot); await ui.view.show("agent");
  const field = () => visible(ui.container).find(item => item.type === "number")!;
  field().value = "42"; await ui.view.reload(); assert.equal(field().value, "42");
  waiting.stepId = "budget"; await ui.view.reload();
  assert.equal(field().value, ""); ui.view.hide();
});

test("可选字段能省略或提交显式零和 false", async () => {
  const schema: ValueSchema = { type: "object", required: [], additionalProperties: false,
    properties: { limit: { type: "integer", minimum: 1 }, offset: { type: "integer" }, archive: { type: "boolean" } } };
  const inputs: unknown[] = [], ui = setup({ resumeTask: async (_id, _task, input) => { validateActionValue(input, schema); inputs.push(input); } });
  const snapshot = data(); snapshot.workflowTasks = [{ id: "task", version: 1, status: "waiting_input", waiting: { inputSchema: schema } }];
  ui.snapshot(snapshot); await ui.view.show("agent");
  const form = visible(ui.container).find(item => item.tag === "form")!;
  await form.dispatch("submit"); assert.deepEqual(inputs, [{}]);
  for (const key of ["offset", "archive"]) {
    const toggle = visible(form).find(item => item.tag === "label" && item.textContent.includes(key))!.children[0]!;
    toggle.checked = true; toggle.dispatch("change");
  }
  visible(form).find(item => item.type === "number")!.value = "0";
  await form.dispatch("submit"); assert.deepEqual(inputs[1], { offset: 0, archive: false }); ui.view.hide();
});

test("对象数组逐项填写嵌套字段，布尔、枚举和空值保持原类型", async t => {
  const schema: ValueSchema = { type: "array", items: { type: "object", properties: {
    count: { type: "integer" }, enabled: { type: "boolean" }, category: { type: "string", enum: ["a", "b"] }, empty: { type: "null" },
    tags: { type: "array", items: { type: "string" } },
  }, required: ["count", "enabled", "category", "empty", "tags"], additionalProperties: false } };
  const inputs: unknown[] = [], ui = setup({ resumeTask: async (_id, _taskId, value) => { validateActionValue(value, schema); inputs.push(value); } });
  t.after(() => ui.view.hide());
  const snapshot = data(); snapshot.workflowTasks = [{ id: "task", version: 4, status: "waiting_input", waiting: { inputSchema: schema } }];
  ui.snapshot(snapshot); await ui.view.show("agent");
  const form = all(ui.container).find(item => item.tag === "form")!, add = control(form, "添加一项");
  assert.ok(add, "对象数组需要能够逐项填写"); await add.click();
  const field = (title: string) => all(form).find(item => item.tag === "label" && item.textContent === title)!.children[0]!;
  field("count").value = "2"; field("enabled").checked = true; field("category").value = '"b"';
  const tags = all(form).find(item => item.tag === "fieldset" && item.children[0]?.textContent === "tags")!;
  await control(tags, "添加一项").click(); all(tags).find(item => item.tag === "textarea")!.value = "保留文字";
  await form.dispatch("submit"); assert.deepEqual(inputs, [[{ count: 2, enabled: true, category: "b", empty: null, tags: ["保留文字"] }]]);
});

test("不确定外部结果的流程必须显式核实，重试发送独立resolution", async () => {
  const calls: Parameters<ApplicationApi["resumeTask"]>[] = [], ui = setup({ resumeTask: async (...args: Parameters<ApplicationApi["resumeTask"]>) => calls.push(args) }); const snapshot = data();
  snapshot.workflowTasks = [{ id: "task", version: 7, status: "needs_review", waiting: { stepId: "send", index: 2, outputSchema: { type: "string" } } }];
  ui.snapshot(snapshot); await ui.view.show("agent"); const form = all(ui.container).find((item) => item.tag === "form");
  await form!.dispatch("submit"); assert.equal(calls.length, 0);
  const choice = all(form!).find((item) => item.tag === "select"); choice!.value = "retry"; choice!.dispatch("change"); await form!.dispatch("submit");
  assert.equal(calls[0]![2], undefined); assert.deepEqual(calls[0]![5], { stepId: "send", index: 2, outcome: "retry", explicitlyApproved: true });
  snapshot.workflowTasks = [{ id: "task", version: 9, status: "interrupted", waiting: { stepId: "send", prompt: "已保存上次提交的内容" } }];
  ui.snapshot(snapshot); await ui.view.reload(); await form!.dispatch("submit");
  assert.equal(calls[1]![2], undefined); assert.equal(calls[1]![5], undefined); assert.equal(calls[1]![3], 9); ui.view.hide();
});

test("服务API绑定交付版本，撤销和继续流程走约定入口", async () => {
  const calls: (RequestInit & {path:string})[] = []; const api = createApplicationApi(async (path, options) => { calls.push({ path, ...options }); return Response.json({}); });
  await api.startService("a", "delivery"); await api.revokeGateway("a");
  await api.resumeTask("a", "task", undefined, 7, "request", { stepId: "one", index: 0, outcome: "retry", explicitlyApproved: true });
  assert.equal(calls[0]!.path, "/api/agents/a/services/start"); assert.deepEqual(JSON.parse(String(calls[0]!.body)), { deliveryVersion: "delivery" });
  assert.equal(calls[1]!.method, "DELETE"); assert.equal(calls[1]!.path, "/api/agents/a/gateway");
  const resume = JSON.parse(String(calls[2]!.body)); assert.equal("input" in resume, false); assert.equal(resume.expectedVersion, 7); assert.equal(resume.resolution.outcome, "retry");
  await api.configureGateway("a", ["search"], "delivery");
  assert.deepEqual(JSON.parse(String(calls[3]!.body)), { actionIds: ["search"], deliveryVersion: "delivery" });
});
