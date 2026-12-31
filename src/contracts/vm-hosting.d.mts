export interface VmAgent { id: string; name: string; revision: number; blocked: string }
export interface VmRemoteAgent extends VmAgent { activity: string }
export type VmAuth = "system" | "password" | "key";
export interface VmTarget { host: string; port: number; auth?: VmAuth; sshPort?: number; fingerprint?: string }
export interface VmBinding extends VmTarget {
  localPort: number; workspaceId: string; bindingId: string; primary: boolean; remembered: boolean;
}
export interface VmView {
  canRemember: boolean;
  receiving: boolean;
  hostOnly?: boolean;
  binding: VmBinding | null;
  local: VmAgent[];
  online: null | { port: number; configured: boolean; hostOnly?: boolean; agents: VmRemoteAgent[] };
  problem?: string;
}
