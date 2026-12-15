import { ARCHITECTURE_ROUTING_RULE, HOSTED_PAGE_GUIDE, platformTaskBrief, renderPlatformBoundaries } from "../runtime/platform-boundaries.mjs";
import type { UnknownRecord } from "../contracts/json.mjs";
import type { ContextEvent } from "../runtime/execution-port.mjs";
import { objectFields, isArray } from "../runtime/type-boundary.mjs";
function array(value: unknown): unknown[] { if (!isArray(value)) throw new TypeError("Model context list is invalid"); return value; }
import { modelContextPacket, MODEL_CONTEXT_INSTRUCTIONS } from "../runtime/model-context.mjs";
import { ARCHITECTURE_ID_READ_RULE } from "./architecture-material-path.mjs";
import { PAGE_ASSISTANT_RULE } from "./architecture-stage-semantics.mjs";
import { ARCHITECTURE_DESIGN_SCOPE, ARCHITECTURE_REVIEW_SCOPE, BLUEPRINT_ASSIGNMENT_RULE, CAPABILITY_VERIFICATION_RULE, DEPENDENCY_RULE, INTEGRATION_ACCEPTANCE_RULE, REVIEW_EVIDENCE_READ_RULE, REVIEW_FACT_CLAIM_RULE, REVIEW_FORMAT_RULE, REVIEW_SCOPE_LOCATION_RULE } from "./architecture-prompts.mjs";
import { architectureAdapterRulePaths } from "./architecture-review-evidence.mjs";
import type { ArchitectureMaterialFile } from "./architecture-material-files.mjs";
import { MODULE_OBLIGATION_RULE } from "./architecture-module-obligations.mjs";

const pick = (value: unknown, fields: string[]) => { const record = objectFields(value); return Object.fromEntries(fields.filter(key => record[key] !== undefined).map(key => [key, record[key]])); };
const metadata = ["type", "pipelineStage", "blueprintProtocol", "submitName", "candidateHash", "baseHash", "blueprintHash", "allowedRoots", "integrationPolicy", "revisionSource",
  "stageContract", "moduleReturnInstruction", "consultations", "moduleCapacity", "moduleLimit", "requirementScope", "moduleObligations",
  "modelBudget", "designModelBudget", "remaining", "stageRepair", "editableSubmission", "rejectedSubmission", "lastSubmissionIssue",
  "unsubmittedDraft", "unsubmittedDraftDiagnostic", "structuredSubmissionFeedback", "repairInstruction", "instruction", "userRevisionInstruction", "unresolvedIssues"];

export function deferredObligations(value: unknown, { includeResolution = false } = {}) {
  const issues = objectFields(value).issues;
  return issues == null ? value : array(issues).map(input => { const item = objectFields(input); return ({ ...pick(item, ["id", "requirementId", "requirementIds", "owner", "stage", "status", "blocking", "question", "impact", "stageDecision"]),
    ...(includeResolution && objectFields(item.resolution).reason ? { resolution: { reason: objectFields(item.resolution).reason } } : {}) }); });
}

function scopedDeferredObligations(source: UnknownRecord) {
  const obligations = deferredObligations(source.deferredVerifications, { includeResolution: source.pipelineStage === "blueprint" });
  const scope = objectFields(source.requirementScope);
  if (source.pipelineStage !== "module" || typeof scope.moduleId !== "string" || !Array.isArray(obligations)) return obligations;
  const owners = new Map<string, string>();
  for (const input of [{ moduleId: scope.moduleId, requirementIds: scope.ownedRequirementIds }, ...array(scope.referenceOnly ?? [])]) {
    const group = objectFields(input);
    if (typeof group.moduleId !== "string" || !Array.isArray(group.requirementIds)) continue;
    for (const id of group.requirementIds) if (typeof id === "string") owners.set(id, group.moduleId);
  }
  return obligations.map(input => {
    const item = objectFields(input), ownerModuleId = typeof item.requirementId === "string" ? owners.get(item.requirementId) ?? null : null;
    return { ...item, architectureResponsibility: { ownerModuleId, usage: ownerModuleId === scope.moduleId ? "owned" : "reference_only" } };
  });
}

export function platformOverview(source: UnknownRecord) {
  const platform = source.platformSnapshot;
  return { ...(source.capabilities ? { capabilities: source.capabilities } : {}),
    ...(platform ? pick(platform, ["policy", "network", "deliveryRoutes", "runtime", "managedRuntime", "unsupported"]) : {}) };
}

function reviewIndex(value: unknown) {
  const index = objectFields(value);
  if (!value) return undefined;
  const adapterRules = Object.fromEntries(array(index.acceptanceScope ?? []).map(input => { const item = objectFields(input); return [String(item.adapterId), item.adapterRulePaths]; }));
  return { ...pick(index, ["sources", "candidate", "candidateSections", "requirements", "priorFindings"]), adapterRules,
    acceptanceScope: index.acceptanceScope == null ? undefined : array(index.acceptanceScope).map(item => pick(item, ["acceptanceId", "adapterId", "scope", "criterionPath"])) };
}

/** Remove transport copies only; original reports and user/source quotations remain in their files. */
function positionReport(value: unknown, guide: unknown, historicalFile?: string, pointer = ""): unknown {
  if (Array.isArray(value)) return value.map((item, index) => positionReport(item, guide, historicalFile, `${pointer}/${index}`));
  if (!value || typeof value !== "object") return value;
  const row = objectFields(value), result: UnknownRecord = {};
  for (const [key, child] of Object.entries(row)) {
    if (["references", "readReferences"].includes(key) && Array.isArray(child)) result[key] = child.map((input, index) => {
      const ref = objectFields(input);
      return typeof ref.source === "string" && typeof ref.path === "string"
        ? historicalFile ? { file: historicalFile, path: `${pointer}/${key}/${index}` } : { file: `${ref.source}.json`, path: ref.path } : input;
    });
    else if (!["criterionQuote", "adapterQuote"].includes(key)) result[key] = positionReport(child, guide, key === "priorFindings" ? "priorFindings.json" : historicalFile,
      key === "priorFindings" ? "" : `${pointer}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`);
  }
  if (typeof row.acceptanceId === "string" && typeof row.adapterId === "string" && typeof row.adapterQuote === "string") {
    const paths = architectureAdapterRulePaths(guide, row.adapterId);
    const selected = paths.find(path => {
      let value = guide;
      for (const key of path.slice(1).split("/")) value = objectFields(value)[key];
      return typeof value === "string" && value.includes(row.adapterQuote as string);
    });
    if (selected) result.adapterRulePath = selected;
  }
  return result;
}

function filePacket(source: UnknownRecord, fields: string[], materialFiles?: ArchitectureMaterialFile[] | undefined): UnknownRecord {
  const packet = modelContextPacket(source, fields);
  if (packet.reviewParts) packet.reviewParts = Object.fromEntries(Object.entries(objectFields(packet.reviewParts)).filter(([key]) => !["saved", "rejectedDraft"].includes(key)));
  if (packet.reviewReferenceRecovery) {
    const { draft, ...recovery } = objectFields(packet.reviewReferenceRecovery);
    packet.reviewReferenceRecovery = { ...recovery, ...(draft ? { draftLocation: { file: "reviewReferenceRecovery.json", path: "/draft" } } : {}) };
  }
  if (source.reviewEvidenceIndex) packet.reviewEvidenceIndex = reviewIndex(source.reviewEvidenceIndex);
  const projected = objectFields(positionReport(packet, source.acceptanceAdapterGuide));
  return { ...projected, ...draftLocation(source), materialDelivery: "files-v1", ...(materialFiles ? { materialFiles } : {}),
    materialInstruction: "materialFiles是本节点只读资料目录。先读取本次判断需要的候选、原要求和规则；file用目录文件名，path从文件内部开始，空path表示整份文件。报告只交位置，不复制原文。nextRequest非空须继续读取所需内容。" };
}

function draftLocation(source: UnknownRecord) {
  const file = source.editableDraft ? "editableDraft.json" : source.baseCandidate ? "candidate.json" : source.latestStageDraft ? "latestStageDraft.json"
    : source.revisionCandidate ? "revisionCandidate.json" : null;
  return file ? { currentDraft: { file, path: "", trust: "untrusted-reference",
    instruction: "当前可修订完整稿；最近一次被拒提交及反馈仍须核对，不代表已经接受。" } } : {};
}

export function architectureModelContext(source: UnknownRecord, { role, continuation = false, materialFiles }: { role?: string | undefined; continuation?: boolean; materialFiles?: ArchitectureMaterialFile[] | undefined } = {}) {
  const filesMode = role === "reviewer" || ["review_slice", "review_revision"].includes(String(source.pipelineStage));
  if (filesMode) return filePacket(source, [...metadata, "assignment", "issues", "deterministicIssues", "distributedReview", "priorFindings", "disputedObjections",
    "reviewRetry", "reviewReferenceRecovery", "reviewEvidenceIndex", "reviewParts", "revisionFeedback"].filter(key =>
      !["unsubmittedDraft", "editableSubmission", "repairPreparation"].includes(key)), materialFiles);
  const fields = [...metadata];
  const derived: UnknownRecord = {};
  if (continuation && source.blueprintProtocol === "module-handoff-v3") fields.push("assignment");
  if (continuation && source.pipelineStage === "integration") fields.push("conflicts");
  if (!continuation) {
    fields.push("requirements", "confirmedRequirementContext", "assignment", "dependencyInterfaces", "blueprintBoundary", "baseCandidate", "previousDesign",
      "design", "issues", "conflicts", "deterministicIssues", "researchGaps", "reviewRetry", "reviewReferenceRecovery", "developmentRevision", "requirementFidelityFeedback", "rejectedRequirementFidelitySubmission", "validationRepair", "repairPreparation", "distributedReview");
    if (source.pipelineStage === "module" && source.blueprintProtocol === "module-handoff-v3" && source.blueprint) {
      const blueprint = objectFields(source.blueprint);
      // This module already has its full assignment. Other modules' briefs remain readable by pointer.
      derived.blueprint = { global: blueprint.global, modules: array(blueprint.modules).map(item => pick(item, ["id", "dependsOn"])) };
    } else fields.push("blueprint");
    if (objectFields(source.repairPreparation).ready === true) fields.push("roleGuide", "evidence");
    // Before a candidate exists, the designer still needs confirmed interaction and source choices.
    if (!source.baseCandidate && !source.design && !source.previousDesign) fields.push("draft");
    derived.platformOverview = platformOverview(source);
    if (source.pipelineStage === "blueprint") {
      fields.push("capabilities");
      delete objectFields(derived.platformOverview).capabilities;
    }
    if (source.deferredVerifications) derived.deferredObligations = scopedDeferredObligations(source);
    if (source.acceptanceAdapterGuide) {
      if (role === "reviewer" || source.pipelineStage === "review_slice") fields.push("acceptanceAdapterGuide");
      else derived.acceptanceOverview = { composition: objectFields(source.acceptanceAdapterGuide).composition,
        adapters: Object.fromEntries(Object.entries(objectFields(objectFields(source.acceptanceAdapterGuide).adapters)).map(([id, item]) =>
          [id, pick(item, ["stage", "owner", "scope", "proves", "doesNotProve"])])) };
    }
    if (source.evidence) derived.evidenceCatalog = array(source.evidence).map(item => pick(item, ["id", "title", "url", "kind", "versionScope"]));
    if (source.priorFindings) derived.priorFindings = { ...pick(source.priorFindings, ["version", "source", "current", "historicalOnly", "sameReviewObject", "instruction"]),
      findings: objectFields(source.priorFindings).findings };
    if (source.revisionFeedback) fields.push("revisionFeedback");
    if (source.reviewEvidenceIndex) derived.reviewEvidenceIndex = reviewIndex(source.reviewEvidenceIndex);
    if (source.reviewReferenceHints) fields.push("reviewReferenceHints");
    // One repair draft in the first packet; the other versions remain exactly readable by path.
    if (source.latestRejectedInput) fields.push("latestRejectedInput");
    else if (objectFields(source.reviewParts).rejectedDraft) derived.reviewRepairDraft = { trust: "untrusted-reference", source: "reviewParts", pointer: "/rejectedDraft", value: objectFields(source.reviewParts).rejectedDraft };
    else if (source.reviewDraft) fields.push("reviewDraft");
  }
  if (source.reviewParts) derived.reviewParts = Object.fromEntries(Object.entries(objectFields(source.reviewParts)).filter(([key]) => !["saved", "rejectedDraft"].includes(key)));
  const packet: ReturnType<typeof modelContextPacket> & { sourceManifest?: UnknownRecord } = modelContextPacket(source, fields, derived);
  if (objectFields(source.repairPreparation).ready === true && packet.contextIndex)
    packet.contextIndex = packet.contextIndex.filter(item => !["runtimeCapabilities", "acceptanceAdapterGuide"].includes(item.section));
  if (source.stageSchema && source.pipelineStage === "blueprint" && packet.contextIndex) {
    // The final schema remains available for historical readers, but is not the blueprint's reading assignment.
    packet.contextIndex = packet.contextIndex.filter(item => item.section !== "candidateSchema");
  }
  const stageSchemaIndex = packet.contextIndex?.find(item => item.section === "stageSchema");
  if (stageSchemaIndex) Object.assign(stageSchemaIndex, { scope: "本阶段提交工具的同源参数结构，工具声明已完整提供；仅在具体字段有疑问时按pointer读取。",
    propertyKeys: Object.keys(objectFields(objectFields(source.stageSchema).properties)) });
  const candidateSchemaIndex = packet.contextIndex?.find(item => item.section === "candidateSchema");
  if (candidateSchemaIndex) Object.assign(candidateSchemaIndex, { scope: "完整方案结构；本阶段提交参数以提交工具的schema为准。",
    propertyKeys: Object.keys(objectFields(objectFields(source.candidateSchema).properties)) });
  const deferredIndex = packet.contextIndex?.find(item => item.section === "deferredVerifications");
  if (deferredIndex && source.requirementScope) Object.assign(deferredIndex, {
    scope: "完整原始后续义务；requirementId的模块主责见requirementScope，关联requirementIds不授予本模块覆盖或验收权限。" });
  // The frozen manifest describes storage; it must not claim omitted text was delivered to the model.
  if (source.contextManifest && !continuation) packet.sourceManifest = Object.fromEntries(Object.entries(objectFields(source.contextManifest)).map(([key, value]) =>
    [key, pick(value, ["characters", "sha256"])]));
  return { ...packet, ...(materialFiles ? { materialFiles, ...draftLocation(source) } : {}) };
}

export function architectureRepairModelContext(input: UnknownRecord, materialFiles: ArchitectureMaterialFile[], guide: unknown) {
  return { repairAssignment: positionReport(input.repairAssignment, guide), materialFiles, materialDelivery: "files-v1",
    instruction: "按materialFiles读取base.json中的当前设计和requirements.json中的原要求，检查规则按需读取。报告只附位置；修复范围仍以repairAssignment.allowedPaths为准。" };
}

/** Original packet for handoff necessity checks and exact historical fidelity verification. */
export function legacyVerificationModelContext(source: UnknownRecord) {
  return modelContextPacket(source, ["contextHash", "budget", "fidelityContextVersion", "requirements", "candidate", "proposal", "confirmedRequirementContext",
    "acceptanceAdapterGuide", "acceptanceAdapterGuideSource"], {
    inputContextVersion: 1, platformOverview: platformOverview(source),
    ...(source.deferredVerifications ? { deferredObligations: deferredObligations(source.deferredVerifications) } : {}),
  });
}

export function verificationModelContext(source: UnknownRecord, materialFiles?: ArchitectureMaterialFile[] | undefined) {
  return filePacket(source, ["contextHash", "budget", "fidelityContextVersion", "acceptanceAdapterGuideSource", "lastSubmission"], materialFiles);
}

function projectUserMessages(messages: ContextEvent["messages"], project: (value: unknown) => unknown): ContextEvent["messages"] {
  return messages.map(message => {
    if (message.role !== "user") return message;
    const text = typeof message.content === "string" ? message.content
      : message.content?.length === 1 && message.content[0]?.type === "text" ? message.content[0].text : null;
    if (!text) return message;
    let value: unknown;
    try { value = JSON.parse(text); } catch { return message; }
    const projected = project(value);
    if (!projected) return message;
    const content = JSON.stringify(projected);
    return { ...message, content: typeof message.content === "string" ? content : [{ type: "text" as const, text: content }] };
  });
}

export function projectVerificationMessages(messages: ContextEvent["messages"], contextHash: string, materialFiles?: ArchitectureMaterialFile[] | undefined) {
  return projectUserMessages(messages, input => {
    const value = objectFields(input);
    if (value.contextHash !== contextHash) return null;
    if (!materialFiles) return value.candidate && value.requirements && !value.inputContextVersion ? legacyVerificationModelContext(value) : null;
    if (value.materialDelivery === "files-v1") return materialFiles ? { ...value, materialFiles } : null;
    return value.candidate && value.requirements ? verificationModelContext(value, materialFiles) : null;
  });
}

export function architectureNodePrompt({ role, pipelineStage, submitName, blueprintProtocol, platformVersion, platformSnapshot, interaction, hostedPage = objectFields(interaction).page === true, flatHandoffs = false }: { role: string; pipelineStage?: string | undefined; submitName: string; blueprintProtocol?: unknown; platformVersion?: unknown; platformSnapshot?: unknown; interaction?: unknown; hostedPage?: boolean; flatHandoffs?: boolean }) {
  const textHandoffs = blueprintProtocol === "module-handoff-v3";
  const task = pipelineStage === "review_slice" ? "你是独立评审小组，只核对assignment指定的检查、验收范围或历史问题；提交工具只显示本组结果、issues和summary，完整填写本组编号。你有本组通过权，只把有依据、影响已确认需求且当前必须修改的问题设为阻塞；个人偏好、等价可行方案及已有安排的后续验证不阻塞。每条意见只写一个可独立处理的问题。interfaces只负责跨组业务输入输出与职责的一致性，跨组疑点仍须具体依据。保留未解决的真实问题和已安排的验证义务，由控制器核验后汇总。核对原文和反证，不修改设计，不代表其他组通过。"
    : pipelineStage === "blueprint" ? "按本轮工具的模块数量与每模块需求条数上限，先走通正常与关键失败场景，再设计全局蓝图及模块职责、依赖和需求分工。只把有独立目标和明确交付的职责拆开，共享同一状态且反复相互依赖的步骤宜合并。不提前展开各模块实现。"
    : pipelineStage === "module" && textHandoffs ? "按assignment.handoffText设计本模块，遵守蓝图的全局选择和需求分工。交接时写清下游能依赖的结果、失败状态和未证前提。只补充必要的业务组件和主要流程步骤；本地引用用字符串，跨模块引用用{moduleId,id}且必须来自dependencyInterfaces。"
    : pipelineStage === "module" ? "仅设计assignment负责的模块，遵守blueprint中的全局选择和接口。module-boundaries-v2协议允许按需要补充业务组件和主要流程步骤；本地引用用字符串，跨模块引用用{moduleId,id}且必须来自dependencyInterfaces。frozen-ids-v1历史协议沿用原蓝图编号。"
      : pipelineStage === "integration" ? "用同一业务输入核对已组装方案的接口和conflicts，检查上游条件、下游承诺、验证责任和失败处理能否衔接。只按integrationPolicy提交baseHash及必要updates，保留冻结组件和步骤。"
        : pipelineStage === "review_revision" ? "先核实原意见和反证，旧建议不能改写平台能力。按最小业务修复目标修订baseCandidate，单项提交baseHash、path和value，多项提交updates；遵守allowedRoots，保留有效内容和编号。"
          : role === "reviewer" ? "独立评审当前design的需求覆盖、可行性、最简性、接口、失败处理、验收与范围。不修改候选；完整检查后提交真实结论。"
            : role === "specialist" ? "仅回答assignment中的局部设计问题，说明接口、取舍、证据和未知，不递归委派。"
              : "依据已确认需求设计最简且充分的完整方案；修订时只改相关内容，保留有效设计与编号。";
  const brief = platformTaskBrief(platformSnapshot, interaction);
  return `你是NEUMA的${role}。${task}
${role === "reviewer" || pipelineStage === "review_slice" ? ARCHITECTURE_REVIEW_SCOPE : ARCHITECTURE_DESIGN_SCOPE}
${brief ? brief + "\n" : ""}${platformVersion === 4 ? ARCHITECTURE_ROUTING_RULE + "\n" + renderPlatformBoundaries(hostedPage ? { page: HOSTED_PAGE_GUIDE } : {}) + "\n" : ""}${MODEL_CONTEXT_INSTRUCTIONS}
${hostedPage ? "架构约定页面、动作和助手各自的职责，以及解释当前视图或通过动作更新页面的路径。具体选择器和浏览器用例由研发规划冻结，宿主负责上线前执行。" : ""}
${role !== "reviewer" && pipelineStage !== "review_slice" ? ARCHITECTURE_ID_READ_RULE : ""}
按实际公开工具schema提交${submitName}；不要复制schema或编造字段。modelBudget记录请求用量，policy为task_rejections时依同一任务正式退回次数停止，提交后停止。roleGuide保留本角色详细规程，遇到具体协议疑问再读取。
${textHandoffs && pipelineStage === "blueprint" ? "给模块或专项顾问派单时，只把主责、上游输入、交付要求和例外写成一个handoffText，自然分段。编号、主题和依赖按工具单独提交。已确认的专属操作由宿主绑定，工具标明可省略时不用复写开关。" : ""}
${textHandoffs && pipelineStage === "consultation" ? "直接回答assignment.handoffText。在一个handoffText中写出判断、建议和仍待验证的事项，references只指向本组实际材料。" : ""}
${pipelineStage === "review_slice" ? "只评所分配编号，按需查证、翻页，完成后提交本组结论。连续三次因同一问题退回正式结果时停止。" : pipelineStage ? "已有本节点主要资料时直接设计；只读取影响当前决定的缺项，不先通读详细规程。尽早提交完整候选，尽量预留两轮纠错；资料不足仍如实说明，不能为省轮次编造依据。" : ""}
${pipelineStage ? "本阶段提交契约已完整提供在提交工具参数中；stageSchema为同源只读参照，有具体字段疑问时按pointer定位，不先通读最终candidateSchema。" : ""}
${pipelineStage === "blueprint" && flatHandoffs ? "优先直接提交顶层全局字段、modules和handoffText（设计依据）。程序组装global对象。旧global对象形式也可单独使用。" : ""}
${pipelineStage === "blueprint" && !flatHandoffs ? "蓝图提交的global是对象、modules是数组，不能编码成字符串；selectionBasis直接放在global内。仅负责全局选择、职责划分与冲突裁决；模块细节留给模块设计者。存在多个独立技术难点且提供consult_architecture时，按问题及责任需求分组委派专项分析；简单任务直接提交。子分析是建议，不能替代原始需求、平台事实或正式验收。" : ""}
${pipelineStage === "blueprint" ? BLUEPRINT_ASSIGNMENT_RULE : ""}
${pipelineStage === "blueprint" ? "需求分工还决定系统验收责任：task主责承担成功及业务动作验收，inputSource主责承担缺少输入与边界验收。实际业务连接的失败响应由deliverable主责统筹，工作工具的失败响应由使用它的模块承担；写代码或使用平台运行器本身不增加故障验收。没有对应标准需求时按模块顺序分配，宿主会生成明确moduleObligations；不为这些义务新增业务模块。" : ""}
${pipelineStage === "blueprint" ? PAGE_ASSISTANT_RULE + "profile=workflow表示需要持久检查点的流程，不能配builtin；单次专属代码动作按实际需求选择custom。Python不能配builtin；无代码必须none/builtin。保持已确认的默认入口、页面和操作交付。" : ""}
${pipelineStage === "module" ? "capabilities中status=available的id必须逐字来自本轮能力目录，不能为已有能力另起别名；平台交付机制不等于新工具编号。专属待开发代码单独标needs_development，不把目录已可用的运行器改标为待开发。" : ""}
${pipelineStage === "module" ? "moduleId和blueprintHash由宿主在正式提交时绑定本次assignment，无需复制历史摘要。遵守moduleCapacity的本模块条数额度，保留完整业务义务，合并重复表达而不截断内容。" : ""}
${pipelineStage === "module" && flatHandoffs ? "用handoffText向下游交接；在components填负责的requirementIds，直接上游引用填dependencyCoverage，主责验收可用同一业务场景覆盖多条需求。宿主生成coverage，优先省略该字段。" : ""}
${role === "reviewer" ? "完整评审通过可省略issues；一项问题使用issue，多项使用issues。仍须逐项检查验收和证据。" : ""}
${pipelineStage === "module" && !flatHandoffs ? "requirementScope明确本模块主责与其他模块的参考要求。coverage和acceptance[*].requirementIds仅使用ownedRequirementIds；其他模块的场景只用于核对接口。后续义务的单独requirementId决定主责，其requirementIds仅表示关联原始要求。" : ""}
${pipelineStage === "module" ? MODULE_OBLIGATION_RULE : ""}
${role === "reviewer" || pipelineStage === "review_slice" ? REVIEW_EVIDENCE_READ_RULE + "\n" + REVIEW_SCOPE_LOCATION_RULE + "\n" + REVIEW_FACT_CLAIM_RULE + "\n" + REVIEW_FORMAT_RULE : ""}
${pipelineStage ? "repairPreparation.ready=true时必要平台事实已完整内联，可直接核对；只有modelBudget.limit为数字的旧额度模式，最后一次请求才仅用于正式提交；task_rejections模式允许继续读取，正式退回单独计数。" : ""}
已确认需求、用户选择、原验证阶段和全部验收义务不能缩水。历史评语和拒稿均可有误，须用当前原文核对，不能当作新需求或通过证据。需求操作清单为空不等于禁止必要专属代码。平台可用、环境准备、业务实现及实际验收分别判断，不伪造测量或通过。
${pipelineStage === "integration" ? INTEGRATION_ACCEPTANCE_RULE : "正式重查可修正技术验收与证据分工；完整保留已确认业务范围、边界、结果、验证义务及明确选择，重新程序检查和独立评审，不以纠错缩水。"}
${brief ? DEPENDENCY_RULE : CAPABILITY_VERIFICATION_RULE}
适配器只证明自己的范围：action真实执行生成动作，冻结模拟回执不证明真实宿主；page-resources仅适用于实际托管页面，在隔离Node执行资源与共享纯逻辑检查，不证明浏览器DOM、布局或视觉；host-business真实重跑冻结业务用例。host-browser 由激活宿主自动执行，不填写为候选 adapterId。对无法证明的跨范围承诺明确拆分并保留全部义务。
${role === "reviewer" ? "逐项核对所有验收及priorFindings，不照抄旧结论。reviewParts是状态与本批编号，完整已保存分项可按需读取；续轮只提交新增或修正行。恢复稿按materialFiles或contextIndex读取；不得把被拒内容当作接受结果。引用提交materialFiles中的file/path位置；验收规则路径在reviewEvidenceIndex.adapterRules，来源manifest只说明冻结存储，未内联原文需先读取。关闭历史问题须逐条提供当前相关候选依据。" : "正式需求编号使用requirements中的id；证据编号从evidenceCatalog选择，具体论据须读取原文。能力与容量存疑时按具体路径读取runtimeCapabilities或验收指南，不能凭记忆猜测。"}`;
}
