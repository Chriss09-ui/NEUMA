import type { ExecutionAttempt } from "./execution.mjs";
import type { ServiceManifest } from "./service.mjs";
import type { JsonPrimitive, JsonValue, UnknownRecord } from "./json.mjs";
export type ValueKind = "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
export interface ValueSchema {
  type?: ValueKind;
  description?: string;
  properties?: Record<string, ValueSchema>;
  required?: string[];
  additionalProperties?: false;
  items?: ValueSchema;
  enum?: JsonPrimitive[];
  minLength?: number; maxLength?: number; minimum?: number; maximum?: number; minItems?: number; maxItems?: number;
}
export interface ApplicationAction { id: string; title: string; inputSchema: ValueSchema; outputSchema: ValueSchema; connectionIds: string[] }
export interface BrowserPoint { x: number; y: number }
export type BrowserAssertion =
  | { kind: "assert-visible" | "assert-hidden" | "assert-changed"; selector: string }
  | { kind: "assert-number"; selector: string; value: number; tolerance: number }
  | { kind: "assert-line"; selector: string; from: BrowserPoint; to: BrowserPoint; tolerance: number }
  | { kind: "assert-text"; selector: string; value: string };
export type BrowserCheck = BrowserAssertion
  | { kind: "wait-visible" | "click" | "hover"; selector: string }
  | { kind: "press"; selector: string; key: string }
  | { kind: "wheel"; selector: string; at: BrowserPoint; deltaY: number }
  | { kind: "drag"; selector: string; from: BrowserPoint; to: BrowserPoint }
  | { kind: "fill"; selector: string; value: string }
  | { kind: "range"; selector: string; value: number }
  | { kind: "action"; actionId: string; input: JsonValue };
export type AssistantTurn = { prompt: string; expectAction?: never; expectPageChecks?: never }
  | { prompt: string; expectAction: string; expectPageChecks: BrowserAssertion[] };
export type CheckedAssistantTurn = AssistantTurn & { expectViewId: string; expectReply: string; expectState?: { key: string; value: JsonPrimitive } };
export type AssistantCheck = (AssistantTurn & { version?: never; followUps?: never })
  | (CheckedAssistantTurn & { version: 2; followUps: CheckedAssistantTurn[] });
/** Only a planning input. The host replaces it with the sealed output manifest before delivery. */
export interface PageBuild { module: string; lockRef: string; packages: { name: string; version: string }[] }
export interface ApplicationPage { entrypoint: string; resources: { path: string; sha256: string }[]; browserChecks?: BrowserCheck[]; assistantCheck?: AssistantCheck; requiredVisual?: string; build?: PageBuild }
/** Service payload is checked by its M5 runtime validator. */
export interface ApplicationManifestBase extends UnknownRecord { entrypoint: string; page: ApplicationPage | null; actions: ApplicationAction[]; stateVersion: number; evidenceIds: string[] }
export type ApplicationManifest = ApplicationManifestBase & ({ protocolVersion: 2; runtime: "node-action"; service?: never } | { protocolVersion: 3; runtime: "managed-service"; service: ServiceManifest });
export interface SnapshotFile { path: string; hash: string; [key: string]: unknown }
export interface ApplicationSnapshot { files: SnapshotFile[]; [key: string]: unknown }
export interface TaskSource extends UnknownRecord { scope: string; kind?: string }
export interface ApplicationTaskInput extends UnknownRecord {
  actionId: string; input: unknown; mutationId: string; deliveryVersion: string; source: TaskSource;
}
export interface TaskArtifact extends UnknownRecord { path: string; snapshotId?: string; name?: unknown; size?: unknown; sha256?: unknown }
export interface TaskEvent extends UnknownRecord { type: string; seq: number; at: string; taskId: string }
export interface WorkflowAnswer { input?: unknown; resolution?: unknown }
export interface ApplicationTask extends ApplicationTaskInput {
  id: string; agentId: string; status: string; sequence: number; requestHash: string; createdAt: string; updatedAt: string;
  execution?: ExecutionAttempt;
  progress: unknown; result: unknown; artifacts: TaskArtifact[]; events: TaskEvent[];
  allowNetwork?: boolean | undefined; waiting?: unknown; workflowId?: string; resumeReceipts?: { mutationId: string; requestHash: string }[];
  pendingResume?: WorkflowAnswer & { waitKey: string; mutationId: string };
  error?: string | null; finishedAt?: string | null;
}
export interface TaskRecord { version: 1; agentId: string; tasks: ApplicationTask[]; [key: string]: unknown }
export interface ApplicationState { state: unknown; version: number; stateVersion: number; [key: string]: unknown }
