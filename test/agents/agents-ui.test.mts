import { observeOperation } from "../../public/operation-view.js";
import { layoutFlowchart } from "../../public/flowchart-layout.js";
import { splitFlowchartReply } from "../../public/flowchart-data.js";
import { createFlowchart } from "../../public/flowchart.js";
import { formatQuotedMessage, normalizeChatQuotes } from "../../public/chat-quotes.js";
import type { Flowchart } from "../../public/flowchart-data.js";
import { operationApiFixture } from "../helpers/operation-api-fixture.mjs";
import { pageElement } from "../../public/page-elements.js";
import type { Confirmation } from "../../public/confirm-dialog.js";
import { errorInfo, objectFields } from "../../public/ui-types.js";
import type { ConversationRecord, Message, RuntimeState, StreamEvent, AgentProfile } from "../../public/ui-types.js";
import type { HistoryItem } from "../../public/agent-conversations.js";
import type { RuntimeChanged } from "../../public/browser-events.js";

interface HarnessBody {
  kind?:string; id:string; name:string; agentId:string; sessionId:string; draft:{goal:{value:string;source:string}};
  message:string; history:Message[]; messages:Message[]; attachments:{id:string}[];
  architectureRepair?:unknown; expectedVersion:number; mutationId:string; importOnly?:boolean; inputDraft?:string;
  size:number; type:string; continuation?:unknown; cancel?:boolean; resume?:unknown;
  applicationContext: {revision:number;snapshot:{values:Record<string,string>}};
}
interface HarnessRecord extends Partial<ConversationRecord> { id:string; agentId:string; deletedAt?:string }
interface HarnessOptions {
  turn?: (body:HarnessBody, options:RequestInit)=>Response|Promise<Response>;
  build?: (body:HarnessBody, options:RequestInit)=>Response|Promise<Response>;
  develop?: (body:HarnessBody, options:RequestInit, path:string)=>Response|Promise<Response>;
  cancelDevelopment?: (path:string)=>Response|Promise<Response>;
  cancelBuild?: (path:string)=>Response|Promise<Response>;
  inspect?: (path:string)=>Response|Promise<Response>;
  profiles?: ()=>Response|Promise<Response>;
  conversationRequest?: (path:string,body:HarnessBody,options:RequestInit)=>Response|Promise<Response>|undefined;
  historyRequest?: (path:string,body:HarnessBody,options:RequestInit)=>Response|Promise<Response>|undefined;
  attachmentRequest?: (path:string,body:HarnessBody,options:RequestInit)=>Response|Promise<Response>|undefined;
  savedConversations?: Map<string,{schemaVersion:number;messages:Message[]}>;
  records?: Map<string,HarnessRecord>; stored?: Map<string,string>; clock?:number;
  confirm?: (options: Confirmation) => boolean | Promise<boolean>;
  initialItems?: (typeof requirements[number] & {profile?:Partial<AgentProfile>})[]; initialAgentId?:string|null;
}
interface FixtureEvent {
  type:string; target?:object; currentTarget?:object; bubbles?:boolean; cancelBubble?:boolean; defaultPrevented?:boolean;
  preventDefault?:()=>void; stopPropagation?:()=>void;
  detail?: Record<string,unknown>; dataTransfer?: {files:File[]}; ctrlKey?:boolean; key?:string; repeat?:boolean;
}
import test from "node:test";
import { createQueuePanel, mergeQueue } from "../../public/conversation-queue.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import * as state from "../../public/state.js";
import { avatarColors, avatarIcon, installAvatarMotion, renderAgentAvatar, resolveAgentAvatar, setAgentAvatarActivity } from "../../public/agent-avatar.js";
import { conversationDate } from "../../public/group-view.js";
import { createSidebarHistory } from "../../public/sidebar-history.js";
import { activateApplicationContext, setApplicationContext, releaseApplicationContext, getApplicationContext } from "../../public/application-context.js";
import { activeApplicationResult } from "../helpers/active-application.mjs";
import type { DisplayAgent } from "../../public/ui-types.js";

const source = (await Promise.all(["chat-quote-view.js", "chat-ui.js", "agent-runtime.js", "agent-details-view.js", "agent-build-view.js", "agent-conversations.js", "agent-attachments.js", "agents.js"].map((file) =>
  readFile(new URL(`../../public/${file}`, import.meta.url), "utf8")))).map((text) =>
  text.replace(/^import [\s\S]*?;\n/gm, "").replace(/^export /gm, "")).join("\n");
const settle = () => new Promise(setImmediate);

test("失败阶段的修复按钮携带当前授权，普通加载不调用模型，二次耗尽禁止重复生成", async () => {
  const architectureRepair = { version: 6, checkpointHash: "a".repeat(64), stageKey: "demo_generation" };
  const saved = { agent: null, architecture: architecture({ version: 6, status: "failed", delivery: "blocked",
    designRecovery: { status: "available", request: architectureRepair, message: "步骤尚未覆盖计算组件，已保存两个模块。" } }) };
  const ui = await setup({ inspect: () => Response.json(saved), build: (body) => {
    assert.deepEqual(body.architectureRepair, architectureRepair);
    return Response.json({ agent: null, architecture: { ...saved.architecture,
      designRecovery: { status: "blocked", message: "本次修复额度已耗尽，已完成成果保留。" } } });
  } });
  assert.equal(ui.requests.some(request => request.path.endsWith("/operations") && request.body?.kind === "build"), false);
  assert.equal(ui.get("agent-build").textContent, "修复未完成阶段（最多2轮）");
  assert.match(treeText(ui.get("agent-making-content")), /计算组件/u);
  await ui.get("agent-build").click();
  assert.equal(ui.requests.filter(request => request.path.endsWith("/operations") && request.body?.kind === "build").length, 1);
  assert.equal(ui.get("agent-build").disabled, true);
  await ui.emit("neuma:agent-build", { id: "one" });
  assert.equal(ui.requests.filter(request => request.path.endsWith("/operations") && request.body?.kind === "build").length, 1);
});

test("修订请求被前置拒绝后展示本次原因，读取旧恢复记录仍保留修订入口，新构建清除旧错误", async () => {
  const failure = "原方案与独立评审来源不能完整核验";
  const architectureRepair = { kind: "review_revision", version: 20, checkpointHash: "a".repeat(64) };
  const saved = { agent: null, architecture: architecture({ version: 20, status: "failed", delivery: "blocked",
    designRecovery: { status: "available", actionLabel: "按评审修订（最多3轮）", request: architectureRepair,
      message: "完整方案和评审意见已保存，可按评审修订。" } }) };
  let attempts = 0, finish: () => void;
  const ui = await setup({ inspect: () => Response.json(saved), build: (body) => {
    assert.deepEqual(body.architectureRepair, architectureRepair);
    if (++attempts === 1) return Response.json({ error: failure }, { status: 400 });
    return new Promise(resolve => { finish = () => resolve(Response.json(readyResult(definition("one", 2)))); });
  } });
  await ui.get("agent-build").click();
  assert.equal(ui.requests.filter(request => request.path === "/api/agents/one").length, 2, "失败后实际重新读取旧记录");
  assert.equal(ui.runtime().architecture!.version, 20);
  assert.match(treeText(ui.get("agent-making-content")), new RegExp(failure));
  assert.equal(ui.get("agent-build").textContent, "按评审修订（最多3轮）");
  assert.equal(ui.get("agent-build").disabled, false);
  const pending = ui.get("agent-build").click(); await settle();
  assert.equal(ui.runtime().buildError, "");
  assert.doesNotMatch(treeText(ui.get("agent-making-content")), new RegExp(failure));
  finish!(); await pending;
  assert.equal(ui.runtime().status, "ready"); assert.equal(ui.runtime().buildError, "");
});

test("需求变化清除上次构建失败，不让旧修订错误污染新需求", async () => {
  const failure = "旧候选来源无法核验";
  const saved = { agent: null, architecture: architecture({ status: "failed", delivery: "blocked",
    designRecovery: { status: "available", message: "可继续修订。" } }) };
  const ui = await setup({ inspect: () => Response.json(saved), build: () => Response.json({ error: failure }, { status: 400 }) });
  await ui.get("agent-build").click();
  assert.equal(ui.runtime().buildError, failure);
  await ui.emit("neuma:agents-changed", { items: requirements.map(agent => agent.id === "one"
    ? { ...agent, draft: { ...agent.draft, goal: { value: "新需求" } } } : agent), busy: false });
  assert.equal(ui.runtime().buildError, "");
  assert.doesNotMatch(treeText(ui.get("agent-making-content")), new RegExp(failure));
});

test("发送时冻结当前页面参考，新一轮读取新参数，其他Agent不携带该页面", async () => {
  const ui = await setup();
  const instance = { instanceId: "dashboard-page", deliveryVersion: "dashboard-v1" };
  activateApplicationContext("one", instance);
  try {
    setApplicationContext("one", instance.instanceId, { viewId: "overview", title: "经营看板", summary: "当前收入", selection: null, values: { period: "month" } });
    await ui.submit("解释当前指标");
    const first = ui.requests.find((entry) => entry.path === "/api/agents/turn")!.body;
    assert.equal(first.applicationContext.snapshot.values.period, "month");
    setApplicationContext("one", instance.instanceId, { viewId: "overview", title: "经营看板", summary: "当前收入", selection: null, values: { period: "year" } });
    await ui.submit("现在呢");
    assert.equal(ui.requests.filter((entry) => entry.path === "/api/agents/turn").at(-1)!.body.applicationContext.revision, 2);
    assert.equal(first.applicationContext.snapshot.values.period, "month");
    await ui.route("two"); await ui.submit("你好");
    assert.equal(ui.requests.filter((entry) => entry.path === "/api/agents/turn").at(-1)!.body.applicationContext, undefined);
  } finally { releaseApplicationContext("one", instance.instanceId); }
});

test("未发送的新会话草稿同步备份，重建整个控制器后恢复，成功发送不再恢复已发文字", async () => {
  const stored = new Map(), records = new Map(), ui = await setup({ stored, records });
  const cid = ui.item().id;
  ui.get("agent-message").value = "保留的输入草稿";
  await ui.get("agent-message").dispatchEvent({ type: "input" });
  const refreshed = await setup({ stored, records });
  assert.equal(refreshed.item().id, cid);
  assert.equal(refreshed.get("agent-message").value, "保留的输入草稿");
  assert.equal(refreshed.history().length, 0, "仅有草稿不能生成已发送历史");
  await refreshed.submit("保留的输入草稿");
  const sent = await setup({ stored, records });
  assert.equal(sent.item().id, cid);
  assert.equal(sent.get("agent-message").value, "");
  assert.equal(sent.item().messages[0]!.content, "保留的输入草稿");
  assert.equal(refreshed.requests.filter(entry => entry.path.includes("/conversations/")).some(entry => entry.body?.inputDraft !== undefined), false);
});

test("已有历史与未发送新会话各自恢复草稿，Agent快速切换隔离，空白覆盖旧值", async () => {
  const stored = new Map(), records = new Map(), ui = await setup({ stored, records });
  await ui.submit("已有历史"); const previous = ui.item().id;
  ui.get("agent-message").value = "历史里的下一条"; await ui.get("agent-message").dispatchEvent({ type: "input" });
  await ui.sidebar().newChat.click(); const blank = ui.item().id;
  ui.get("agent-message").value = "新会话还没发送"; await ui.get("agent-message").dispatchEvent({ type: "input" });
  await ui.route("two"); ui.get("agent-message").value = "另一个Agent的草稿"; await ui.get("agent-message").dispatchEvent({ type: "input" });
  await Promise.all([ui.route("one"), ui.route("two")]);
  const refreshed = await setup({ stored, records });
  assert.equal(refreshed.item().id, blank); assert.equal(refreshed.get("agent-message").value, "新会话还没发送");
  await refreshed.select(previous); assert.equal(refreshed.get("agent-message").value, "历史里的下一条");
  refreshed.get("agent-message").value = ""; await refreshed.get("agent-message").dispatchEvent({ type: "input" });
  const cleared = await setup({ stored, records }); assert.equal(cleared.get("agent-message").value, "");
  await cleared.route("two"); assert.equal(cleared.get("agent-message").value, "另一个Agent的草稿");
});

test("发送期间输入下一条文字，回复完成与刷新不会清掉新草稿，删除会话同步清除", async () => {
  const stored = new Map(), records = new Map(); let finish: () => void;
  const ui = await setup({ stored, records, turn: (body) => new Promise(resolve => { finish = () => resolve(Response.json(completed(body))); }) });
  const pending = ui.submit("第一条已提交"); await settle();
  ui.get("agent-message").value = "等待回复时写的下一条"; await ui.get("agent-message").dispatchEvent({ type: "input" });
  finish!(); await pending;
  const refreshed = await setup({ stored, records });
  assert.equal(refreshed.get("agent-message").value, "等待回复时写的下一条");
  await refreshed.remove(refreshed.item().id);
  const removed = await setup({ stored, records }); assert.equal(removed.get("agent-message").value, "");
  assert.equal([...stored.values()].some(value => value.includes("等待回复时写的下一条")), false);
});

test("上传材料后可仅发送附件，消息和后续成功历史保存同一ID引用", async () => {
  const ui = await setup();
  ui.get("agent-attachment-input").files = [new File(["fixture"], "论文.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })];
  await ui.get("agent-attachment-input").dispatchEvent({ type: "change" });
  assert.equal(ui.get("agent-send").disabled, false);
  await ui.submit("");
  const request = ui.requests.find((entry) => entry.path === "/api/agents/turn");
  assert.equal(request!.body.message, "");
  assert.equal(request!.body.attachments.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(ui.item().messages[0]!.attachments)), request!.body.attachments);
  assert.equal(ui.item().title, "附件分析");
  assert.equal(ui.get("agent-attachment-list").hidden, true);
  await ui.submit("继续分析");
  const next = ui.requests.filter((entry) => entry.path === "/api/agents/turn").at(-1);
  assert.deepEqual(next!.body.history[0]!.attachments, request!.body.attachments);
});

test("上传忙碌阻止发送，新对话和切换Agent不接收旧上传的迟到标签", async () => {
  let release!: (value: Response | PromiseLike<Response>) => void;
  const ui = await setup({ attachmentRequest: (path, body) => body
    ? new Promise((done) => { release = done; }) : undefined });
  const original = ui.item();
  ui.get("agent-attachment-input").files = [new File(["fixture"], "原对话.pdf")];
  const uploading = ui.get("agent-attachment-input").dispatchEvent({ type: "change" });
  await settle(); assert.equal(ui.get("agent-send").disabled, true);
  await ui.sidebar().newChat.click();
  assert.equal(ui.get("agent-attachment-list").hidden, true);
  await ui.route("two");
  release!(Response.json({ attachment: { id: "material-late", name: "原对话.pdf", size: 7, mimeType: "application/pdf", kind: "pdf", status: "uploaded" } }));
  await uploading;
  assert.equal(ui.get("agent-attachment-list").hidden, true);
  assert.equal(ui.get("agent-send").disabled, false);
  assert.equal(ui.attachments().refs("one", original.id)[0].id, "material-late");
  assert.equal(ui.attachments().refs("two", ui.item("two").id).length, 0);
});

test("私聊历史可重建，退出后释放旧消息节点和无内容的会话", { skip: !globalThis.gc }, async () => {
  const ui = await setup(), rows: WeakRef<object>[] = [], blanks: WeakRef<HistoryItem>[] = [];
  for (let index = 0; index < 20; index++) {
    await ui.submit(`任务 ${index}`);
    rows.push(new WeakRef(ui.get("agent-messages").querySelector(".user")!));
    await ui.sidebar().newChat.click();
  }
  for (let index = 0; index < 1000; index++) {
    blanks.push(new WeakRef(ui.item()));
    await ui.sidebar().newChat.click();
  }
  await settle(); globalThis.gc!();
  assert.equal(rows.filter(ref => ref.deref()).length, 0);
  assert.ok(blanks.every(ref => !ref.deref() || ref.deref() === ui.item()));
  assert.equal(ui.history().length, 20);
  await ui.select(ui.history().find(item => item.title === "任务 0")!.id);
  assert.match(treeText(ui.get("agent-messages")), /任务 0/);
});

test("离开失败上传后能从侧栏返回草稿重试或放弃，并释放文件", async () => {
  let offline = true;
  const ui = await setup({ attachmentRequest: (_path, body) => offline && body ? Response.json({ error: "上传失败" }, { status: 503 }) : undefined });
  const drafts: string[] = [];
  const files: WeakRef<File>[] = [];
  const fileInput = ui.get("agent-attachment-input");
  for (let index = 0; index < 10; index++) {
    drafts.push(ui.item().id);
    fileInput.files = [new File([new Uint8Array(1024 * 1024)], `材料${index}.txt`)];
    files.push(new WeakRef(fileInput.files[0]!));
    await fileInput.dispatchEvent({ type: "change" });
    fileInput.files = [];
    await ui.sidebar().newChat.click();
  }
  assert.equal(ui.history().length, 0);
  if (!ui.sidebar().more.hidden) await ui.sidebar().more.click();
  const rowFor = (cid: string) => historyRows(ui).find(row => row.children[0]!.dataset.conversationId === cid)!;
  for (const id of drafts) assert.match(treeText(rowFor(id)), /草稿/);
  await rowFor(drafts[0]!).children[0]!.click();
  assert.match(treeText(ui.get("agent-attachment-list")), /材料0.txt/);
  offline = false;
  await treeNodes(ui.get("agent-attachment-list")).find(node => node.textContent === "重试")!.click();
  assert.equal(ui.attachments().state("one", drafts[0]!).items[0].file, null);
  await ui.sidebar().newChat.click();
  for (const id of drafts) {
    await rowFor(id).children[1]!.click();
    assert.match(treeText(ui.get("agent-history-delete")), /放弃草稿/);
    await ui.get("agent-history-delete").click();
    assert.equal(ui.confirmations.at(-1)!.action, "放弃草稿");
    assert.equal(ui.confirmations.at(-1)!.tone, "danger");
    assert.equal(ui.attachments().state("one", id).items.length, 0);
  }
  assert.equal(historyRows(ui).length, 0);
  assert.equal(ui.requests.some(request => request.path.endsWith("/remove")), false);
  // The fake transport records request bodies, including the original File.
  ui.requests.length = 0;
  if (globalThis.gc) {
    await settle(); globalThis.gc();
    assert.equal(files.filter(ref => ref.deref()).length, 0);
  }
});

test("纯附件任务失败后恢复原材料，重发复用失败消息并保留文件名", async () => {
  let requests = 0;
  const ui = await setup({ turn: (body) => ++requests === 1
    ? Response.json({ error: "模型暂时无法读取图片" }, { status: 502 }) : Response.json(completed(body)) });
  ui.get("agent-attachment-input").files = [new File(["fixture"], "现场照片.png", { type: "image/png" })];
  await ui.get("agent-attachment-input").dispatchEvent({ type: "change" });
  await ui.submit("");
  assert.equal(ui.item().messages[0]!.delivery, "failed");
  assert.match(treeText(ui.get("agent-attachment-list")), /现场照片\.png/);
  const original = ui.item().messages[0];
  await ui.submit("");
  assert.equal(ui.item().messages.length, 2);
  assert.equal(ui.item().messages[0], original);
  assert.equal(original!.delivery, "sent");
});

test("拖放上传后可从当前Agent已有材料再次选择，预览和下载使用只读地址", async () => {
  const ui = await setup();
  await ui.get("agent-chat-form").dispatchEvent({ type: "drop", preventDefault() {}, dataTransfer: { files: [new File(["fixture"], "资料.docx")] } });
  await ui.submit("分析资料");
  await ui.get("agent-attachment-pick").click();
  assert.match(treeText(ui.get("agent-material-list")), /资料\.docx/);
  const row = ui.get("agent-material-list").children[0];
  await row!.children[0]!.click();
  assert.match(treeText(ui.get("agent-material-preview")), /材料正文/);
  assert.match(ui.get("agent-material-download").href, /^\/api\/agents\/one\/attachments\/[A-Za-z0-9_-]+\/raw\?download=1$/);
  await row!.children[1]!.click();
  assert.equal(ui.attachments().refs("one", ui.item().id).length, 1);
  assert.equal(ui.get("agent-material-dialog").open, false);
});

test("附件和文字一起发送时，文件卡片始终位于文字气泡上方", async () => {
  const ui = await setup();
  ui.get("agent-attachment-input").files = [new File(["fixture"], "阅读材料.docx")];
  await ui.get("agent-attachment-input").dispatchEvent({ type: "change" });
  await ui.submit("请分析材料");
  const row = ui.get("agent-messages").querySelector(".user");
  assert.equal(row!.children[0]!.className, "message-attachments");
  assert.equal(row!.children[1]!.className, "bubble");
  const card = row!.children[0]!.children[0]; assert.match(card!.className, /attachment-card/);
  assert.match(treeText(card!), /阅读材料\.docx/);
  const preview = treeNodes(card!).find((node) => node.className.includes("attachment-card-open"));
  await preview!.click();
  assert.equal(ui.get("agent-material-dialog").open, true);
});

test("历史附件元数据迟到后更新当前文件卡片，切换Agent时不会串入名称", async () => {
  const record = () => ({ schemaVersion: 4, id: "restored-attachment", agentId: "one", title: "请阅读", saveVersion: 1,
    mutationId: "saved-material", createdAt: "2026-10-10T00:00:00.000Z", updatedAt: "2026-10-10T00:00:00.000Z",
    messages: [{ role: "user", content: "请阅读", delivery: "sent", revision: "1", attachments: [{ id: "material-saved" }] },
      { role: "assistant", content: "已分析", status: "complete", revision: "1" }] });
  for (const switchAgent of [false, true]) {
    let release!: (value: Response | PromiseLike<Response>) => void;
    const ui = await setup({ records: new Map([["one/restored-attachment", record()]]), attachmentRequest: (path) =>
      path === "/api/agents/one/attachments/material-saved" ? new Promise((done) => { release = done; }) : undefined });
    assert.equal(typeof release, "function");
    if (switchAgent) await ui.route("two");
    release!(Response.json({ attachment: { id: "material-saved", name: "恢复的研究材料.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", kind: "document", size: 512 } }));
    await settle();
    if (switchAgent) assert.doesNotMatch(treeText(ui.get("agent-messages")), /恢复的研究材料/);
    else {
      const row = ui.get("agent-messages").querySelector(".user");
      assert.equal(row!.children[0]!.className, "message-attachments");
      assert.match(treeText(row!.children[0]!), /恢复的研究材料\.docx/);
      assert.match(treeText(row!.children[0]!), /512\s*(?:B|bytes|字节)/);
    }
  }
});
let ids = 0;
const requirements = ["one", "two"].map((id, index) => ({ id, name: index ? "日报助手" : "会议助手", persisted: true,
  draft: { goal: { value: index ? "生成日报" : "整理会议", source: "user" } } }));
const definition = (id = "one", revision = 1) => ({ ...requirements.find((item) => item.id === id), status: "ready", revision,
  mode: "designed", architectureRef: { version: revision, candidateHash: `candidate-${revision}` } });
const architecture = (overrides = {}) => ({ agentId: "one", name: requirements[0]!.name, draft: requirements[0]!.draft,
  version: 2, candidateHash: "candidate-2", status: "passed", delivery: "ready", summary: "复用现有能力。", issues: [], ...overrides });
const designedDefinition = () => ({ ...definition("one", 2), mode: "designed", architectureRef: { version: 2, candidateHash: "candidate-2" } });
const readyResult = (agent: ReturnType<typeof definition> & {profile?:Partial<AgentProfile>} = definition()) => ({ agent, architecture: architecture({ agentId: agent.id,
  name: agent.name, draft: agent.draft, version: agent.architectureRef.version, candidateHash: agent.architectureRef.candidateHash }) });
const completed = (body: { agentId: string; }, reply = "任务已完成") => ({ ...body, reply, status: "complete" });

function stream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  return {
    response: new Response(new ReadableStream({ start(value) { controller = value; } }),
      { headers: { "content-type": "application/x-ndjson" } }),
    send(event: unknown) { controller.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`)); },
    close() { controller.close(); },
    fail(error: Error) { controller.error(error); },
  };
}

async function setup({ turn, build, develop, cancelDevelopment, cancelBuild, inspect, profiles, conversationRequest, historyRequest, attachmentRequest,
  savedConversations = new Map(), records = new Map(), stored = new Map(), clock, confirm = () => true,
  initialItems = requirements, initialAgentId = "one" }: HarnessOptions = {}) {
  class Events {
    listeners = new Map<string, ((event: FixtureEvent) => unknown)[]>();
declare activeElement: Element;
declare parent: Element | null;
declare ownerDocument: Events;
declare getElementById: (id:string)=>Element;
declare createElementNS: (namespace: string,tag:string)=>Element;
declare createElement: (tag: string) => Element&{ tagName: string; };

    addEventListener(type: string, callback: (event:FixtureEvent)=>unknown) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), callback]); }
    dispatchEvent(event: FixtureEvent): Promise<unknown[]> {
      event.target ??= this; event.currentTarget = this;
      event.preventDefault ||= function () { this.defaultPrevented = true; };
      event.stopPropagation ||= function () { this.cancelBubble = true; };
      const pending: unknown[] = (this.listeners.get(event.type) ?? []).map((callback) => callback(event));
      if (event.bubbles && !event.cancelBubble && this !== document) {
        const parent = this.parent || this.ownerDocument;
        if (parent && parent !== this) pending.push(parent.dispatchEvent(event));
      }
      return Promise.all(pending);
    }
  }
  const document = new Events(), window = new Events();
  class Element extends Events {
    value = ""; _textContent = ""; children: Element[] = []; hidden = false; disabled = false; classes = new Set<string>(); attributes = new Map<string,string>();
    dataset: Record<string,string> = {}; ownerDocument = document;
    scrollTop = 0; scrollHeight = 200; clientHeight = 200; versions = 0;
    classList = { toggle: (name: string, enabled?: boolean) => enabled ? this.classes.add(name) : this.classes.delete(name),
      add: (...names: string[]) => names.forEach((name) => this.classes.add(name)),
      remove: (...names: string[]) => names.forEach((name) => this.classes.delete(name)), contains: (name: string) => this.classes.has(name) };
    style: {top?:string; values:Map<string,string>;setProperty(name:string,value:string):void;removeProperty(name:string):void;getPropertyValue(name:string):string} = { values: new Map<string,string>(), setProperty(name: string, value: string) { this.values.set(name, value); },
      removeProperty(name: string) { this.values.delete(name); }, getPropertyValue(name: string) { return this.values.get(name) ?? ""; } };
declare parent: Element | null;
declare className: string;
declare tagName: string;
declare type: string;
declare name: string;
declare title: string;
declare placeholder: string;
declare open: boolean;
declare inert: boolean;
declare tabIndex: number;
declare href: string;
declare download: string;
declare checked: boolean;
declare files: File[];
declare id: string;
    get textContent() { return this._textContent; }
    set textContent(value) { this._textContent = value; this.children = []; }
    append(...children: Element[]) { for (const child of children) { child.parent = this; this.children.push(child); } }
    insertBefore(child: Element, reference: Element | null) {
      child.remove(); child.parent = this;
      const index = reference ? this.children.indexOf(reference) : this.children.length;
      this.children.splice(index, 0, child);
    }
    prepend(...children: Element[]) { for (const child of children) child.parent = this; this.children.unshift(...children); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((child: Element) => child !== this); this.parent = null; }
    replaceChildren(...children: Element[]) { this.children = []; this.append(...children); this.versions++; }
    replaceWith(next: Element) { this.parent!.children[this.parent!.children.indexOf(this)] = next; next.parent = this.parent; }
    setAttribute(key: string, value: string) { this.attributes.set(key, value); }
    getAttribute(key: string) { return this.attributes.get(key) ?? null; }
    removeAttribute(key: string) { this.attributes.delete(key); }
    contains(target: unknown): boolean { return this === target || this.children.some((child) => child.contains(target)); }
    matches(selector: string) {
      if (selector.startsWith(".")) return this.className?.split(/\s+/).includes(selector.slice(1)) || this.classes.has(selector.slice(1));
      if (selector.startsWith("#")) return this.id === selector.slice(1);
      return this.tagName?.toLowerCase() === selector.toLowerCase();
    }
    closest(selector: string): Element | null { return this.matches(selector) ? this : this.parent?.closest?.(selector) || null; }
    querySelectorAll(selector: string): Element[] { return this.children.flatMap((child) => [child, ...child.querySelectorAll("*")]).filter((child) => selector === "*" || selector.split(",").some((part: string) => child.matches(part.trim()))); }
    querySelector(selector: string): Element | null { return this.children.find((child) => child.matches(selector)) || this.children.map((child) => child.querySelector(selector)).find(Boolean) || null; }
    getBoundingClientRect() { return { x: 0, y: 0, left: 0, top: 0, right: 240, bottom: 200, width: 240, height: 200 }; }
    focus() { if (!this.disabled) document.activeElement = this; }
    click() { return this.dispatchEvent({ type: "click", bubbles: true }); }
  }
  const nodes = new Map<string,Element>(), requests: {path:string;body:HarnessBody;signal:AbortSignal|null|undefined;headers:HeadersInit|undefined}[] = [], runtimeEvents: RuntimeChanged[] = [], profileEvents: {id?:string;profile?:AgentProfile;profiles?:(AgentProfile&{id:string})[]}[] = [], timers = new Map<number,()=>unknown>(), materials = new Map<string,{id:string;name:string;size:number;mimeType:string;kind:string;status:string}>(), confirmations: Confirmation[] = [];
  let timerId = 0;
  const get = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, Object.assign(new Element(), { id, ...(id === "agent-history-menu" ? { hidden: true } : {}) }));
    return nodes.get(id)!;
  };
  document.getElementById = get;
  document.createElement = (tag: string) => Object.assign(new Element(), { tagName: tag.toUpperCase() });
  document.createElementNS = (_namespace: string, tag: string) => document.createElement(tag);
  get("agent-history-menu").append(get("agent-history-delete"));
  get("agent-history-delete").append(document.createElement("span"));
  class Event {
declare type: string; constructor(type: string, fields = {}) { this.type = type; Object.assign(this, fields); } }
  document.addEventListener("neuma:agent-runtime-change", (event) => runtimeEvents.push(event.detail as RuntimeChanged));
  document.addEventListener("neuma:agent-profile-changed", (event) => profileEvents.push(event.detail as typeof profileEvents[number]));
  document.addEventListener("neuma:agent-profiles-loaded", (event) => profileEvents.push(event.detail as typeof profileEvents[number]));
  const Clock = clock === undefined ? Date : class extends Date {
    constructor(...values: [] | [number|string]) { super(values.length ? values[0] : clock!); }
    static now() { return new Date(clock).getTime(); }
  };
  const operationFixture = operationApiFixture((kind, id, input, signal) => {
    const body = { ...input, id } as unknown as HarnessBody;
    return kind === "build" ? build?.(body, { signal }) ?? Response.json(readyResult({ ...definition(id, 2), ...body }))
      : develop?.(body, { signal }, `/api/agents/${id}/development/stream`) ?? Response.json({ error: "未配置研发响应" }, { status: 503 });
  }, (kind, id) => kind === "build" ? cancelBuild?.(`/api/agents/${id}/build/cancel`) ?? cancelDevelopment?.(`/api/agents/${id}/development/cancel`) ?? Response.json({ cancelled: true,
    agent: definition(id), architecture: architecture({ status: "cancelled", delivery: "blocked" }), development: null })
    : cancelDevelopment?.(`/api/agents/${id}/development/cancel`) ?? Response.json({ cancelled: true }));
  const context = vm.createContext({ ...state, createQueuePanel, mergeQueue, document, Date: Clock, AbortController, TextDecoder, TextEncoder, structuredClone, Event, CustomEvent: Event,
    formatQuotedMessage, normalizeChatQuotes,
    observeOperation, pageElement, errorInfo, objectFields, conversationDate, createSidebarHistory, getApplicationContext, splitFlowchartReply, createFlowchart,
    renderRichText: (container: { textContent: string; }, content: unknown) => { container.textContent = String(content || ""); },
    renderAgentAvatar: (target: Element, agent: DisplayAgent | null | undefined, options?: { motion?: boolean; activity?: string }) => renderAgentAvatar(target, agent, { ...options, document }), avatarColors, resolveAgentAvatar, installAvatarMotion, setAgentAvatarActivity,
    setTimeout: (callback:()=>unknown) => { timers.set(++timerId, callback); return timerId; },
    clearTimeout: (id:number) => timers.delete(id),
    async confirmAction(options: Confirmation) { confirmations.push(options); return confirm(options); },
    window: Object.assign(window, { innerHeight: 900, localStorage: {
      getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key),
    } }),
    crypto: { randomUUID: () => `session-${++ids}` },
    node: (_tag:string, className = "", textContent = "") => Object.assign(new Element(), { className, textContent }),
    fetch: async (path: string, options: RequestInit = {}) => {
      const body: HarnessBody = typeof options.body === "string" ? JSON.parse(options.body) : options.body;
      requests.push({ path, body, signal: options.signal, headers: options.headers });
      const operationResponse = await operationFixture(path, body as unknown as Record<string, unknown>, options.signal);
      if (operationResponse) return operationResponse;
      if (path.includes("/attachments")) {
        if (attachmentRequest) { const response = await attachmentRequest(path, body, options); if (response) return response; }
        const id = decodeURIComponent(path.split("/")[3]!);
        if (body) {
          const attachment = { id: `attachment-${++ids}`, name: body.name, size: body.size, mimeType: body.type, kind: "document", status: "uploaded" };
          materials.set(`${id}/${attachment.id}`, attachment); return Response.json({ attachment });
        }
        if (path.includes("/preview?")) return Response.json({ text: "材料正文", nextOffset: null });
        if (path.endsWith("/attachments")) return Response.json({ attachments: [...materials].filter(([key]) => key.startsWith(`${id}/`)).map(([, value]) => value) });
        return Response.json({ attachment: materials.get(`${id}/${path.split("/").at(-1)}`) });
      }
      if (path === "/api/agent-profiles") return profiles?.() ?? Response.json({ profiles: [] });
      if (path === "/api/agents/turn") return turn?.(body, options) ?? Response.json(completed(body));
      if (path === "/api/agents/build") return build?.(body, options) ?? Response.json(readyResult({ ...definition(body.id, 2), ...body }));
      if (path === "/api/agents/cancel") return Response.json({ cancelled: true });
      if (path.endsWith("/build/cancel")) return cancelBuild?.(path) ?? cancelDevelopment?.(path) ?? Response.json({ cancelled: true,
        agent: definition(decodeURIComponent(path.split("/")[3]!)), architecture: architecture({ status: "cancelled", delivery: "blocked", summary: "生成已终止。" }), development: null });
      if (path.includes("/conversations")) {
        if (historyRequest) { const response = await historyRequest(path, body, options); if (response) return response; }
        const [, , , id = "", , cid, remove] = path.split("/");
        if (savedConversations.has(id) && !records.has(`${id}/legacy-saved`)) {
          const now = new Date().toISOString(), legacy = savedConversations.get(id)!;
          records.set(`${id}/legacy-saved`, { schemaVersion: 3, id: "legacy-saved", agentId: id, messages: legacy.messages,
            title: legacy.messages.find((entry: { role: string; }) => entry.role === "user")?.content.slice(0, 30) || "旧对话",
            createdAt: now, updatedAt: now, saveVersion: 1, mutationId: "legacy-mutation" });
        }
        if (!cid) return Response.json({ conversations: [...records.values()].filter((entry) => entry.agentId === id && !entry.deletedAt)
          .map(({ messages, ...summary }) => summary) });
        const key = `${id}/${cid}`, previous = records.get(key);
        if (remove) { records.set(key, { id: cid, agentId: id, deletedAt: new Date().toISOString() }); return Response.json({ deleted: true, id: cid }); }
        if (!body) return Response.json({ conversation: previous?.deletedAt ? null : previous || null, ...(previous?.deletedAt ? { deleted: true } : {}) });
        if (previous?.deletedAt) return Response.json({ error: "对话已删除", reason: "conversation_deleted" }, { status: 409 });
        if (previous?.mutationId === body.mutationId || body.importOnly && previous) return Response.json({ conversation: previous });
        if (body.expectedVersion !== (previous?.saveVersion || 0)) return Response.json({ error: "另一个窗口已修改对话", reason: "conversation_conflict" }, { status: 409 });
        const now = new Date().toISOString(), record = { id: cid, agentId: id,
          ...state.agentHistorySnapshot(body.messages), title: Array.from(body.messages.find((entry: { role: string; }) => entry.role === "user")?.content.replace(/\s+/g, " ").trim() || "新对话").slice(0, 30).join(""),
          createdAt: previous?.createdAt || now, updatedAt: now, saveVersion: (previous?.saveVersion || 0) + 1, mutationId: body.mutationId };
        records.set(key, record);
        return Response.json({ conversation: record });
      }
      if (path.endsWith("/conversation")) {
        if (conversationRequest) return conversationRequest(path, body, options);
        const id = decodeURIComponent(path.split("/")[3]!);
        if (body && (!body.importOnly || !savedConversations.has(id))) savedConversations.set(id, { schemaVersion: 2, messages: body.messages });
        return Response.json({ conversation: savedConversations.get(id) ?? null });
      }
      if (path.endsWith("/development/stream")) return develop?.(body, options, path) ?? Response.json({ error: "未配置研发响应" }, { status: 503 });
      if (path.endsWith("/development/cancel")) return cancelDevelopment?.(path) ?? Response.json({ cancelled: true });
      return inspect?.(path) ?? Response.json(readyResult(definition(path.split("/").at(-1))));
    },
  });
  document.addEventListener("neuma:navigate", (event) => document.dispatchEvent(new Event("neuma:route", { detail: event.detail })));
  vm.runInContext(source, context);
  const emit = (type: string, detail: object) => document.dispatchEvent(new Event(type, { detail }));
  await emit("neuma:agents-changed", { items: initialItems, busy: false });
  const route = (id: string | null) => emit("neuma:route", id ? { page: "agent", agentId: id } : { page: "chat", agentId: null });
  await route(initialAgentId);
  type SidebarFixture = {root:Element; link:Element; icon:Element;newChat:Element;body:Element;list:Element;status:Element;more:Element;expanded:boolean};
  return { get, requests, savedConversations, records, stored, emit, route, document, window, runtimeEvents, profileEvents, confirmations,
    timers, poll: async () => { const pending = [...timers.values()]; timers.clear(); await Promise.all(pending.map((callback) => callback())); await settle(); },
    item: (id = "one") => vm.runInContext(`conversations.get(${JSON.stringify(id)})`, context) as HistoryItem,
    sidebar: (id?:string) => vm.runInContext(`sidebarHistories.get(${JSON.stringify(id)} || route.agentId || "one")`, context) as SidebarFixture,
    history: (id = "one") => vm.runInContext(`history.records(${JSON.stringify(id)})`, context) as HistoryItem[],
    select: (cid:string, id = "one") => vm.runInContext(`selectConversation(${JSON.stringify(id)}, ${JSON.stringify(cid)})`, context),
    remove: (cid:string, id = "one") => vm.runInContext(`deleteConversation(${JSON.stringify(id)}, ${JSON.stringify(cid)})`, context),
    readCurrent: (id = "one") => vm.runInContext(`history.read(${JSON.stringify(id)}, conversation(${JSON.stringify(id)}))`, context),
    runtime: (id = "one") => vm.runInContext(`runtimes.get(${JSON.stringify(id)})`, context) as RuntimeState,
    attachments: () => vm.runInContext("attachments", context),
    submit: (text:string) => { get("agent-message").value = text; return get("agent-chat-form").dispatchEvent({ type: "submit", preventDefault() {} }); },
  };
}

test("设置顶部的迭代入口跟随当前智能体，主对话忙碌时禁用", async () => {
  const ui = await setup();
  const shortcut = ui.get("agent-iterate-shortcut");
  const edited: unknown[] = [];
  ui.document.addEventListener("neuma:agent-action", ({ detail }) => {
    if (detail?.action === "edit") edited.push(detail.id);
  });

  await ui.get("agent-iterate").click();
  await ui.route("two");
  await shortcut.click();
  assert.deepEqual(edited, ["one", "two"]);

  await ui.emit("neuma:agents-changed", { items: requirements, busy: true });
  assert.equal(shortcut.disabled, true);
  await ui.emit("neuma:agents-changed", { items: requirements, busy: false });
  assert.equal(shortcut.disabled, false);
  await ui.route("missing");
  assert.equal(shortcut.hidden, true);
});

test("主聊首次加载核实全部侧栏状态，最多两个只读请求且重复列表不重新查询", async () => {
  const items = [...requirements, ...["three", "four"].map((id) => ({ ...requirements[0]!, id, name: id }))];
  const pending = new Map(); let active = 0, maximum = 0;
  const ui = await setup({ initialItems: items, initialAgentId: null, inspect: (path: string) => {
    const id = path.split("/").at(-1); active++; maximum = Math.max(maximum, active);
    return new Promise((resolve) => pending.set(id, () => { active--; resolve(Response.json(readyResult({ ...definition(), ...items.find((item) => item.id === id) }))); }));
  } });
  await settle();
  assert.deepEqual([...pending.keys()], ["one", "two"]);
  assert.match(treeText(ui.get("sidebar-agent-list")), /正在读取状态/);
  await ui.emit("neuma:agents-changed", { items, busy: false });
  assert.equal(pending.size, 2);
  pending.get("one")(); await settle();
  assert.equal(pending.has("three"), true);
  pending.get("two")(); await settle();
  assert.equal(pending.has("four"), true);
  pending.get("three")(); pending.get("four")(); await settle();
  assert.equal(maximum, 2); assert.equal(ui.timers.size, 0);
  for (const item of items) assert.equal(ui.runtime(item.id).status, "ready");
  assert.equal(ui.get("sidebar-agent-list").children.every((link) => treeText(link).includes("可以运行")), true);
  assert.deepEqual(ui.requests.map((entry) => entry.path).sort(), ["/api/agent-profiles", ...items.map((item) => `/api/agents/${item.id}`)].sort());
  await ui.emit("neuma:agents-changed", { items, busy: false });
  await ui.emit("neuma:agents-changed", { items: items.map((item) => ({ ...item, profile: { name: `${item.name} 新名字` } })), busy: false });
  await settle(); assert.equal(ui.requests.filter((entry) => /^\/api\/agents\/[^/]+$/.test(entry.path)).length, 4);
});

test("状态查询卡住时同一助手只等待最新需求版本", async () => {
  const pending: ((response: Response) => void)[] = [];
  const ui = await setup({ initialAgentId: null, inspect: () => new Promise(done => pending.push(done)) });
  assert.equal(pending.length, 2);
  let released = 0;
  for (let index = 0; index < 50; index++) {
    await ui.emit("neuma:agents-changed", { items: [{ ...requirements[0], name: `版本${index}` }, requirements[1]], busy: false });
    void ui.runtime().inspection!.promise!.then(() => { released++; });
  }
  await settle();
  assert.equal(released, 49);
  assert.equal(pending.length, 2);
  assert.equal(ui.requests.find(request => request.path === "/api/agents/one")!.signal!.aborted, true);
  pending[1]!(Response.json(readyResult(definition("two")))); await settle();
  assert.equal(pending.length, 3);
  pending[2]!(Response.json(readyResult({ ...definition(), name: "版本49" })));
  pending[0]!(Response.json({ agent: null, architecture: null }));
  await settle(); assert.equal(released, 50);
  assert.equal(ui.runtime().definition?.name, "版本49");
});

test("主聊初始状态读取失败明确提示，重复列表或路由不会无限重试", async () => {
  const ui = await setup({ initialAgentId: null, inspect: () => Response.json({ error: "状态文件暂时不可读取" }, { status: 503 }) });
  await settle();
  assert.match(treeText(ui.get("sidebar-agent-list")), /状态读取失败/);
  assert.doesNotMatch(treeText(ui.get("sidebar-agent-list")), /待生成/);
  assert.equal(ui.runtime().status, "error"); assert.match(ui.runtime().error!, /状态文件/);
  const count = ui.requests.length;
  await ui.emit("neuma:agents-changed", { items: requirements, busy: false }); await ui.route(null); await settle();
  assert.equal(ui.requests.length, count); assert.equal(ui.timers.size, 0);
});

test("旧备份的详情尚未返回时，服务器需求触发复查并恢复已上线助手，已移除的排队项不发请求", async () => {
  const cached = { ...requirements[0]!, persisted: false, draft: { goal: { value: "旧浏览器草稿", source: "user" } } };
  const fourth = { ...requirements[0]!, id: "four", name: "第四个助手" };
  const items = [cached, requirements[1]!, { ...cached, id: "three" }, fourth];
  const pending = new Map<string, (response: Response) => void>();
  const ui = await setup({ initialItems: items, initialAgentId: null,
    inspect: (path) => new Promise((resolve) => pending.set(path.split("/").at(-1)!, resolve)) });
  await settle();
  const oldDetail = pending.get("one")!, opening = ui.route("one");
  const syncing = ui.emit("neuma:agents-changed", { items: [requirements[0], fourth], busy: false });
  pending.get("two")!(Response.json(readyResult(definition("two")))); await settle();
  pending.get("four")!(Response.json(readyResult({ ...definition(), ...fourth }))); await settle();
  assert.equal(ui.requests.filter((entry) => entry.path === "/api/agents/one").length, 2);
  assert.match(ui.sidebar("one").link.title, /正在读取状态/);
  assert.equal(ui.get("agent-send").disabled, true);
  const live = readyResult(designedDefinition());
  pending.get("one")!(Response.json({ ...live, activeRuntime: { architecture: live.architecture, development: null } }));
  await syncing;
  oldDetail(Response.json({ agent: null, architecture: null })); await opening;
  assert.equal(ui.runtime().status, "ready");
  assert.equal(ui.runtime().activeRuntime?.architecture.version, live.architecture.version);
  assert.equal(ui.get("agent-making-panel").hidden, true);
  assert.equal(ui.get("agent-conversation").hidden, false);
  assert.equal(ui.get("agent-send").disabled, false);
  assert.match(ui.sidebar("one").link.title, /可以运行/);
  assert.equal(ui.get("sidebar-agent-list").children.length, 2);
  assert.equal(ui.runtime("four").status, "ready");
  assert.equal(ui.requests.some((entry) => entry.path === "/api/agents/three"), false);
});

test("重选过期助手、切回标签页或恢复窗口焦点时读取最新的运行版本", async () => {
  for (const trigger of ["route", "sidebar", "visibilitychange", "focus"]) {
    let snapshot = readyResult({ ...definition(), draft: { goal: { value: "旧版本", source: "user" } } });
    const ui = await setup({ inspect: (path) => Response.json(path.endsWith("/one") ? snapshot : readyResult(definition("two"))) });
    assert.equal(ui.get("agent-send").disabled, true);
    snapshot = readyResult(designedDefinition());
    if (trigger === "route") { await ui.route("two"); await ui.route("one"); }
    else if (trigger === "sidebar") { await ui.sidebar("one").link.click(); await ui.sidebar("one").link.click(); }
    else if (trigger === "visibilitychange") {
      Object.assign(ui.document, { hidden: true }); await ui.emit(trigger, {});
      assert.equal(ui.get("agent-send").disabled, true);
      Object.assign(ui.document, { hidden: false }); await ui.emit(trigger, {});
    } else await ui.window.dispatchEvent({ type: trigger });
    await settle();
    assert.equal(ui.runtime().definition?.revision, snapshot.agent.revision, trigger);
    assert.equal(ui.get("agent-send").disabled, false, trigger);
  }
});

const developmentRecord = (overrides = {}) => ({ id: "dev-one", agentId: "one", status: "running", phase: "implementing",
  architectureRef: { version: 2, candidateHash: "candidate-2" }, codeHash: "code-2", planHash: "plan-2",
  delivery: "needs_development", summary: "正在实现任务。", tasks: [{ id: "task-1", title: "整理资料", status: "active" }],
  currentTaskId: "task-1", ...overrides });
const developmentResult = (record: { id: string; agentId: string; status: string; phase: string; architectureRef: { version: number; candidateHash: string; }; codeHash: string; planHash: string; delivery: string; summary: string; tasks: { id: string; title: string; status: string; }[]; currentTaskId: string; continuation?: { mode: string; sourceRunId: string; }; }|null, overrides = {}) => ({ agent: null, architecture: architecture({ delivery: "needs_development" }),
  development: record, ...overrides });
type AgentUi = Awaited<ReturnType<typeof setup>>;
type AgentElement = AgentUi["document"]["activeElement"];
const treeText = (node: AgentElement): string => [node.textContent, ...node.children.map(treeText)].join(" ");
const developmentButton = (ui: AgentUi) => ui.get("agent-making-content").children[0]?.children.at(-1)!.children.at(-1)!;

test("规划耗尽不在刷新时自动补额度，明确点击新一轮才请求新批次", async () => {
  const saved = developmentRecord({ status: "failed", phase: "planning", tasks: [], currentTaskId: null, package: null,
    continuation: { mode: "fresh", sourceRunId: "dev-one" } });
  const next = { ...saved, id: "dev-two", continuation: { mode: "fresh", sourceRunId: "dev-two" } };
  const ui = await setup({ inspect: () => Response.json(developmentResult(saved)),
    develop: (body) => { assert.equal(body.resume, false); return Response.json(developmentResult(next)); } });
  assert.equal(developmentButton(ui)!.textContent, "新一轮研发");
  assert.equal(ui.requests.some((request) => (request.path.endsWith("/operations") && request.body?.kind === "development")), false);
  await developmentButton(ui)!.click();
  assert.equal(ui.requests.filter((request) => (request.path.endsWith("/operations") && request.body?.kind === "development")).length, 1);
  assert.equal(ui.runtime().development!.id, "dev-two");
  assert.equal(developmentButton(ui)!.textContent, "新一轮研发");
});
const avatarTargets = (ui: AgentUi) => [ui.sidebar("one").icon,
  ui.get("agent-messages").children[0]!.children[0], ui.get("agent-icon")];
const treeNodes = (node: AgentElement): AgentElement[] => [node, ...node.children.flatMap(treeNodes)];
const historyRows = (ui: AgentUi) => treeNodes(ui.sidebar().list).filter((node) => node.matches(".agent-history-row"));
const historyMore = (ui: AgentUi, cid:string) => historyRows(ui).find((row) => row.children[0]!.dataset.conversationId === cid)?.children![1];
function assertStarAvatar(target: AgentElement, icon?: string) {
  assert.equal(target.dataset.avatarKind, "star");
  assert.equal(target.classes.has("has-star-avatar"), true);
  assert.match(target.dataset.avatarIcon!, /^star:[0-5]:[0-7]$/);
  if (icon) assert.equal(target.dataset.avatarIcon, icon);
  const nodes = treeNodes(target), star = nodes.find((node) => node.className === "star-avatar");
  assert.ok(star);
  assert.equal(star.dataset.starAvatar, "true");
  assert.equal(star.dataset.avatarMotion, "true");
  assert.ok(star.dataset.shape);
  assert.ok(star.dataset.color);
  assert.ok(nodes.some((node) => node.className === "star-avatar-world"));
  assert.ok(nodes.some((node) => node.className === "star-avatar-shell"));
  assert.ok(nodes.some((node) => node.className === "star-avatar-core" && node.tagName === "IMG"));
  return { icon: target.dataset.avatarIcon, shape: star.dataset.shape, color: star.dataset.color };
}

test("默认小星核使用稳定智能体 ID，侧栏、欢迎区和标题使用相同真实图层", async () => {
  const ui = await setup();
  const original = assertStarAvatar(ui.get("agent-icon"));
  for (const target of avatarTargets(ui)) assert.deepEqual(assertStarAvatar(target!), original);
  const updated = requirements.map((agent) => agent.id === "one" ? { ...agent, name: "修改后的会议名称",
    profile: { name: "新的伙伴名字", description: "更换简介" } } : agent);
  await ui.emit("neuma:agents-changed", { items: updated, busy: false });
  for (const target of avatarTargets(ui)) assert.deepEqual(assertStarAvatar(target!), original);
  await ui.route("two");
  assertStarAvatar(ui.get("agent-icon"));
  await ui.route("one");
  assert.deepEqual(assertStarAvatar(ui.get("agent-icon")), original);
  const refreshed = await setup();
  assert.deepEqual(assertStarAvatar(refreshed.get("agent-icon")), original);
});

const avatarState = (target: AgentElement) => target.querySelector(".star-avatar")?.dataset.activity;
const sidebarAvatar = (ui: AgentUi, index = 0) => ui.sidebar(index ? "two" : "one").icon;

test("收起栏保留全部Agent供独立滚动，保持列表顺序且资料更新保留节点与焦点", async () => {
  const items = Array.from({ length: 8 }, (_, index) => ({ ...requirements[0]!, id: `agent-${index}`, name: `助手 ${index + 1}`,
    profile: { icon: `star:${index % 6}:${index % 8}` } }));
  const ui = await setup({ initialItems: items, initialAgentId: null });
  const rail = ui.get("sidebar-agent-rail");
  assert.equal(rail.children.length, items.length);
  assert.deepEqual(rail.children.map((link) => link.dataset.agentId), items.map((agent) => agent.id));
  for (const [index, link] of rail.children.entries()) {
    assert.equal(link.href, `#agent/${items[index]!.id}`);
    assert.equal(link.title, items[index]!.name);
    assert.equal(link.getAttribute("aria-label"), `打开${items[index]!.name}的对话`);
    assertStarAvatar(link.children[0]!, items[index]!.profile.icon);
  }
  const link = rail.children[0], star = link!.children[0]!.children[0]; link!.focus();
  await ui.emit("neuma:agents-changed", { items, busy: false });
  assert.equal(rail.children[0], link); assert.equal(link!.children[0]!.children[0], star);
  assert.equal(ui.document.activeElement, link);
  const updated = items.map((item, index) => index ? item : { ...item, profile: { name: "新星河伙伴", icon: "star:4:6" } });
  await ui.emit("neuma:agents-changed", { items: updated, busy: false });
  assert.equal(rail.children[0], link); assert.equal(link!.title, "新星河伙伴");
  assertStarAvatar(link!.children[0]!, "star:4:6"); assert.equal(ui.document.activeElement, link);
  await ui.emit("neuma:agents-changed", { items: [...updated].reverse(), busy: false });
  assert.deepEqual(rail.children.map((entry) => entry.dataset.agentId), items.map((agent) => agent.id));
  assert.equal(ui.document.activeElement, link);
  await ui.emit("neuma:agents-changed", { items: updated.slice(1), busy: false });
  assert.deepEqual(rail.children.map((entry) => entry.dataset.agentId), items.slice(1).map((agent) => agent.id));
  assert.equal(ui.document.activeElement, ui.get("sidebar-toggle"));
  await ui.emit("neuma:agents-changed", { items: [], busy: false });
  assert.equal(rail.children.length, 0); assert.equal(rail.hidden, true);
});

test("收起栏头像直接进入Agent对话并保留各自草稿，修饰键点击保留原链接行为", async () => {
  const ui = await setup();
  ui.get("agent-message").value = "第一位伙伴的草稿";
  const [one, two] = ui.get("sidebar-agent-rail").children;
  await two!.click();
  assert.equal(ui.get("agent-title").textContent, requirements[1]!.name);
  assert.equal(two!.getAttribute("aria-current"), "page");
  assert.equal(one!.getAttribute("aria-current"), null);
  ui.get("agent-message").value = "第二位伙伴的草稿";
  await one!.click();
  assert.equal(ui.get("agent-message").value, "第一位伙伴的草稿");
  const modified: FixtureEvent = { type: "click", ctrlKey: true };
  await two!.dispatchEvent(modified);
  assert.equal(modified.defaultPrevented, undefined);
  assert.equal(ui.get("agent-title").textContent, requirements[0]!.name);
  await two!.click(); assert.equal(ui.get("agent-message").value, "第二位伙伴的草稿");
});

test("头像随排队、思考、工具执行和回复切换，连续文本不重建动画节点，完成即复位", async () => {
  const partial = stream(), ui = await setup({ turn: () => partial.response });
  const header = ui.get("agent-icon"), star = header.children[0];
  const pending = ui.submit("整理材料"); await settle();
  assert.equal(avatarState(header), "thinking");
  assert.equal(avatarState(sidebarAvatar(ui)), "thinking");
  assert.equal(avatarState(ui.get("sidebar-agent-rail").children[0]!.children[0]!), "thinking");
  assert.equal(avatarState(sidebarAvatar(ui, 1)), "idle");
  for (const [phase, expected] of [["queued", "queued"], ["thinking", "thinking"], ["tool", "working"], ["thinking", "thinking"]]) {
    partial.send({ type: "status", phase }); await settle();
    assert.equal(avatarState(header), expected); assert.equal(avatarState(sidebarAvatar(ui)), expected);
    assert.equal(avatarState(ui.get("sidebar-agent-rail").children[0]!.children[0]!), expected);
    assert.equal(header.children[0], star);
  }
  partial.send({ type: "text-start" }); partial.send({ type: "text-delta", delta: "已整理" }); await settle();
  assert.equal(avatarState(header), "working");
  assert.match(treeText(ui.get("sidebar-agent-list").children[0]!), /正在工作/);
  partial.send({ type: "text-delta", delta: "材料" }); await settle();
  assert.equal(header.children[0], star);
  partial.send({ type: "done", result: completed(ui.requests.find((request) => request.path.endsWith("/turn"))!.body) });
  partial.close(); await pending;
  assert.equal(avatarState(header), "idle"); assert.equal(avatarState(sidebarAvatar(ui)), "idle");
  assert.equal(avatarState(ui.get("sidebar-agent-rail").children[0]!.children[0]!), "idle");
  assert.match(treeText(ui.get("sidebar-agent-list").children[0]!), /可以运行/);
});

test("离开智能体后侧栏仍跟随任务，后台失败停止动作且不污染当前头像", async () => {
  const partial = stream(), ui = await setup({ turn: () => partial.response });
  const pending = ui.submit("整理材料"); await settle(); await ui.route("two");
  partial.send({ type: "status", phase: "tool" }); await settle();
  assert.equal(avatarState(sidebarAvatar(ui)), "working");
  assert.equal(avatarState(ui.get("agent-icon")), "idle");
  partial.fail(new Error("任务连接断开")); await pending;
  assert.equal(avatarState(sidebarAvatar(ui)), "idle");
  assert.equal(avatarState(ui.get("agent-icon")), "idle");
});

test("取消立即停止头像，迟到的工具进度和完成不会重启动作", async () => {
  const partial = stream(), ui = await setup({ turn: () => partial.response });
  const pending = ui.submit("整理材料"); await settle();
  await ui.get("agent-cancel-reply").click();
  assert.equal(avatarState(ui.get("agent-icon")), "idle");
  assert.equal(avatarState(sidebarAvatar(ui)), "idle");
  partial.send({ type: "status", phase: "tool" });
  partial.send({ type: "done", result: completed(ui.requests.find((request) => request.path.endsWith("/turn"))!.body) });
  partial.close(); await pending;
  assert.equal(avatarState(ui.get("agent-icon")), "idle");
  assert.equal(avatarState(sidebarAvatar(ui)), "idle");
});

test("头像关闭动效、改成文本或清空时不会残留活动图层", async () => {
  const ui = await setup(), target = ui.get("agent-icon");
  renderAgentAvatar(target, requirements[0], { motion: false, activity: "working" });
  assert.equal(avatarState(target), "idle");
  setAgentAvatarActivity(target, "thinking"); assert.equal(avatarState(target), "idle");
  renderAgentAvatar(target, { ...requirements[0]!, profile: { icon: "📝" } }, { activity: "working" });
  assert.equal(target.textContent, "📝"); assert.equal(avatarState(target), undefined);
  renderAgentAvatar(target, null); assert.equal(target.children.length, 0);
  assert.equal(target.dataset.avatarActivity, "idle");
});

test("头像展示资料变更同步侧栏、欢迎区和标题，不改变智能体运行版本", async () => {
  const ui = await setup(), profile = { name: "我的星核伙伴", description: "我的头像", icon: "star:4:6" };
  await ui.emit("neuma:agents-changed", { items: requirements.map((agent) => agent.id === "one"
    ? { ...agent, profile } : agent), busy: false });
  const selected = assertStarAvatar(ui.get("agent-icon"), profile.icon);
  assert.deepEqual(selected, { icon: profile.icon, shape: "diamond", color: "lime" });
  for (const target of avatarTargets(ui)) assert.deepEqual(assertStarAvatar(target!, profile.icon), selected);
  assert.equal(ui.get("agent-title").textContent, profile.name);
  assert.equal(ui.get("agent-message").placeholder, `给 ${profile.name} 发消息…`);
  assert.equal(ui.runtime().status, "ready");
  assert.equal(ui.runtime().definition!.revision, 1);
  assert.equal(ui.requests.some((request) => (request.path.endsWith("/operations") && request.body?.kind === "build")), false);
  const changed = { ...profile, icon: "star:2:1" };
  await ui.emit("neuma:agents-changed", { items: requirements.map((agent) => agent.id === "one"
    ? { ...agent, profile: changed } : agent), busy: false });
  for (const target of avatarTargets(ui)) {
    const rendered = assertStarAvatar(target!, changed.icon);
    assert.deepEqual(rendered, { icon: changed.icon, shape: "trapezoid", color: "blue" });
    assert.notDeepEqual(rendered, selected);
    assert.equal(target!.children.length, 1);
  }
});

test("用户气泡使用当前头像的全部配色，保存变更同时更新已有消息", async () => {
  const ui = await setup();
  await ui.submit("气泡跟随头像配色");
  const avatar = resolveAgentAvatar(requirements[0]);
  assert.equal(avatar.type, "star"); if (avatar.type !== "star") throw new Error("Expected star avatar");
  const style = ui.get("agent-messages").style;
  assert.equal(style.getPropertyValue("--user-bubble-background"), avatarColors.find((color) => color.id === avatar.color)!.hex);
  for (const color of avatarColors) {
    const profile = { name: "会议助手", icon: avatarIcon({ shape: "cut", color: color.id }) };
    await ui.emit("neuma:agent-profile-changed", { id: "one", profile });
    await ui.emit("neuma:agents-changed", { items: requirements.map((agent) => agent.id === "one" ? { ...agent, profile } : agent), busy: false });
    assert.equal(style.getPropertyValue("--user-bubble-background"), color.hex);
    assert.equal(style.getPropertyValue("--user-bubble-color"), "var(--surface)");
    assert.equal(ui.item().messages[0]!.content, "气泡跟随头像配色");
    assert.equal(ui.runtime().definition!.revision, 1);
  }
});

test("切换智能体使用各自气泡颜色，文字头像与缺失智能体回退黑白", async () => {
  const ui = await setup();
  const items = requirements.map((agent, index) => ({ ...agent,
    profile: { name: agent.name, icon: avatarIcon({ shape: "disc", color: index ? "blue" : "orange" }) } }));
  await ui.emit("neuma:agents-changed", { items, busy: false });
  const style = ui.get("agent-messages").style;
  assert.equal(style.getPropertyValue("--user-bubble-background"), "#ff7a00");
  await ui.route("two");
  assert.equal(style.getPropertyValue("--user-bubble-background"), avatarColors.find((color) => color.id === "blue")!.hex);
  await ui.route("one");
  assert.equal(style.getPropertyValue("--user-bubble-background"), "#ff7a00");
  await ui.emit("neuma:agents-changed", { items: items.map((agent) => agent.id === "one"
    ? { ...agent, profile: { name: agent.name, icon: "📝" } } : agent), busy: false });
  assert.equal(style.getPropertyValue("--user-bubble-background"), "var(--text)");
  assert.equal(style.getPropertyValue("--user-bubble-color"), "var(--surface)");
  await ui.route("missing");
  assert.equal(style.getPropertyValue("--user-bubble-background"), "var(--text)");
});

test("回复流期间修改配色不会清除用户消息或中断回复", async () => {
  const reply = stream(), ui = await setup({ turn: () => reply.response });
  const pending = ui.submit("正在执行的任务");
  await settle();
  const profile = { name: "会议助手", icon: avatarIcon({ shape: "shield", color: "purple" }) };
  await ui.emit("neuma:agents-changed", { items: requirements.map((agent) => agent.id === "one" ? { ...agent, profile } : agent), busy: false });
  assert.equal(ui.get("agent-messages").style.getPropertyValue("--user-bubble-background"), "#7c3aed");
  reply.send({ type: "text-delta", delta: "继续生成回复" });
  reply.send({ type: "done", result: completed(ui.requests.find((request) => request.path.endsWith("/turn"))!.body, "继续生成回复") }); reply.close();
  await pending;
  assert.equal(ui.item().messages[0]!.content, "正在执行的任务");
  assert.equal(ui.item().messages[1]!.content, "继续生成回复");
  assert.equal(ui.item().messages[1]!.status, "complete");
  assert.equal(ui.get("agent-messages").style.getPropertyValue("--user-bubble-background"), "#7c3aed");
});

test("找不到智能体时标题头像清空旧图层与展示状态", async () => {
  const ui = await setup();
  assertStarAvatar(ui.get("agent-icon"));
  await ui.route("missing");
  const target = ui.get("agent-icon");
  assert.equal(target.dataset.avatarKind, "empty");
  assert.equal(target.dataset.avatarIcon, "");
  assert.equal(target.classes.has("has-star-avatar"), false);
  assert.equal(target.textContent, "");
  assert.equal(target.children.length, 0);
  assert.equal(ui.get("agent-missing").hidden, false);
});

test("另一个页面的后台研发完成后自动核对，离开页面停轮询并在返回时重新检查", async () => {
  let saved = developmentResult(developmentRecord());
  const ui = await setup({ inspect: (path: string) => Response.json(path.endsWith("/one") ? saved : readyResult(definition("two"))) });
  assert.equal(ui.runtime().status, "developing");
  assert.equal(ui.timers.size, 1);
  await ui.route("two");
  assert.equal(ui.timers.size, 0);
  saved = developmentResult(developmentRecord({ status: "cancelled" }));
  await ui.route("one");
  assert.equal(ui.runtime().development!.status, "cancelled");
  assert.equal(developmentButton(ui)!.textContent, "继续研发");

  saved = developmentResult(developmentRecord());
  const second = await setup({ inspect: () => Response.json(saved) });
  assert.equal(second.timers.size, 1);
  saved = developmentResult(developmentRecord({ status: "completed", delivery: "ready" }),
    { agent: { ...designedDefinition(), developmentRef: { id: "dev-one", codeHash: "code-2", planHash: "plan-2" } }, architecture: architecture() });
  await second.poll();
  assert.equal(second.runtime().status, "ready");
  assert.equal(second.get("agent-send").disabled, false);
  assert.equal(second.get("agent-build").disabled, false);
  assert.equal(second.timers.size, 0);
  assert.equal(second.requests.some((request) => (request.path.endsWith("/operations") && request.body?.kind === "development")), false);
});

test("后台架构轮询不能覆盖本地构建或更新后的需求，也不把迟到响应画到别的智能体", async () => {
  for (const change of ["build", "source", "route", "remove"]) {
    let release!: (value: Response | PromiseLike<Response>) => void, reads = 0;
    const building = stream();
    const ui = await setup({ inspect: (path: string) => path.endsWith("/two") ? Response.json(readyResult(definition("two")))
      : ++reads === 1 ? Response.json({ agent: null, architecture: architecture({ status: "designing", delivery: "blocked" }) })
        : change === "source" && reads === 3 ? Response.json({ agent: null, architecture: null })
        : new Promise((done) => { release = done; }), build: () => building.response });
    const polling = ui.poll(); await settle();
    assert.equal(typeof release, "function");
    let pending!: Promise<unknown[]>;
    if (change === "build") pending = ui.get("agent-build").click();
    else if (change === "source") await ui.emit("neuma:agents-changed", { items: requirements.map((agent) => agent.id === "one"
      ? { ...agent, draft: { goal: { value: "新的需求" } } } : agent), busy: false });
    else if (change === "route") await ui.route("two");
    else {
      await ui.emit("neuma:agent-removed", { id: "one" });
      await ui.emit("neuma:agents-changed", { items: requirements.filter((agent) => agent.id !== "one"), busy: false });
    }
    release!(Response.json(readyResult(designedDefinition()))); await polling;
    if (change === "build") {
      assert.equal(ui.runtime().status, "building");
      assert.equal(ui.runtime().definition, null);
      assert.equal(ui.timers.size, 0);
      building.send({ type: "done", result: readyResult(designedDefinition()) }); building.close(); await pending;
    } else if (change === "source") {
      assert.equal(ui.runtime().status, "missing");
      assert.equal(ui.runtime().definition, null);
      assert.equal(ui.timers.size, 0);
    } else if (change === "route") {
      assert.equal(ui.get("agent-title").textContent, requirements[1]!.name);
      assert.equal(ui.runtime("two").status, "ready");
      assert.equal(ui.timers.size, 0);
    } else {
      assert.equal(ui.runtime(), undefined);
      assert.equal(ui.get("agent-missing").hidden, false);
      assert.equal(ui.timers.size, 0);
    }
  }
});

test("后台状态轮询保留聊天气泡和用户阅读位置，完成后停止定时读取", async () => {
  let saved = developmentResult(developmentRecord());
  const ui = await setup({ inspect: () => Response.json(saved) });
  ui.item().messages.push({ role: "user", content: "上次任务", delivery: "sent" },
    { role: "assistant", content: "保留阅读中的结果", status: "complete" });
  await ui.emit("neuma:agents-changed", { items: requirements, busy: false });
  const container = ui.get("agent-messages"), rows = container.children;
  container.scrollHeight = 1000; container.clientHeight = 200; container.scrollTop = 17;
  saved = developmentResult(developmentRecord({ status: "completed", delivery: "ready" }),
    { agent: { ...designedDefinition(), developmentRef: { id: "dev-one", codeHash: "code-2", planHash: "plan-2" } }, architecture: architecture() });
  await ui.poll();
  assert.equal(container.children, rows);
  assert.equal(container.scrollTop, 17);
  assert.equal(ui.get("agent-send").disabled, false);
  assert.equal(ui.timers.size, 0);
});

test("停止后台研发后，之前发出的迟到轮询不能恢复运行中状态", async () => {
  let saved = developmentResult(developmentRecord()), release!: (value: Response | PromiseLike<Response>) => void, reads = 0;
  const ui = await setup({ inspect: (path: string) => path.endsWith("/two") ? Response.json(readyResult(definition("two")))
    : ++reads === 2 ? new Promise((done) => { release = done; }) : Response.json(saved),
    cancelDevelopment: () => {
      saved = developmentResult(developmentRecord({ status: "cancelled" }));
      return Response.json({ cancelled: true, development: saved.development });
    } });
  const polling = ui.poll(); await settle();
  await developmentButton(ui)!.click();
  assert.equal(ui.runtime().development!.status, "cancelled");
  release!(Response.json(developmentResult(developmentRecord()))); await polling;
  assert.equal(ui.runtime().development!.status, "cancelled");
  assert.equal(ui.timers.size, 0);
  assert.equal(developmentButton(ui)!.textContent, "继续研发");
});

test("生成智能体自动贯穿研发五阶段，停止后续接且旧研发结果不能覆盖新需求", async () => {
  const building = stream(), resumed = stream(); let saved: { id: string; agentId: string; status: string; phase: string; architectureRef: { version: number; candidateHash: string; }; codeHash: string; planHash: string; delivery: string; summary: string; tasks: { id: string; title: string; status: string; }[]; currentTaskId: string; }|null = null;
  const ui = await setup({
    inspect: () => Response.json(saved ? developmentResult(saved) : { agent: null, architecture: null, development: null }),
    build: () => building.response, develop: () => resumed.response,
    cancelDevelopment: () => {
      saved = developmentRecord({ status: "cancelled", summary: "已保存当前任务，可以继续研发。" });
      return Response.json({ cancelled: true, development: saved });
    },
  });
  const pending = ui.emit("neuma:agent-build", { id: "one" }); await settle();
  assert.equal(avatarState(ui.get("agent-icon")), "thinking");
  building.send({ type: "status", phase: "planning", label: "架构已通过，正在拆分研发任务。",
    architecture: architecture({ delivery: "needs_development" }), development: developmentRecord({ phase: "planning" }) });
  await settle();
  assert.equal(avatarState(ui.get("agent-icon")), "working");
  assert.equal(avatarState(sidebarAvatar(ui)), "working");
  assert.equal(ui.get("agent-development").hidden, false);
  assert.match(treeText(ui.get("agent-development")), /接收设计.*拆分任务.*开发任务.*检查验收.*整理交付/s);
  assert.equal(developmentButton(ui)!.textContent, "终止生成");
  assert.equal(ui.get("agent-build").disabled, true);
  assert.equal(ui.get("agent-send").disabled, true);
  assert.equal(ui.requests.filter((request) => request.path.endsWith("/operations") && request.body?.kind === "build").length, 1);
  assert.equal(ui.requests.some((request) => (request.path.endsWith("/operations") && request.body?.kind === "development")), false);
  building.send({ type: "status", phase: "verifying", label: "正在检查自动研发的任务", development: developmentRecord({ phase: "verifying" }) });
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal(ui.get("agent-development").children[0]!.children[1]!.children[3]!.attributes.get("aria-current"), "step");
  await developmentButton(ui)!.click();
  assert.equal(ui.requests.find((request) => request.path.endsWith("/operations") && request.body?.kind === "build")!.signal!.aborted, true);
  assert.equal(avatarState(ui.get("agent-icon")), "idle");
  assert.equal(avatarState(sidebarAvatar(ui)), "idle");
  building.send({ type: "done", result: developmentResult(developmentRecord({ status: "completed", delivery: "ready" }),
    { agent: designedDefinition(), architecture: architecture() }) }); building.close(); await pending;
  assert.equal(ui.runtime().development!.status, "cancelled");
  assert.equal(ui.get("agent-send").disabled, true);
  assert.equal(developmentButton(ui)!.textContent, "继续研发");
  const continuing = developmentButton(ui)!.click(); await settle();
  assert.equal(ui.requests.find((request) => (request.path.endsWith("/operations") && request.body?.kind === "development"))!.body.resume, true);
  await ui.emit("neuma:agents-changed", { items: requirements.map((agent) => agent.id === "one"
    ? { ...agent, draft: { goal: { value: "新需求不接受旧研发结果" } } } : agent), busy: false });
  resumed.send({ type: "status", phase: "packaging", label: "迟到的旧研发进度", development: developmentRecord() });
  resumed.send({ type: "done", result: developmentResult(developmentRecord({ status: "completed", delivery: "ready" }),
    { agent: designedDefinition(), architecture: architecture() }) }); resumed.close(); await continuing; await settle();
  assert.equal(ui.runtime().status, "missing");
  assert.equal(ui.runtime().definition, null);
  assert.equal(ui.get("agent-development").hidden, true);
  assert.equal(ui.get("agent-send").disabled, true);
  assert.doesNotMatch(ui.get("agent-runtime-status").textContent, /迟到/);
});

test("当前方案可以开始研发并显示五阶段与任务进度，完成但待连接仍禁止运行", async () => {
  const partial = stream(); let attempts = 0;
  const delivered = { ...designedDefinition(), developmentRef: { id: "dev-one", codeHash: "code-2", planHash: "plan-2" } };
  const ui = await setup({ inspect: () => Response.json(developmentResult(null)), develop: () => ++attempts === 1 ? partial.response
    : Response.json(developmentResult(developmentRecord({ status: "completed", phase: "packaging", delivery: "ready",
      package: { codeHash: "code-2", planHash: "plan-2" } }), { agent: delivered, architecture: architecture() })) });
  assert.equal(developmentButton(ui)!.textContent, "开始研发");
  const pending = developmentButton(ui)!.click(); await settle();
  assert.equal(ui.get("agent-build").disabled, true);
  await ui.emit("neuma:agent-develop", { id: "one" });
  assert.equal(ui.requests.filter((request) => (request.path.endsWith("/operations") && request.body?.kind === "development")).length, 1);
  partial.send({ type: "status", phase: "verifying", label: "正在验收当前任务", development: developmentRecord({ phase: "verifying" }) });
  await settle();
  assert.match(treeText(ui.get("agent-development")), /接收设计.*拆分任务.*开发任务.*检查验收.*整理交付.*正在验收当前任务/s);
  assert.equal(developmentButton(ui)!.textContent, "终止生成");
  partial.send({ type: "done", result: developmentResult(developmentRecord({ status: "completed", phase: "packaging", delivery: "needs_connection" })) });
  partial.close(); await pending;
  assert.match(treeText(ui.get("agent-development")), /研发已完成.*待连接/);
  assert.equal(ui.get("agent-send").disabled, true);
  assert.equal(developmentButton(ui)!.textContent, "重新检查交付");
  assert.equal(ui.runtimeEvents.at(-1)!.development!.status, "completed");
  await developmentButton(ui)!.click();
  assert.equal(ui.requests.filter((request) => (request.path.endsWith("/operations") && request.body?.kind === "development")).at(-1)!.body.resume, true);
  assert.equal(ui.runtime().status, "ready");
  assert.equal(ui.get("agent-send").disabled, false);
  assert.equal(developmentButton(ui), undefined);
});

test("刷新恢复中断记录并明确继续，切换智能体后迟到研发进度不会进入另一会话", async () => {
  const partial = stream(), saved = developmentRecord({ status: "interrupted" });
  const ui = await setup({ inspect: (path: string) => Response.json(path.endsWith("/one") ? developmentResult(saved) : readyResult(definition("two"))),
    develop: () => partial.response });
  assert.match(treeText(ui.get("agent-development")), /研发已中断/);
  assert.equal(developmentButton(ui)!.textContent, "继续研发");
  const pending = developmentButton(ui)!.click(); await settle();
  assert.equal(ui.requests.find((request) => (request.path.endsWith("/operations") && request.body?.kind === "development"))!.body.resume, true);
  await ui.route("two");
  partial.send({ type: "status", phase: "verifying", label: "一号正在验收", development: developmentRecord() }); await settle();
  assert.equal(ui.get("agent-development").hidden, true);
  assert.doesNotMatch(ui.get("agent-runtime-status").textContent, /一号/);
  partial.send({ type: "done", result: developmentResult(developmentRecord({ status: "blocked", summary: "缺少开发所需条件。" })) });
  partial.close(); await pending;
  assert.equal(ui.runtime("two").status, "ready");
  await ui.route("one");
  assert.match(treeText(ui.get("agent-development")), /研发受阻.*缺少开发所需条件/s);
  assert.equal(developmentButton(ui)!.textContent, "继续研发");
});

test("停止研发使用专属取消入口并忽略迟到完成，不重置任务进度", async () => {
  const partial = stream(); let saved: { id: string; agentId: string; status: string; phase: string; architectureRef: { version: number; candidateHash: string; }; codeHash: string; planHash: string; delivery: string; summary: string; tasks: { id: string; title: string; status: string; }[]; currentTaskId: string; }|null = null;
  const ui = await setup({ inspect: () => Response.json(developmentResult(saved)), develop: () => partial.response,
    cancelDevelopment: () => {
      saved = developmentRecord({ status: "cancelled", summary: "已取消，任务进度保留。" });
      return Response.json({ cancelled: true, development: saved });
    } });
  const pending = developmentButton(ui)!.click(); await settle();
  partial.send({ type: "status", phase: "implementing", label: "正在开发", development: developmentRecord() }); await settle();
  await developmentButton(ui)!.click();
  assert.equal(ui.requests.find((request) => (request.path.endsWith("/operations") && request.body?.kind === "development"))!.signal!.aborted, true);
  const completed = developmentRecord({ status: "completed", delivery: "ready" });
  partial.send({ type: "done", result: developmentResult(completed, { agent: designedDefinition(), architecture: architecture() }) });
  partial.close(); await pending;
  assert.equal(ui.runtime().development!.status, "cancelled");
  assert.equal(ui.runtime().development!.tasks!.length, 1);
  assert.equal(ui.get("agent-send").disabled, true);
  assert.equal(developmentButton(ui)!.textContent, "继续研发");
  assert.equal(ui.requests.filter((request) => (/\/operations\/[^/]+\/cancel$/.test(request.path) || request.path.endsWith("/development/cancel"))).length, 1);
  assert.equal(ui.requests.some((request) => request.path === "/api/agents/cancel"), false);
});

test("研发流断开重新核对后端中断状态，新需求使旧研发响应失效", async () => {
  const partial = stream(); let saved: { id: string; agentId: string; status: string; phase: string; architectureRef: { version: number; candidateHash: string; }; codeHash: string; planHash: string; delivery: string; summary: string; tasks: { id: string; title: string; status: string; }[]; currentTaskId: string; }|null = null;
  const ui = await setup({ inspect: () => Response.json(developmentResult(saved)), develop: () => partial.response });
  const pending = developmentButton(ui)!.click(); await settle();
  saved = developmentRecord({ status: "interrupted", summary: "连接中断，已有进度保留。" });
  partial.close(); await pending;
  assert.equal(ui.runtime().development!.status, "interrupted");
  assert.match(treeText(ui.get("agent-development")), /研发已中断/);
  assert.equal(developmentButton(ui)!.textContent, "继续研发");
  const old = stream();
  const second = await setup({ inspect: () => Response.json(developmentResult(null)), develop: () => old.response });
  const delayed = developmentButton(second)!.click(); await settle();
  await second.emit("neuma:agents-changed", { items: requirements.map((item) => item.id === "one"
    ? { ...item, draft: { goal: { value: "更新后的需求" } } } : item), busy: false });
  old.send({ type: "done", result: developmentResult(developmentRecord({ status: "completed", delivery: "ready" }),
    { agent: designedDefinition(), architecture: architecture() }) }); old.close(); await delayed; await settle();
  assert.equal(second.runtime().status, "missing");
  assert.equal(second.get("agent-send").disabled, true);
  assert.equal(second.get("agent-development").hidden, true);
});

test("旧需求先生成后运行，确认事件可以自动生成，并防止重复构建", async () => {
  let release!: (value: Response | PromiseLike<Response>) => void;
  const ui = await setup({ inspect: () => Response.json({ agent: null }), build: () => new Promise((done) => { release = done; }) });
  assert.equal(ui.get("agent-send").disabled, true);
  await ui.submit("任务草稿");
  assert.equal(ui.get("agent-message").value, "任务草稿");
  assert.equal(ui.requests.some((request) => request.path.endsWith("/turn")), false);
  const pending = ui.emit("neuma:agent-build", { id: "one" });
  assert.equal(ui.get("agent-build").disabled, true);
  await ui.get("agent-build").click();
  assert.equal(ui.requests.filter((request) => (request.path.endsWith("/operations") && request.body?.kind === "build")).length, 1);
  release!(Response.json(readyResult())); await pending;
  assert.equal(ui.get("agent-send").disabled, false);
  await ui.submit("整理会议");
  assert.equal(ui.item().messages.at(-1)!.content, "任务已完成");
  assert.equal(ui.item().messages[0]!.delivery, "sent");
  assert.match(ui.get("agent-runtime-status").textContent, /可以开始任务/);
});

test("构建返回待补充或需要研发时保留旧定义、展示原因并阻止运行，刷新不能绕过", async () => {
  for (const [status, delivery, expected, label] of [
    ["needs_evidence", "blocked", "needs_evidence", /待补充依据/],
    ["needs_changes", "blocked", "needs_changes", /架构需要调整/],
    ["passed", "needs_connection", "needs_connection", /仍需连接/],
    ["passed", "needs_development", "needs_development", /仍需研发/],
  ] as const) {
    const result = { agent: definition(), architecture: architecture({ status, delivery,
      summary: "尚不能处理完整任务。", issues: [{ id: "missing", blocking: true, description: "缺少资料来源依据。", remedy: "请补充来源。" }] }) };
    const ui = await setup({ build: () => Response.json(result) });
    await ui.get("agent-build").click();
    assert.equal(ui.runtime().status, expected);
    assert.equal(ui.runtime().definition!.revision, 1);
    assert.equal(ui.get("agent-send").disabled, true);
    assert.equal(ui.get("agent-error").hidden, true);
    assert.match(ui.get("agent-runtime-status").textContent, label!);
    assert.doesNotMatch(ui.get("agent-runtime-status").textContent, /缺少资料来源依据|请补充来源/);
    assert.deepEqual(ui.runtime().architecture!.issues, result.architecture.issues);
    assert.equal(ui.runtimeEvents.at(-1)!.ready, false);
    const refreshed = await setup({ inspect: () => Response.json(result) });
    assert.equal(refreshed.runtime().status, expected);
    await refreshed.submit("执行任务");
    assert.equal(refreshed.requests.some((request) => request.path.endsWith("/turn")), false);
  }
});

test("同需求旧架构引用不能解锁，新定义绑定通过的版本才可以运行", async () => {
  const record = architecture();
  const result = { agent: { ...designedDefinition(), architectureRef: { version: 1, candidateHash: "candidate-1" } }, architecture: record };
  const ui = await setup({ inspect: () => Response.json(result), build: () => Response.json({ agent: designedDefinition(), architecture: record }) });
  assert.equal(ui.get("agent-send").disabled, true);
  assert.equal(ui.runtime().status, "blocked");
  await ui.get("agent-build").click();
  assert.equal(ui.runtime().status, "ready");
  assert.equal(ui.get("agent-send").disabled, false);
  assert.match(ui.get("agent-runtime-status").textContent, /架构评估已通过/);
  await ui.submit("执行任务");
  assert.equal(ui.requests.filter((request) => request.path.endsWith("/turn")).length, 1);
  await ui.emit("neuma:agent-runtime-request", {});
  const snapshot = ui.runtimeEvents.at(-1);
  snapshot!.architecture!.status = "failed";
  assert.equal(ui.runtime().architecture!.status, "passed");
});

test("旧原型和无mode定义不可发送，保留资料快照并允许重新设计后运行", async () => {
  for (const mode of ["prototype", undefined]) {
    const old = { ...requirements[0]!, mode, status: "ready", revision: 1,
      memory: "已有偏好", profile: { name: "旧助手", description: "旧资料", icon: "📝" } };
    let builds = 0;
    const ui = await setup({ inspect: () => Response.json({ agent: old }),
      build: () => Response.json(++builds === 1 ? { agent: old } : readyResult(designedDefinition())) });
    assert.equal(ui.runtime().status, "blocked");
    assert.match(ui.get("agent-runtime-status").textContent, /旧原型已停用，请重新设计与检查后运行/);
    assert.equal(ui.get("agent-send").disabled, true);
    assert.equal(ui.get("agent-build").disabled, false);
    await ui.submit("不能直接运行");
    assert.equal(ui.requests.some((request) => request.path.endsWith("/turn")), false);
    await ui.emit("neuma:agent-runtime-request", {});
    const snapshot = ui.runtimeEvents.at(-1);
    assert.equal(snapshot!.ready, false);
    assert.equal(Reflect.get(snapshot!.definition!, "memory"), "已有偏好");
    assert.equal(snapshot!.definition!.profile!.name, "旧助手");
    await ui.get("agent-build").click();
    assert.equal(ui.runtime().status, "blocked");
    await ui.get("agent-build").click();
    assert.equal(ui.runtime().status, "ready");
    assert.equal(ui.get("agent-send").disabled, false);
  }
});

test("服务端非ready定义或不匹配的架构记录不能运行", async () => {
  const unavailable = await setup({ inspect: () => Response.json(readyResult({ ...definition(), status: "failed" })) });
  assert.equal(unavailable.runtime().architecture!.status, "passed");
  assert.equal(unavailable.runtime().architecture!.delivery, "ready");
  assert.equal(unavailable.runtime().status, "blocked");
  assert.equal(unavailable.get("agent-send").disabled, true);
  await unavailable.submit("不能运行失败的定义");
  assert.equal(unavailable.requests.some((request) => request.path.endsWith("/turn")), false);
  const stale = await setup({ inspect: () => Response.json({ agent: designedDefinition(), architecture: architecture({ draft: { goal: { value: "旧需求" } } }) }) });
  assert.equal(stale.runtime().status, "stale");
  assert.equal(stale.get("agent-send").disabled, true);
});

test("现有说明区域展示可展开的方案依据、检查结论和待接入能力", async () => {
  const record = architecture({ delivery: "needs_connection", summary: "整理指定资料后输出报告。",
    design: { profile: "workflow", rationale: "需要按顺序读取并整理资料。", capabilities: [
      { id: "internal_read_tool", status: "needs_connection", reason: "请连接指定资料来源。" },
      { id: "available_tool", status: "available", reason: "内部能力" },
    ] }, review: { summary: "结构符合需求，等待连接。", internalPrompt: "不可展示的提示词" },
    issues: [{ id: "capability", blocking: true, description: "暂时无法读取资料。", remedy: "连接后重新检查。" }],
  });
  const ui = await setup({ inspect: () => Response.json({ agent: null, architecture: record }) });
  const details = ui.get("agent-brief").children.find((node: { className: string; }) => node.className === "agent-requirements-details");
  assert.ok(details);
  assert.equal(details.children[0]!.textContent, "方案与检查结果");
  const text = (node: AgentElement): string => [node.textContent, ...node.children.map(text)].join(" ");
  assert.match(text(details), /流程助手.*需要按顺序读取并整理资料.*结构符合需求，等待连接.*连接后重新检查.*请连接指定资料来源/s);
  assert.doesNotMatch(text(details), /internal_read_tool|available_tool|不可展示的提示词|内部能力/);
});

test("方案说明只展示当前候选已通过的样例验证结论", async () => {
  for (const candidateHash of ["current", "previous"]) {
    const record = architecture({ candidateHash: "current", review: null,
      instructionRevision: { candidateHash, reason: "回答符合三点摘要要求", samples: [{ input: "样例原文" }] } });
    const ui = await setup({ inspect: () => Response.json({ agent: null, architecture: record }) });
    const brief = treeText(ui.get("agent-brief"));
    assert.equal(brief.includes("样例验证结论"), candidateHash === "current");
    assert.equal(brief.includes("回答符合三点摘要要求"), candidateHash === "current");
    assert.doesNotMatch(brief, /样例原文/);
  }
});

test("逐段显示回复且复用气泡，完成前阻止重复任务并保留下一条输入和阅读位置", async () => {
  const partial = stream(), ui = await setup({ turn: () => partial.response });
  const pending = ui.submit("当前任务"); await settle();
  const row = ui.get("agent-messages").children.at(-1), versions = ui.get("agent-messages").versions;
  assert.equal(ui.get("agent-message").value, "");
  assert.equal(ui.get("agent-cancel-reply").hidden, false);
  assert.equal(ui.get("agent-send").disabled, true);
  ui.get("agent-message").value = "下一条草稿";
  await ui.get("agent-chat-form").dispatchEvent({ type: "submit", preventDefault() {} });
  assert.equal(ui.requests.filter((request) => request.path.endsWith("/turn")).length, 1);
  partial.send({ type: "text-start" }); partial.send({ type: "text-delta", delta: "会议" }); await settle();
  assert.equal(row!.children[0]!.textContent, "会议");
  ui.get("agent-messages").scrollHeight = 1000; ui.get("agent-messages").scrollTop = 20;
  partial.send({ type: "text-delta", delta: "已整理" });
  partial.send({ type: "done", result: completed(ui.requests.find((request) => request.path.endsWith("/turn"))!.body, "会议已整理") });
  partial.close(); await pending;
  assert.equal(row!.children[0]!.textContent, "会议已整理");
  assert.equal(ui.get("agent-messages").versions, versions);
  assert.equal(ui.get("agent-messages").scrollTop, 20);
  assert.equal(ui.get("agent-message").value, "下一条草稿");
  assert.equal(ui.item().messages.at(-1)!.status, "complete");
  assert.equal(ui.get("agent-cancel-reply").hidden, true);
});

test("停止发送取消请求并保留部分回复，迟到完成不会把任务标为成功", async () => {
  const partial = stream(), ui = await setup({ turn: () => partial.response });
  const pending = ui.submit("当前任务"); await settle();
  partial.send({ type: "text-delta", delta: "部分结果" }); await settle();
  const request = ui.requests.find((item) => item.path.endsWith("/turn"));
  await ui.get("agent-cancel-reply").click();
  assert.equal(request!.signal!.aborted, true);
  assert.equal(ui.requests.find((item) => item.path.endsWith("/cancel"))!.body.sessionId, request!.body.sessionId);
  partial.send({ type: "text-delta", delta: "迟到内容" });
  partial.send({ type: "done", result: completed(request!.body) }); partial.close(); await pending;
  assert.equal(ui.item().messages[0]!.delivery, "stopped");
  assert.equal(ui.item().messages[1]!.status, "stopped");
  assert.equal(ui.item().messages[1]!.content, "部分结果");
  const recovery = ui.get("agent-messages").querySelector(".user")!.children.at(-1)!.children[1];
  ui.get("agent-message").value = "下一条草稿"; await recovery!.click();
  assert.equal(ui.get("agent-message").value, "下一条草稿\n\n当前任务");
});

test("任务结束保留设置编辑、产物或历史栏焦点，发送按钮上的焦点才恢复到输入框", async () => {
  for (const focusedId of ["agent-panel-toggle", "agent-profile-name", "agent-memory-input", "agent-artifacts-open", "agent-files-refresh", "agent-history-toggle", "agent-send"]) {
    const partial = stream(), ui = await setup({ turn: () => partial.response });
    if (focusedId === "agent-send") ui.get(focusedId).focus();
    const pending = ui.submit("当前任务"); await settle();
    if (focusedId !== "agent-send") ui.get(focusedId).focus();
    partial.send({ type: "done", result: completed(ui.requests.find((request) => request.path.endsWith("/turn"))!.body) });
    partial.close(); await pending;
    assert.equal(ui.document.activeElement, ui.get(focusedId === "agent-send" ? "agent-message" : focusedId));
  }
});

test("断流保留部分内容与失败标记，恢复输入后重试不复制失败消息和上下文", async () => {
  let calls = 0;
  const partial = stream(), ui = await setup({ turn: (body) => ++calls === 1 ? partial.response : Response.json(completed(body)) });
  const pending = ui.submit("当前任务"); await settle();
  partial.send({ type: "text-delta", delta: "部分结果" }); partial.close(); await pending;
  assert.equal(ui.item().messages.at(-1)!.content, "部分结果");
  assert.equal(ui.item().messages.at(-1)!.status, "error");
  assert.equal(ui.get("agent-message").value, "当前任务");
  assert.match(ui.get("agent-error").textContent, /回复尚未完成/);
  await ui.submit("当前任务");
  assert.equal(ui.item().messages.length, 2);
  assert.deepEqual(ui.requests.filter((item) => item.path.endsWith("/turn"))[1]!.body.history, []);
  assert.equal(ui.item().messages[0]!.delivery, "sent");
});

test("失败重试恢复问题和引用，切换助手不带出引用，成功后再问不重复附加", async () => {
  let calls = 0;
  const ui = await setup({ turn: body => ++calls === 1
    ? Response.json({ error: "暂时不可用" }, { status: 502 }) : Response.json(completed(body)) });
  ui.item().quoteDraft = [{ kind: "assistant", text: "对照组使用同一模型" }];
  await ui.submit("为什么？");
  assert.equal(ui.get("agent-message").value, "为什么？");
  assert.match(treeText(ui.get("agent-chat-form")), /对照组使用同一模型/);
  await ui.route("two");
  assert.doesNotMatch(treeText(ui.get("agent-chat-form")), /对照组使用同一模型/);
  await ui.route("one");
  await ui.submit("为什么？");
  assert.equal(ui.item().messages.length, 2);
  assert.equal(ui.item().messages[0]!.content, "为什么？");
  assert.equal(ui.item().messages[0]!.quotes?.length, 1);
  await ui.submit("继续");
  const turns = ui.requests.filter(request => request.path.endsWith("/turn")).map(request => request.body);
  assert.match(turns[0]!.message, /对照组使用同一模型/);
  assert.equal(turns[0]!.message, turns[1]!.message);
  assert.equal(turns[2]!.message, "继续");
  assert.equal(turns[2]!.history[0]!.content, turns[0]!.message);
});

test("切换智能体保留各自输入，运行和回复不串到其他智能体", async () => {
  const partial = stream(), ui = await setup({ turn: (body) => body.agentId === "one" ? partial.response : Response.json(completed(body, "日报已完成")) });
  const pending = ui.submit("整理会议"); await settle();
  ui.get("agent-message").value = "会议下一条"; await ui.route("two");
  await ui.submit("生成日报");
  const row = ui.get("agent-messages").children.at(-1);
  partial.send({ type: "text-delta", delta: "会议部分" }); await settle();
  assert.equal(row!.children[0]!.textContent, "日报已完成");
  const turns = ui.requests.filter((item) => item.path.endsWith("/turn"));
  assert.notEqual(turns[0]!.body.sessionId, turns[1]!.body.sessionId);
  assert.equal(turns[1]!.body.history.length, 0);
  partial.send({ type: "done", result: completed(turns[0]!.body, "会议已完成") }); partial.close(); await pending;
  assert.equal(avatarState(sidebarAvatar(ui)), "idle");
  await ui.route("one");
  assert.equal(ui.get("agent-message").value, "会议下一条");
  assert.equal(ui.get("agent-messages").children.at(-1)!.children[0]!.textContent, "会议已完成");
});

test("新对话生成独立会话并停止旧任务，旧任务迟到的失败不能恢复到新对话", async () => {
  const partial = stream(), ui = await setup({ turn: () => partial.response });
  const pending = ui.submit("旧任务"); await settle();
  const oldConversation = ui.item(), oldSession = oldConversation.sessionId;
  partial.send({ type: "text-delta", delta: "已完成的部分" }); await settle();
  ui.get("agent-message").value = "旧对话下一项草稿";
  await ui.sidebar().newChat.click();
  assert.notEqual(ui.item().id, oldConversation.id);
  assert.notEqual(ui.item().sessionId, oldSession);
  assert.equal(ui.item().messages.length, 0);
  assert.equal(ui.get("agent-messages").children[0]!.className, "welcome");
  assert.equal(ui.requests.find((request) => request.path === "/api/agents/turn")!.signal!.aborted, true);
  assert.equal(ui.requests.find((request) => request.path === "/api/agents/cancel")!.body.sessionId, oldSession);
  assert.equal(ui.document.activeElement, ui.get("agent-message"));
  partial.close(); await pending;
  assert.equal(ui.get("agent-message").value, "");
  assert.equal(ui.item().messages.length, 0);
  const saved = ui.records.get(`one/${oldConversation.id}`);
  assert.equal(saved!.messages![1]!.content, "已完成的部分");
  assert.equal(saved!.messages![1]!.status, "stopped");
  await ui.select(oldConversation.id);
  assert.equal(ui.get("agent-message").value, "旧对话下一项草稿");
});

test("需求修改使产物过期待重新生成，保留可见消息且新版本不恢复旧上下文", async () => {
  const ui = await setup();
  await ui.submit("旧版本任务");
  const original = ui.item().sessionId;
  const updated = requirements.map((item) => item.id === "one" ? { ...item, draft: { goal: { value: "新的会议任务", source: "user" } } } : item);
  await ui.emit("neuma:agents-changed", { items: updated, busy: false });
  assert.equal(ui.get("agent-send").disabled, true);
  assert.match(ui.get("agent-runtime-status").textContent, /需求已更新/);
  await ui.get("agent-build").click();
  assert.notEqual(ui.item().sessionId, original);
  assert.equal(ui.item().messages.length, 2);
  await ui.submit("新版本任务");
  assert.equal(ui.item().messages.at(-1)!.revision, "2");
  assert.deepEqual(ui.requests.filter((item) => item.path.endsWith("/turn"))[1]!.body.history, []);
});

test("自动保存真实问答，刷新恢复时仅把同版本成功对话带回后端", async () => {
  const ui = await setup();
  await ui.submit("已保存任务");
  const restored = await setup({ stored: ui.stored, records: ui.records });
  assert.equal(restored.item().messages.length, 2);
  assert.equal(restored.item().messages[1]!.status, "complete");
  await restored.submit("追问");
  const history = restored.requests.find((item) => item.path.endsWith("/turn"))!.body.history;
  assert.deepEqual(history, [
    { role: "user", content: "已保存任务", revision: "1" },
    { role: "assistant", content: "任务已完成", revision: "1" },
  ]);
});

test("首次发送在会话日期下显示首句，流式和后续通知保留单个日期且不写入消息", async () => {
  const partial = stream(), ui = await setup({ turn: () => partial.response });
  const container = ui.get("agent-messages");
  assert.equal(container.querySelector(".conversation-date"), null);
  const pending = ui.submit("这是第一句话"); await settle();
  const date = container.querySelector(".conversation-date"), user = container.querySelector(".user");
  assert.ok(date); assert.equal(date.tagName, "TIME"); assert.equal(container.children[0], date);
  assert.equal(container.children[1], user); assert.match(treeText(user!), /这是第一句话/);
  assert.equal(date.getAttribute("datetime"), new Date(ui.item().createdAt!).toISOString());
  assert.equal(date.textContent, new Date(ui.item().createdAt!).toLocaleDateString("zh-CN", { year: "numeric", month: "long", day: "numeric" }));
  assert.deepEqual(Array.from(ui.item().messages, (entry) => entry.role), ["user", "assistant"]);
  partial.send({ type: "text-delta", delta: "正在回复首句" }); await settle();
  assert.equal(container.querySelector(".conversation-date"), date);
  assert.equal(container.querySelector(".user"), user);
  assert.equal(container.children.filter((child) => child.matches(".conversation-date")).length, 1);
  const request = ui.requests.find((entry) => entry.path.endsWith("/turn"));
  partial.send({ type: "done", result: completed(request!.body) }); partial.close(); await pending;
  assert.equal(container.querySelector(".conversation-date"), date);
  assert.equal(ui.records.values().next().value!.messages!.length, 2);
  assert.equal(ui.records.values().next().value!.messages!.some((entry) => entry.role === "date" || entry.dateTime), false);
});

test("切换历史和刷新按当前会话createdAt显示日期，重复渲染不叠加日期", async () => {
  const saved = (id: string, createdAt: string, content: string) => ({ schemaVersion: 4, id, agentId: "one", title: content,
    createdAt, updatedAt: createdAt, saveVersion: 1, mutationId: `saved-${id}`,
    messages: [{ role: "user", content, delivery: "sent", revision: "1" }, { role: "assistant", content: "已完成", status: "complete", revision: "1" }] });
  const records = new Map([["one/first", saved("first", "2026-10-10T08:00:00.000Z", "第一场会议")],
    ["one/second", saved("second", "2026-10-12T08:00:00.000Z", "第二场会议")]]);
  const ui = await setup({ records }), container = ui.get("agent-messages");
  const assertDate = (view: AgentUi, stamp: string, content: string|RegExp) => {
    const messages = view.get("agent-messages"), dates = messages.children.filter((child) => child.matches(".conversation-date"));
    assert.equal(dates.length, 1); assert.equal(dates[0]!.getAttribute("datetime"), stamp);
    assert.equal(messages.children[0], dates[0]); assert.match(treeText(messages.children[1]!), new RegExp(content));
  };
  assertDate(ui, "2026-10-12T08:00:00.000Z", "第二场会议");
  await ui.select("first"); assertDate(ui, "2026-10-10T08:00:00.000Z", "第一场会议");
  await ui.emit("neuma:agents-changed", { items: requirements, busy: false });
  assertDate(ui, "2026-10-10T08:00:00.000Z", "第一场会议");
  await ui.route("two"); await ui.route("one");
  assertDate(ui, "2026-10-10T08:00:00.000Z", "第一场会议");
  const restored = await setup({ stored: ui.stored, records });
  assertDate(restored, "2026-10-10T08:00:00.000Z", "第一场会议");
  await ui.sidebar().newChat.click();
  assert.equal(container.querySelector(".conversation-date"), null);
});

test("旧会话缺少或无效日期时保留首句，日期恢复后只补显示标记", async () => {
  const ui = await setup(), item = ui.item();
  item.messages.push({ role: "user", content: "旧会话第一句话", delivery: "sent" },
    { role: "assistant", content: "旧会话回复", status: "complete" });
  for (const createdAt of [undefined, "无效日期"]) {
    item.createdAt = createdAt;
    await ui.emit("neuma:agents-changed", { items: requirements, busy: false });
    assert.equal(ui.get("agent-messages").querySelector(".conversation-date"), null);
    assert.match(treeText(ui.get("agent-messages").children[0]!), /旧会话第一句话/);
  }
  item.createdAt = "2026-10-10T08:00:00.000Z";
  await ui.emit("neuma:agents-changed", { items: requirements, busy: false });
  assert.equal(ui.get("agent-messages").querySelector(".conversation-date")!.getAttribute("datetime"), item.createdAt);
  assert.equal(item.messages.length, 2);
});

test("自动保存到独立记录，清除浏览器后可恢复，新建空白不会增加记录", async () => {
  const ui = await setup();
  assert.equal(ui.get("agent-chat-save-status").hidden, true);
  await ui.submit("磁盘保存任务");
  assert.equal(ui.requests.some((request) => request.path.includes("/conversations/") && request.body), true);
  assert.equal(ui.item().saved, true);
  assert.equal(ui.get("agent-chat-save-status").hidden, true);
  assert.match(ui.get("agent-storage-note").textContent, /已自动保存在 Agent 文件夹/);
  const restored = await setup({ records: ui.records });
  assert.equal(restored.item().messages[0]!.content, "磁盘保存任务");
  assert.equal(restored.item().messages[1]!.status, "complete");
  assert.equal(restored.item().saved, true);
  assert.equal(restored.get("agent-chat-save-status").hidden, true);
  await restored.sidebar().newChat.click();
  assert.equal(restored.item().messages.length, 0);
  assert.equal(restored.get("agent-chat-save-status").hidden, true);
  assert.equal(restored.records.size, 1);
  assert.equal([...restored.records.values()][0]!.messages![0]!.content, "磁盘保存任务");
});

test("左栏逐条显示当前智能体历史，切换继续聊天并刷新恢复选中项", async () => {
  const ui = await setup();
  await ui.submit("第一条对话"); const first = ui.item().id;
  await ui.sidebar().newChat.click();
  assert.equal(String(ui.sidebar().list.children.length), "1");
  await ui.submit("第二条对话"); const second = ui.item().id;
  assert.notEqual(first, second);
  assert.equal(historyRows(ui).length, 2);
  assert.ok(historyRows(ui).some((row) => row.children[0]!.children[0]!.textContent === "第一条对话"));
  await ui.select(first);
  assert.equal(ui.get("agent-conversation-title").textContent, "第一条对话");
  await ui.submit("只追问第一条");
  const request = ui.requests.filter((entry) => entry.path.endsWith("/turn")).at(-1);
  assert.equal(request!.body.history[0]!.content, "第一条对话");
  assert.equal(request!.body.history.some((entry: { content: string; }) => entry.content === "第二条对话"), false);
  const restored = await setup({ stored: ui.stored, records: ui.records });
  assert.equal(restored.item().id, first);
  assert.equal(restored.item().messages.length, 4);
  await restored.route("two");
  assert.equal(String(restored.sidebar().list.children.length), "0");
});

test("历史默认显示最近4条，展开显示其余记录并保留时间与同步信息", async () => {
  const clock = new Date(2026, 9, 11, 12).getTime();
  const stamp = (year: number, month: number, day: number|undefined) => new Date(year, month - 1, day, 10, 30).toISOString();
  const entries: [string, string, string][] = [
    ["today", "今天记录", stamp(2026, 10, 11)], ["yesterday", "昨天记录", stamp(2026, 10, 10)],
    ["recent", "六天前记录", stamp(2026, 10, 5)], ["month", "七天前记录", stamp(2026, 10, 4)],
    ["year", "去年记录", stamp(2025, 9, 20)], ["invalid", "无日期记录", "invalid-date"],
  ];
  const records = new Map(entries.map(([id, title, updatedAt]) => [`one/${id}`, { id, title, updatedAt, agentId: "one",
    schemaVersion: 4, createdAt: stamp(2025, 9, 20), saveVersion: 1, mutationId: `saved-${id}`,
    ...(id === "recent" ? { pendingSync: true } : {}),
    messages: [{ role: "user", content: title, delivery: "sent", revision: "1" },
      { role: "assistant", content: "已完成", status: "complete", revision: "1" }] }]));
  const ui = await setup({ clock, records });
  assert.equal(historyRows(ui).length, 4);
  assert.equal(ui.sidebar().more.hidden, false);
  ui.get("agent-message").value = "尚未发送";
  await ui.sidebar().more.click();
  assert.equal(historyRows(ui).length, 6);
  assert.equal(ui.get("agent-message").value, "尚未发送");
  const today = historyRows(ui).find((row) => row.children[0]!.dataset.conversationId === "today");
  const month = historyRows(ui).find((row) => row.children[0]!.dataset.conversationId === "month");
  const recent = historyRows(ui).find((row) => row.children[0]!.dataset.conversationId === "recent");
  assert.match(today!.children[0]!.children[1]!.textContent, /^\d{2}:\d{2}$/);
  assert.match(month!.children[0]!.children[1]!.textContent, /10\/4/);
  assert.match(recent!.children[0]!.children[1]!.textContent, /待同步/);
  assert.doesNotMatch(ui.sidebar().status.textContent, /按最近更新排列/);
});

test("主导航按Agent懒加载历史，跨Agent选择保留各自输入草稿", async () => {
  const record = (agentId: string, id: string) => ({ schemaVersion: 4, agentId, id, title: `记录-${id}`, saveVersion: 1,
    mutationId: id, createdAt: "2026-10-14T00:00:00Z", updatedAt: "2026-10-14T00:00:00Z",
    messages: [{ role: "user", content: `记录-${id}`, revision: "1", delivery: "sent" }] });
  const ui = await setup({ records: new Map([["two/two-first", record("two", "two-first")],
    ["two/two-second", record("two", "two-second")]]) });
  assert.equal(ui.requests.filter((entry) => entry.path === "/api/agents/two/conversations").length, 0);
  const other = ui.sidebar("two");
  assert.equal(ui.sidebar().newChat.hidden, false);
  await other.link.click(); await settle();
  assert.equal(ui.requests.filter((entry) => entry.path === "/api/agents/two/conversations").length, 1);
  assert.equal(other.list.children.length, 2);
  assert.equal(ui.get("agent-title").textContent, "会议助手");
  ui.get("agent-message").value = "会议草稿";
  await other.list.children[1]!.children[0]!.click(); await settle();
  assert.equal(ui.item("two").id, "two-second");
  assert.equal(ui.get("agent-title").textContent, "日报助手");
  ui.get("agent-message").value = "日报草稿";
  await ui.route("one"); assert.equal(ui.get("agent-message").value, "会议草稿");
  await ui.route("two"); assert.equal(ui.get("agent-message").value, "日报草稿");
});

test("整个Agent标题区域反复点击开合，头像与空白有效且空格不因长按重复", async () => {
  const ui = await setup(); await ui.submit("已经保存的对话");
  const view = ui.sidebar("one"), header = view.root.children[0], active = ui.item();
  ui.get("agent-message").value = "未发送草稿";
  const reads = ui.requests.filter((entry) => entry.path === "/api/agents/one/conversations").length;
  for (const [target, open] of [[view.link.children[1], false], [view.icon, true], [header, false], [view.link, true]] as const) {
    await target!.click(); await settle();
    assert.equal(view.expanded, open);
    assert.equal(view.link.getAttribute("aria-expanded"), String(open));
    assert.equal(view.body.inert, !open);
    assert.equal(ui.item(), active);
    assert.equal(ui.get("agent-message").value, "未发送草稿");
  }
  const closing: FixtureEvent = { type: "click", bubbles: true }; await view.link.dispatchEvent(closing);
  assert.equal(closing.defaultPrevented, true, "收起不能导航或切走当前会话");
  assert.equal(view.expanded, false);
  const key: FixtureEvent = { type: "keydown", key: " ", bubbles: true }; await view.link.dispatchEvent(key);
  assert.equal(key.defaultPrevented, true); assert.equal(view.expanded, true);
  await view.link.dispatchEvent({ type: "keydown", key: " ", repeat: true, bubbles: true });
  assert.equal(view.expanded, true, "长按空格不能反复闪动");
  await view.list.children[0]!.children[0]!.click(); assert.equal(view.expanded, true, "点击历史不收起标题");
  assert.equal(ui.requests.filter((entry) => entry.path === "/api/agents/one/conversations").length, reads);
});

test("侧栏新对话图标进入对应Agent的空白会话，保留其他Agent草稿且不折叠历史", async () => {
  const ui = await setup(); await ui.submit("会议助手的已保存工作");
  const first = ui.item(); ui.get("agent-message").value = "会议助手的草稿";
  const other = ui.sidebar("two");
  await other.newChat.children[0]!.children[0]!.click(); await settle();
  const blank = ui.item("two");
  assert.equal(ui.get("agent-title").textContent, "日报助手");
  assert.equal(blank.messages.length, 0); assert.equal(ui.get("agent-message").value, "");
  assert.equal(ui.document.activeElement, ui.get("agent-message"));
  assert.equal(other.expanded, true);
  await other.newChat.click(); await settle();
  assert.notEqual(ui.item("two").id, blank.id); assert.equal(other.expanded, true);
  assert.equal(other.newChat.getAttribute("aria-expanded"), null);
  await ui.route("one");
  assert.equal(ui.item(), first); assert.equal(ui.get("agent-message").value, "会议助手的草稿");
});

test("刷新恢复未选中Agent的展开历史，删除到4条时更多按钮归还焦点", async () => {
  const stored = new Map([["neuma.sidebar.history-open.v1.sidebar-agent-history-two", "true"]]);
  const records = new Map(Array.from({ length: 5 }, (_, index) => {
    const id = `saved-${index}`, date = new Date(2026, 9, 14, index).toISOString();
    return [`two/${id}`, { schemaVersion: 4, id, agentId: "two", title: id, saveVersion: 1, mutationId: id,
      createdAt: date, updatedAt: date, messages: [{ role: "user", content: id, revision: "1", delivery: "sent" }] }];
  }));
  const ui = await setup({ stored, records }); await settle();
  const other = ui.sidebar("two");
  assert.equal(other.expanded, true); assert.equal(other.list.children.length, 4);
  assert.equal(other.more.hidden, false); other.more.focus();
  await ui.remove("saved-0", "two");
  assert.equal(other.more.hidden, true);
  assert.equal(ui.document.activeElement, other.link);
  assert.equal(ui.get("agent-title").textContent, "会议助手");
});

test("首次历史读取迟到时，跨Agent切换仍保留临时空对话的输入草稿", async () => {
  let release!: (value: Response | PromiseLike<Response>) => void;
  const record = { schemaVersion: 4, id: "saved-one", agentId: "one", title: "已保存历史", saveVersion: 1,
    mutationId: "saved-one", createdAt: "2026-10-14T00:00:00Z", updatedAt: "2026-10-14T00:00:00Z",
    messages: [{ role: "user", content: "已保存历史", delivery: "sent", revision: "1" }] };
  const ui = await setup({ initialAgentId: null, records: new Map([["one/saved-one", record]]),
    historyRequest: (path: string) => path === "/api/agents/one/conversations" ? new Promise((done) => { release = done; }) : undefined });
  const opening = ui.route("one"); await settle();
  ui.get("agent-message").value = "会议未发送草稿";
  await ui.route("two"); ui.get("agent-message").value = "日报未发送草稿";
  release!(Response.json({ conversations: [record] })); await opening;
  await ui.route("one"); assert.equal(ui.get("agent-message").value, "会议未发送草稿");
  await ui.route("two"); assert.equal(ui.get("agent-message").value, "日报未发送草稿");
});

test("历史操作菜单按记录切换且互斥，Esc返回触发按钮，外部点击关闭", async () => {
  const ui = await setup(); await ui.submit("第一条对话"); const first = ui.item().id;
  await ui.sidebar().newChat.click(); await ui.submit("第二条对话"); const second = ui.item().id;
  const firstMore = historyMore(ui, first), secondMore = historyMore(ui, second);
  assert.equal(firstMore!.className, "agent-history-more");
  assert.equal(firstMore!.attributes.get("aria-label"), "对话操作：第一条对话");
  assert.equal(firstMore!.attributes.get("aria-haspopup"), "menu");
  await firstMore!.click();
  assert.equal(ui.item().id, second, "打开非当前记录菜单不会切换对话");
  assert.equal(ui.get("agent-history-menu").hidden, false);
  assert.equal(firstMore!.attributes.get("aria-expanded"), "true");
  assert.ok(Number.isFinite(Number.parseFloat(ui.get("agent-history-menu").style.top!)));
  await firstMore!.click();
  assert.equal(ui.get("agent-history-menu").hidden, true);
  assert.equal(firstMore!.attributes.get("aria-expanded"), "false");
  await firstMore!.click(); await secondMore!.click();
  assert.equal(firstMore!.attributes.get("aria-expanded"), "false");
  assert.equal(secondMore!.attributes.get("aria-expanded"), "true");
  await ui.document.dispatchEvent({ type: "keydown", key: "Escape", target: ui.get("agent-history-delete") });
  assert.equal(ui.get("agent-history-menu").hidden, true);
  assert.equal(ui.document.activeElement, secondMore);
  await firstMore!.click(); await ui.get("agent-message").click();
  assert.equal(ui.get("agent-history-menu").hidden, true);
  assert.equal(firstMore!.attributes.get("aria-expanded"), "false");
});

test("智能体与群组独立列表滚动时关闭历史悬浮菜单，焦点返回触发按钮", async () => {
  const ui = await setup(); await ui.submit("已有记录");
  const more = historyMore(ui, ui.item().id);
  for (const id of ["sidebar-agent-list", "sidebar-group-list", "sidebar-scroll"]) {
    await more!.click(); ui.get("agent-history-delete").focus();
    assert.equal(ui.get("agent-history-menu").hidden, false);
    await ui.get(id).dispatchEvent({ type: "scroll", bubbles: false });
    assert.equal(ui.get("agent-history-menu").hidden, true);
    assert.equal(ui.document.activeElement, more);
  }
});

test("历史操作支持键盘打开与Tab关闭，菜单更新把删除焦点还给同记录按钮", async () => {
  const ui = await setup(); await ui.submit("已有记录"); const cid = ui.item().id;
  const more = historyMore(ui, cid); more!.focus();
  await more!.dispatchEvent({ type: "keydown", key: "ArrowDown", bubbles: true });
  assert.equal(ui.get("agent-history-menu").hidden, false);
  assert.equal(ui.document.activeElement, ui.get("agent-history-delete"));
  for (const key of ["ArrowUp", "ArrowDown", "Home", "End"]) {
    await ui.document.dispatchEvent({ type: "keydown", key, target: ui.get("agent-history-delete") });
    assert.equal(ui.document.activeElement, ui.get("agent-history-delete"));
  }
  const tab: FixtureEvent = { type: "keydown", key: "Tab", target: ui.get("agent-history-delete") };
  await ui.document.dispatchEvent(tab);
  assert.notEqual(tab.defaultPrevented, true, "关闭菜单后保留原生Tab导航");
  assert.equal(ui.get("agent-history-menu").hidden, true);
  assert.equal(ui.document.activeElement, more);
  await more!.click(); ui.get("agent-history-delete").focus();
  await ui.emit("neuma:agent-profile-changed", { id: "one" });
  await ui.emit("neuma:agents-changed", { items: requirements, busy: false });
  assert.equal(ui.get("agent-history-menu").hidden, true);
  assert.equal(ui.document.activeElement, historyMore(ui, cid));
});

test("菜单删除保留明确确认，取消不发请求，确认只删除菜单对应记录", async () => {
  let approve = false;
  const ui = await setup({ confirm: () => approve });
  await ui.submit("保留的对话"); const kept = ui.item().id;
  await ui.sidebar().newChat.click(); await ui.submit("删除的对话"); const removed = ui.item().id;
  await historyMore(ui, kept)!.click(); await ui.get("agent-history-delete").click();
  assert.match(ui.confirmations[0]!.subject!, /保留的对话/);
  assert.equal(ui.confirmations[0]!.tone, "danger");
  assert.equal(ui.requests.some((request) => request.path.endsWith("/remove")), false);
  assert.equal(ui.history().length, 2);
  approve = true;
  await historyMore(ui, removed)!.click(); await ui.get("agent-history-delete").click();
  assert.match(ui.confirmations.at(-1)!.subject!, /删除的对话/);
  assert.equal(ui.requests.filter((request) => request.path.endsWith("/remove")).length, 1);
  assert.equal(ui.requests.find((request) => request.path.endsWith("/remove"))!.path, `/api/agents/one/conversations/${removed}/remove`);
  assert.equal(ui.item().id, kept);
  assert.equal(ui.history().some((item) => item.id === removed), false);
});

test("删除非当前历史时焦点避开禁用按钮，成功或失败都保留当前对话", async () => {
  for (const success of [true, false]) {
    let release!: (value: Response | PromiseLike<Response>) => void;
    const ui = await setup({ historyRequest: (path: string) => path.endsWith("/remove")
      ? new Promise((done) => { release = done; }) : undefined });
    await ui.submit("非当前的历史记录"); const removed = ui.item().id;
    await ui.sidebar().newChat.click(); await ui.submit("当前对话"); const current = ui.item().id;
    await historyMore(ui, removed)!.click();
    const deleting = ui.get("agent-history-delete").click(); await settle();
    assert.equal(ui.item().id, current);
    assert.equal(historyMore(ui, removed)!.disabled, true);
    assert.equal(ui.document.activeElement, ui.sidebar().link);
    assert.equal(ui.document.activeElement.disabled, false);
    if (success) {
      ui.records.set(`one/${removed}`, { id: removed, agentId: "one", deletedAt: new Date().toISOString() });
      release!(Response.json({ deleted: true, id: removed }));
    } else release!(Response.json({ error: "删除失败，请重试。" }, { status: 502 }));
    await deleting;
    assert.equal(ui.item().id, current);
    assert.equal(ui.get("agent-conversation-title").textContent, "当前对话");
    assert.equal(ui.document.activeElement, ui.sidebar().link);
    if (success) assert.equal(ui.history().some((item) => item.id === removed), false);
    else {
      assert.equal(ui.history().some((item) => item.id === removed), true);
      assert.match(`${ui.get("agent-error").textContent} ${ui.sidebar().status.textContent}`, /删除失败/);
    }
  }
});

test("切换历史或Agent关闭旧菜单，隐藏菜单的迟到删除不会操作原记录", async () => {
  const ui = await setup(); await ui.submit("第一条对话"); const first = ui.item().id;
  await ui.sidebar().newChat.click(); await ui.submit("第二条对话"); const second = ui.item().id;
  await historyMore(ui, first)!.click(); await ui.select(first);
  assert.equal(ui.get("agent-history-menu").hidden, true);
  await ui.get("agent-history-delete").click();
  assert.equal(ui.requests.some((request) => request.path.endsWith("/remove")), false);
  await historyMore(ui, second)!.click(); await ui.route("two");
  assert.equal(ui.get("agent-history-menu").hidden, true);
  await ui.get("agent-history-delete").click();
  assert.equal(ui.requests.some((request) => request.path.endsWith("/remove")), false);
  assert.equal(ui.history("one").length, 2);
});

test("删除当前历史打开剩余记录，删除最后一条回到空白，刷新不能恢复已删聊天", async () => {
  const ui = await setup(); await ui.submit("保留的对话"); const first = ui.item().id;
  await ui.sidebar().newChat.click(); await ui.submit("删除的对话"); const second = ui.item().id;
  await ui.remove(second);
  assert.equal(ui.item().id, first);
  assert.equal(String(ui.sidebar().list.children.length), "1");
  assert.equal(ui.records.get(`one/${second}`)!.messages, undefined);
  const restored = await setup({ stored: ui.stored, records: ui.records });
  assert.equal(restored.item().id, first);
  assert.equal(restored.history().some((entry) => entry.id === second), false);
  await restored.remove(first);
  assert.equal(restored.item().messages.length, 0);
  assert.equal(String(restored.sidebar().list.children.length), "0");
});

test("切换历史对话即停止原任务，保存部分回复且忽略迟到文本", async () => {
  const partial = stream(); let turns = 0;
  const ui = await setup({ turn: (body) => ++turns === 1 ? Response.json(completed(body)) : partial.response });
  await ui.submit("已有对话"); const first = ui.item().id;
  await ui.sidebar().newChat.click(); const pending = ui.submit("运行中的对话"); await settle();
  const second = ui.item().id;
  partial.send({ type: "text-delta", delta: "部分内容" }); await settle();
  await ui.select(first);
  assert.equal(ui.requests.filter((entry) => entry.path.endsWith("/turn"))[1]!.signal!.aborted, true);
  partial.send({ type: "text-delta", delta: "不应出现" }); partial.close(); await pending;
  assert.equal(ui.item().id, first);
  const saved = ui.records.get(`one/${second}`);
  assert.equal(saved!.messages![1]!.content, "部分内容");
  assert.equal(saved!.messages![1]!.status, "stopped");
  assert.equal(ui.item().messages[0]!.content, "已有对话");
});

test("历史栏折叠独立于旧产物偏好，并返还焦点和刷新保存", async () => {
  const ui = await setup({ stored: new Map([["neuma-agent-artifacts-collapsed", "true"]]) });
  assert.equal(ui.sidebar().body.hidden, false);
  assert.equal(ui.sidebar().body.inert, false);
  assert.equal(ui.sidebar().body.attributes.get("aria-hidden"), "false");
  ui.sidebar().link.focus();
  await ui.sidebar().link.click();
  assert.equal(ui.sidebar().root.classes.has("history-collapsed"), true);
  assert.equal(ui.document.activeElement, ui.sidebar().link);
  const previous = ui.item().id;
  ui.get("agent-message").value = "旧对话草稿";
  await ui.sidebar().newChat.click();
  assert.notEqual(ui.item().id, previous);
  assert.equal(ui.get("agent-message").value, "");
  assert.equal(ui.document.activeElement, ui.get("agent-message"));
  assert.equal(ui.sidebar().body.hidden, false);
  assert.equal(ui.sidebar().body.inert, true);
  assert.equal(ui.sidebar().body.attributes.get("aria-hidden"), "true");
  assert.equal(ui.get("agent-conversation").hidden, false);
  const restored = await setup({ stored: ui.stored });
  assert.equal(restored.sidebar().body.hidden, false);
  assert.equal(restored.sidebar().body.inert, true);
  assert.equal(restored.sidebar().body.attributes.get("aria-hidden"), "true");
  assert.equal(restored.sidebar().link.attributes.get("aria-expanded"), "false");
});

test("历史栏从列表内收起返还焦点，反复开合不改变对话和输入草稿", async () => {
  const ui = await setup();
  await ui.submit("已保存的对话内容");
  const item = ui.item(), records = JSON.stringify([...ui.records]);
  const messages = JSON.stringify(item.messages), requests = ui.requests.length;
  const title = item.title;
  ui.get("agent-message").value = "尚未发送的任务草稿";
  historyRows(ui)[0]!.children[0]!.focus();
  for (let index = 0; index < 4; index++) {
    await ui.sidebar().link.click();
    assert.equal(ui.sidebar().body.inert, index % 2 === 0);
    assert.equal(ui.sidebar().body.attributes.get("aria-hidden"), String(index % 2 === 0));
    assert.equal(ui.sidebar().body.hidden, false);
    assert.equal(ui.get("agent-message").value, "尚未发送的任务草稿");
    assert.equal(ui.item(), item); assert.equal(item.title, title);
    assert.equal(JSON.stringify(item.messages), messages); assert.equal(JSON.stringify([...ui.records]), records);
    assert.equal(ui.requests.length, requests);
    if (index % 2 === 0) assert.equal(ui.document.activeElement, ui.sidebar().link);
  }
  assert.equal(ui.stored.get("neuma.sidebar.history-open.v1.sidebar-agent-history-one"), "true");
});

test("磁盘对话优先于浏览器旧备份，读取不会覆盖服务器已有内容", async () => {
  const stored = new Map([["neuma.agent.conversation.v2.one", JSON.stringify({ schemaVersion: 2,
    messages: [{ role: "user", content: "浏览器旧消息" }] })]]);
  const savedConversations = new Map([["one", { schemaVersion: 2, messages: [{ role: "user", content: "服务器新消息" }] }]]);
  const ui = await setup({ stored, savedConversations });
  assert.equal(ui.item().messages[0]!.content, "服务器新消息");
  assert.equal(ui.requests.some((request) => request.path.endsWith("/conversation") && request.body), false);
});

test("对话保存失败保留浏览器备份并提示，不能显示已经写入 Agent 文件夹", async () => {
  let failing = true;
  const ui = await setup({ historyRequest: (_path, body) => body && failing
    ? Response.json({ error: "磁盘不可写" }, { status: 503 }) : undefined });
  assert.equal(ui.get("agent-chat-save-status").hidden, true);
  assert.equal(ui.get("agent-save-actions").hidden, true);
  await ui.submit("需要保留的任务");
  assert.equal(ui.item().saved, false);
  assert.equal(ui.item().localBackup, true);
  assert.equal(state.loadAgentConversationBackups({ getItem: (key: string) => ui.stored.get(key) ?? null, setItem() {}, removeItem() {} }, "one")[0]!.messages[0]!.content, "需要保留的任务");
  assert.match(ui.get("agent-error").textContent, /磁盘不可写.*本机备份已保留/);
  assert.equal(ui.get("agent-chat-save-status").textContent, "待同步");
  assert.equal(ui.get("agent-chat-save-status").hidden, false);
  assert.equal(ui.get("agent-save-actions").hidden, false);
  assert.equal(ui.get("agent-chat-retry").hidden, false);
  assert.equal(ui.get("agent-send").disabled, false);
  failing = false;
  await ui.get("agent-chat-retry").click();
  assert.equal(ui.item().saved, true);
  assert.equal(ui.get("agent-chat-save-status").textContent, "已保存");
  assert.equal(ui.get("agent-chat-save-status").hidden, true);
  assert.equal(ui.get("agent-save-actions").hidden, true);
  assert.equal(ui.get("agent-chat-retry").hidden, true);
});

test("读取失败保留完整浏览器备份，后续任务不会被再次进入时的读取覆盖", async () => {
  const original = await setup();
  await original.submit("备份消息");
  const ui = await setup({ stored: original.stored, records: original.records,
    historyRequest: (_path, body) => !body ? Response.json({ error: "服务未响应" }, { status: 503 }) : undefined });
  assert.equal(ui.item().messages[0]!.content, "备份消息");
  assert.match(ui.sidebar().status.textContent, /历史对话暂时无法读取.*服务未响应/);
  await ui.submit("新任务");
  await ui.route(null); await ui.route("one");
  assert.equal(ui.item().messages.at(-2)!.content, "新任务");
});

test("迟到的保存对话读取不能覆盖用户开启的新对话", async () => {
  let release!: (value: Response | PromiseLike<Response>) => void, reads = 0;
  const original = await setup(); await original.submit("原对话");
  const record = [...original.records.values()][0];
  const ui = await setup({ records: original.records, historyRequest: (path: string, body) => !body && path.endsWith(`/${record!.id}`) && ++reads > 1
    ? new Promise((done) => { release = done; }) : undefined });
  const previous = ui.item();
  previous.loaded = false;
  const pending = ui.readCurrent(); await settle();
  assert.equal(typeof release, "function");
  await ui.sidebar().newChat.click();
  release!(Response.json({ conversation: record })); await pending;
  assert.notEqual(ui.item(), previous);
  assert.equal(ui.item().messages.length, 0);
  assert.equal(ui.item().saved, false);
  assert.equal(ui.get("agent-send").disabled, false);
});

test("服务器已有旧对话时，失败保存的新对话刷新后仍可恢复并显式重试", async () => {
  const old = { schemaVersion: 2, messages: [{ role: "user", content: "旧对话 A" }] };
  const savedConversations = new Map([["one", old]]);
  const failSave = (_path: string, body: HarnessBody) => body ? Response.json({ error: "保存连接中断" }, { status: 503 }) : undefined;
  const ui = await setup({ savedConversations, historyRequest: failSave });
  await ui.sidebar().newChat.click();
  await ui.submit("新对话 B");
  assert.equal(savedConversations.get("one")!.messages[0]!.content, "旧对话 A");
  assert.equal(ui.item().pendingSync, true);
  const restored = await setup({ records: ui.records, stored: ui.stored, historyRequest: failSave });
  await settle();
  assert.equal(restored.item().messages[0]!.content, "新对话 B");
  assert.equal(restored.item().saved, false);
  assert.equal(restored.item().pendingSync, true);
  assert.equal(restored.get("agent-chat-save-status").hidden, false);
  assert.equal(restored.get("agent-chat-save-status").textContent, "待同步");
  assert.equal(restored.get("agent-chat-retry").hidden, false);
  const synced = await setup({ records: ui.records, stored: ui.stored }); await settle();
  assert.equal(synced.item().saved, true);
  assert.equal(synced.item().pendingSync, false);
  assert.equal(synced.get("agent-chat-save-status").hidden, true);
  assert.equal(synced.records.size, 2);
  assert.equal(synced.records.get("one/legacy-saved")!.messages![0]!.content, "旧对话 A");
  assert.equal(synced.records.get(`one/${synced.item().id}`)!.messages![0]!.content, "新对话 B");
});

test("重新生成取消后不把迟到结果设为可运行，旧定义仍可见且可重试", async () => {
  const partial = stream(), ui = await setup({ build: () => partial.response });
  const pending = ui.get("agent-build").click(); await settle();
  await developmentButton(ui)!.click();
  partial.send({ type: "done", result: readyResult(definition("one", 2)) }); partial.close(); await pending;
  assert.equal(ui.runtime().definition!.revision, 1);
  assert.equal(ui.get("agent-send").disabled, true);
  assert.equal(ui.get("agent-build").disabled, false);
  assert.equal(ui.runtime().status, "cancelled");
  assert.match(treeText(ui.get("agent-making-content")), /生成已终止/);
  assert.equal(ui.requests.filter((request) => (/\/operations\/[^/]+\/cancel$/.test(request.path) || request.path.endsWith("/build/cancel"))).length, 1);
});

test("终止旧构建后的状态查询迟到失败，不能污染已重新开始的生成", async () => {
  const previous = stream(), next = stream();
  let reads = 0, builds = 0, releaseCancellation: (value: Response | PromiseLike<Response>) => void, releaseStopInspection: (value: Response | PromiseLike<Response>) => void, rejectBuildInspection;
  const cancelled = { agent: definition(), architecture: architecture({ status: "cancelled", delivery: "blocked", summary: "生成已终止。" }), development: null };
  const ui = await setup({ build: () => ++builds === 1 ? previous.response : next.response,
    cancelBuild: () => new Promise((resolve) => { releaseCancellation = resolve; }),
    inspect: (path: string) => {
      if (path.endsWith("/two")) return Response.json(readyResult(definition("two")));
      if (++reads === 1) return Response.json(readyResult());
      if (reads === 2) return new Promise((resolve) => { releaseStopInspection = resolve; });
      return new Promise((_resolve, reject) => { rejectBuildInspection = reject; });
    } });
  const previousBuild = ui.get("agent-build").click(); await settle();
  const stopping = developmentButton(ui)!.click();
  previous.fail(new Error("取消中的旧构建请求已结束")); await settle();
  releaseCancellation!(Response.json({ cancelled: true })); await settle();
  assert.equal(reads, 3, "终止与构建收尾各自核实状态，旧构建查询仍未返回");
  releaseStopInspection!(Response.json(cancelled)); await stopping;
  assert.equal(ui.runtime().status, "cancelled");
  const nextBuild = ui.get("agent-build").click(); await settle();
  assert.equal(ui.runtime().status, "building"); assert.equal(ui.runtime().error, "");
  rejectBuildInspection!(new Error("迟到的旧构建状态查询失败")); await previousBuild;
  assert.equal(ui.runtime().status, "building"); assert.equal(ui.runtime().error, "");
  assert.equal(ui.runtime().operation!.kind, "build");
  assert.doesNotMatch(treeText(ui.get("agent-making-content")), /状态尚未确认|迟到/);
  next.send({ type: "done", result: readyResult(designedDefinition()) }); next.close(); await nextBuild;
  assert.equal(ui.runtime().status, "ready");
});

test("构建只切换指定工作区，按真实阶段展示制作并在就绪后恢复对话", async () => {
  const partial = stream(), ui = await setup({ build: () => partial.response });
  ui.get("agent-message").value = "保留下一项任务草稿";
  const pending = ui.get("agent-build").click(); await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal(ui.get("agent-making-panel").hidden, false);
  assert.ok(ui.sidebar("one").root);
  assert.equal(ui.get("agent-conversation").hidden, true);
  assert.equal(ui.get("agent-title").textContent, requirements[0]!.name);
  assert.match(treeText(ui.get("agent-making-content")), /需求确认.*架构设计.*独立评估.*按需研发.*运行交付/s);
  partial.send({ type: "status", phase: "researching", label: "正在核实技术资料…" }); await new Promise(resolve => setTimeout(resolve, 800));
  assert.match(treeText(ui.get("agent-making-content")), /正在核实技术资料/);
  developmentButton(ui)!.focus();
  const stage = () => treeNodes(ui.get("agent-making-content")).find((node) => node.attributes.get("aria-current") === "step");
  partial.send({ type: "status", phase: "reviewer", label: "正在独立评估…" }); await new Promise(resolve => setTimeout(resolve, 800));
  assert.match(treeText(stage()!), /独立评估/);
  assert.equal(ui.document.activeElement, developmentButton(ui), "阶段更新后保留终止按钮的键盘焦点");
  partial.send({ type: "status", phase: "designing", label: "正在修订方案…" }); await new Promise(resolve => setTimeout(resolve, 800));
  assert.match(treeText(stage()!), /架构设计/);
  partial.send({ type: "done", result: readyResult(designedDefinition()) }); partial.close(); await pending;
  assert.equal(ui.get("agent-making-panel").hidden, true);
  assert.ok(ui.sidebar("one").root);
  assert.equal(ui.get("agent-conversation").hidden, false);
  assert.equal(ui.get("agent-message").value, "保留下一项任务草稿");
  assert.equal(ui.get("agent-send").disabled, false);
});

test("刷新后可终止没有本地请求的后台架构，迟到轮询不能覆盖取消结果", async () => {
  let release!: (value: Response | PromiseLike<Response>) => void, reads = 0;
  const cancelled = { agent: definition(), architecture: architecture({ status: "cancelled", delivery: "blocked", summary: "生成已终止。" }) };
  const ui = await setup({ inspect: (path: string) => path.endsWith("/two") ? Response.json(readyResult(definition("two"))) : ++reads === 1
    ? Response.json({ agent: definition(), architecture: architecture({ status: "evaluating", delivery: "blocked" }) })
    : new Promise((done) => { release = done; }), cancelBuild: () => Response.json({ cancelled: true, ...cancelled }) });
  assert.equal(developmentButton(ui)!.textContent, "终止生成");
  const polling = ui.poll(); await settle();
  await developmentButton(ui)!.click();
  assert.equal(ui.runtime().status, "cancelled");
  release!(Response.json(readyResult(designedDefinition()))); await polling;
  assert.equal(ui.runtime().status, "cancelled");
  assert.equal(ui.runtime().definition!.revision, 1);
  assert.equal(ui.get("agent-send").disabled, true);
  assert.equal(developmentButton(ui)!.textContent, "重新生成");
});

test("制作失败展示保存的实际原因与阶段，继续停留在制作界面", async () => {
  const failed = architecture({ status: "failed", delivery: "blocked", summary: "模型输出达到长度上限，方案尚未完整提交。",
    diagnostic: { phase: "evaluating", reason: "output_limit" } });
  const ui = await setup({ inspect: () => Response.json({ agent: definition(), architecture: failed }) });
  assert.equal(ui.get("agent-conversation").hidden, true);
  const content = treeText(ui.get("agent-making-content"));
  assert.match(content, /制作暂未完成.*模型输出达到长度上限/s);
  const blocked = treeNodes(ui.get("agent-making-content")).find((node) => node.dataset.state === "blocked");
  assert.match(treeText(blocked!), /独立评估/);
  assert.equal(developmentButton(ui)!.textContent, "重新生成");
  assert.equal(ui.get("agent-send").disabled, true);
});

test("升级失败保留已激活对话入口，可查看最新失败进度再返回，草稿不丢失", async () => {
  const old = readyResult(), latest = architecture({ version: 2, status: "failed", delivery: "blocked", summary: "新版验收未通过。" });
  const ui = await setup({ inspect: () => Response.json({ agent: old.agent, architecture: latest,
    activeRuntime: { architecture: old.architecture, development: null, application: null } }) });
  assert.equal(ui.runtime().status, "ready");
  assert.equal(ui.get("agent-conversation").hidden, false);
  assert.equal(ui.get("agent-upgrade-toggle").hidden, false);
  ui.get("agent-message").value = "旧版下一条任务";
  await ui.get("agent-upgrade-toggle").click();
  assert.equal(ui.get("agent-making-panel").hidden, false);
  assert.match(treeText(ui.get("agent-making-content")), /新版验收未通过/);
  await ui.get("agent-upgrade-toggle").click();
  assert.equal(ui.get("agent-making-panel").hidden, true);
  assert.equal(ui.get("agent-conversation").hidden, false);
  assert.equal(ui.get("agent-message").value, "旧版下一条任务");
  assert.equal(ui.get("agent-send").disabled, false);
});

test("新需求等待详情时仍可向已激活版本发送，复查后区分活动版本与过期更新", async () => {
  const old = readyResult(), live = { ...old, activeRuntime: { architecture: old.architecture, development: null } };
  let hold = false, finish!: (response: Response) => void;
  const ui = await setup({ inspect: (path) => hold && path.endsWith("/one")
    ? new Promise((resolve) => { finish = resolve; }) : Response.json(live) });
  hold = true;
  const updated = { ...requirements[0]!, draft: { goal: { value: "尚未生成的新需求", source: "user" } } };
  const refresh = ui.emit("neuma:agents-changed", { items: [updated], busy: false });
  await settle();
  assert.equal(ui.get("agent-send").disabled, false);
  await ui.submit("使用当前活动版本");
  assert.equal(ui.item().messages.at(-1)?.status, "complete");
  finish(Response.json(live)); await refresh;
  assert.equal(ui.runtime().updateStatus?.status, "stale");
  assert.equal(ui.get("agent-send").disabled, false);
});

test("无页面活动应用仅接口待配时直接聊天，配置入口打开服务设置且不重启研发", async () => {
  const result = activeApplicationResult(requirements[0]!);
  const ui = await setup({ inspect: () => Response.json(result) });
  assert.equal(ui.runtime().status, "ready"); assert.equal(ui.get("agent-making-panel").hidden, true);
  assert.equal(ui.get("agent-conversation").hidden, false); assert.equal(ui.get("agent-send").disabled, false);
  assert.equal(ui.runtimeEvents.at(-1)!.configurationAction, "配置本机接口");
  assert.equal(ui.runtimeEvents.at(-1)!.developmentAction, null);
  const opened: unknown[] = [];
  ui.document.addEventListener("neuma:agent-services-open", (event) => opened.push(event.detail!.agentId));
  await ui.emit("neuma:agent-develop", { id: "one" });
  assert.deepEqual(opened, ["one"]);
  assert.equal(ui.requests.some((request) => (request.path.endsWith("/operations") && request.body?.kind === "development")), false);
  await ui.submit("处理当前材料");
  assert.equal(ui.requests.some((request) => request.path === "/api/agents/turn"), true);
});

test("已有版本的后台升级保留入口，但在构建锁期间暂停新提交", async () => {
  const old = readyResult(), ui = await setup({ inspect: () => Response.json({ agent: old.agent,
    architecture: architecture({ status: "evaluating", delivery: "blocked" }),
    activeRuntime: { architecture: old.architecture, development: null } }) });
  assert.equal(ui.get("agent-conversation").hidden, false);
  assert.equal(ui.get("agent-send").disabled, true);
  await ui.submit("等待升级完成");
  assert.equal(ui.requests.some((request) => request.path === "/api/agents/turn"), false);
  await ui.get("agent-upgrade-toggle").click();
  assert.match(treeText(ui.get("agent-making-content")), /正在制作/);
  assert.equal(developmentButton(ui)!.textContent, "终止生成");
});

test("任务期间确认更新先排队，旧任务完成后仅生成一次最新需求", async () => {
  const partial = stream(), ui = await setup({ turn: () => partial.response });
  const pending = ui.submit("旧需求任务"); await settle();
  const updated = requirements.map((item) => item.id === "one" ? { ...item, draft: { goal: { value: "最新需求", source: "user" } } } : item);
  await ui.emit("neuma:agents-changed", { items: updated, busy: false });
  await ui.emit("neuma:agent-build", { id: "one" });
  await ui.emit("neuma:agent-build", { id: "one" });
  assert.equal(ui.requests.some((request) => (request.path.endsWith("/operations") && request.body?.kind === "build")), false);
  assert.equal(ui.runtime().rebuildRequested, true);
  const request = ui.requests.find((item) => item.path.endsWith("/turn"));
  partial.send({ type: "done", result: completed(request!.body, "旧任务结果") }); partial.close(); await pending;
  const builds = ui.requests.filter((item) => (item.path.endsWith("/operations") && item.body?.kind === "build"));
  assert.equal(builds.length, 1);
  assert.equal(builds[0]!.body.draft.goal.value, "最新需求");
  assert.equal(ui.item().messages[1]!.content, "旧任务结果");
  assert.equal(ui.runtime().status, "ready");
  assert.equal(ui.runtime().rebuildRequested, false);
});

test("被新需求中断的构建先收尾再生成最新版本，迟到旧产物不会替换新版本", async () => {
  const partial = stream(); let calls = 0;
  const ui = await setup({ build: (body) => ++calls === 1 ? partial.response : Response.json(readyResult({ ...definition(body!.id, 3), ...body })) });
  const pending = ui.get("agent-build").click(); await settle();
  const updated = requirements.map((item) => item.id === "one" ? { ...item, draft: { goal: { value: "构建中的新需求", source: "user" } } } : item);
  await ui.emit("neuma:agents-changed", { items: updated, busy: false });
  await ui.emit("neuma:agent-build", { id: "one" });
  assert.equal(ui.requests.find((item) => (item.path.endsWith("/operations") && item.body?.kind === "build"))!.signal!.aborted, true);
  assert.equal(calls, 1);
  partial.send({ type: "done", result: readyResult(definition("one", 2)) }); partial.close(); await pending;
  assert.equal(calls, 2);
  assert.equal(ui.runtime().definition!.revision, 3);
  assert.equal(ui.runtime().definition!.draft.goal.value, "构建中的新需求");
  assert.equal(ui.runtime().status, "ready");
  assert.equal(ui.runtime().rebuildRequested, false);
});

test("聊天抬头隐藏简介，返回正常入口后仍保留资料与缺失提示的正确状态", async () => {
  const profile = { name: "我的会议伙伴", description: "整理会议记录与后续行动", icon: "📝" };
  const ui = await setup({ initialItems: requirements.map((item) => item.id === "one" ? { ...item, profile } : item) });
  assert.equal(ui.get("agent-subtitle").hidden, true);
  assert.equal(ui.get("agent-subtitle").textContent, profile.description);
  assert.match(treeText(ui.get("agent-messages")), /整理会议记录与后续行动/);
  await ui.route("missing");
  assert.equal(ui.get("agent-subtitle").hidden, false);
  assert.match(ui.get("agent-subtitle").textContent, /请回到 NEUMA/);
  await ui.route("one");
  assert.equal(ui.get("agent-title").textContent, profile.name);
  assert.equal(ui.get("agent-subtitle").hidden, true);
  assert.equal(ui.get("agent-subtitle").textContent, profile.description);
});

test("展示 overlay 同步标题、简介、emoji和消息标签，不改变构建来源或运行版本", async () => {
  const ui = await setup();
  const profile = { name: "我的会议伙伴", description: "", icon: "📝" };
  await ui.emit("neuma:agents-changed", { items: requirements.map((item) => item.id === "one" ? { ...item, profile } : item), busy: false });
  assert.equal(ui.get("agent-title").textContent, "我的会议伙伴");
  assert.equal(ui.get("agent-subtitle").textContent, "");
  assert.equal(ui.get("agent-icon").textContent, "📝");
  assert.equal(ui.sidebar("one").icon.textContent, "📝");
  for (const target of avatarTargets(ui)) {
    assert.equal(target!.textContent, "📝");
    assert.equal(target!.dataset.avatarKind, "text");
    assert.equal(target!.classes.has("has-star-avatar"), false);
    assert.equal(target!.children.length, 0);
  }
  assert.equal(ui.sidebar("one").link.children[1]!.textContent, "我的会议伙伴");
  assert.equal(ui.get("agent-messages").children[0]!.children[1]!.textContent, "这里是「我的会议伙伴」的对话");
  assert.equal(ui.runtime().status, "ready");
  assert.equal(ui.runtime().definition!.revision, 1);
  assert.equal(ui.requests.some((request) => (request.path.endsWith("/operations") && request.body?.kind === "build")), false);
  await ui.submit("整理会议");
  assert.equal(ui.get("agent-messages").children.at(-1)!.attributes.get("aria-label"), "我的会议伙伴的回复");
  assert.equal(ui.requests.find((request) => request.path.endsWith("/turn"))!.body.agentId, "one");
});

test("面板可以主动请求简洁状态快照，快照独立且递归请求不会重复广播", async () => {
  const ui = await setup();
  await ui.emit("neuma:agent-runtime-request", {});
  const snapshot = ui.runtimeEvents.at(-1);
  assert.equal(snapshot!.agentId, "one");
  assert.equal(snapshot!.ready, true);
  assert.equal(snapshot!.busy, false);
  assert.equal(snapshot!.messages, undefined);
  snapshot!.agent.draft.goal.value = "外部修改";
  snapshot!.definition!.revision = 99;
  assert.equal(ui.runtime().definition!.revision, 1);
  let calls = 0;
  ui.document.addEventListener("neuma:agent-runtime-change", () => {
    calls++;
    ui.emit("neuma:agent-runtime-request", { agentId: "one" });
  });
  await ui.emit("neuma:agent-runtime-request", {});
  assert.equal(calls, 1);
});

test("查询与重新生成返回展示信息时向管理模块同步，迟到列表不覆盖已修改资料", async () => {
  let release!: (value: Response | PromiseLike<Response>) => void;
  const list = new Promise<Response>((done) => { release = done; });
  const ui = await setup({ profiles: () => list,
    inspect: () => Response.json({ ...readyResult(), profile: { name: "服务端名字", description: "服务端简介", icon: "📚" } }),
    build: (body) => Response.json(readyResult({ ...definition(body!.id, 2), ...body, profile: { name: "生成后的名字", description: "", icon: "🧠" } })),
  });
  assert.equal(ui.profileEvents.find((detail) => detail.id === "one")!.profile!.name, "服务端名字");
  await ui.emit("neuma:agent-profile-changed", { id: "one", profile: { name: "刚编辑的名字", description: "", icon: "新" } });
  release!(Response.json({ profiles: [{ id: "one", name: "迟到旧名字", description: "旧", icon: "旧" }] })); await settle();
  assert.equal(ui.profileEvents.find((detail) => Array.isArray(detail.profiles))!.profiles!.length, 0);
  await ui.get("agent-build").click();
  assert.equal(ui.profileEvents.filter((detail) => detail.id === "one").at(-1)!.profile!.name, "生成后的名字");
});

test("展示列表读取失败只显示轻提示，不阻止对话或移除已有资料", async () => {
  const ui = await setup({ profiles: () => Response.json({ error: "列表暂时无法读取" }, { status: 503 }) });
  await settle();
  await ui.emit("neuma:agents-changed", { items: requirements.map((item) => item.id === "one"
    ? { ...item, profile: { name: "已有名字", description: "已有简介", icon: "📝" } } : item), busy: false });
  assert.equal(ui.get("agent-title").textContent, "已有名字");
  assert.equal(ui.get("agent-icon").textContent, "📝");
  assert.equal(ui.get("agent-send").disabled, false);
  assert.equal(ui.get("agent-error").hidden, true);
  assert.match(ui.get("agent-runtime-status").textContent, /名称与图标暂时未加载/);
  assert.equal(ui.profileEvents.filter((detail) => Array.isArray(detail.profiles)).length, 0);
});

test("资料保存后才返回的旧查询不会发送覆盖事件", async () => {
  let release!: (value: Response | PromiseLike<Response>) => void;
  const ui = await setup({ inspect: (path: string) => path.endsWith("/two")
    ? new Promise((done) => { release = done; }) : Response.json(readyResult()) });
  const pending = ui.route("two"); await settle();
  await ui.emit("neuma:agent-profile-changed", { id: "two", profile: { name: "新的日报名字", description: "", icon: "新" } });
  release!(Response.json({ ...readyResult(definition("two")), profile: { name: "旧日报名字", description: "旧", icon: "旧" } })); await pending;
  assert.equal(ui.profileEvents.filter((detail) => detail.id === "two").length, 1);
  assert.equal(ui.profileEvents.filter((detail) => detail.id === "two")[0]!.profile!.name, "新的日报名字");
});

test("已验收但缺连接的应用保留工作区与设置产物入口，不回到制作面板", async () => {
  const ui = await setup({ inspect: () => Response.json({ ...readyResult(),
    architecture: architecture({ status: "passed", delivery: "needs_connection" }),
    application: { pageReady: true, deliveryVersion: "accepted-one", manifest: { page: { entrypoint: "ui/index.html" } },
      actions: [{ id: "sync", ready: false, missingConnections: ["business"] }] },
  }) });
  assert.equal(ui.runtime().status, "needs_connection");
  assert.equal(ui.get("agent-making-panel").hidden, true);
  assert.equal(ui.runtimeEvents.at(-1)!.application!.pageReady, true);
  const updated = requirements.map((item) => item.id === "one" ? { ...item, draft: { goal: { value: "新应用需求", source: "user" } } } : item);
  await ui.emit("neuma:agents-changed", { items: updated, busy: false });
  assert.equal(ui.runtime().application, null);
  assert.equal(ui.get("agent-making-panel").hidden, false);
});

test("聊天流程图把并行步骤放在同层，标注换行，横纵布局都为跨层和循环路径让出空间", () => {
  const chart: Flowchart = {
    title: "实验设计",
    nodes: [
      { id: "start", label: "准备相同的问题", kind: "start" },
      { id: "a", label: "直接回答", group: "对照组" },
      { id: "b", label: "从论文中检索与问题相关的段落并附在问题之后", group: "实验组", kind: "highlight",
        note: "保持其他条件相同，只改变模型可以看到的原文材料" },
      { id: "check", label: "符合原文吗", kind: "decision" },
      { id: "end", label: "统计正确率", kind: "end" },
    ],
    edges: [
      { from: "start", to: "a" }, { from: "start", to: "b" },
      { from: "a", to: "check" }, { from: "b", to: "check" },
      { from: "check", to: "end", label: "是" }, { from: "check", to: "b", label: "重新检索" },
      { from: "start", to: "end", label: "跳过已完成的题目" }, { from: "a", to: "a", label: "重试" },
    ],
  };
  for (const direction of ["TB", "LR"] as const) {
    const graph = layoutFlowchart({ ...chart, direction }, true);
    const [start, a, b, check, end] = graph.nodes;
    const axis = direction === "TB" ? "y" : "x";
    assert.equal(a![axis], b![axis]);
    assert.ok(start![axis] < a![axis] && b![axis] < check![axis] && check![axis] < end![axis]);
    assert.equal(b!.title.join(""), chart.nodes[2]!.label);
    assert.equal(b!.notes.join(""), chart.nodes[2]!.note);
    assert.ok(b!.title.length > 1 && b!.notes.length > 1);
    assert.equal(layoutFlowchart(chart, false).nodes[2]!.notes.length, 0);
    assert.equal(graph.edges.length, chart.edges.length);
    for (const { points, label } of graph.edges) {
      if (label) {
        assert.ok(label.x - label.width / 2 >= 0 && label.x + label.width / 2 <= graph.width);
        assert.ok(label.y - label.height / 2 >= 0 && label.y + label.height / 2 <= graph.height);
      }
      for (const [i, p] of points.entries()) {
        assert.ok(p.x >= 0 && p.x <= graph.width && p.y >= 0 && p.y <= graph.height);
        if (!i) continue;
        const q = points[i - 1]!;
        for (const node of graph.nodes) {
          assert.ok(Math.max(p.x, q.x) <= node.x - node.width / 2 || Math.min(p.x, q.x) >= node.x + node.width / 2
            || Math.max(p.y, q.y) <= node.y - node.height / 2 || Math.min(p.y, q.y) >= node.y + node.height / 2,
          `连线不应穿过节点 ${node.node.label}`);
        }
      }
    }
  }
});

test("横向图的粘贴文本包含多次换行时，连线说明仍完整显示在导出范围内", () => {
  const graph = layoutFlowchart({ title: "批次", direction: "LR",
    nodes: [{ id: "a", label: "样本" }, { id: "b", label: "汇总" }],
    edges: [{ from: "a", to: "b", label: "第\n一\n组\n和\n第\n二\n组" }],
  }, true);
  const label = graph.edges[0]!.label!;
  assert.equal(label.lines.join("").replace(/\s/g, ""), "第一组和第二组");
  assert.ok(label.y >= label.height / 2 && label.y + label.height / 2 <= graph.height);
});
