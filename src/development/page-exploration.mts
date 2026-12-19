import type { BrowserCheck } from "../contracts/application.mjs";

export interface PageFinding {
  sceneId: string; acceptanceId: string; replayId: string; steps: BrowserCheck[]; actual: string;
}
