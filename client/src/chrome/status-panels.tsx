import { useEffect, useEffectEvent, useState } from "react";
import type { AgentWebSocketClient } from "../state/ws-client";
import type { SourceDiagnostic } from "../../../protocol/generated/agent-state-event";
import type { StoreSnapshot } from "../state/store";
import { workspaceDisplayName } from "../scene/geometry";
import { formatDuration } from "./duration";
import { useClock } from "./use-clock";

const sourceStatusText = {
  unavailableSocket: "Herdr socket unavailable",
  timeout: "Herdr did not respond in time",
  unsupportedProtocol: "Herdr protocol is unsupported",
  incompatibleResponse: "Herdr returned an incompatible response",
  connected: "Connected to Herdr",
} as const;

function LastUpdate({ at }: { at: number }) {
  const now = useClock(true);
  return <span role="timer">{formatDuration(now - at)} ago</span>;
}

export function ModeTreatment({
  mode,
  sourceStatus,
  sourceDiagnostic = null,
  disconnectReason = null,
  lastUpdateAt = null,
  inactiveScope,
  intentionalPreview = false,
}: {
  mode: StoreSnapshot["mode"];
  sourceStatus: StoreSnapshot["sourceStatus"];
  sourceDiagnostic?: SourceDiagnostic | null;
  disconnectReason?: StoreSnapshot["disconnectReason"];
  lastUpdateAt?: number | null;
  inactiveScope?: StoreSnapshot["scope"];
  intentionalPreview?: boolean;
}) {
  const detail =
    sourceDiagnostic && sourceStatus === "unsupportedProtocol"
      ? " · observed " +
        sourceDiagnostic.observedProtocol +
        ", supported: " +
        sourceDiagnostic.supportedProtocols.join(", ")
      : "";
  const sourceHelp = {
    unavailableSocket:
      "Start Herdr. Check or unset an incorrect HERDR_SOCKET_PATH.",
    timeout: "Check that Herdr responds.",
    unsupportedProtocol:
      sourceDiagnostic?.nextAction ??
      "Check compatibility and use a tested release.",
    incompatibleResponse:
      sourceDiagnostic?.nextAction ?? "Check Herdr’s version.",
    connected: "",
  }[sourceStatus];
  const recovery = sourceHelp && (
    <>
      {sourceHelp} Run <code>herdr-mise --diagnostic</code>. Mise retries
      automatically.
    </>
  );
  if (mode === "connecting")
    return (
      <div className="emptyPill" role="status">
        Connecting to Mise — waiting for agent state
      </div>
    );
  if (mode === "demo")
    return (
      <div
        className="demoPlacard"
        data-preview={intentionalPreview}
        role="status"
      >
        {intentionalPreview ? (
          <>
            <h2>DEMO SERVICE</h2>
            <p>Nothing here is real.</p>
          </>
        ) : (
          <>
            <button
              type="button"
              aria-label="Demo service help"
              popoverTarget="source-help"
            >
              <span>DEMO SERVICE</span>
              <span className="demoReason">
                {sourceStatusText[sourceStatus]}
              </span>
              <span>Help ›</span>
            </button>
            <div id="source-help" popover="auto">
              <strong>
                {sourceStatusText[sourceStatus]}
                {detail}
              </strong>
              <p>Nothing here is real.</p>
              {recovery && <p>{recovery}</p>}
              <button
                type="button"
                popoverTarget="source-help"
                popoverTargetAction="hide"
              >
                Close
              </button>
            </div>
          </>
        )}
      </div>
    );
  if (mode === "disconnected") {
    const rejected = disconnectReason === "incompatibleFeed",
      sourceLost =
        !intentionalPreview && disconnectReason === "sourceUnavailable";
    return (
      <div className="disconnectScrim">
        <div className="disconnectCard" role="alert">
          <h2>DISCONNECTED</h2>
          <strong>
            {rejected
              ? "Browser received an incompatible Mise feed"
              : sourceLost
                ? sourceStatusText[sourceStatus] + detail
                : lastUpdateAt === null
                  ? "Can’t reach Mise"
                  : "Lost connection to Mise"}
          </strong>
          <p>
            <i />
            {rejected ? (
              "Waiting for a compatible snapshot"
            ) : lastUpdateAt === null ? (
              "Waiting for the first update"
            ) : (
              <>
                Retrying — last update <LastUpdate at={lastUpdateAt} />
              </>
            )}
          </p>
          <small>
            {rejected
              ? "Update or restart Mise. Rejected updates were discarded."
              : sourceLost
                ? recovery
                : "Check that Mise is running. The kitchen will reopen automatically."}
          </small>
        </div>
      </div>
    );
  }
  if (mode === "empty")
    return (
      <div className="emptyPill" role="status">
        Waiting for agents — start one in herdr
      </div>
    );
  if (inactiveScope) {
    const label = inactiveScope.label.trim();
    const name = label ? workspaceDisplayName(label) : "this workspace";
    return (
      <div className="emptyPill" role="status">
        {inactiveScope.unavailable
          ? name + " is unavailable"
          : "No agents in " + name}
      </div>
    );
  }
  return null;
}

export function StatsOverlay({
  socket,
  drawCalls,
}: {
  socket: Pick<AgentWebSocketClient, "measureBytes">;
  drawCalls(): number;
}) {
  const [metrics, setMetrics] = useState({
    drawCalls: 0,
    socketBytesPerSecond: 0,
  });
  const readDrawCalls = useEffectEvent(drawCalls);
  useEffect(() => {
    let bytes = 0,
      start = performance.now();
    const stop = socket.measureBytes((count) => {
      bytes += count;
    });
    const timer = window.setInterval(() => {
      const now = performance.now();
      if (now <= start) return;
      setMetrics({
        drawCalls: readDrawCalls(),
        socketBytesPerSecond: Math.round((1000 * bytes) / (now - start)),
      });
      bytes = 0;
      start = now;
    }, 1000);
    return () => {
      stop();
      window.clearInterval(timer);
    };
  }, [socket]);
  return (
    <output
      className="statsOverlay"
      aria-label="Performance statistics"
      aria-live="off"
    >
      <b>MISE STATS</b>
      <span>draw calls {metrics.drawCalls}</span>
      <span>socket {metrics.socketBytesPerSecond} B/s</span>
    </output>
  );
}
