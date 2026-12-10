import type { AcceptanceAdapterId, AcceptanceStage, AcceptanceVerification } from "../contracts/verification.mjs";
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

export const HOSTED_PAGE_VERIFICATION = `development 的 ${HOSTED_PAGE_ADAPTER_SCOPE}，在隔离 Node 中检查页面资源和共享逻辑（纯 ESM）。启用助手时检查快照及完整信封的构造（UTF-8 ≤ 16384 字节）、revision 与过期事件处理。有后台动作用 action 验证执行、input-contract 验证入参。纯页面允许 actions: []，page=false 不使用页面适配器。
activation 由宿主自动用 validateApplicationManifest 核对页面清单及 page.resources 每项的 SHA-256。host-runtime 验证隔离运行健康及交付版本绑定。有托管页面时 host-browser 在切换前打开候选跨源 iframe，核实桥接、主内容渲染、DOM 隐藏状态和页面错误；新页面按 application.page.browserChecks 实测核心交互及可见结果。启用助手的页面还按 assistantCheck 用真实快照向候选助手发话一次；问答核对回复，驱动页面更新时还核对动作、同实例 tasks.changed 和实际画面变化。任务、会话、状态均在隔离宿主内。缺少可用浏览器或验收失败会拦住激活。
runtime/conversation 在用户实际打开工作台托管页面时观察操作手感（如滑块）及浮窗与真实对话的配合。`;

const HOSTED_PAGE_BRIDGE = `interaction.page=true 时，宿主在业务脚本前注入冻结、只读的 window.neuma，桥随即发送 document.ready 清除上个文档的上下文，再由业务脚本发布首个快照。固定接口名仅供代码使用，用户界面用业务名称。
除同步订阅外，以下方法均返回 Promise，失败以 Error 拒绝，可含 reason、status，桥超时 130 秒。
window.neuma.actions.run(actionId, input, {mutationId}) → {taskId, task}。一次提交用 crypto.randomUUID() 生成 mutationId，重试复用。window.neuma.tasks.list() → {tasks}，tasks.get(id) / tasks.cancel(id) → {task}，tasks.events(id, after) → {events, lastSequence, latestSequence}。
window.neuma.tasks.subscribe(handler) 同步返回 unsubscribe()。handler 收到冻结的 {taskId, actionId, status, sequence, deliveryVersion, contextRevision, stale}。桥按任务滤掉重复和旧 sequence，页面仅在 event.contextRevision === currentRevision && !event.stale 时更新当前视图。
window.neuma.state.get() / state.save(state, expectedVersion) → {state, version, stateVersion}。页面草稿用 draft 命名空间，后台 ctx.state 使用独立的 business 命名空间。每次打开页面的 origin 独立，跨次恢复使用状态桥。localStorage/sessionStorage 无法保证恢复。宿主还提供 materials.list() / materials.select()、artifacts.open()、settings.open()。
仅 interaction.assistant.enabled=true 时使用浮窗桥。window.neuma.assistant.setContext(snapshot) → Promise<{revision}>，保存宿主为本实例单调递增分配的整数 revision。snapshot 只允许 {viewId:string, title:string, summary:string, selection?:JsonValue, values?:JsonValue}，仅传当前视图业务数据。宿主补齐缺省的 selection=null、values={} 后，JSON.stringify({instanceId, deliveryVersion, revision, snapshot}) 的 UTF-8 字节数 ≤ 16384，须给信封留余量。整个信封限 4096 个 JSON 节点、深度 ≤ 12，使用有限 JSON 值，排除 NUL 和 Symbol。
window.neuma.assistant.clearContext() → Promise<{revision}>，将 snapshot 置 null 并递增 revision。window.neuma.assistant.open() → Promise<{opened:boolean}>。`;

// Existing judgment receipts bind this sentence byte for byte.
export const FROZEN_PAGE_JUDGMENT_BOUNDARY = HOSTED_PAGE_ADAPTER_SCOPE + "，只检查资源和共享逻辑。下载文件或纯对话（page=false）不能使用。浏览器 DOM、渲染和交互留给 " + ACCEPTANCE_ADAPTERS.conversation.stage + "/conversation 实际观察。";

export const HOSTED_PAGE_HANDOFF = `页面调用 window.neuma.assistant.setContext 发布当前实例的快照，浮窗和同一助手的私聊在发送时可带上它。普通对话回复只显示在聊天区，桥没有向页面推送回复、任意指令或直接操作 DOM 的接口。
若已交付匹配的应用动作，对话可调用 run_application_action。带快照的任务绑定 instanceId、deliveryVersion、revision；同实例同交付版本的页面通过 tasks.subscribe 收到 tasks.changed 元数据，检查 stale 和当前 revision 后用 tasks.get(taskId) 读 result，由页面绘制。无动作的纯页面可在页面内输入并就地渲染。
工作台切到同一助手的私聊可能仍保有已打开页面的快照。没有快照的私聊任务没有页面绑定，新开的实例也收不到旧实例的任务通知。页面可用 tasks.list/get 主动选择同一助手的私人任务结果。即使不保存页面草稿或后台业务状态，任务记录跨会话保留，无自动失效。没有按本次私聊自动选中、仅投递一次或关闭即删除的交接通道。页面内存随文档销毁，重载清快照，关闭实例释放当前视图；已提交的任务保留原绑定，可继续执行。聊天或任务记录不会因此清除。`;

export const HOSTED_PAGE_GUIDE = [HOSTED_PAGE_BRIDGE, HOSTED_PAGE_HANDOFF, HOSTED_PAGE_VERIFICATION].join("\n");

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
