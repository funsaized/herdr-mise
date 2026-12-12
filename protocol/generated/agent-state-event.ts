// Generated-shape bindings for schema/agent-state-event.v1.schema.json.
export const PROTOCOL_VERSION = 1 as const;
export const AGENT_STATES = ["idle", "working", "blocked", "done", "ended"] as const;
export type AgentState = typeof AGENT_STATES[number];
export const APP_MODES = ["live", "demo"] as const;
export type AppMode = typeof APP_MODES[number];
export const SOURCE_STATUSES = ["unavailableSocket", "timeout", "unsupportedProtocol", "incompatibleResponse", "connected"] as const;
export type SourceStatus = typeof SOURCE_STATUSES[number];
export interface SourceDiagnostic { observedProtocol: number; supportedProtocols: number[]; nextAction: string }
export interface SessionStats { runtimeMs: number; tickets: number; ticketsAvailable?: boolean }
export interface WorkspaceRecord { id: string; label: string }
export interface AgentRecord {
  stateKnown?: boolean;
  id: string;
  paneId?: string;
  agentKind?: string;
  name: string;
  state: AgentState;
  progress: number | null;
  stateEnteredAt: string;
  accentIndex: number;
  model: string;
  workspace: string;
  workspaceId?: string;
  session: SessionStats;
}
export type AgentStateEvent =
  | { version: typeof PROTOCOL_VERSION; type: "snapshot"; mode: AppMode; sourceStatus: SourceStatus; sourceDiagnostic?: SourceDiagnostic; agents: AgentRecord[]; workspaces?: WorkspaceRecord[] }
  | { version: typeof PROTOCOL_VERSION; type: "delta"; mode: AppMode; operation: "upsert"; agent: AgentRecord }
  | { version: typeof PROTOCOL_VERSION; type: "delta"; mode: AppMode; operation: "remove"; agentId: string }
  | { version: typeof PROTOCOL_VERSION; type: "heartbeat" };
