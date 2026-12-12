import {
  PROTOCOL_VERSION,
  AGENT_STATES,
  SOURCE_STATUSES,
  APP_MODES,
  type AgentRecord,
  type AgentStateEvent,
  type SessionStats,
  type SourceDiagnostic,
  type WorkspaceRecord,
} from "../../../protocol/generated/agent-state-event";

type Check<T> = (value: unknown) => value is T;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Every field, including optional ones, gets exactly one check. A new field in
// the protocol bindings must be handled here before the client can build.
function shape<T>(fields: { [K in keyof T]-?: Check<T[K]> }): Check<T> {
  return (value): value is T => {
    if (!record(value)) return false;
    for (const key in fields) if (!fields[key](value[key])) return false;
    for (const key in value) if (!Object.hasOwn(fields, key)) return false;
    return true;
  };
}

function optional<T>(check: Check<T>): Check<T | undefined> {
  return (value): value is T | undefined => value === undefined || check(value);
}

function member<T extends string>(allowed: readonly T[]): Check<T> {
  const values = new Set<unknown>(allowed);
  return (value): value is T => values.has(value);
}

function roster<T extends { id: string }>(check: Check<T>): Check<T[]> {
  return (value): value is T[] => {
    if (!Array.isArray(value) || value.length > 4096) return false;
    const ids = new Set<string>();
    for (const item of value) {
      if (!check(item) || ids.has(item.id)) return false;
      ids.add(item.id);
    }
    return true;
  };
}

const text = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 4096;
const nonempty = (v: unknown): v is string => text(v) && v.length > 0;
const natural = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const dateTime =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i;
function timestamp(value: unknown): value is string {
  if (!text(value) || !dateTime.test(value)) return false;
  // Date.parse alone can roll February 30 into March. Check the calendar
  // date before applying the offset, which can move a valid time across days.
  const day = Number(value.slice(8, 10));
  return day <= 28 || new Date(value.slice(0, 10)).getUTCDate() === day;
}
const flag = optional((v: unknown) => typeof v === "boolean");
const session = shape<SessionStats>({
  runtimeMs: natural,
  tickets: natural,
  ticketsAvailable: flag,
});
const agent = shape<AgentRecord>({
  id: nonempty,
  paneId: optional(nonempty),
  agentKind: optional(nonempty),
  name: nonempty,
  state: member(AGENT_STATES),
  stateKnown: flag,
  progress: (v): v is number | null =>
    v === null || (typeof v === "number" && v >= 0 && v <= 1),
  stateEnteredAt: timestamp,
  accentIndex: (v): v is number => natural(v) && v < 12,
  model: text,
  workspace: text,
  workspaceId: optional(nonempty),
  session,
});
const workspace = shape<WorkspaceRecord>({ id: nonempty, label: text });
const diagnostic = shape<SourceDiagnostic>({
  observedProtocol: natural,
  supportedProtocols: (v): v is number[] =>
    Array.isArray(v) &&
    v.length > 0 &&
    v.length <= 64 &&
    v.every(natural) &&
    new Set(v).size === v.length,
  nextAction: nonempty,
});
const version = (v: unknown) => v === PROTOCOL_VERSION;
const mode = member(APP_MODES);
const heartbeat = shape<Extract<AgentStateEvent, { type: "heartbeat" }>>({
  version,
  type: (v) => v === "heartbeat",
});
const snapshot = shape<Extract<AgentStateEvent, { type: "snapshot" }>>({
  version,
  type: (v) => v === "snapshot",
  mode,
  sourceStatus: member(SOURCE_STATUSES),
  sourceDiagnostic: optional(diagnostic),
  agents: roster(agent),
  workspaces: optional(roster(workspace)),
});
const upsert = shape<Extract<AgentStateEvent, { operation: "upsert" }>>({
  version,
  type: (v) => v === "delta",
  mode,
  operation: (v) => v === "upsert",
  agent,
});
const remove = shape<Extract<AgentStateEvent, { operation: "remove" }>>({
  version,
  type: (v) => v === "delta",
  mode,
  operation: (v) => v === "remove",
  agentId: nonempty,
});

export type FeedDecodeOutcome =
  | { kind: "accepted"; event: AgentStateEvent }
  | { kind: "rejected" }
  | { kind: "noise" };
const rejected: FeedDecodeOutcome = { kind: "rejected" };
const noise: FeedDecodeOutcome = { kind: "noise" };
export function decodeFeedEvent(raw: string): FeedDecodeOutcome {
  if (raw.length > 4 * 1024 * 1024) return rejected;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return noise;
  }
  if (!record(value)) return noise;
  if (value.type === "heartbeat")
    return heartbeat(value) ? { kind: "accepted", event: value } : noise;
  if (snapshot(value) || upsert(value) || remove(value))
    return { kind: "accepted", event: value };
  // Even if the type was lost, a versioned live/demo message could have
  // changed the roster. Resynchronize before trusting further updates.
  return typeof value.type === "string" ||
    (version(value.version) && mode(value.mode))
    ? rejected
    : noise;
}
