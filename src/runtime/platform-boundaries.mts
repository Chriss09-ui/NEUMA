import type { AcceptanceAdapterId, AcceptanceStage, AcceptanceVerification } from "../contracts/verification.mjs";
import { objectFields } from "./type-boundary.mjs";
import { APPLICATION_STATE_VALUE_BYTES, APPLICATION_TASK_RECORD_BYTES, WORKSPACE_TEXT_READ_CODE_UNITS, WORKSPACE_TEXT_WRITE_CODE_UNITS } from "./file-limits.mjs";

export interface AdapterInfo { stage: AcceptanceStage; owner: AcceptanceVerification["owner"]; scope: string; pendingScope?: string }

export const ACCEPTANCE_ADAPTERS: Readonly<Record<AcceptanceAdapterId, Readonly<AdapterInfo>>> = Object.freeze({
  action: Object.freeze({ stage: "development", owner: "generated-code", scope: "generated-action-execution" }),
  "input-contract": Object.freeze({ stage: "development", owner: "platform", scope: "action-input-admission" }),
  "page-resources": Object.freeze({ stage: "development", owner: "generated-code", scope: "page-resource-static-check" }),
  "host-files": Object.freeze({ stage: "activation", owner: "platform", scope: "artifact-file-roundtrip" }),
  "host-runtime": Object.freeze({ stage: "activation", owner: "platform", scope: "isolated-runtime-health" }),
  "host-business": Object.freeze({ stage: "activation", owner: "platform", scope: "isolated-business-case-execution" }),
  "host-gateway": Object.freeze({ stage: "activation", owner: "platform", scope: "authorized-gateway-contract", pendingScope: "gateway-configuration-state" }),
  "delivery-review": Object.freeze({ stage: "development", owner: "platform", scope: "independent-plan-and-code-review" }),
  conversation: Object.freeze({ stage: "runtime", owner: "conversation", scope: "actual-conversation" }),
});

export const HOSTED_PAGE_ADAPTER_SCOPE = "page-resources（node-check）仅适用于工作台托管页面（interaction.page=true）";

export function hostedPageVerification(assistant: boolean, browserProbe = true) {
  const browser = browserProbe
    ? "host-browser 在切换前用干净的候选跨源 iframe 重验桥接、主内容渲染、DOM 隐藏状态、页面错误及 application.page.browserChecks。研发预览、截图评论和探索不能代替正式验收。"
      + (assistant ? "assistantCheck 支持原一轮发话及 version=2 连续追问，逐轮核对快照、回复依据及约定的动作、同实例 tasks.changed、业务状态和画面变化。" : "")
    : "有托管页面时 host-browser 在切换前打开候选跨源 iframe，核实桥接、主内容渲染、DOM 隐藏状态和页面错误；新页面按 application.page.browserChecks 实测核心交互及可见结果。"
      + (assistant ? "启用助手的页面还按 assistantCheck 用真实快照向候选助手发话一次；问答核对回复，驱动页面更新时还核对动作、同实例 tasks.changed 和实际画面变化。" : "");
  return `development 的 ${HOSTED_PAGE_ADAPTER_SCOPE}，在隔离 Node 中检查页面资源和共享逻辑（纯 ESM）。${assistant ? "启用助手时检查快照及完整信封的构造（UTF-8 ≤ 16384 字节）、revision 与过期事件处理。" : ""}有后台动作用 action 验证执行、input-contract 验证入参。纯页面允许 actions: []，page=false 不使用页面适配器。
activation 由宿主自动用 validateApplicationManifest 核对页面清单及 page.resources 每项的 SHA-256。host-runtime 验证隔离运行健康及交付版本绑定。${browser}任务、会话、状态均在隔离宿主内。缺少可用浏览器或验收失败会拦住激活。
runtime/conversation 在用户实际打开工作台托管页面时观察操作手感（如滑块）${assistant ? "及浮窗与真实对话的配合" : ""}。`;
}
export const HOSTED_PAGE_VERIFICATION = hostedPageVerification(true);

function hostedPageBridge(assistant: boolean) {
  return `interaction.page=true 时，宿主在业务脚本前注入冻结、只读的 window.neuma，桥随即发送 document.ready 清除上个文档的上下文${assistant ? "，再由业务脚本发布首个快照" : ""}。固定接口名仅供代码使用，用户界面用业务名称。
除同步订阅外，以下方法均返回 Promise，失败以 Error 拒绝，可含 reason、status，桥超时 130 秒。
window.neuma.actions.run(actionId, input, {mutationId}) → {taskId, task}。一次提交用 crypto.randomUUID() 生成 mutationId，重试复用。window.neuma.tasks.list() → {tasks}，tasks.get(id) / tasks.cancel(id) → {task}，tasks.events(id, after) → {events, lastSequence, latestSequence}。
window.neuma.tasks.subscribe(handler) 同步返回 unsubscribe()。handler 收到冻结的 {taskId, actionId, status, sequence, deliveryVersion, contextRevision, stale}。桥按任务滤掉重复和旧 sequence${assistant ? "，页面仅在 event.contextRevision === currentRevision && !event.stale 时更新当前视图" : ""}。
window.neuma.state.get() / state.save(state, expectedVersion) → {state, version, stateVersion}。页面草稿用 draft 命名空间，后台 ctx.state 使用独立的 business 命名空间。每次打开页面的 origin 独立，跨次恢复使用状态桥。localStorage/sessionStorage 无法保证恢复。宿主还提供 materials.list() / materials.select()、artifacts.open()、settings.open()。${assistant ? `
仅 interaction.assistant.enabled=true 时使用浮窗桥。window.neuma.assistant.setContext(snapshot) → Promise<{revision}>，保存宿主为本实例单调递增分配的整数 revision。snapshot 只允许 {viewId:string, title:string, summary:string, selection?:JsonValue, values?:JsonValue}，仅传当前视图业务数据。宿主补齐缺省的 selection=null、values={} 后，JSON.stringify({instanceId, deliveryVersion, revision, snapshot}) 的 UTF-8 字节数 ≤ 16384，须给信封留余量。整个信封限 4096 个 JSON 节点、深度 ≤ 12，使用有限 JSON 值，排除 NUL 和 Symbol。
window.neuma.assistant.clearContext() → Promise<{revision}>，将 snapshot 置 null 并递增 revision。window.neuma.assistant.open() → Promise<{opened:boolean}>。` : ""}`;
}

// Existing judgment receipts bind this sentence byte for byte.
export const FROZEN_PAGE_JUDGMENT_BOUNDARY = HOSTED_PAGE_ADAPTER_SCOPE + "，只检查资源和共享逻辑。下载文件或纯对话（page=false）不能使用。浏览器 DOM、渲染和交互留给 " + ACCEPTANCE_ADAPTERS.conversation.stage + "/conversation 实际观察。";

export const HOSTED_PAGE_HANDOFF = `页面调用 window.neuma.assistant.setContext 发布当前实例的快照，浮窗和同一助手的私聊在发送时可带上它。普通对话回复只显示在聊天区，桥没有向页面推送回复、任意指令或直接操作 DOM 的接口。
若已交付匹配的应用动作，对话可调用 run_application_action。带快照的任务绑定 instanceId、deliveryVersion、revision；同实例同交付版本的页面通过 tasks.subscribe 收到 tasks.changed 元数据，检查 stale 和当前 revision 后用 tasks.get(taskId) 读 result，由页面绘制。无动作的纯页面可在页面内输入并就地渲染。
工作台切到同一助手的私聊可能仍保有已打开页面的快照。没有快照的私聊任务没有页面绑定，新开的实例也收不到旧实例的任务通知。页面可用 tasks.list/get 主动选择同一助手的私人任务结果。即使不保存页面草稿或后台业务状态，任务记录跨会话保留，无自动失效。没有按本次私聊自动选中、仅投递一次或关闭即删除的交接通道。页面内存随文档销毁，重载清快照，关闭实例释放当前视图；已提交的任务保留原绑定，可继续执行。聊天或任务记录不会因此清除。`;

export function hostedPageGuide(assistant: boolean, browserProbe = true) {
  return [hostedPageBridge(assistant), ...(assistant ? [HOSTED_PAGE_HANDOFF] : []), hostedPageVerification(assistant, browserProbe)].join("\n");
}
export const HOSTED_PAGE_GUIDE = hostedPageGuide(true);

// These are live delivery rules. Frozen platform and JEV evidence below retain their historical wording.
export const HOSTED_PAGE_ROUTE = "interaction.page=true 的托管页面必须研发，可配内置 node-action（协议 2），平台提供受管服务时也可配 managed-service（协议 3）。页面通过 window.neuma.actions.run 调用已交付的公开动作。纯展示和本地交互可用内置页面，允许空动作清单。";
export const PLATFORM_PROOF_RULE = "分别核对平台能力、本角色权限、本机环境和实际业务回执。只使用本角色本轮获准的工具。自己没有工具不能证明平台不支持，平台支持也不能授予权限或证明执行成功。缺项先查同版原文，不用候选、历史意见或外部资料改写规则。";
const deliveryPaths = [
  "已有工具足以对话或交付可下载的 UTF-8 文本且无研发义务时可用无代码轻量路径。不支持自主维护持久业务状态。下载 HTML、SVG 不等于托管页面，文件读回不证明脚本或浏览器效果。",
  HOSTED_PAGE_ROUTE,
  "无页面也可交付专属后台动作。内置动作使用 JavaScript。Python 和持久检查点流程须用受管或 Docker 通道。依赖由平台按规则锁定和准备，环境与隔离须实际验证。",
  "快照中的 hostedApplication.runtime 和 runtime.modules 描述内置路径。browserExecution 描述助手的能力，不能据此否定宿主的上线前验收。生成代码不自行开端口，外部调用助手走显式授权的本机回环网关。",
];
export const DELIVERY_PATHS = deliveryPaths.join("\n");
export const ARCHITECTURE_ROUTING_RULE = "先保留已确认的入口、页面、助手用途、专属操作和验证责任，再选能承载规模、精度和完整性的最简路径。workflow、custom、page=true、operations=true、managed 或 docker 任一成立都要研发并选实际语言，light 不能绕过。无代码用 none/builtin，单次专属动作可用 custom 和 javascript/builtin。";
export const HANDOFF_BOUNDARY = "业务范围尚未明确，或已确认要求确实超出宿主能力且需用户决定可交付范围时，才提出返需确认业务取舍。技术事实、配置和环境问题由系统核实。候选自身加的限制交设计修正。";

export function networkPolicy(allowed: boolean) {
  return allowed ? "本轮允许公开网页检索和已授权的业务连接，仍以角色工具和目标授权为限。"
    : "本轮禁止网页检索和外部业务请求。不得借专属连接、MCP、Python 或 Docker 绕过。";
}

export function projectNetworkPolicy(allowed: boolean) {
  return allowed ? "项目允许按授权使用公开网页和已声明的业务连接。各角色能否操作按本轮工具和目标授权核对。" : networkPolicy(false);
}

export function platformCatalogBrief(snapshot: unknown, allowNetwork = true) {
  const platform = objectFields(snapshot);
  if (platform.version !== 4) return "";
  const tools = [platform.businessCapabilities, platform.publicCapabilities].flatMap(value => Array.isArray(value) ? value.map(objectFields) : []);
  const ids = tools.filter(tool => tool.status === "available" && (allowNetwork || !["web_search", "web_fetch"].includes(String(tool.id)))).map(tool => tool.id)
    .filter((id): id is string => typeof id === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/u.test(id));
  const runtime = objectFields(platform.managedRuntime);
  const hosts = Array.isArray(runtime.supportedPlatforms)
    ? runtime.supportedPlatforms.filter((id): id is string => typeof id === "string" && /^[a-z0-9_-]{1,40}$/u.test(id)) : [];
  const managed = hosts.length && typeof runtime.pythonVersion === "string" && /^\d+\.\d+$/u.test(runtime.pythonVersion)
    ? `当前受管运行通道适配 ${hosts.join("、")}，Python ${runtime.pythonVersion}。直接受管须锁定纯 JavaScript 包或兼容 wheel，Docker 另需本机引擎和锁定镜像。` : "";
  return [ids.length ? "本轮工作助手可选工具编号包括 " + [...new Set(ids)].join("、") + "。是否装配按实际交付和本轮许可核对。" : "",
    ids.includes("draw_flowchart") ? "draw_flowchart 可直接在工作助手的桌面私聊回复里展示流程图并逐步讲解，无需托管页面或专属代码。验收看实际图示，纯文字或源码不能替代用户要求的图。" : "",
    platform.environmentVersion === 1 ? "托管页面可独立按需构建浏览器依赖，内置后台也可用。研发按绘图、公式或组件等需要选库，宿主核准并锁定完整依赖、打包本地脚本与样式字体。具体包、版本、兼容性须研发核实和浏览器验收；不能仅为页面用库就增设后台或安装框架。全程禁网限获准本地缓存。" : "",
    managed, "公开网页工具拒绝私网。业务请求只走已声明和授权的连接，凭据由宿主管理。材料只按获准编号读取，搜索摘要不证明已取得全文。"].filter(Boolean).join("\n");
}

/** Only controlled values cross into system instructions. Free text stays in the original source material. */
export function platformTaskBrief(snapshot: unknown, interaction: unknown, { networkPermitted = true, hostedPage = true } = {}) {
  const platform = objectFields(snapshot);
  if (platform.version !== 4) return "";
  const allowNetwork = networkPermitted && objectFields(platform.network).allowNetwork, choice = objectFields(interaction);
  const entry = choice.defaultEntry === "application" ? "应用" : choice.defaultEntry === "conversation" ? "对话" : "未明确";
  const page = choice.page === true ? "已选" : choice.page === false ? "不交付" : "未明确，不得默认启用";
  const assistant = objectFields(choice.assistant).enabled === true ? "已启用，保留原用途" : "未确认启用，不得擅加";
  const operations = Array.isArray(choice.operations) ? choice.operations.length ? "保留已列操作" : "未点名，不禁止必要代码"
    : choice.operations === true ? "已选" : choice.operations === false ? "未选" : "未明确";
  return [`本轮平台 v4。默认入口${entry}，托管页面${page}，浮窗助手${assistant}，专属操作${operations}。`,
    typeof allowNetwork === "boolean" ? projectNetworkPolicy(allowNetwork) : "缺少本轮联网政策，核实前不得推定允许联网。",
    PLATFORM_PROOF_RULE, hostedPage ? DELIVERY_PATHS : deliveryPaths.filter(line => line !== HOSTED_PAGE_ROUTE).join("\n"),
    platformCatalogBrief(platform, allowNetwork === true)].join("\n");
}

export const PLATFORM_BOUNDARIES = Object.freeze({
  page: HOSTED_PAGE_ADAPTER_SCOPE + "，在研发阶段核对资源和共享逻辑。page=false 不使用页面适配器。新托管页面在激活前由 host-browser 实测 DOM 渲染与核心交互；启用助手时加验隔离对话及约定的页面结果。实际用户对话与手感归 runtime/conversation。",
  storage: `工作目录 files.write 原子整文件替换，每次最多${WORKSPACE_TEXT_WRITE_CODE_UNITS}个 UTF-16 单元，没有追加或删除（无 files.delete）、排他新建或会话结束自动过期。files.read 分页返回脱敏文本，每页${WORKSPACE_TEXT_READ_CODE_UNITS}个 UTF-16 单元，integrity.sha256/bytes 对应原始字节。state.set业务状态上限${APPLICATION_STATE_VALUE_BYTES / 1024}KiB，按 expectedVersion 比较并写入（CAS），独立于页面草稿。任务记录总限${APPLICATION_TASK_RECORD_BYTES / 1024 ** 2}MiB，现有任务记录不自动清理。`,
  workspaceReceipt: "轻量工具 write_workspace_file / read_workspace_file 与代码工具 ctx.files.write / ctx.files.read 的读写回执都含原文件的 integrity: { sha256, bytes, utf16Units }。同一文件写入和读回的 integrity.sha256 与 bytes 均相同即证实完整落盘。integrity.redacted 为 true 只表示读取预览已脱敏，文件仍可正常交付。",
  fallback: "已确认需求为无法解析、含糊或无法求解的输入约定了降级产物时，当轮生成并交付该产物。只有必需输入完全缺失，或需求明确要求先询问时，才先向用户澄清。",
  isolation: "生成代码无直接网络、端口监听、子进程、任意安装包、原生数据库协议、定时后台或外部事件触发、浏览器自动化。外部业务系统走已声明的 HTTP/MCP 连接，本机外部调用走宿主回环 HTTP/MCP 网关。",
  mocks: "action 与 host-business 的冻结 mocks 按 capability 和 args 严格深相等匹配，无通配符或动态占位符。公开动作的文件名、请求参数和状态载荷须从输入确定性推导，或显式接收标识和时间。使用字面量替身时不可要求动作内部随机生成 UUID 或时间戳。",
  proof: "action 模拟真实 ctx 调用的回执，仅证明生成逻辑。host-business 实跑隔离文件和状态，核对声明的调用参数及动作返回断言，返回真实宿主结果，不返回 mock 值，不调用第三方账号，无外部前后状态差异审计。input-contract 仅证输入拒绝，delivery-review 仅静态评审。host-files、host-runtime 只作文件往返和运行健康探针，host-gateway 仅查已授权 HTTP/MCP 协议目录，三者不能代替业务动作测试。",
  obligations: "owner=system 后移 development/activation/runtime 只写可观察验证目标，须符合交付形态和宿主能力，不指定不适用的适配器、清理机制或外部审计。",
});

// The default page text is part of the frozen development judgment guide.
export function renderPlatformBoundaries({ includeDelivery = true, page = PLATFORM_BOUNDARIES.page } = {}) {
  const { workspaceReceipt, fallback, ...other } = PLATFORM_BOUNDARIES;
  return [...Object.values({ ...other, page }), ...(includeDelivery ? [workspaceReceipt, fallback] : [])].join("\n");
}

export function platformReviewFacts(snapshot: unknown, interaction: unknown) {
  const brief = platformTaskBrief(snapshot, interaction);
  if (!brief) return "";
  const page = objectFields(interaction).page === true ? [HOSTED_PAGE_HANDOFF, HOSTED_PAGE_VERIFICATION].join("\n") : PLATFORM_BOUNDARIES.page;
  return [brief, renderPlatformBoundaries({ page })].join("\n");
}
