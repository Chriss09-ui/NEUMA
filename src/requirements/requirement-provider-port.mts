import type { RequirementDraft, RequirementDialogue, Consultation, EvidenceMessage, ProviderDiagnostic, PreflightResponse, RequirementIssue, RequirementHandoff, RequirementNote } from "../contracts/requirements.mjs";
import type { TransportModelConfig } from "../runtime/model-idle-timeout.mjs";
import type { UnknownRecord } from "../contracts/json.mjs";
export interface ProviderConfig extends TransportModelConfig { chatUrl: string; model: string; apiKey: string; jevApiKey: string; jevModel: string; llmTimeoutMs: number; llmConfigured: boolean; jevConfigured: boolean }
export interface TurnInput { message: string; previousDraft: RequirementDraft; lastQuestion?: string | undefined; userMessages?: string[] | undefined; signal?: AbortSignal | undefined; evidenceMessages?: EvidenceMessage[] | undefined; consultation?: Consultation | null; platform?: unknown; taskSpecVersion?: number;
  dialogue?: RequirementDialogue | undefined; correction?: ProviderDiagnostic; onEvidenceRepair?(): void }
export interface GeneratedDraft extends UnknownRecord { draft?: unknown; proposedGap?: unknown; question?: unknown; answeredPoint?: unknown; alternative?: unknown; confirmed?: unknown;
  changes?: unknown; proposedTopic?: unknown; proposedItemId?: unknown; dialogue?: unknown }
export interface JevScore { type: "score"; score: number; confidence: number; probabilities: Record<"0" | "1" | "2", number> }
export type Adoption = "accepted" | "rejected" | "conditional" | "unclear";
interface JevChoice { type: "choice"; choice: Adoption; confidence?: number; probabilities: Record<Adoption, number> }
export interface JevResult { model?: string; answers: { point_sufficiency: JevScore } | { suggestion_adoption: JevChoice } }
export interface JudgeInput {
  message: string; lastQuestion: string; userMessages: string[]; answeredPoint: string;
  candidate: string; alternative: string; suggestion?: string; signal?: AbortSignal | undefined;
}
export interface ReaskInput extends JudgeInput { constraints: string[] }
export interface Providers {
  streamReply?: ((input: { summary: string; signal?: AbortSignal | undefined; onDelta?: ((text: string) => void) | undefined }) => Promise<string | undefined>) | undefined;
  generateDraft?(input: TurnInput): Promise<GeneratedDraft>;
  judgeJev?: ((input: JudgeInput) => Promise<unknown>) | null;
  decideReask?: ((input: ReaskInput) => Promise<unknown>) | null;
  getPlatform?: ((input: { draft: RequirementDraft; message: string }) => unknown | Promise<unknown>) | undefined;
  preflight?: ((input: PreflightInput) => Promise<PreflightResponse>) | undefined;
  research?: RequirementResearch | undefined;
  verifySystemIssues?: SystemVerifier | undefined;
}
export interface ReaskReview { used: boolean; reask: boolean; question: string | null; failure: ProviderDiagnostic | null }

export type RequirementResearch = (request: { query?: unknown; url?: unknown }, options: { signal?: AbortSignal | undefined; draft: RequirementDraft; platform: unknown }) => Promise<unknown>;
export type SystemVerifier = (input: { issues: RequirementIssue[]; draft: RequirementDraft; platform: unknown; verificationContext?: unknown; signal?: AbortSignal | undefined }) => Promise<unknown>;
export interface PreflightInput extends UnknownRecord { draft: RequirementDraft; platform: unknown; evidenceMessages?: EvidenceMessage[]; previousIssues?: RequirementIssue[]; priorDerivations?: unknown[]; consultationNotes?: RequirementNote[]; verificationContext?: unknown; handoff?: Consultation["handoff"] | null | undefined; signal?: AbortSignal | undefined; research?: RequirementResearch | undefined; verifySystemIssues?: SystemVerifier | undefined }
export type ProviderIntegrations = Pick<Providers, "research" | "verifySystemIssues" | "getPlatform">;
