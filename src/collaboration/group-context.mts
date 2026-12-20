import type { GroupRecord, GroupDecision, GroupChild, MemberCard, StoredIntent, GroupMessage } from "../contracts/collaboration.mjs";
import { activeDecisions } from "./group-decisions.mjs";
import { InputError } from "../requirements/core.mjs";
import { createContextReadTool } from "../development/development-context.mjs";

export interface TurnContext extends Record<string, unknown> {
  materialExcerpts?: import("./group-sources.mjs").MaterialExcerpt[] | undefined;
  handoff?: { from: string[]; files: { id: string; childId?: string | undefined; name?: string | undefined; hash: string }[];
    updateMessageIds: string[]; answerIds: string[] };
  child?: GroupChild | null | undefined; members?: MemberCard[] | undefined; tasks?: GroupChild[] | undefined;
  previousIntents?: StoredIntent[] | undefined; recentMessages?: GroupMessage[] | undefined;
  triggeringMessage?: GroupMessage | null | undefined;
  confirmedDecisions?: GroupDecision[] | undefined;
  sharedMaterials?: { id: string; name: string; kind: string; status: string; selectedForTask?: boolean }[] | undefined;
}

const excerpt = (value: unknown, length: number) => typeof value === "string" && value.length > length ? value.slice(0, length) + "…[已截断]" : value;
export const contextTool = (payload: TurnContext, latest: () => Promise<GroupRecord>, batchLimit?: () => number) => ({ ...createContextReadTool(async () => {
    const currentRecord = await latest();
    if (!payload.confirmedDecisions?.length) return payload;
    // A paged read can lose a revoked entry but cannot gain a new decision in the middle of a turn.
    const active = activeDecisions(currentRecord);
    const confirmedDecisions = payload.confirmedDecisions.filter((entry) => active.some((current) => current.id === entry.id
      && current.confirmedAt === entry.confirmedAt && current.text === entry.text && current.expiresAt === entry.expiresAt));
    return { ...payload, confirmedDecisions };
  }, batchLimit), name: "read_group_turn_context", label: "分页读取本轮完整协作资料",
  description: "按 contextSections 的 section 分页读取本轮完整字段，不访问其他群、文件或原型属性。" });

export function boundedContext(payload: TurnContext, maxChars = 14_000) {
  if (JSON.stringify(payload).length <= maxChars) return payload;
  const contextSections = Object.keys(payload).map((section) => ({ section, totalChars: JSON.stringify(payload[section])?.length ?? 0 }));
  const base = { contextTruncated: true, contextSections,
    contextNotice: "这里只提供不完整摘要。成员索引始终保留全员完整 ID 和就绪状态，名称可能带截断标记，并省略职责、输入输出、能力和边界；有 read_group_member_capabilities 时选择协助对象前需完整读卡，否则通过 read_group_turn_context 读取本轮成员摘要。子任务交接若有截断，须调用 read_group_turn_context(section:'child') 读取完整输入、输出和完成条件。群决定如未展示可按 confirmedDecisions 读取。其余完整目标、问题、成员、分工或消息按 section 分页读取；摘要不能代替完整输入。" };
  for (const length of [1200, 600, 300, 120, 40, 0]) {
    const result = { ...base, kind: payload.kind, conversationId: payload.conversationId, memberId: payload.memberId, integratorId: payload.integratorId, workDirectory: payload.workDirectory, selectedMaterialIds: payload.selectedMaterialIds,
      requestedRecipientIds: payload.requestedRecipientIds, previousSpeakerId: payload.previousSpeakerId, groupPurpose: excerpt(payload.groupPurpose, length),
      confirmedDecisions: length >= 600 ? payload.confirmedDecisions : undefined,
      replyRouting: payload.replyRouting, discussionFocus: payload.discussionFocus,
      materialExcerpts: length >= 600 ? payload.materialExcerpts : undefined,
      replyRequest: payload.replyRequest, handoff: length >= 120 ? payload.handoff : undefined,
      goal: excerpt(payload.goal, length * 2), instruction: payload.instruction,
      requiresArtifact: payload.requiresArtifact, reviewRequired: payload.reviewRequired, coordinationIssue: payload.coordinationIssue,
      child: payload.child ? { id: payload.child.id, title: excerpt(payload.child.title, length), description: excerpt(payload.child.description, length),
        status: payload.child.status, assigneeId: payload.child.assigneeId, dependsOn: payload.child.dependsOn, pendingQuestions: payload.child.pendingQuestions,
        capabilityId: payload.child.capabilityId, capabilityVersion: payload.child.capabilityVersion, inputs: excerpt(payload.child.inputs, length),
        reviewOf: payload.child.reviewOf, reviewFeedback: excerpt(payload.child.reviewFeedback, length), requiresArtifact: payload.child.requiresArtifact,
        expectedOutput: excerpt(payload.child.expectedOutput, length), acceptance: excerpt(payload.child.acceptance, length) } : null,
      members: (payload.members ?? []).map(({ id, name, ready, description, task }) => ({ id, name: length < 120 ? excerpt(name, length) : name, ready,
        ...(length >= 40 ? { description: excerpt(description, length), task: excerpt(task, length) } : {}) })),
      tasks: (payload.tasks ?? []).slice(-15).map(({ id, title, assigneeId, status, reviewOf, reviewDecision }) => ({ id, title: excerpt(title, length), assigneeId, status, reviewOf, reviewDecision })),
      previousIntents: (payload.previousIntents ?? []).slice(-15).map(({ agentId, participate, integratorId, contribution, interaction, replyStatus, replyAudience }) => ({ agentId, participate, integratorId, contribution: excerpt(contribution, length), interaction, replyStatus, replyAudience })),
      recentMessages: (payload.recentMessages ?? []).slice(-6).map(({ id, sender, content, taskId, recipientId, mentionIds, replyAudience }) => ({ id, sender, content: excerpt(content, length), taskId, recipientId, mentionIds, replyAudience })),
      triggeringMessage: payload.triggeringMessage ? { ...payload.triggeringMessage, content: excerpt(payload.triggeringMessage.content, length * 2) } : null,
      sharedMaterials: (payload.sharedMaterials ?? []).slice(0, 10).map(({ id, name, kind, status, selectedForTask }) => ({ id, name, kind, status, selectedForTask })),
    };
    if (JSON.stringify(result).length <= maxChars) return result;
  }
  throw new InputError("本轮协作资料过多，无法保留安全索引，请减少成员或拆分任务");
}
