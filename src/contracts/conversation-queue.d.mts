export type ChatDomain = "main" | "agent" | "project";
export interface ChatScope { domain: ChatDomain; conversationId: string; agentId?: string }
export interface ChatInput {
  id: string;
  message: string;
  attachmentIds: string[];
  mode: "steer" | "follow_up";
  target: string;
  sequence: number;
}
export interface ChatRun {
  id: string;
  message: string;
  attachmentIds: string[];
  steering: ChatInput[];
  status: "running" | "complete" | "cancelled" | "failed" | "interrupted";
  reply: string;
  label?: string;
  phase?: string;
  error?: string;
}
export interface QueueView {
  version: 1;
  scope: ChatScope;
  generation: string;
  revision: number;
  runs: ChatRun[];
  waiting: ChatInput[];
  canSteer: boolean;
  paused: boolean;
  sessionId?: string;
  definition?: string;
  offset?: number;
}
