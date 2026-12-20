import type { UnknownRecord } from "./json.mjs";
export interface GroupMember { id: string; name?: string | undefined; revision: number; capabilityVersion?: string | undefined }
export interface GroupCapability { id: string; scope: string; availability: string; reason?: string | undefined; requiresNetwork?: boolean | undefined }
export interface MemberCard { id: string; name: string; ready: boolean; revision?: number | null | undefined; capabilityVersion?: string | undefined; task?: string | undefined; description?: string | undefined; capabilities?: GroupCapability[] | undefined }
export interface GroupSender { type: string; id: string; name?: string | undefined }
export interface GroupMention { memberId: string; start: number; end: number; text: string }
export interface ReplyRequest { recipientId: string; kind: string }
export interface ReplyAudience { mode: string; memberIds: string[] }
export type GroupFormat = "independent" | "discussion" | "summary";
export interface GroupRoute { mode: string; format?: GroupFormat | undefined; exclusive?: boolean | undefined; memberIds?: string[] | undefined; question?: string | undefined }
export interface GroupRouting extends GroupRoute { memberIds: string[]; sourceMessageId: string; planSourceMessageId?: string | undefined; generation: number }
export interface ReplySubmission { reply: string; replyStatus: string; replyRecipientId?: string | undefined; replyRequest?: ReplyRequest | undefined }
export type ReviewDecision = "approve" | "revise";
export interface Contribution extends Pick<WorkRequest, "inputs" | "expectedOutput" | "acceptance"> {
  afterMemberIds?: string[] | undefined; reviewOfMemberId?: string | undefined; requiresArtifact?: boolean | undefined;
}
export interface GroupIntent extends Contribution { participate: boolean; contribution: string; willingToIntegrate: boolean; integratorId: string | null; interaction?: string | undefined; reply?: string | undefined; replyStatus?: string | undefined; replyRecipientId?: string | undefined; replyRequest?: ReplyRequest | undefined; replyAudience?: ReplyAudience | undefined }
export interface StoredIntent extends GroupIntent { agentId: string; round: number; failed?: boolean | undefined; replyMessageId?: string | undefined }
export interface GroupMessage { purpose?: "notice" | "coordinate"; targetChildId?: string; attachmentIds?: string[] | undefined; id: string; sender: GroupSender; content: string; taskId: string | null; recipientId: string | null; replyTo: string | null; status: string; createdAt: string; seq: number; visibility?: string | undefined; kind?: string | undefined; mentionIds?: string[] | undefined; mentions?: GroupMention[] | undefined; replyRequest?: ReplyRequest | undefined; replyRequestStatus?: string | undefined; replyAudience?: ReplyAudience | undefined; replyRouting?: GroupRouting | undefined }
export interface GroupEvent extends UnknownRecord { type: string; groupId: string; seq: number; createdAt: string; taskId?: string | null | undefined; agentId?: string | null | undefined; phase?: string | undefined; status?: string | undefined; messageId?: string | undefined; childId?: string | null | undefined }
export interface GroupJob { inputVersion?: string; id: string; agentId: string; childId: string | null; kind: string; messageId: string | null; status: string; createdAt: string; routeResolved?: boolean | undefined; intentChecked?: boolean | undefined; replyMessageId?: string | undefined }
export interface WorkRequest { capabilityId?: string | undefined; capabilityVersion?: string | undefined; inputs?: string | undefined; expectedOutput?: string | undefined; acceptance?: string | undefined }
export interface GroupChild extends WorkRequest {
  requiresArtifact?: boolean | undefined; reviewOf?: string | undefined; reviewDecision?: ReviewDecision | undefined;
  updateMessageIds?: string[]; proposalKey?: string;
  reviewFeedback?: string | undefined; supersededArtifactIds?: string[] | undefined;
  id: string; title: string; description: string; assigneeId: string | null; required: boolean; dependsOn: string[]; pendingQuestions: string[]; status: string; result: string; reason?: string | undefined; artifactIds: string[]; createdAt: string; updatedAt: string; requesterId?: string | undefined }
export interface GroupQuestion { id: string; askerId: string; recipientId: string; childId: string | null; parentQuestionId: string | null; status: string; result?: string | undefined; reason?: string | undefined; answerId?: string | undefined }
export interface RelayRequest extends ReplyRequest { id: string; sourceMessageId: string; requesterId: string; chainId: string; depth: number; visitedIds: string[]; status: string; result?: string | undefined; reason?: string | undefined; replyMessageId?: string | undefined; reservedTurns?: number | undefined }
export interface CompletionState { phase?: string | undefined; status: string; reason?: string | undefined }
export interface ReplyRelay { sourceMessageId: string | undefined; generation: number; status: string; requests: RelayRequest[]; completion: CompletionState; needsInput: string[]; failures: string[]; limited?: boolean | undefined }
export interface GroupTask extends CompletionState { handoffVersion?: 1; requiresArtifact?: boolean | undefined; toolReceipts?: { id: string; hash: string; result: unknown }[] | undefined; id: string; conversationId?: string | undefined; groupId?: string | undefined; goal: string; ownerId?: string | null | undefined; participants: GroupMember[]; requestedRecipientId: string | null; requestedRecipientIds?: string[] | undefined; attachmentIds?: string[] | undefined; children: GroupChild[]; jobs: GroupJob[]; intents?: StoredIntent[] | undefined; requests: { id: string; messageId?: string | undefined; resolvedBy?: string | undefined; agentId: string; capability: string; reason: string; status: string; createdAt: string }[]; negotiationRound?: number | undefined; turnsUsed?: number | undefined; generation: number; result: string; createdAt: string; updatedAt: string; taskAllowNetwork?: boolean | undefined; questions?: GroupQuestion[] | undefined; artifactIds?: string[] | undefined; replyRelay?: ReplyRelay | undefined; replyRelayHistory?: ReplyRelay[] | undefined; replyAudience?: ReplyAudience | undefined; replyRouting?: GroupRouting | undefined; continuationState?: CompletionState | undefined; integrationSignature?: string | null | undefined }
export type GroupBudget = 64000 | 128000 | 256000 | 512000 | "model";
export type GroupPolicy = "auto" | "extract" | "select" | "legacy";
export type GroupContextMode = "compact" | "locked" | "restored" | "default";
export interface GroupContextRef { id: string; version: string; mode: GroupContextMode }
export interface GroupContextEdit {
  id: string; agentId: string; taskId: string; createdAt: string; refs: GroupContextRef[];
}
export interface GroupReadRange {
  id: string; version: string; start: number; end: number; truncated: boolean; warningCount: number;
}
export interface GroupQuoteChoice { id: string; version: string; keep?: number[] }
export interface GroupCall {
  id: string; sessionId: string; taskId: string; agentId: string; generation: number; phase: string; createdAt: string;
  purpose: "agent" | "compaction"; retry: number; status: "reserved" | "completed" | "failed" | "cancelled" | "denied" | "unknown";
  window: number; target: number; input: number; output: number; fixed: number; estimated: number; before: number;
  level: number; omitted: number; images: number; reads: number; elapsedMs?: number;
  coverage?: GroupReadRange[]; quote?: GroupQuoteChoice;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}
export interface GroupContextData { schemaVersion: 1; edits: GroupContextEdit[]; calls: GroupCall[] }
export interface GroupContextItem {
  id: string; version: string; phase: string; kind: string; name: string; createdAt: string; seq?: number;
  mode: GroupContextMode; protected?: string; temporary?: boolean; estimated: number; reduced: number; preview: string;
}
export interface GroupContextView {
  taskId: string; agentId: string; target: GroupBudget; policy: GroupPolicy; revision: string;
  items: GroupContextItem[]; calls: GroupCall[]; undo?: string; directory: string;
  materials: { id: string; name: string; version: string }[];
}
export interface GroupContextPreview {
  confirmation: string; count: number; savings: number; skipped: string[]; samples: string[]; temporary: number;
}
export interface Group { contextBudget?: GroupBudget; contextPolicy?: GroupPolicy; id: string; name: string; purpose: string; memberIds: string[]; archived: boolean; materialIds: string[]; version: number; createdAt: string; updatedAt: string; lastSequence: number; activeTaskId: string | null; creationId: string; creationHash: string }
export interface GroupVerification { verifiedReferences: number; uncheckedReferences: string[]; timing?: { seconds: number; characters: number } | undefined }
export interface GroupArtifact { childId?: string; verification?: GroupVerification | undefined; id: string; name: string | undefined; path: string; agentId: string; taskId: string | null; content: string; hash: string; size: number; createdAt: string }
export interface GroupMutationResult extends UnknownRecord { taskId?: string | undefined; messageId?: string | undefined; attachment?: { id: string } | undefined }
export interface GroupDecision { id: string; sourceMessageId: string; text: string; confirmedAt: string; expiresAt?: string | undefined }
export interface GroupRecord { schemaVersion: 1; context?: GroupContextData; decisions?: GroupDecision[] | undefined; group: Group; tasks: GroupTask[]; messages: GroupMessage[]; events: GroupEvent[]; artifacts: GroupArtifact[]; mutations: { id: string; hash: string; result: GroupMutationResult }[]; deletedConversations?: { id: string; taskIds: string[]; deletedAt: string }[] | undefined }
export interface TurnSubmission { affectedChildIds?: string[]; status: string; result: string; reason: string; artifactIds: string[]; resolvedRequestIds?: string[] | undefined; reviewDecision?: ReviewDecision | undefined; replyRecipientId?: string | undefined; replyRequest?: ReplyRequest | undefined }
export interface CollaborationLimits { concurrentMembers: number; negotiationRounds: number; executionTurns: number; turnLimit: number; publicReplyDepth: number; publicReplyCount: number; publicReplyTurns: number; recordBytes: number }
