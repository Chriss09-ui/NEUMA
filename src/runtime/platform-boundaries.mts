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

export const PLATFORM_BOUNDARIES = Object.freeze({
  page: HOSTED_PAGE_ADAPTER_SCOPE + "，只检查资源和共享逻辑。下载文件或纯对话（page=false）不能使用。浏览器 DOM、渲染和交互留给 " + ACCEPTANCE_ADAPTERS.conversation.stage + "/conversation 实际观察。",
  storage: `工作目录 files.write 原子整文件替换，每次最多${WORKSPACE_TEXT_WRITE_CODE_UNITS}个 UTF-16 单元，没有追加或删除（无 files.delete）、排他新建或会话结束自动过期。files.read 分页返回脱敏文本，每页${WORKSPACE_TEXT_READ_CODE_UNITS}个 UTF-16 单元，integrity.sha256/bytes 对应原始字节。state.set业务状态上限${APPLICATION_STATE_VALUE_BYTES / 1024}KiB，按 expectedVersion 比较并写入（CAS），独立于页面草稿。任务记录总限${APPLICATION_TASK_RECORD_BYTES / 1024 ** 2}MiB，现有任务记录不自动清理。`,
  isolation: "生成代码无直接网络、端口监听、子进程、任意安装包、原生数据库协议、定时后台或外部事件触发、浏览器自动化。外部业务系统走已声明的 HTTP/MCP 连接，本机外部调用走宿主回环 HTTP/MCP 网关。",
  mocks: "action 与 host-business 的冻结 mocks 按 capability 和 args 严格深相等匹配，无通配符或动态占位符。公开动作的文件名、请求参数和状态载荷须从输入确定性推导，或显式接收标识和时间。使用字面量替身时不可要求动作内部随机生成 UUID 或时间戳。",
  proof: "action 模拟真实 ctx 调用的回执，仅证明生成逻辑。host-business 实跑隔离文件和状态，核对声明的调用参数及动作返回断言，返回真实宿主结果，不返回 mock 值，不调用第三方账号，无外部前后状态差异审计。input-contract 仅证输入拒绝，delivery-review 仅静态评审。host-files、host-runtime 只作文件往返和运行健康探针，host-gateway 仅查已授权 HTTP/MCP 协议目录，三者不能代替业务动作测试。",
  obligations: "owner=system 后移 development/activation/runtime 只写可观察验证目标，须符合交付形态和宿主能力，不指定不适用的适配器、清理机制或外部审计。",
});

export function renderPlatformBoundaries() {
  return Object.values(PLATFORM_BOUNDARIES).join("\n");
}
