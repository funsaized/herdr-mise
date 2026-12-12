import {
  useEffect,
  memo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from "react";
import { reducedMotionPreference } from "../runtime";
import type { SceneHit } from "../scene/kitchen-scene";
import type { WorkspaceRecord } from "../../../protocol/generated/agent-state-event";
import type { AgentStore, SelectionId } from "../state/store";
import {
  parseVisualConfig,
  visualAgentCounts,
  visualPresets,
} from "../visual-harness";
import { nextBlockedAgent, workspaceLabels } from "../state/semantic-stations";
import { DetailCard, SessionSummary, Tooltip } from "./agent-panels";
import { formatDuration } from "./duration";
import { SettingsPanel } from "./settings-panel";
import { useClock } from "./use-clock";
import { ServiceRecap } from "./ServiceRecap";

export { DetailCard, SessionSummary, Tooltip } from "./agent-panels";
export { SettingsPanel } from "./settings-panel";
export { ModeTreatment, StatsOverlay } from "./status-panels";

function VisualExplorer({
  hidden,
  open,
  toggle,
}: {
  hidden: boolean;
  open: boolean;
  toggle(trigger: HTMLElement): void;
}) {
  const config = parseVisualConfig(location.search);
  const [wide] = useState(() =>
    matchMedia("(min-width: 1200px) and (min-height: 640px)"),
  );
  const [inline, setInline] = useState(wide.matches);
  useEffect(() => {
    const resize = () => setInline(wide.matches);
    wide.addEventListener("change", resize);
    return () => wide.removeEventListener("change", resize);
  }, [wide]);
  if (hidden) return null;
  const minimized = !inline && !open;
  function loadPreview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget),
      query = new URLSearchParams(location.search);
    query.set("preset", String(form.get("preset")));
    query.set("agents", String(form.get("agents")));
    location.search = query.toString();
  }
  return (
    <aside
      className="visualExplorer"
      aria-label="Preview explorer"
      data-minimized={minimized}
    >
      <button
        type="button"
        className="explorerMinimize"
        aria-expanded={!minimized}
        aria-label={minimized ? "Preview controls" : "Minimize introduction"}
        title={minimized ? "Preview controls" : "Minimize introduction"}
        onClick={(event) => {
          if (inline) setInline(false);
          if (!inline || open) toggle(event.currentTarget);
        }}
      >
        {minimized ? "Preview" : "–"}
      </button>
      {!minimized && (
        <>
          <p>
            <strong>Herdr Mise</strong> shows your local AI coding agents in a
            read-only kitchen.
          </p>
          <div className="visualExplorerActions">
            <a href="https://github.com/funsaized/herdr-mise#quick-start">
              Install for Herdr
            </a>
            <a href="https://github.com/funsaized/herdr-mise">Source</a>
            <button type="button" onClick={() => location.reload()}>
              Replay demo
            </button>
          </div>
          <form onSubmit={loadPreview}>
            <label>
              Scene
              <select name="preset" defaultValue={config.preset}>
                {visualPresets.map((preset) => (
                  <option key={preset}>{preset}</option>
                ))}
              </select>
            </label>
            <label>
              Cooks
              <select name="agents" defaultValue={config.agents}>
                {!visualAgentCounts.some(
                  (count) => count === config.agents,
                ) && (
                  <option value={config.agents}>
                    {config.agents} — URL roster
                  </option>
                )}
                {visualAgentCounts.map((count) => (
                  <option key={count} value={count}>
                    {count === 0
                      ? "0 — Clear service"
                      : count === 12
                        ? "12 — Large herd"
                        : count}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="submit"
              aria-label="Load preview"
              aria-describedby="visual-explorer-reset"
              title="Loading a scene resets this preview."
            >
              Load
            </button>
            <span id="visual-explorer-reset" className="visuallyHidden">
              Loading a scene resets this preview.
            </span>
          </form>
        </>
      )}
    </aside>
  );
}

const tuiDemoDescription =
  "A 30-second captioned tour of the herdr-mise terminal UI on deterministic demo data: jumping to the blocked cook, station details, help, the service recap, workspace scope, and the walk-in freezer.";

const WorkspaceOptions = memo(function WorkspaceOptions({
  workspaces,
  missing,
}: {
  workspaces: readonly WorkspaceRecord[];
  missing: WorkspaceRecord | null;
}) {
  const catalog = missing ? [...workspaces, missing] : workspaces;
  const names = workspaceLabels(catalog);
  return catalog.map(({ id }, index) => (
    <option key={id} value={id}>
      {names[index]}
    </option>
  ));
});

export type Panel = "settings" | "recap" | "terminal" | "preview";

export interface ChromeProps {
  store: AgentStore;
  tooltipAgentId: string | null;
  focusedId: SelectionId | null;
  hits: readonly SceneHit[];
  panel: Panel | null;
  notificationDeliveryFailed?: boolean;
  stats?: ReactNode;
  onClosePanel(): void;
  onOpenPanel(panel: Panel, trigger: HTMLElement): void;
  view: "kitchen" | "freezer";
  onToggleFreezer(): void;
  onNextBlocked(): void;
}

export function Chrome(props: ChromeProps) {
  const [tuiStopped, setTuiStopped] = useState(() =>
      reducedMotionPreference.current(),
    ),
    tuiExpanded = props.panel === "terminal",
    tuiVideo = useRef<HTMLVideoElement>(null),
    snapshot = props.store.snapshot(),
    now = useClock(
      snapshot.mode !== "disconnected" && snapshot.blocked.length > 0,
    ),
    workspaceSelect = useRef<HTMLSelectElement>(null),
    workspaceShowAll = useRef<HTMLButtonElement>(null);
  useEffect(() => reducedMotionPreference.subscribe(setTuiStopped), []);
  // The video element follows the stopped state; a rejected play (autoplay
  // policy, missing codec) falls back to the stopped poster state.
  useEffect(() => {
    const video = tuiVideo.current;
    if (!video) return;
    if (tuiStopped) {
      video.pause();
      return;
    }
    let current = true;
    video.play()?.catch(() => {
      if (current) setTuiStopped(true);
    });
    return () => {
      current = false;
    };
  }, [tuiStopped, tuiExpanded]);
  const togglePanel = (panel: Panel, trigger: HTMLElement) => {
    if (props.panel === panel) props.onClosePanel();
    else props.onOpenPanel(panel, trigger);
  };

  const inspectedId = snapshot.selectedId ?? props.tooltipAgentId,
    inspectedHit = props.hits.find((hit) => hit.id === inspectedId),
    inspected =
      typeof inspectedId === "string"
        ? snapshot.visibleAgents.get(inspectedId)
        : undefined,
    selectedAgent = snapshot.selectedId === null ? undefined : inspected,
    selectedBoard =
      typeof snapshot.selectedId === "number"
        ? snapshot.board.find((item) => item.id === snapshot.selectedId)
        : undefined,
    nextBlocked = nextBlockedAgent(
      snapshot.blocked,
      props.focusedId ?? snapshot.selectedId,
    ),
    oldestBlocked = snapshot.blocked[0],
    demo = snapshot.mode === "demo",
    showRoster = demo || snapshot.mode === "live",
    pane = demo ? undefined : nextBlocked?.paneId,
    target = nextBlocked
      ? `Next blocked: ${nextBlocked.name}${pane ? ` · ${pane}` : ""}`
      : "";
  const primaryPanelOpen = Boolean(
      props.panel || selectedAgent || selectedBoard,
    ),
    { scope, hiddenDone } = snapshot,
    showAll = `${snapshot.blockedElsewhere} blocked elsewhere — Show all`;
  // Session counters don't change the roster.
  useSyncExternalStore(props.store.subscribe, () => inspected?.session);
  const settingsStation = useRef<string | null>(null);
  useEffect(() => {
    if (selectedAgent) settingsStation.current = selectedAgent.id;
  }, [selectedAgent]);
  return (
    <>
      {showRoster && !primaryPanelOpen && inspected && inspectedHit && (
        <Tooltip agent={inspected} hit={inspectedHit} />
      )}
      {!props.panel && selectedAgent && props.view !== "freezer" && (
        <DetailCard
          agent={selectedAgent}
          hit={inspectedHit}
          onClose={() => props.store.select(null)}
        />
      )}
      {!props.panel && selectedBoard && (
        <SessionSummary
          entry={selectedBoard}
          hit={inspectedHit}
          onClose={() => props.store.select(null)}
        />
      )}
      {props.panel === "settings" && (
        <SettingsPanel
          avoid={() =>
            props.hits.find((hit) => hit.id === settingsStation.current)
              ?.rect ?? null
          }
          settings={snapshot.settings}
          notificationDeliveryFailed={props.notificationDeliveryFailed}
          onChange={(patch) => props.store.setSettings(patch)}
          onClose={props.onClosePanel}
        />
      )}
      <div className="chromeRail">
        <section
          className="serviceStrip"
          aria-label="Observed service summary"
          data-demo={demo}
        >
          {showRoster && nextBlocked && oldestBlocked ? (
            <button
              className="blockedAction"
              type="button"
              aria-label={target}
              aria-keyshortcuts="B"
              aria-describedby="blocked-summary"
              title={`${target} (B) · Enter opens details`}
              onClick={props.onNextBlocked}
            >
              <span id="blocked-summary" className="blockedCount">
                <span className="sourceLabel">{demo ? "Demo" : "Live"}</span>
                Blocked: {snapshot.blocked.length}
                <span className="visuallyHidden">
                  {" "}
                  Oldest blocked: {oldestBlocked.name}
                </span>
              </span>
              <span className="blockedIdentity" title={target}>
                <small>Next</small>
                <strong>{nextBlocked.name}</strong>
                {pane && (
                  <span>
                    <bdi dir="ltr">{pane}</bdi>
                  </span>
                )}
              </span>
              <span className="blockedTime">
                {formatDuration(now - Date.parse(nextBlocked.stateEnteredAt))}
              </span>
              <span className="nextLabel" aria-hidden="true">
                <kbd>B</kbd> ›
              </span>
            </button>
          ) : (
            showRoster && (
              <>
                <span className="chromeCountEmpty">Blocked: 0</span>
                {!snapshot.blockedElsewhere &&
                  !scope?.unavailable &&
                  snapshot.count > 0 && (
                    <span className="quietService">
                      <span className="sourceLabel">
                        {demo ? "Demo" : "Live"}
                      </span>{" "}
                      <span>
                        {snapshot.unknown
                          ? `${snapshot.unknown} unknown`
                          : "All quiet"}
                      </span>
                    </span>
                  )}
              </>
            )
          )}
          {showRoster && (
            <span className="serviceTotals">
              {(
                [
                  ["Working", snapshot.working],
                  ["Plated", snapshot.plated],
                  ["Unknown", snapshot.unknown],
                ] as const
              ).map(([label, count]) => (
                <span
                  key={label}
                  className={
                    count === 0 ||
                    (label === "Unknown" &&
                      !nextBlocked &&
                      !snapshot.blockedElsewhere)
                      ? "chromeCountEmpty"
                      : "chromeCount"
                  }
                >
                  {label}: {count}
                </span>
              ))}
            </span>
          )}
        </section>
        <div className="chromeFooter">
          <div className="workspaceScope">
            <select
              ref={workspaceSelect}
              aria-label="Workspace"
              value={scope?.id ?? ""}
              onChange={(event) =>
                props.store.selectWorkspace(event.target.value || null)
              }
              onKeyDown={(event) => {
                // WebKit can skip the adjacent Show all button on Tab.
                if (
                  event.key === "Tab" &&
                  !event.shiftKey &&
                  workspaceShowAll.current
                ) {
                  event.preventDefault();
                  workspaceShowAll.current.focus();
                }
              }}
            >
              <option value="">All</option>
              <WorkspaceOptions
                workspaces={snapshot.workspaces}
                missing={scope?.unavailable ? scope : null}
              />
            </select>
            {showRoster && snapshot.blockedElsewhere > 0 && (
              <button
                ref={workspaceShowAll}
                type="button"
                className="scopeElsewhere"
                aria-label={showAll}
                onClick={() => {
                  props.store.selectWorkspace(null);
                  workspaceSelect.current?.focus();
                }}
              >
                <span className="desktopLabel">{showAll}</span>
                <span className="phoneLabel" aria-hidden="true">
                  {snapshot.blockedElsewhere}
                  {nextBlocked ? " more" : " blocked"}
                  <br />
                  elsewhere
                </span>
              </button>
            )}
          </div>
          {props.view === "kitchen" &&
            snapshot.mode === "live" &&
            hiddenDone > 0 &&
            !scope?.unavailable && (
              <button
                className="revealCleared"
                aria-label={`Reveal ${hiddenDone} plated cook${hiddenDone === 1 ? "" : "s"}`}
                aria-describedby="plated-count"
                onClick={() => {
                  props.store.revealCleared();
                  workspaceSelect.current?.focus();
                }}
              >
                <span id="plated-count">
                  {snapshot.visibleAgents.size} of {snapshot.count} shown
                </span>
                Reveal {hiddenDone} plated
              </button>
            )}
          <div className="chromeTools">
            <button
              className="settingsTrigger freezerTrigger"
              onClick={props.onToggleFreezer}
              aria-pressed={props.view === "freezer"}
            >
              Freezer
            </button>
            <details className="serviceRecap" open={props.panel === "recap"}>
              <summary
                aria-label="Service recap"
                onClick={(event) => {
                  event.preventDefault();
                  togglePanel("recap", event.currentTarget);
                }}
              >
                Recap
              </summary>
              {props.panel === "recap" && <ServiceRecap store={props.store} />}
            </details>
            <button
              className="settingsTrigger"
              onClick={(event) => togglePanel("settings", event.currentTarget)}
              aria-expanded={props.panel === "settings"}
              aria-label="Open settings"
            >
              <span className="desktopLabel">Settings</span>
              <span className="phoneLabel" aria-hidden="true">
                ⚙
              </span>
            </button>
            {import.meta.env.MODE === "visual" && (
              <button
                type="button"
                // Label in Name: the accessible name matches the visible
                // "Terminal view" text (phones show only the >_ glyph).
                aria-label="Terminal view"
                aria-expanded={tuiExpanded}
                onClick={(event) =>
                  togglePanel("terminal", event.currentTarget)
                }
              >
                <span className="desktopLabel">Terminal view</span>
                <span className="phoneLabel" aria-hidden="true">
                  &gt;_
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
      {import.meta.env.MODE === "visual" && (
        <>
          <VisualExplorer
            hidden={primaryPanelOpen && props.panel !== "preview"}
            open={props.panel === "preview"}
            toggle={(trigger) => togglePanel("preview", trigger)}
          />
          {tuiExpanded && (
            <figure
              className="visualTuiFigure"
              data-expanded={tuiExpanded}
              aria-label="herdr-mise TUI demo recording"
              aria-describedby="tui-demo-description"
            >
              <video
                ref={tuiVideo}
                poster="/tui-demo-poster.png"
                muted
                loop
                playsInline
                preload="metadata"
                aria-label="Recording of the herdr-mise terminal demo kitchen."
              >
                <source src="/tui-demo.mp4" type="video/mp4" />
                <source src="/tui-demo.webm" type="video/webm" />
                <track
                  kind="captions"
                  src="/tui-demo.vtt"
                  srcLang="en"
                  label="English"
                />
              </video>
              <figcaption>
                Headless recording of herdr-mise --tui using deterministic demo
                data.
              </figcaption>
              <span id="tui-demo-description" className="visualTuiDescription">
                {tuiDemoDescription}
              </span>
              <div className="visualTuiControls">
                <button type="button" onClick={props.onClosePanel}>
                  Collapse recording
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (tuiStopped && tuiVideo.current)
                      tuiVideo.current.currentTime = 0;
                    setTuiStopped(!tuiStopped);
                  }}
                >
                  {tuiStopped ? "Restart animation" : "Stop animation"}
                </button>
              </div>
            </figure>
          )}
        </>
      )}
      {!primaryPanelOpen && props.stats}
    </>
  );
}
