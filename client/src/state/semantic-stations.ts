import {
  BOARD_LIMIT,
  type ObservedAgent,
  type BoardEntry,
  type SelectionId,
} from "./store";
import {
  compactIdentity,
  stationCollisionIds,
  workspaceDisplayName,
} from "../scene/geometry";

// Both menus can contain duplicate basenames, including the menu's own "All".
export function workspaceLabels(
  catalog: readonly { id: string | null; label: string }[],
) {
  const counts = new Map([
    ["All", 1],
    ["Unavailable identity", 1],
  ]);
  const names = catalog.map(({ label }) => {
    const name = workspaceDisplayName(label);
    counts.set(name, (counts.get(name) ?? 0) + 1);
    return name;
  });
  return names.map((name, index) => {
    const id = catalog[index]!.id;
    if (id === null) return "Unavailable identity";
    return counts.get(name) === 1 ? name : `${name} (${id})`;
  });
}

export const humanStateWords = {
  idle: "Idle — prepping",
  working: "Working — on the fire",
  blocked: "Blocked — waiting",
  done: "Done — plated",
  ended: "Ended — 86'd",
} as const;
export function freezerAnnouncement(visible: number, inspectable: number) {
  if (inspectable === 0) return "Freezer empty, no ended sessions";
  const spirits =
    visible === 1 ? "1 decorative spirit" : `${visible} decorative spirits`;
  const sessions =
    inspectable === 1
      ? "1 inspectable session"
      : `${inspectable} inspectable sessions`;
  const overflow =
    visible < inspectable
      ? `, ${inspectable - visible} not shown as spirits`
      : "";
  const retention =
    inspectable >= BOARD_LIMIT ? `, latest ${BOARD_LIMIT} retained` : "";
  return `Freezer, ${spirits}, ${sessions}${overflow}${retention}`;
}
export function freezerNames(
  board: readonly Pick<BoardEntry, "name" | "endedAt">[],
) {
  const groups = new Map<string, number[]>();
  const names = board.map(({ name }, index) => {
    const peers = groups.get(name);
    if (peers) peers.push(index);
    else groups.set(name, [index]);
    return name;
  });
  for (const [name, peers] of groups) {
    if (peers.length < 2) continue;
    const clock = new Intl.DateTimeFormat([], {
      hour: "2-digit",
      minute: "2-digit",
    });
    const times = peers.map((index) => clock.format(board[index]!.endedAt));
    peers.forEach((index, i) => {
      const time = times[i]!;
      const suffix =
        times.indexOf(time) === times.lastIndexOf(time)
          ? time
          : `${i + 1} of ${peers.length}`;
      names[index] = `${name} · ${suffix}`;
    });
  }
  return names;
}
export type SemanticAgent = Pick<
  ObservedAgent,
  | "id"
  | "paneId"
  | "agentKind"
  | "name"
  | "workspace"
  | "state"
  | "stateKnown"
  | "stateEnteredAt"
> & {
  blockedPlacement?: {
    kind: "pass" | "station";
    queueOrdinal: number;
    queueTotal: number;
  };
};
export function semanticStateWords(agent: SemanticAgent) {
  if (agent.stateKnown === false) return "Unknown — at prep";
  if (agent.state !== "blocked" || !agent.blockedPlacement)
    return humanStateWords[agent.state];
  return agent.blockedPlacement.kind === "pass"
    ? "Blocked — at the pass"
    : "Blocked — waiting at station";
}
export function semanticQueueWords(agent: SemanticAgent) {
  return agent.stateKnown !== false && agent.blockedPlacement
    ? `queue ${agent.blockedPlacement.queueOrdinal} of ${agent.blockedPlacement.queueTotal}`
    : "";
}
export function semanticStationLabel(agent: SemanticAgent) {
  const queue = semanticQueueWords(agent);
  return `${agent.name}, ${semanticStateWords(agent)}${queue ? `, ${queue}` : ""}, open details`;
}
export function semanticStationName(
  agent: SemanticAgent,
  workspaceName: string,
  duplicateName: boolean,
  colliding: boolean,
) {
  return `${agent.name}${duplicateName ? ` · ${workspaceName}` : ""}${colliding ? ` · ${agent.paneId ?? agent.id}` : ""}`;
}
export function semanticStationNames(agents: readonly SemanticAgent[]) {
  const nameCounts = new Map<string, number>(),
    collisions = stationCollisionIds(agents);
  for (const agent of agents) {
    const name = agent.name.toUpperCase();
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const groups = new Map<string, string[]>();
  for (const agent of agents) {
    const name = compactIdentity(
      semanticStationName(
        agent,
        workspaceDisplayName(agent.workspace),
        (nameCounts.get(agent.name.toUpperCase()) ?? 0) > 1,
        collisions.has(agent.id),
      ),
      40,
    );
    const peers = groups.get(name);
    if (peers) peers.push(agent.id);
    else groups.set(name, [agent.id]);
  }
  const names = new Map<string, string>();
  for (const [name, ids] of groups) {
    if (ids.length === 1) names.set(ids[0]!, name);
    else
      ids.sort().forEach((id, index) => {
        const suffix = ` · agent ${index + 1}`;
        names.set(id, compactIdentity(name, 40 - suffix.length) + suffix);
      });
  }
  return names;
}

export function nextBlockedAgent<T extends SemanticAgent>(
  blocked: readonly T[],
  focusedId: SelectionId | null,
) {
  const index = blocked.findIndex((agent) => agent.id === focusedId);
  return blocked[index < 0 ? 0 : (index + 1) % blocked.length];
}
