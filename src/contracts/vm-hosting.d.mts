export interface VmAgent { id: string; name: string; revision: number; blocked: string }
export interface VmRemoteAgent extends VmAgent { activity: string }
export interface VmBinding { host: string; port: number; localPort: number; workspaceId: string; bindingId: string; primary: boolean }
export interface VmView {
  receiving: boolean;
  binding: VmBinding | null;
  local: VmAgent[];
  online: null | { port: number; configured: boolean; agents: VmRemoteAgent[] };
  problem?: string;
}
