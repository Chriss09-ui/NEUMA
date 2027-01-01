export interface VmRemoteGatewayAction { id: string; title: string }
export interface VmRemoteGateway {
  enabled: boolean;
  status: string;
  actionIds: string[];
  conversationEnabled: boolean;
  deliveryVersion?: string;
  availableDeliveryVersion?: string;
  availableConversationVersion?: string;
  availableActions: VmRemoteGatewayAction[];
}
export interface VmAgent { id: string; name: string; revision: number; blocked: string }
export interface VmRemoteAgent extends VmAgent { activity: string; gateway?: VmRemoteGateway }
export type VmAuth = "system" | "password" | "key";
export interface VmTarget { host: string; port: number; auth?: VmAuth; sshPort?: number; fingerprint?: string }
export interface VmBinding extends VmTarget {
  localPort: number; workspaceId: string; bindingId: string; primary: boolean; remembered: boolean; paired?: boolean;
}
export interface VmOnlineView {
  port: number;
  configured: boolean;
  hostOnly?: boolean;
  hostAuth?: boolean;
  publicUrl?: string;
  agents: VmRemoteAgent[];
}
export interface VmCachedOnline {
  syncedAt: number;
  configured: boolean;
  hostOnly?: boolean;
  hostAuth?: boolean;
  publicUrl?: string;
  agents: VmRemoteAgent[];
}
export interface VmView {
  canRemember: boolean;
  receiving: boolean;
  hostOnly?: boolean;
  binding: VmBinding | null;
  local: VmAgent[];
  online: null | VmOnlineView;
  cachedOnline?: null | VmCachedOnline;
  gatewayToken?: string;
  problem?: string;
}
