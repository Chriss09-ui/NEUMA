import { checkedConsultation } from "../requirements/consultation-storage.mjs";
import { dialogueReply, displayFields, rememberDialogue } from "../requirements/dialogue.mjs";
import type { MainRequirement, MainRecord, MainSavedRequirement } from "../contracts/main.mjs";
import type { Providers } from "../requirements/requirement-provider-port.mjs";
import type { Consultation, RequirementHandoff } from "../contracts/requirements.mjs";
export interface MainRequirementAgents {
  getRequirements?(): Promise<{ requirements: MainSavedRequirement[] }>;
  get?(agentId: string): Promise<{ name: string; draft?: unknown } | null>;
  getRequirementConsultation?(agentId: string): Promise<Consultation | null>;
  getRequirementHandoff?(agentId: string): Promise<RequirementHandoff | null>;
  saveRequirements?(agentId: string, input: unknown, options?: { confirmation?: unknown; requestId?: unknown; consultation?: unknown; expectedDraft?: unknown; expectedRequirementHash?: string | null }): Promise<{ requirement?: MainSavedRequirement | null; [key: string]: unknown }>;
}
type TurnOptions = NonNullable<Parameters<typeof processTurn>[2]>;
type AdvanceOptions = Pick<TurnOptions, "signal" | "onProgress" | "requestId" | "platform" | "research"> & { agents?: MainRequirementAgents; replyId?: string | undefined; evidenceMessages?: Parameters<typeof processTurn>[0]["evidenceMessages"] };
import { createHash } from "node:crypto";
import { CHANGE_CONFIRMATION_QUESTION, CONFIRMATION_QUESTION, InputError, ProviderError, decideNext, emptyDraft, isRequirementApproval, isRequirementConfirmationReply, normalizeDraft, processTurn, systemReviewPending } from "../requirements/core.mjs";
import { requirementChanges, requirementReview, requirementReviewHash } from "./main-requirement-changes.mjs";
import { claimRequirementHandoff, consultationGate, newConsultation } from "../requirements/consultation.mjs";
import { savedRequirementHash, substantiveRequirementHash } from "../requirements/task-spec.mjs";
import { textLength } from "../runtime/text-length.mjs";
import { errorField } from "../runtime/type-boundary.mjs";
import { REQUIREMENT_HISTORY_MAX_MESSAGES, REQUIREMENT_HISTORY_MAX_CHARACTERS } from "../requirements/requirement-limits.mjs";

const stableId = (conversationId: string, mutationId: string) => `agent_${createHash("sha256").update(`${conversationId}:${mutationId}`).digest("hex").slice(0, 32)}`;
export const isMainConfirmation = (message: unknown) => typeof message === "string" && (isRequirementApproval(message) || isRequirementApproval(message, true));
const recentMessages = (messages: string[]) => {
  const selected = []; let size = 0;
  for (const message of [...messages].reverse()) {
    const characters = textLength(message);
    if (selected.length === REQUIREMENT_HISTORY_MAX_MESSAGES || size + characters > REQUIREMENT_HISTORY_MAX_CHARACTERS) break;
    selected.unshift(message); size += characters;
  }
  return selected;
};

export function requirementContext(requirement: MainRequirement | null | undefined) {
  if (!requirement) return null;
  const { agentId, mode, draft, status, confirmed, lastQuestion, summary, question, confirmationQuestion, savedRequirement, version } = requirement;
  const changes = !confirmed && savedRequirement?.id === agentId
    ? requirementChanges(savedRequirement.draft, draft, status === "ready" ? requirement : undefined) : undefined;
  const confirmChange = changes && status === "ready" ? (changes.length ? CHANGE_CONFIRMATION_QUESTION : null) : undefined;
  const changeSummary = changes?.length ? ["本次修改", ...changes.map(line => `• ${line}`)].join("\n") : "当前没有正式需求变更。";
  const gate = status === "needs_input" && question && decideNext(draft).status === "ready"
    ? consultationGate(draft, requirement.consultation) : undefined;
  const handoff = requirement.consultation?.handoff;
  const pending = gate && !gate.allowed && gate.message === question && systemReviewPending(gate)
    || handoff && !handoff.resolved && !requirement.consultation?.assessments.length
      && !handoff.issues.some(issue => issue.owner === "user" && issue.blocking);
  const fields = displayFields(draft);
  return { type: "requirements", agentId, mode, draft: structuredClone(draft), name: savedRequirement?.name ?? draft.name?.value ?? "",
    ...(Object.keys(fields).length ? { displayFields: fields } : {}),
    ...(requirement.dialogue?.discussing && status === "needs_input" && !pending ? { discussing: true } : {}),
    status, confirmed, summary: changes ? changeSummary : summary, question, version, needsBuild: status === "needs_build",
    ...(pending ? { systemReviewPending: true } : {}),
    lastQuestion: confirmChange === undefined ? lastQuestion : confirmChange,
    confirmationQuestion: confirmChange === undefined ? confirmationQuestion : confirmChange, ...(changes ? { changes } : {}),
    ...(requirement.consultation ? { consultation: { revision: requirement.consultation.revision,
      issues: structuredClone(requirement.consultation.issues),
      lastAssessment: structuredClone(requirement.consultation.assessments.at(-1) ?? null) } } : {}),
    ...(savedRequirement ? { savedRequirement: structuredClone(savedRequirement), requirement: structuredClone(savedRequirement) } : {}) };
}

export function rememberRequirement(record: Pick<MainRecord, "requirement" | "requirements" | "context">, requirement: MainRequirement) {
  record.requirements ??= [];
  const index = record.requirements.findIndex((value) => value.agentId === requirement.agentId);
  if (index < 0) record.requirements.push(structuredClone(requirement));
  else record.requirements[index] = structuredClone(requirement);
  record.requirement = structuredClone(requirement);
  record.context = requirementContext(requirement);
}

export async function prepareRequirement({ record, conversationId, mutationId, agentId, mode = "continue" }: { record: Pick<MainRecord, "requirement" | "requirements">; conversationId: string; mutationId: string; agentId?: string | undefined; mode?: string }, agents: MainRequirementAgents): Promise<MainRequirement> {
  if (!["new", "continue", "edit"].includes(mode)) throw new InputError("请选择新建、继续或修改需求");
  if (mode === "new" && agentId) throw new InputError("新建需求不能覆盖已有 Agent");
  const existing = agentId ? (record.requirements ?? []).find((value) => value.agentId === agentId) : record.requirement;
  const refresh = mode !== "new" && existing?.confirmed && (mode === "edit" || existing.savedRequirement?.id === existing.agentId);
  if (mode !== "new" && existing && !refresh) {
    const restored = structuredClone(existing);
    if (mode === "edit" || restored.savedRequirement?.id === restored.agentId) restored.mode = "edit";
    restored.consultation ??= newConsultation();
    if (restored.savedRequirement && restored.baselineReviewHash === undefined) {
      const saved = await agents.getRequirementConsultation?.(restored.agentId);
      restored.baselineReviewHash = requirementReviewHash(normalizeDraft(restored.savedRequirement.draft), saved);
    }
    if (restored.status === "ready") {
      const decision = decideNext(restored.draft), gate = consultationGate(restored.draft, restored.consultation);
      if (decision.question || !gate.allowed) {
        delete restored.dialogue;
        restored.status = "needs_input"; restored.confirmationQuestion = null;
        restored.question = restored.lastQuestion = decision.question ?? gate.message!;
      }
    }
    const handoff = await agents.getRequirementHandoff?.(restored.agentId);
    if (!handoff || restored.consultation.handoff?.id === handoff.id) return restored;
    delete restored.dialogue;
    return claimRequirementHandoff(restored, handoff);
  }
  const targetId = agentId ?? (refresh ? existing.agentId : undefined);
  let draft = emptyDraft(), savedRequirement: MainSavedRequirement | undefined;
  if (targetId) {
    const result = await agents.getRequirements!();
    savedRequirement = result.requirements.find((value) => value.id === targetId);
    if (!savedRequirement) {
      const agent = await agents.get?.(targetId);
      if (!agent?.draft) throw new InputError("没有找到这个 Agent 的需求，请刷新后重试");
      savedRequirement = { id: targetId, name: agent.name, draft: agent.draft };
    }
    draft = normalizeDraft(savedRequirement.draft);
  }
  const savedConsultation = targetId ? await agents.getRequirementConsultation?.(targetId) : null;
  const samePriorDraft = existing && substantiveRequirementHash(existing.draft) === substantiveRequirementHash(draft);
  const consultation = structuredClone(checkedConsultation(savedConsultation ?? (samePriorDraft ? existing.consultation : null) ?? newConsultation()));
  const decision = decideNext(draft), gate = decision.status === "ready" ? consultationGate(draft, consultation) : null;
  const ready = gate?.allowed === true;
  const question = decision.question ?? (gate && !gate.allowed ? gate.message : null);
  const confirmationQuestion = ready && !targetId ? CONFIRMATION_QUESTION : null;
  const requirement: MainRequirement = { agentId: targetId ?? stableId(conversationId, mutationId), mode: targetId ? "edit" : "create", draft,
    status: ready ? "ready" : "needs_input", confirmed: false, lastQuestion: confirmationQuestion ?? question,
    question, confirmationQuestion, summary: "",
    userMessages: [], consultation,
    version: refresh ? existing.version + 1 : 1, createdAt: refresh ? existing.createdAt : new Date().toISOString(), updatedAt: new Date().toISOString(),
    ...(savedRequirement ? { savedRequirement: structuredClone(savedRequirement), baselineReviewHash: requirementReviewHash(draft, consultation) } : {}) };
  const handoff = targetId && await agents.getRequirementHandoff?.(targetId);
  return handoff ? claimRequirementHandoff(requirement, handoff) : requirement;
}

export async function advanceRequirement(requirement: MainRequirement, message: string, providers: Providers, { signal, onProgress, agents, requestId, replyId, evidenceMessages, platform, research }: AdvanceOptions = {}) {
  signal?.throwIfAborted();
  if (isMainConfirmation(message) && requirement.status !== "ready")
    throw Object.assign(new InputError("草稿已保存，仍有待澄清或核实的事项，本次确认未生效。"), { reason: "requirement_not_ready" });
  const change = requirement.mode === "edit";
  let { lastQuestion, consultation } = requirement;
  if (change && requirement.status === "ready" && isRequirementConfirmationReply(message) && !requirement.dialogue?.offer && !/[?？]/u.test(message)) {
    const context = requirementContext(requirement)!;
    if (context.changes?.length === 0) {
      platform ??= await providers.getPlatform?.({ draft: requirement.draft, message }) ?? {};
      signal?.throwIfAborted();
      if (consultationGate(requirement.draft, consultation, platform).allowed)
        return { requirement, context, action: undefined, source: undefined, reply: "这位助手的正式需求已经保存。你可以直接告诉我想改哪一项。" };
      // The previous approval covered a different platform. Verify the same draft and require a fresh preview.
      lastQuestion = CHANGE_CONFIRMATION_QUESTION;
      consultation = structuredClone(consultation ?? newConsultation());
      delete consultation.displayedReviewHash;
    }
  }
  const userMessages = recentMessages([...(requirement.userMessages ?? []), message]);
  const result = await processTurn({ message, change, draft: requirement.draft, lastQuestion, userMessages, dialogue: requirement.dialogue,
    consultation, evidenceMessages }, providers, { signal, onProgress, enforceConsultation: true,
    requestId: requestId ?? `req_${requirement.agentId}_${requirement.version}`, platform, research,
    verificationContext: { agentId: requirement.agentId } });
  signal?.throwIfAborted();
  const assistantId = replyId ?? `reply_${requirement.agentId}_${requirement.version}`;
  if (result.dialogue?.mode === "discuss") {
    const reply = dialogueReply(result.dialogue, result.status, "", null, []);
    const next = { ...requirement, version: requirement.version + 1, updatedAt: new Date().toISOString(),
      summary: !change && requirement.status === "needs_input" ? result.summary : requirement.summary,
      dialogue: rememberDialogue(requirement.dialogue, result.dialogue, message, reply, assistantId, false) };
    return { requirement: next, context: requirementContext(next)!, reply, dialogueMode: result.dialogue.mode,
      rejection: result.diagnostic.model.rejection, action: undefined, source: undefined };
  }
  const next: MainRequirement = { ...structuredClone(requirement), draft: result.draft, status: result.confirmed ? "needs_build" : result.status,
    confirmed: result.confirmed, lastQuestion: result.question ?? result.confirmationQuestion ?? "", question: result.question,
    confirmationQuestion: result.confirmationQuestion, summary: result.summary, userMessages, consultation: result.consultation, version: requirement.version + 1,
    updatedAt: new Date().toISOString() };
  let action, source, versionNotice;
  if (result.confirmed) {
    try {
      const baseline = requirement.savedRequirement;
      const saved = await agents!.saveRequirements!(next.agentId, { name: next.draft.name.value || "我的 Agent", draft: next.draft },
        { confirmation: result.confirmation, requestId: result.confirmation!.requestId, consultation: result.consultation, expectedDraft: baseline?.draft,
          ...(baseline?.updatedAt ? { expectedRequirementHash: savedRequirementHash(baseline) } : {}) });
      if (!saved?.requirement || saved.requirement.id !== next.agentId) throw new ProviderError("需求未能保存到对应 Agent，请重试。", { stage: "main", reason: "requirement_save_failed" });
      next.savedRequirement = structuredClone(saved.requirement);
    } catch (error) {
      if (errorField(error, "reason") !== "requirement_version_conflict") throw error;
      const latest = (await agents!.getRequirements!()).requirements.find(item => item.id === next.agentId);
      if (!latest) throw error;
      next.confirmed = false; next.status = "ready"; next.savedRequirement = latest; next.consultation = requirement.consultation;
      const review = requirementReview(normalizeDraft(latest.draft), await agents!.getRequirementConsultation?.(next.agentId));
      next.baselineReviewHash = review?.hash ?? null;
      versionNotice = ["其他对话已更新这位助手的需求。请核对最新版本和本次修改。",
        ...(review?.choices ?? []).map(choice => `• ${choice.question} 已保存的选择为“${choice.quotes.join("、")}”。`)].join("\n");
    }
  }
  if (next.confirmed) {
    action = { type: "build_agent", agentId: next.agentId, label: "开始制作智能体", requirement: next.savedRequirement! };
    source = { type: requirement.savedRequirement ? "agent_updated" : "agent_created", agentId: next.agentId,
      name: next.savedRequirement!.name, sourceLink: `#agent/${encodeURIComponent(next.agentId)}`, status: "needs_build" };
    try { signal?.throwIfAborted(); }
    catch (error) { if (error && typeof error === "object") Object.assign(error, { mainRequirementSource: source }); throw error; }
  }
  delete next.dialogue;
  const context = requirementContext(next)!;
  next.summary = context.summary; next.lastQuestion = context.lastQuestion; next.confirmationQuestion = context.confirmationQuestion;
  const reply = next.confirmed
    ? "需求已确认并保存。请在智能体工作区核对制作进度。"
    : result.dialogue ? dialogueReply(result.dialogue, next.status, next.summary, next.question ?? next.confirmationQuestion,
      requirementChanges(requirement.draft, next.draft), versionNotice)
    : ["system_retry", "assessment_status"].includes(result.diagnostic.decision.selectedBy) && next.question ? next.question
    : [versionNotice, next.summary, next.question ?? next.confirmationQuestion].filter(Boolean).join("\n\n");
  const dialogue = rememberDialogue(requirement.dialogue, result.dialogue, message, reply, assistantId,
    Boolean(next.question || next.confirmationQuestion));
  if (dialogue) next.dialogue = dialogue;
  return { requirement: next, context: next.dialogue ? requirementContext(next)! : context, reply, action, source, dialogueMode: result.dialogue?.mode };
}
