import { CanvasTextMetrics } from "pixi.js";
import type { ObservedAgent } from "../state/store";
import { tokens } from "../theme/tokens";
import type { Rect, SceneLayout } from "./layout";

export interface BlockedPlacement {
  id: string;
  kind: "pass" | "station";
  queueOrdinal: number;
  queueTotal: number;
  cook: { x: number; y: number };
  cookBounds: Rect;
  ticket: Rect;
  timer: Rect;
  station: Rect;
  bell: Rect;
}

export function workspaceDisplayName(workspace: string) {
  const value = workspace.trim();
  if (/^[A-Za-z]:[\\/]*$/.test(value)) return "Unavailable";
  return (
    value
      .split(/[\\/]+/)
      .filter(Boolean)
      .at(-1) ?? "Unavailable"
  );
}

const characters = CanvasTextMetrics.graphemeSegmenter;

export function compactPixelText(value: string, maxCharacters = 30) {
  value = value.trim();
  if (value.length <= maxCharacters) return value;
  const text = characters(value);
  if (text.length <= maxCharacters) return value;
  if (maxCharacters <= 3) return ".".repeat(Math.max(0, maxCharacters));
  return `${text.slice(0, maxCharacters - 3).join("")}...`;
}

export function compactIdentity(value: string, limit: number, ellipsis = "…") {
  if (limit <= 0) return "";
  if (value.length <= limit) return value;
  const points = characters(value);
  if (points.length <= limit) return value;
  const space = limit - ellipsis.length;
  if (space <= 0) return points.slice(-limit).join("");
  const head = Math.floor(space / 2);
  return `${points.slice(0, head).join("")}${ellipsis}${points.slice(head - space).join("")}`;
}

export function stationName(
  agent: Pick<ObservedAgent, "name" | "workspace">,
  limit = 30,
  pane?: string,
) {
  const name = agent.name.toUpperCase(),
    workspace = workspaceDisplayName(agent.workspace).toUpperCase(),
    base = `${name} · ${workspace}`;
  const fits = (text: string, room = limit) =>
    text.length <= room || characters(text).length <= room;
  if (pane) {
    for (const label of [base, name]) {
      const full = `${label} · ${pane}`;
      if (fits(full)) return full;
    }
    return compactIdentity(pane, limit);
  }
  if (fits(base)) return base;
  if (!fits(name))
    return compactIdentity(
      fits(workspace, limit - 5) ? base : name,
      limit,
      "...",
    );
  return fits(name, limit - 7) ? compactPixelText(base, limit) : name;
}

export function stationCollisionIds(
  agents: readonly Pick<ObservedAgent, "id" | "name" | "workspace">[],
) {
  const identities = agents.map(
      (agent) =>
        `${agent.name.toUpperCase()}\0${workspaceDisplayName(agent.workspace).toUpperCase()}`,
    ),
    counts = new Map<string, number>();
  for (const identity of identities)
    counts.set(identity, (counts.get(identity) ?? 0) + 1);
  return new Set(
    agents
      .filter((_, index) => (counts.get(identities[index]!) ?? 0) > 1)
      .map((agent) => agent.id),
  );
}

const stationStates = {
  idle: "PREP",
  working: "FIRE",
  blocked: "AT THE PASS",
  done: "PLATED",
  ended: "86'D",
} as const;

export function stationStatus(
  agent: Pick<ObservedAgent, "state" | "stateKnown"> &
    Partial<Pick<ObservedAgent, "answerReceivedUntil">>,
  now = Date.now(),
  placement?: Pick<BlockedPlacement, "kind">,
) {
  if (agent.stateKnown === false) return "UNKNOWN · PREP";
  if (agent.state === "working" && (agent.answerReceivedUntil ?? 0) > now)
    return "WORK RESUMED";
  if (agent.state === "blocked" && placement?.kind === "station")
    return "BLOCKED";
  return stationStates[agent.state];
}

export function doorGeometry(layout: SceneLayout, ajar: boolean) {
  const u = layout.unit,
    frame = {
      x: layout.wall.width - 34 * u,
      y: layout.wall.height - 36 * u,
      width: (ajar ? 25 : 22) * u,
      height: 36 * u,
    },
    innerPanel = {
      x: layout.wall.width - 31 * u,
      y: frame.y + 3 * u,
      width: (ajar ? 18 : 16) * u,
      height: 31 * u,
    },
    knob = { x: layout.wall.width - 17 * u, y: frame.y + 19 * u, radius: u };
  return { frame, innerPanel, knob };
}

export function passBellGeometry(layout: SceneLayout) {
  const u = layout.unit,
    baseX = layout.pass.x + layout.pass.width - 13 * u;
  return {
    base: { x: baseX, y: layout.pass.y + 4.6 * u },
    center: { x: baseX + 3 * u, y: layout.pass.y + 3 * u },
  };
}

const intersects = (a: Rect, b: Rect) =>
  a.x < b.x + b.width &&
  a.x + a.width > b.x &&
  a.y < b.y + b.height &&
  a.y + a.height > b.y;

export function blockedPlacements(
  layout: SceneLayout,
  blockedIds: readonly string[],
  occupied: readonly BlockedPlacement[] = [],
) {
  const visible = new Map(
      layout.stations.map((station) => [station.id, station]),
    ),
    placements = new Map<string, BlockedPlacement>(),
    u = layout.unit,
    blocked = tokens.scene.layout.blocked,
    bellGeometry = passBellGeometry(layout),
    bell = {
      x: bellGeometry.center.x - blocked.bellClearance * u,
      y: bellGeometry.center.y - blocked.bellClearance * u,
      width: blocked.bellSize * u,
      height: blocked.bellSize * u,
    },
    occupiedBounds = occupied.flatMap((placement) => [
      placement.cookBounds,
      placement.ticket,
    ]),
    gap = blocked.chipGap * u,
    ticketWidth = blocked.ticketWidth * u,
    right = bell.x - blocked.passInset * u;
  let cursor = layout.pass.x + blocked.passInset * u;
  // Queue position belongs to the whole workspace, space at the pass to this page.
  blockedIds.forEach((id, index) => {
    const station = visible.get(id);
    if (!station) return;
    const unit = u * station.scale,
      cookWidth = blocked.cookWidth * unit,
      cookHeight = blocked.cookHeight * unit,
      width = ticketWidth + gap + cookWidth,
      timerWidth = blocked.timerWidth * unit,
      place = (
        kind: BlockedPlacement["kind"],
        cook: { x: number; y: number },
        ticket: Rect,
      ) => ({
        id,
        kind,
        queueOrdinal: index + 1,
        queueTotal: blockedIds.length,
        station,
        bell,
        cook,
        cookBounds: {
          x: cook.x - cookWidth / 2,
          y: cook.y - cookHeight,
          width: cookWidth,
          height: cookHeight,
        },
        ticket,
        timer: {
          x: station.x + (station.width - timerWidth) / 2,
          y: station.y + blocked.timerY * unit,
          width: timerWidth,
          height: blocked.timerHeight * unit,
        },
      });

    // Only cooks on their way back can already occupy the remaining space.
    while (cursor + width <= right) {
      const next = place(
        "pass",
        {
          x: cursor + width - cookWidth / 2,
          y: layout.pass.y + blocked.cookY * u,
        },
        {
          x: cursor,
          y: layout.pass.y + blocked.ticketY * u,
          width: ticketWidth,
          height: blocked.ticketHeight * u,
        },
      );
      if (
        !occupiedBounds.some(
          (other) =>
            intersects(next.cookBounds, other) ||
            intersects(next.ticket, other),
        )
      ) {
        placements.set(id, next);
        // Keep each ticket closer to its cook than to the preceding one.
        cursor += width + 4 * gap;
        return;
      }
      cursor += gap;
    }

    const ticket = stationTicketGeometry(unit);
    placements.set(
      id,
      place(
        "station",
        {
          x:
            station.x +
            Math.min(
              Math.max(station.width / 2, blocked.stationCookMinX * unit),
              station.width - cookWidth / 2,
            ),
          y: station.y + cookHeight,
        },
        { ...ticket, x: station.x + ticket.x, y: station.y + ticket.y },
      ),
    );
  });
  return placements;
}

export function stationTicketGeometry(u: number): Rect {
  return { x: 6 * u, y: 2.5 * u, width: 7 * u, height: 9 * u };
}

export function donePlateGeometry(
  stationWidth: number,
  u: number,
  counterY: number,
) {
  const center = {
      x: Math.min(stationWidth - 14 * u, stationWidth / 2 + 8 * u),
      y: counterY - u,
    },
    radius = { x: 7 * u, y: 2 * u },
    rays = [
      { x: center.x - u / 2, y: center.y - 8 * u, width: u, height: 3 * u },
      { x: center.x - 7 * u, y: center.y - 6 * u, width: 2 * u, height: u },
      { x: center.x + 5 * u, y: center.y - 6 * u, width: 2 * u, height: u },
      { x: center.x - 10 * u, y: center.y - 2 * u, width: 3 * u, height: u },
      { x: center.x + 7 * u, y: center.y - 2 * u, width: 3 * u, height: u },
    ];
  return { center, radius, rays };
}

export function sceneIdentityHash(value: string) {
  let result = 2166136261;
  for (let i = 0; i < value.length; i++) {
    result ^= value.charCodeAt(i);
    result = Math.imul(result, 16777619);
  }
  return result >>> 0;
}
