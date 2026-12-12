import {
  memo,
  useCallback,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { compactIdentity, workspaceDisplayName } from "../scene/geometry";
import type { SceneHit } from "../scene/kitchen-scene";
import {
  humanStateWords,
  semanticQueueWords,
  semanticStateWords,
  type SemanticAgent,
} from "../state/semantic-stations";
import {
  HISTORY_LIMIT,
  type ObservedAgent,
  type BoardEntry,
  type StatePeriod,
} from "../state/store";
import { tokens } from "../theme/tokens";
import { formatDuration } from "./duration";
import { FocusedPanel, type PanelAnchor } from "./panel-support";
import { useClock } from "./use-clock";

function stationAt(agent: ObservedAgent, hit?: SceneHit): SemanticAgent {
  return {
    ...agent,
    blockedPlacement:
      agent.state === "blocked" ? hit?.blockedPlacement : undefined,
  };
}

function stateColor(state: StatePeriod["state"]) {
  if (state === "blocked") return tokens.semantic.blocked;
  if (state === "working") return tokens.semantic.flame;
  if (state === "done") return tokens.semantic.done;
  return tokens.scene.muted;
}

export function Tooltip({
  agent,
  hit,
}: {
  agent: ObservedAgent;
  hit: SceneHit;
}) {
  const now = useClock(true),
    style = {
      "--tooltipAnchor": hit.rect.x + hit.rect.width / 2 + "px",
      top: hit.rect.y,
    } as CSSProperties;
  return (
    <div
      id={`station-tooltip-${encodeURIComponent(agent.id)}`}
      className="stationTooltip"
      style={style}
      role="tooltip"
    >
      <strong>
        <bdi>{agent.name}</bdi>
        {agent.paneId && (
          <bdi dir="ltr">{compactIdentity(agent.paneId, 11)}</bdi>
        )}
      </strong>
      <span>{semanticStateWords(stationAt(agent, hit))}</span>
      <time>
        {formatDuration(now - Date.parse(agent.stateEnteredAt))} observed
      </time>
    </div>
  );
}

function Fact({
  label,
  children,
  mono = false,
}: {
  label: string;
  children: ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="fact">
      <span>{label}</span>
      <b className={mono ? "mono" : undefined}>{children}</b>
    </div>
  );
}

const localTime = new Intl.DateTimeFormat(undefined, { timeStyle: "medium" });

const ObservationHistory = memo(function ObservationHistory({
  history,
}: Pick<ObservedAgent, "history">) {
  return (
    <details className="sessionHistory" aria-label="Observed in Mise">
      <summary>Recent activity</summary>
      <p>
        This tab keeps up to {HISTORY_LIMIT} observations until reload. Gaps
        mark lost connections. Mise time starts when Mise first sees this cook.
      </p>
      <ul aria-label="Mise observation history">
        {[...history].reverse().map(({ state, startedAt }, index) => (
          <li key={index}>
            <time dateTime={new Date(startedAt).toISOString()}>
              {localTime.format(startedAt)}
            </time>
            {historyLabel(state)}
          </li>
        ))}
      </ul>
    </details>
  );
});

function historyLabel(state: StatePeriod["state"]) {
  if (state === "unknown") return "Unknown state";
  if (state === "gap") return "Disconnected gap";
  return humanStateWords[state];
}

function TicketCount({
  session,
  label,
}: {
  session: ObservedAgent["session"];
  label: string;
}) {
  return (session.ticketsAvailable ?? session.tickets > 0) ? (
    <Fact label={label}>{session.tickets}</Fact>
  ) : null;
}

function inspectionText(value?: string) {
  const sanitized = Array.from(value ?? "")
    .filter((character) => {
      const point = character.codePointAt(0) ?? 0;
      return point > 0x1f && (point < 0x7f || point > 0x9f);
    })
    .join("");
  return sanitized.trim() ? sanitized : "Unavailable";
}

const copyFeedback = {
  pending: { label: "…", message: "Copying…" },
  copied: { label: "Copied", message: "Locator copied" },
  failed: {
    label: "Failed",
    message: "Copy failed. Select and copy the locator manually.",
  },
};

export function DetailCard({
  agent,
  hit,
  onClose,
}: {
  agent: ObservedAgent;
  hit?: SceneHit;
  onClose(): void;
}) {
  const now = useClock(true),
    station = stationAt(agent, hit),
    placement = station.blockedPlacement,
    queued = placement && placement.queueTotal > 1,
    [copyResult, setCopyResult] = useState<{
      locator: string;
      attempt: number;
      status: keyof typeof copyFeedback;
    }>(),
    status =
      copyResult?.locator === agent.paneId ? copyResult?.status : undefined,
    feedback = status && copyFeedback[status],
    copying = status === "pending";
  const copyLocator = async () => {
    if (!agent.paneId || copying) return;
    const pending = {
      locator: agent.paneId,
      attempt: (copyResult?.attempt ?? 0) + 1,
      status: "pending" as const,
    };
    setCopyResult(pending);
    let result: "copied" | "failed" = "copied";
    try {
      await navigator.clipboard.writeText(pending.locator);
    } catch {
      result = "failed";
    }
    setCopyResult((current) =>
      current === pending ? { ...pending, status: result } : current,
    );
  };
  return (
    <FocusedPanel label={`${agent.name} details`} anchor={hit?.rect}>
      <PanelHeader
        name={agent.name}
        label={[
          semanticStateWords(station),
          queued && semanticQueueWords(station),
        ]
          .filter(Boolean)
          .join(" · ")
          .toUpperCase()}
        compact={
          agent.stateKnown === false
            ? "UNKNOWN"
            : agent.state.toUpperCase() +
              (queued
                ? ` · ${placement.queueOrdinal}/${placement.queueTotal}`
                : "")
        }
        color={stateColor(agent.state)}
        onClose={onClose}
      />
      <div className="facts">
        <div className="fact locatorFact">
          <span>Pane</span>
          <b className="mono">
            <span
              className="locatorValue"
              tabIndex={agent.paneId ? 0 : undefined}
              aria-label={
                agent.paneId
                  ? `Pane locator value: ${agent.paneId}`
                  : "Pane locator value"
              }
            >
              {agent.paneId ?? "Unavailable"}
            </span>
            {agent.paneId && (
              <button
                className="copyLocator"
                aria-label="Copy locator"
                title={feedback?.message}
                aria-disabled={copying}
                aria-busy={copying}
                onClick={() => void copyLocator()}
              >
                {feedback?.label ?? "Copy"}
              </button>
            )}
          </b>
        </div>
        <Fact label="Workspace" mono>
          {inspectionText(workspaceDisplayName(agent.workspace))}
        </Fact>
        <Fact label="Agent kind" mono>
          {inspectionText(agent.agentKind)}
        </Fact>
        <Fact
          label={
            agent.state === "blocked" ? "Observed wait" : "State age in Mise"
          }
        >
          {agent.history.at(-1)?.state === "gap"
            ? "Paused during gap"
            : formatDuration(now - Date.parse(agent.stateEnteredAt))}
        </Fact>
        <Fact label="Mise time">{formatDuration(agent.session.runtimeMs)}</Fact>
        <TicketCount session={agent.session} label="Tickets this session" />
      </div>
      <div
        className="copyStatus visuallyHidden"
        aria-live="polite"
        aria-atomic="true"
      >
        {feedback && (
          <>
            <span>Attempt {copyResult?.attempt}:</span> {feedback.message}
          </>
        )}
      </div>
      <ObservationHistory history={agent.history} />
    </FocusedPanel>
  );
}

export function SessionSummary({
  entry,
  hit,
  onClose,
}: {
  entry: BoardEntry;
  hit?: SceneHit;
  onClose(): void;
}) {
  const ended = new Date(entry.endedAt),
    color = stateColor(entry.finalState);
  const resolveAnchor = useCallback(
    () => boardPanelAnchor(entry.id, hit?.rect),
    [entry.id, hit?.rect],
  );
  return (
    <FocusedPanel
      label={`${entry.name} session summary`}
      anchor={resolveAnchor}
    >
      <PanelHeader
        name={entry.name}
        label="86'D — SESSION ENDED"
        compact="ENDED"
        color={tokens.scene.muted}
        onClose={onClose}
      />
      <div className="facts">
        <Fact label="Mise time">{formatDuration(entry.session.runtimeMs)}</Fact>
        <TicketCount session={entry.session} label="Tickets served" />
        <Fact label="Ended at">
          {ended.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
        </Fact>
        <Fact label="Final state">
          <span style={{ color }}>{historyLabel(entry.finalState)}</span>
        </Fact>
      </div>
    </FocusedPanel>
  );
}

function elementAnchor(element: HTMLElement): PanelAnchor {
  const rect = element.getBoundingClientRect();
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

// Prefer the freezer row that opened this summary, then its scene spirit hit,
// then the freezer toggle as a last anchor so the panel never free-floats.
function boardPanelAnchor(
  id: number,
  hitRect?: SceneHit["rect"],
): PanelAnchor | null {
  if (typeof document === "undefined") return hitRect ?? null;
  const row = document.querySelector<HTMLElement>(
    '.freezerInspector [data-lifetime-id="' + id + '"]',
  );
  if (row) return elementAnchor(row);
  if (hitRect) return hitRect;
  const trigger = document.querySelector<HTMLElement>(".freezerTrigger");
  return trigger ? elementAnchor(trigger) : null;
}

function PanelHeader({
  name,
  label,
  compact,
  color,
  onClose,
}: {
  name: string;
  label: string;
  compact: string;
  color: string;
  onClose(): void;
}) {
  return (
    <header className="panelHeader">
      <div>
        <h2 title={name}>{name}</h2>
        <div className="stateChip" style={{ color }}>
          <i />
          <span>{label}</span>
          <span>{compact}</span>
        </div>
      </div>
      <button onClick={onClose} aria-label="Close panel">
        ✕
      </button>
    </header>
  );
}
