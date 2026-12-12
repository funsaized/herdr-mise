import type { Rect } from "./layout";
import type { ObservedAgent } from "../state/store";
import { tokens } from "../theme/tokens";

export const BUSSER_SWEEP_MS = 700;
export interface BusserSweepSample {
  progress: number;
  x: number;
  y: number;
  alpha: number;
}
export function busserSweepSample(
  rect: Rect,
  startedAt: number,
  now: number,
): BusserSweepSample | null {
  const progress = Math.max(
    0,
    Math.min(1, (now - startedAt) / BUSSER_SWEEP_MS),
  );
  if (now - startedAt >= BUSSER_SWEEP_MS) return null;
  const inset = Math.min(rect.width * 0.12, 18),
    x = rect.x + inset + (rect.width - inset * 2) * progress,
    y = rect.y + rect.height * 0.43,
    alpha = progress < 0.82 ? 1 : (1 - progress) / 0.18;
  return { progress, x, y, alpha };
}
export function sceneContinuousMotion(
  reduced: boolean,
  agents: readonly Pick<ObservedAgent, "state">[],
  active: {
    transitions?: number;
    particles?: number;
    busserSweeps?: number;
    doneFlourish?: boolean;
  } = {},
) {
  return (
    !reduced &&
    (agents.some((agent) => agent.state === "working") ||
      !!active.transitions ||
      !!active.particles ||
      !!active.busserSweeps ||
      !!active.doneFlourish)
  );
}
export function sceneDiscreteWakeDelay(
  reduced: boolean,
  blocked: boolean,
  animatedIdle: boolean,
) {
  if (blocked)
    return reduced
      ? tokens.scene.cook.blocked.reducedMotionFrameMs
      : tokens.scene.cook.blocked.frameMs[1];
  if (!reduced && animatedIdle) return tokens.scene.cook.idleFrameMs;
  return null;
}
