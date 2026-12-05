import type { ArchitectureGlobal } from "../contracts/architecture-stages.mjs";
import type { ArchitectureAcceptance, ArchitectureInteraction, Capability, RequirementItem } from "../contracts/architecture.mjs";
import { objectFields } from "../runtime/type-boundary.mjs";
import { validateConnectionDefinition } from "../connections/connection-contract.mjs";

export interface StageSemanticIssue { path: string; reason: string; message: string; allowedReferences?: string[]; missingReferences?: string[]; missingKinds?: string[]; ownerModuleId?: string }

export const requiresDevelopment = (input: unknown) => { const design = objectFields(input), interaction = objectFields(design.interaction); return ["workflow", "custom"].some(profile => profile === design.profile)
  || interaction.page === true || interaction.operations === true
  || ["managed", "docker"].some(hosting => hosting === objectFields(design.execution).hosting); };

type DeliveryDesign = Pick<ArchitectureGlobal, "profile" | "interaction" | "execution">;

export function architectureDeliveryIssues(design: DeliveryDesign, root: string,
  { deferredVerifications, acceptance = [] }: { deferredVerifications?: unknown; acceptance?: readonly ArchitectureAcceptance[] }): StageSemanticIssue[] {
  const issues: StageSemanticIssue[] = [], developed = requiresDevelopment(design);
  const deferred = objectFields(deferredVerifications).issues;
  if (!developed && Array.isArray(deferred)) {
    const index = deferred.findIndex(item => objectFields(item).stage === "development");
    if (index >= 0) issues.push({ path: `${root}.profile`, reason: "development_required",
      message: `deferredVerifications.issues[${index}].stage 为 development，冻结的研发验证义务需要进入研发层。请保留原阶段，选择能交给研发执行的方案及运行语言。` });
  }
  for (const [index, { verification }] of acceptance.entries()) {
    if (!verification) continue;
    const { adapterId } = verification, path = `${root}.acceptance[${index}].verification.adapterId`;
    if (adapterId === "page-resources" && design.interaction?.page === false) {
      issues.push({ path, reason: "invalid_contract",
        message: "interaction.page=false，page-resources 需要实际托管页面。请按该场景选择能验证预期的适配器，并保留已确认的页面选择。" });
    } else if (!developed && adapterId !== "conversation") {
      const dependency = verification.stage === "development" ? "在研发阶段执行" : "需要研发交付包及其激活验收台账";
      issues.push({ path, reason: "development_required", message: `${adapterId} ${dependency}。无代码轻量路径仅支持运行期 conversation 场景，请按原业务要求和验证阶段选择交付路径。` });
    }
  }
  return issues;
}

export function architectureFailureDependencies(capabilities: readonly { id: string; status?: string }[],
  { connections = [], runtimeCapabilities, capabilities: catalog = [] }: { connections?: readonly { id?: string; purpose?: string }[]; runtimeCapabilities?: unknown; capabilities?: readonly Pick<Capability, "id">[] | undefined } = {}) {
  const hostCapabilities = objectFields(runtimeCapabilities).hostDeliveryCapabilities;
  // Use the caller's frozen host catalog; platform mechanisms are not business tool calls.
  const hostIds = new Set(Array.isArray(hostCapabilities) ? hostCapabilities.map(item => objectFields(item).id) : []);
  const knownIds = new Set(catalog.map(item => item.id));
  return { toolIds: capabilities.filter(item => item.id !== "conversation" && !hostIds.has(item.id)
      && (item.status !== "needs_development" || knownIds.has(item.id))).map(item => item.id),
    connectionIds: connections.filter(item => item.purpose === "business").map(item => item.id) };
}

export function requiredArchitectureAcceptanceKinds(capabilities: readonly { id: string; status?: string }[],
  context: Parameters<typeof architectureFailureDependencies>[1] = {}): ArchitectureAcceptance["kind"][] {
  const dependencies = architectureFailureDependencies(capabilities, context);
  return ["success", "missing_input", "boundary", ...(dependencies.toolIds.length || dependencies.connectionIds.length ? ["tool_failure" as const] : [])];
}

export const PAGE_ASSISTANT_RULE = 'interaction.assistant 仅用于托管页面的浮窗助手。需求确认启用时必须提交 page=true 和 enabled=true，purpose 与已确认用途逐字一致。需求未启用时省略 assistant 或提交 {enabled:false,purpose:""}，不得启用或填写用途。';

export function matchesConfirmedAssistant(confirmed: unknown, candidate: ArchitectureInteraction["assistant"]) {
  const { enabled, purpose } = objectFields(confirmed);
  if (enabled === true) return candidate?.enabled === true && candidate.purpose === purpose;
  return candidate === undefined || (candidate.enabled === false && candidate.purpose === "");
}

/** These checks need only global choices, so they can run before any module is designed. */
export function architectureGlobalIssues(value: Pick<ArchitectureGlobal, "profile" | "schemaVersion" | "interaction" | "execution" | "selectionBasis"> & { connections?: readonly unknown[] }, context: { draft?: unknown; requirements?: RequirementItem[]; deferredVerifications?: unknown } = {}, root = "design", confirmed = false): StageSemanticIssue[] {
  const issues: StageSemanticIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path: `${root}.${path}`, reason: "invalid_contract", message });
  const interaction = value.interaction;
  const connectionIds = new Set<unknown>();
  if (value.schemaVersion === 3) for (const [index, connection] of (value.connections ?? []).entries()) {
    const id = objectFields(connection).id;
    if (connectionIds.has(id)) add(`connections[${index}].id`, "连接编号必须唯一，不能将同一编号交给多个连接定义");
    connectionIds.add(id);
    try { validateConnectionDefinition(connection); }
    catch { add(`connections[${index}]`, "连接操作必须符合所选协议：HTTP需method/path，MCP需tool或resourceUri，操作编号不可重复，副作用操作不能标为安全测试"); }
  }
  if ((value.schemaVersion === 2 || value.schemaVersion === 3) && interaction) {
    if (interaction.defaultEntry === "application" && !interaction.page) add("interaction.page", "应用入口必须交付页面");
    if (interaction.assistant?.enabled && (!interaction.page || !interaction.assistant.purpose.trim()))
      add("interaction.assistant", "启用页面助手必须有 page=true 的托管页面和非空白的具体用途。");
  }
  if (value.schemaVersion === 3 && value.execution) {
    if (value.execution.language === "none" && value.execution.hosting !== "builtin") add("execution.language", "独立服务必须选择实际运行语言");
    if (value.execution.language === "python" && value.execution.hosting === "builtin") add("execution.hosting", "Python 必须通过受管或 Docker 运行器交付");
    if (value.profile === "workflow" && value.execution.hosting === "builtin") add("execution.hosting", "新流程必须使用支持持久检查点的受管运行方式；单次专属代码动作应按实际需要选择类型");
  }
  if (confirmed) {
    issues.push(...architectureDeliveryIssues(value, root, { deferredVerifications: context.deferredVerifications }));
    const source = objectFields(objectFields(context.draft).interaction);
    if (interaction && context.draft !== undefined) {
      if (typeof source.defaultEntry === "string" && source.defaultEntry !== interaction.defaultEntry)
        add("interaction.defaultEntry", "必须保留已确认的默认入口");
      if (typeof source.page === "boolean" && source.page !== interaction.page) add("interaction.page", "不能擅自增加或删除已确认的页面交付");
      if (Array.isArray(source.operations) && source.operations.length && !interaction.operations)
        add("interaction.operations", "必须保留已确认的专属后台操作");
      if (!matchesConfirmedAssistant(source.assistant, interaction.assistant)) add("interaction.assistant", PAGE_ASSISTANT_RULE);
    }
    if (value.schemaVersion === 3 && value.execution) {
      if (requiresDevelopment(value) !== (value.execution.language !== "none")) add("execution.language", "代码运行语言必须与实际交付的页面、操作或流程一致");
      const known = new Set(context.requirements?.map(item => item.id));
      if (context.requirements && value.selectionBasis?.requirementIds.some(id => !known.has(id)))
        add("selectionBasis.requirementIds", "全局选型依据只能引用本轮正式需求编号");
    }
  }
  return issues;
}

export function architectureCapabilityIssues(declared: readonly { id: string; status: string }[], catalog: readonly Capability[], root = "design"): StageSemanticIssue[] {
  const allowedReferences = catalog.filter(item => item.status === "available").map(item => item.id);
  const known = new Set(allowedReferences);
  return declared.flatMap((item, index) => item.status === "available" && !known.has(item.id)
    ? [{ path: `${root}.capabilities[${index}].id`, reason: "invalid_reference", message: "未被工具目录证实可用：available 能力必须使用当前目录的正式编号，不能自行命名或用平台交付机制代替工具编号", allowedReferences }] : []);
}
