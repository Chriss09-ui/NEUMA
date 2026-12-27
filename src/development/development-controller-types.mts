import type { SessionMessage } from "../runtime/execution-port.mjs";
import type { ArchitectureRecord, ArchitectureReview } from "../contracts/architecture.mjs";
import type { DevelopmentArchitecture, DevelopmentPlan, DevelopmentTask, DevelopmentWork, DevelopmentReview, SavedDevelopmentReview } from "../contracts/development.mjs";
import type { AcceptanceLedger } from "../contracts/verification.mjs";
import type { UnknownRecord } from "../contracts/json.mjs";
import type { IdleTimeoutDiagnostic } from "../contracts/model.mjs";
import type { DevelopmentSnapshot } from "./development-workspace.mjs";
import type { PlanningSnapshot, PlanningDraftSnapshot } from "./development-artifacts.mjs";
import type { SubmissionRecord, SubmissionIssue } from "./development-diagnostics.mjs";
import type { DevelopmentSessionReference } from "./development-sessions.mjs";
import type { PlanningBlockerReport } from "./development-planning-blocker.mjs";
import type { DevelopmentContextPayload, PreparedDevelopmentContext } from "./development-context.mjs";
import type { ExecutionSession, NeumaTool } from "../runtime/execution-port.mjs";
import type { ContextEvent } from "../runtime/execution-port.mjs";
import type { ApplicationManifest } from "../contracts/application.mjs";

export interface DevelopmentRevision extends UnknownRecord { schemaVersion?: number; trust?: string; status?: string; source?: { agentId: string }; plan?: DevelopmentPlan; planHash?: string; caseFacts?: { planHash: string }; caseFactsReference?: unknown }
/** Persisted candidates may predate fields added to their recorded schema version. Full contract validation runs on use. */
export type DevelopmentCandidateDesign = import("../contracts/architecture.mjs").ArchitectureBase & {
  schemaVersion?: number; interaction?: import("../contracts/architecture.mjs").ArchitectureInteraction;
  connections?: NonNullable<ArchitectureRecord["design"]["connections"]>; execution?: NonNullable<ArchitectureRecord["design"]["execution"]>;
  selectionBasis?: NonNullable<ArchitectureRecord["design"]["selectionBasis"]>; platformClaims?: NonNullable<ArchitectureRecord["design"]["platformClaims"]>;
};
export interface PassedDevelopmentArchitecture extends DevelopmentArchitecture {
  agentId: string; name: string; version: number; contractVersion: number; status: string; candidateHash: string;
  requirements: import("../contracts/architecture.mjs").RequirementItem[]; draft?: import("../contracts/requirements.mjs").RequirementDraft; design: DevelopmentCandidateDesign;
  review?: Pick<ArchitectureReview, "candidateHash" | "verdict">; issues?: { blocking: boolean }[]; sourceFingerprint?: string; platformHash?: string; evidence?: unknown[];
  developmentRevision?: unknown; platformSnapshot?: unknown; platformContractVersion?: number;
}
export interface DevelopmentEvidence { browserVerified?: boolean; evidenceMode?: string; id: string; status: string; codeHash: string | null; summary?: string | undefined;
  pageTrials?: ReturnType<typeof import("./page-probe.mjs").probeProgress>;
  pageFindings?: import("./page-exploration.mjs").PageFinding[];
  planHash?: string | null; mode?: string; taskId?: string | null; results: { caseId: string; status: string; [key: string]: unknown }[]; architectureRef?: ArchitectureReference }
export interface ArchitectureReference { version: number; candidateHash: string }
export interface PageProposal {
  digest:string; name:string; version:string; purpose:string; bytes:number;
  packages:{name:string;version:string;license:string;source:string}[];
}
export interface EnvironmentSummary {
  sourceHash:string; compiler?:string; runtime?:string; bytes:number; assets:number;
  packages:{name:string;version:string;purpose:string;source:string;target:"browser"|"service";license?:string;bytes?:number;cached?:boolean}[];
}
export interface DevelopmentFeedback { passed?: boolean; report?: DevelopmentEvidence | PlanningBlockerReport; review?: DevelopmentReview; rejectedPlan?: DevelopmentPlan; reason?: string; codeHash?: string }
export interface VerificationFeedback { passed?: boolean; report: DevelopmentEvidence; review: DevelopmentReview }
export interface TaskProgress extends DevelopmentTask { status: string; attempts: number; repairs: number; turns: number; integration?: boolean; taskHash?: string;
  feedback?: VerificationFeedback; nextAction: string; summary?: string; verifiedCodeHash?: string }
export interface ReleaseIdentity { version: 1; sourceHash: string }
export interface DevelopmentPackage { id: string; buildId: string; architectureRef: ArchitectureReference; codeHash: string; planHash: string; entrypoint: string; release?:ReleaseIdentity;
  pageRegressionHash?: string;
  runtime: string; snapshot: DevelopmentSnapshot; pageAcceptanceVersion?: 1 | 2; protocolVersion?: number; application?: ApplicationManifest; verificationId: string; acceptanceLedger?: AcceptanceLedger }
export interface DevelopmentDiagnostic extends UnknownRecord { stage: string; phase: string; reason: unknown; role?: string; modelTransport?: Partial<IdleTimeoutDiagnostic> }
export interface HistoricalReview { sourceRunId: string; reviewedPlanHash: string; review: DevelopmentReview & { subjectVersion?: number }; instruction: string }
export interface PlanningDraft { bindingHash: string; snapshot: PlanningDraftSnapshot; historicalReview?: HistoricalReview }
export interface DevelopmentRunRecord extends SubmissionRecord {
  pageProbes?: import("./page-probe-record.mjs").PageProbeLog;
  caseArbitrations?: import("./development-self-test.mjs").CaseArbitration[];
  assistantCheckRevisions?: import("./development-assistant-check-revision.mjs").AssistantCheckRevision[];
  retryPolicy?: import("./development-policy.mjs").DevelopmentRetryPolicy;
  reviewProbes?: Record<string, import("./development-review-probe.mjs").ReviewProbeCheckpoint>;
  reviewJudgments?: Record<string, import("./development-review-judgment.mjs").DevelopmentJudgmentCheckpoint>;
  workloadPolicyVersion?: 1;
  dispatchedWork?: string[];
  workDispatches?: Record<string, import("./development-dispatch.mjs").DevelopmentWorkCheckpoint>;
  repairDispatchVersion?: 1 | 2; dispatchedRepairs?: string[]; repairBatches?: Record<string, import("./development-repair.mjs").DevelopmentRepairBatch>; pendingPlanRepair?: boolean;
  id: string; agentId: string; name: string; version: number; revision: number; createdAt: string; updatedAt: string;
  architectureRef: ArchitectureReference; architecture: PassedDevelopmentArchitecture; status: string; phase: string; delivery: string; summary: string;
  budgets: { corrections: number; planRevisions: number; integrationRepairs: number }; planning: { turns: number }; tasks: TaskProgress[];
  pageProposal?:PageProposal;
  libraryDecisions?:{digest:string;name:string;version:string;approved:boolean}[];
  environment?:EnvironmentSummary;
  artifactStats?:Record<string,{cached:boolean;bytes:number}>;
  plan: DevelopmentPlan | null; planHash: string | null; planAttempts: { plan: DevelopmentPlan; planHash: string; review: DevelopmentReview & { subjectVersion?: number } }[];
  reviews: SavedDevelopmentReview[]; reports: DevelopmentEvidence[];
  handoffs: (DevelopmentWork & { dependencyPlanHash?:string; selfTestReportId?: string; recheckAfterReportId?: string; taskId: string; codeHash: string; files: DevelopmentSnapshot["files"] })[];
  currentTaskId: string | null; snapshot?: DevelopmentSnapshot | null; verifiedSnapshot?: DevelopmentSnapshot | null; package: DevelopmentPackage | null;
  deliveries: { package: DevelopmentPackage; status: string; failureReportId?: string; runtimeCheck?: unknown }[]; feedback: DevelopmentFeedback | null;
  diagnostic?: DevelopmentDiagnostic | null; acceptanceLedger?: AcceptanceLedger; sessions?: Record<string, DevelopmentSessionReference>;
  needsReplan?: boolean; pendingPlan?: { plan: DevelopmentPlan; planHash: string } | null;
  pendingReview?: { mode: string; subjectHash: string; planHash: string | null; codeHash: string | null; reportId: string | null;
    probeHashes?: Record<string, string> } | null;
  planningArtifact?: PlanningSnapshot; planningDraft?: PlanningDraft; planningDraftSource?: PlanningDraft; planningIndexPath?: string;
  planningDraftRecovery?: unknown; planningDraftCapture?: unknown; argumentDiagnostics?: UnknownRecord[];
  planDraftChecks?: ({ turn?: number; status?: string; hash: string | null } & UnknownRecord)[]; execution?: unknown; runtimeCheck?: unknown;
}
export type DevelopmentRole = "planner" | "developer" | "reviewer";
export interface DevelopmentSession extends ExecutionSession { sessionFile?: string | undefined; modelCallAccounting?: boolean; model?: { contextWindow?: number } | undefined }
export interface DevelopmentHandle<Result = unknown> {
  compactionAllowed?: boolean;
  hostedPage: boolean;
  nodeGuide: string;
  roleAccess: { projectNetwork: boolean; publicWeb: boolean; resolveDependencies: boolean; resolveImage: boolean };
  platformGuide: string;
  kind: DevelopmentRole; submitName: string; accepting: boolean; submitted: boolean; result: Result | undefined; counter: { turns: number }; limit: number | null; failed: boolean;
  turnsInPrompt: number; disposed: boolean; submissionCalls: Map<string, { value: unknown; recorded: boolean }>; planningBlocker?: unknown;
  checkToolInputs?: () => void; charge: (options?: { purpose?: string; retryAttempt?: number }) => Promise<void>;
  noteFormatFailure?: (id: string, reason: string) => Promise<void>;
  formatFeedback?: () => ReturnType<typeof import("../runtime/format-recovery.mjs").formatCorrectionFeedback>;
  reference: DevelopmentSessionReference; validate: (value: unknown) => Result | Promise<Result>; session: DevelopmentSession; unsubscribe?: () => void;
  payload: DevelopmentContextPayload; contextMessage?: PreparedDevelopmentContext; contextMaxChars: number; structuredSubmissionTools: NeumaTool[];
  historyProjection?: ReturnType<typeof import("../runtime/work-round-context.mjs").createWorkRoundProjection>;
  lastAssistant?: SessionMessage | undefined; retries?: number; failure?: { message: string; reason: string };
}
export interface DevelopmentContext { controller: AbortController; signal: AbortSignal; onProgress: (value: UnknownRecord) => void; handles: Set<DevelopmentHandle>;
  writes: Promise<void>; record: DevelopmentRunRecord; done: Promise<void>; finish(): void; planningWorkspace?: { empty: boolean; codeHash: string }; lastRole?: string }

/** Active delivery views do not require development-stage budgets or checkpoints. */
export interface DevelopmentDeliveryRecord extends Partial<Omit<DevelopmentRunRecord, "package" | "architecture">> {
  id: string; agentId: string; status: string; delivery: string; planHash: string | null; architectureRef: ArchitectureReference;
  architecture?: unknown;
  package: { codeHash: string; planHash: string; entrypoint?: string; application: unknown; snapshot: unknown; release?:ReleaseIdentity; acceptanceLedger?: AcceptanceLedger };
}
export type DevelopmentSummaryRecord = Omit<DevelopmentDeliveryRecord, "package"> & {
  package?: Pick<DevelopmentDeliveryRecord["package"], "codeHash" | "planHash" | "entrypoint"> | null;
};
