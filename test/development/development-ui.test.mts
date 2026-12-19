import {callFixture} from "../helpers/m7-test-boundaries.mjs";
import { objectFields } from "../../src/runtime/type-boundary.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { agentBuildState as checkedAgentBuildState, agentDevelopmentState as checkedAgentDevelopmentState, createAgentRuntime } from "../../public/agent-runtime.js";
import { createDevelopmentView, describeEnvironment } from "../../public/agent-details-view.js";

test("运行环境详情分别展示实际后台、页面构建器和组件缓存", () => {
  const environment = { sourceHash: "source", compiler: "0.1.0", runtime: "Python 3.13.16 · darwin/arm64", bytes: 1500, assets: 3,
    packages: [{ target: "browser", purpose: "绘图", name: "curve", version: "2.0.0", source: "registry.npmjs.org", cached: true }] };
  const text = describeEnvironment(environment);
  assert.ok(text.includes(environment.runtime));
  assert.match(text, /esbuild 0\.1\.0/);
  assert.match(text, /curve 2\.0\.0.*绘图.*复用缓存/);
});

const agent = { id: "one", name: "资料助手", draft: { goal: { value: "整理资料" } } };
const architecture = { agentId: agent.id, name: agent.name, draft: agent.draft, status: "passed", delivery: "needs_development",
  version: 2, candidateHash: "candidate-2" };
const development = (overrides = {}) => ({ id: "dev-1", agentId: "one", status: "interrupted", phase: "implementing",
  architectureRef: { version: 2, candidateHash: "candidate-2" }, delivery: "needs_development", summary: "进度已保存。",
  codeHash: "code-2", planHash: "plan-2", tasks: [{ id: "read", title: "读取资料", status: "verified" },
    { id: "report", title: "输出报告", status: "active" }], currentTaskId: "report", ...overrides });
const definition = { ...agent, status: "ready", revision: 2, mode: "designed", architectureRef: { version: 2, candidateHash: "candidate-2" },
  developmentRef: { id: "dev-1", codeHash: "code-2", planHash: "plan-2" } };
const ndjson = (events: unknown[]) => new Response(events.map((event: unknown) => JSON.stringify(event)).join("\n"), { headers: { "content-type": "application/x-ndjson" } });

test("研发入口只接受当前通过的架构，恢复不会把完成或旧版本研发当作可续接", () => {
  assert.equal(agentDevelopmentState(agent, { architecture }).canStart, true);
  for (const status of ["blocked", "failed", "cancelled", "interrupted"]) {
    const state = agentDevelopmentState(agent, { architecture, development: development({ status }) });
    assert.equal(state.canResume, true); assert.equal(state.actionLabel, "继续研发");
  }
  const exhausted = agentDevelopmentState(agent, { architecture, development: development({ status: "failed",
    continuation: { mode: "blocked", sourceRunId: "dev-1" } }) });
  assert.equal(exhausted.canResume, false); assert.equal(exhausted.canStart, false);
  for (const status of ["completed", "running"]) assert.equal(agentDevelopmentState(agent, { architecture,
    development: development({ status, delivery: "ready" }) }).canResume, false);
  for (const delivery of ["needs_connection", "needs_development"]) {
    const state = agentDevelopmentState(agent, { architecture, development: development({ status: "completed", delivery }) });
    assert.equal(state.canResume, true); assert.equal(state.actionLabel, "重新检查交付"); assert.match(state.label, /研发已完成/);
  }
  assert.equal(agentDevelopmentState(agent, { architecture: { ...architecture, delivery: "ready" } }).visible, false);
  assert.equal(agentDevelopmentState(agent, { architecture: { ...architecture, status: "failed" } }).canStart, false);
  assert.equal(agentDevelopmentState({ ...agent, draft: { goal: { value: "新需求" } } }, { architecture,
    development: development() }).visible, false);
  const outdated = development({ architectureRef: { version: 1, candidateHash: "old" } });
  const state = agentDevelopmentState(agent, { architecture, development: outdated });
  assert.equal(state.record, null); assert.equal(state.canStart, true); assert.equal(state.canResume, false);
});

test("研发完成与运行就绪分开，失败、取消或不同代码版本不能借用旧定义运行", () => {
  const ready = { ...architecture, delivery: "ready" };
  const completed = development({ status: "completed", delivery: "ready" });
  assert.equal(agentBuildState(agent, { agent: definition, architecture: ready, development: completed }).status, "ready");
  assert.equal(agentBuildState(agent, { agent: definition, architecture: ready,
    development: { ...completed, codeHash: undefined, planHash: undefined, package: { codeHash: "code-2", planHash: "plan-2" } } }).status, "ready");
  for (const record of [undefined, development(), development({ status: "failed" }), development({ status: "cancelled" }),
    { ...completed, codeHash: "other" }, { ...completed, planHash: "other" }, { ...completed, id: "other" }]) {
    assert.notEqual(agentBuildState(agent, { agent: definition, architecture: ready, development: record }).status, "ready");
  }
  const connection = { ...completed, delivery: "needs_connection" };
  assert.equal(agentBuildState(agent, { agent: definition, architecture: ready, development: connection }).status, "needs_connection");
  assert.match(agentDevelopmentState(agent, { architecture, development: connection }).label, /研发已完成.*待连接/);
  const { developmentRef, ...light } = definition;
  assert.equal(agentBuildState(agent, { agent: light, architecture: ready }).status, "ready");
});

test("研发接口沿用NDJSON，传递恢复选项并拒绝缺失终态、错归属与取消后结果", async () => {
  const requests: ({ "path": (string); "options": (RequestInit | undefined); })[] = [], progress: ((unknown))[] = [], result = { agent: null, architecture, development: development({ status: "blocked" }) };
  const api = createAgentRuntime(async (path, options) => {
    requests.push({ path, options });
    return path.endsWith("/stream") ? ndjson([{ type: "status", phase: "planning", label: "正在检查任务计划" }, { type: "done", result }])
      : Response.json({ cancelled: true, development: result.development });
  });
  assert.deepEqual(await api.develop("one", { resume: true, onProgress: (event: unknown) => progress.push(event) }), result);
  await api.getDevelopment("one/two"); await api.cancelDevelopment("one/two");
  assert.deepEqual(requests.map(({ path }) => path), ["/api/agents/one/development/stream", "/api/agents/one%2Ftwo/development", "/api/agents/one%2Ftwo/development/cancel"]);
  assert.deepEqual(JSON.parse(String(requests[0]!.options!.body)), { resume: true }); assert.equal(objectFields(progress[0]).phase, "planning");
  const partial = createAgentRuntime(async () => ndjson([{ type: "status", phase: "implementing" }]));
  await assert.rejects(partial.develop("one"), /研发连接中断/);
  const wrong = createAgentRuntime(async () => Response.json({ ...result, development: development({ agentId: "two" }) }));
  await assert.rejects(wrong.develop("one"), /研发连接中断/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(api.develop("one", { signal: controller.signal }), { name: "AbortError" });
});

test("研发进度用文字呈现五阶段、验收数和任务状态，组件决定独立提交并保留失败反馈", async () => {
  class Element {
    children:Element[]=[];attributes=new Map<string,string>();listeners=new Map<string,()=>unknown>();className="";textContent:string|null="";declare type?:string;declare disabled?:boolean;declare open?:boolean;
    constructor(readonly tag:string){}
    append(...nodes:Element[]){this.children.push(...nodes);}
    setAttribute(key:string,value:string){this.attributes.set(key,value);}
    addEventListener(name:string,fn:()=>unknown){this.listeners.set(name,fn);}
  }
  const document={createElement:(tag:string)=>new Element(tag)};
  const record = development({ status: "running", summary: "<script>不可执行</script>" });
  const state = agentDevelopmentState(agent, { architecture, development: record });
  const view = createDevelopmentView(state, { onStop: () => {} }, document);
  const text = (node:Element):string => [node.textContent, ...node.children.map(text)].join(" ");
  assert.match(text(view.root), /接收设计.*拆分任务.*开发任务.*检查验收.*整理交付/);
  assert.match(text(view.root), /1\/2 已通过.*读取资料.*已通过.*输出报告.*开发中/s);
  assert.match(text(view.root), /<script>不可执行<\/script>/);
  const trial = { id: "trial_" + "b".repeat(32), version: 1, title: "开发试用", status: "未通过",
    detail: "预期 -2，实测 4", steps: ["缩放", "拖动", "核对读数"], confirmed: 2, failedStep: 3, images: 2, repairedIn: 2, formal: "未通过" };
  const tested = { ...record, id: "dev_" + "a".repeat(32), pageChecks: { trials: [trial], formal: "待验", exploration: "未进行",
    verification: "操作检查已通过，模型不支持图片，核心视觉要求仍待验。" } };
  const progress = createDevelopmentView(agentDevelopmentState(agent, { architecture, development: tested }), {}, document);
  const descendants = (node:Element):Element[] => [node, ...node.children.flatMap(descendants)];
  const items = () => descendants(progress.root);
  assert.match(text(progress.root), /开发试用.*版本 1.*未通过.*版本 2.*预期 -2，实测 4/s);
  assert.match(text(progress.root), /操作检查已通过.*核心视觉要求仍待验/);
  assert.match(text(progress.root), /本版正式验收未通过/);
  assert.doesNotMatch(text(progress.root), /trial_|dev_/);
  assert.equal(items().filter(item => item.tag === "img").length, 0);
  const details = items().find(item => item.tag === "details" && item.listeners.has("toggle"))!;
  details.open = true;
  details.listeners.get("toggle")!();
  details.listeners.get("toggle")!();
  const images = items().filter(item => item.tag === "img");
  assert.equal(images.length, 2);
  assert.ok(images[0]!.attributes.get("src")?.endsWith(`/development/${tested.id}/${trial.id}/0.png`));
  images[1]!.listeners.get("error")!();
  assert.match(text(progress.root), /截图.*无法读取/);
  assert.equal(view.root.children[1]!.children[2]!.attributes.get("aria-current"), "step");
  assert.equal(view.stop!.textContent, "停止研发"); assert.equal(view.start, null);
  const stopped = createDevelopmentView(state, { stopping: true }, document);
  assert.equal(stopped.stop!.disabled, true);
  const proposal = {name:"chart",version:"1.0.0",digest:"a".repeat(64),bytes:1234,purpose:"<b>绘制曲线</b>",
    packages:[{name:"chart",version:"1.0.0",source:"https://registry.npmjs.org/chart",license:"MIT"}]};
  const waiting = agentDevelopmentState(agent,{architecture,development:development({status:"blocked",pageProposal:proposal})});
  const decisions:boolean[]=[];
  const panel = createDevelopmentView(waiting,{onLibraryDecision:async approved=>{
    decisions.push(approved); if (approved) throw new Error("记录已更新");
  }},document);
  const elements = (el:Element):Element[]=>[el,...el.children.flatMap(elements)];
  const buttons = elements(panel.root).filter(item=>item.tag==="button");
  assert.equal(buttons.length,2);
  assert.match(text(panel.root),/<b>绘制曲线<\/b>.*MIT.*registry.npmjs.org/s);
  await buttons[1]!.listeners.get("click")!();
  assert.match(text(panel.root),/记录已更新/);
  await buttons[0]!.listeners.get("click")!();
  assert.deepEqual(decisions,[true,false]); assert.ok(buttons.every(item=>item.disabled));
});

function agentBuildState(...args:unknown[]){return callFixture(checkedAgentBuildState,undefined,args);}

function agentDevelopmentState(...args:unknown[]){return callFixture(checkedAgentDevelopmentState,undefined,args);}
