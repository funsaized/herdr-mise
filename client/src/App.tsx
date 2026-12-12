import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import {
  Chrome,
  ModeTreatment,
  StatsOverlay,
  type Panel,
} from "./chrome/Chrome";
import {
  KitchenScene,
  type PageMetadata,
  type SceneHit,
} from "./scene/kitchen-scene";
import { workspaceDisplayName } from "./scene/geometry";
import type { SelectionId } from "./state/store";
import { AgentWebSocketClient } from "./state/ws-client";
import { tokens } from "./theme/tokens";
import { clientStore } from "./runtime";
import { isGlobalEscape, isInteractiveKeyboardTarget } from "./keyboard";
import {
  freezerAnnouncement,
  freezerNames,
  humanStateWords,
  nextBlockedAgent,
  type SemanticAgent,
} from "./state/semantic-stations";
import { StateAnnouncementController } from "./chrome/state-announcements";
import { SemanticStationControls } from "./chrome/SemanticStationControls";

const cssTokens = {
  "--panel": tokens.chrome.panel,
  "--surface": tokens.chrome.surface,
  "--surfaceBlur": tokens.chrome.surfaceBlur,
  "--panelSoft": tokens.chrome.panelSoft,
  "--border": tokens.chrome.border,
  "--borderSoft": tokens.chrome.borderSoft,
  "--hairline": tokens.chrome.hairline[0],
  "--hairline2": tokens.chrome.hairline[1],
  "--text": tokens.chrome.text,
  "--textWarm": tokens.chrome.textWarm,
  "--textMuted": tokens.chrome.textMuted,
  "--workingText": tokens.chrome.workingText,
  "--doneText": tokens.chrome.doneText,
  "--secondary": tokens.chrome.secondary,
  "--tertiary": tokens.chrome.tertiary,
  "--tooltipSecondary": tokens.chrome.tooltipSecondary,
  "--chip": tokens.chrome.chip,
  "--buttonText": tokens.chrome.buttonText,
  "--white": tokens.white,
  "--toggleOff": tokens.chrome.toggleOff,
  "--amber": tokens.chrome.amber,
  "--tooltip": tokens.chrome.tooltip,
  "--scrim": tokens.chrome.scrim,
  "--shadow": tokens.chrome.shadow,
  "--shadowStrong": tokens.chrome.shadowStrong,
  "--shadowKnob": tokens.chrome.shadow,
  "--shadowSmall": tokens.chrome.shadow,
  "--focus": tokens.chrome.text,
  "--blocked": tokens.semantic.blocked,
  "--done": tokens.semantic.done,
  "--tungsten": tokens.semantic.tungsten,
  "--spacePanel": `${tokens.spacing.panel}px`,
  "--spaceRowSmall": `${tokens.spacing.rowSmall}px`,
  "--spaceRow": `${tokens.spacing.row}px`,
  "--radiusSmall": `${tokens.radius.small}px`,
  "--radiusTooltip": `${tokens.radius.tooltip}px`,
  "--radiusControl": `${tokens.radius.control}px`,
  "--radiusPanel": `${tokens.radius.panel}px`,
  "--fontWorld": tokens.typography.worldFamily,
  "--fontChrome": tokens.typography.chromeFamily,
  "--fontTitleSize": `${tokens.typography.title.size}px`,
  "--fontTitleWeight": tokens.typography.title.weight,
  "--fontRowLabelSize": `${tokens.typography.rowLabel.size}px`,
  "--fontRowLabelWeight": tokens.typography.rowLabel.weight,
  "--fontValueSize": `${tokens.typography.value.size}px`,
  "--fontValueWeight": tokens.typography.value.weight,
  "--fontSecondarySize": `${tokens.typography.secondary.size}px`,
  "--fontSecondaryWeight": tokens.typography.secondary.weight,
  "--fontSectionSize": `${tokens.typography.section.size}px`,
  "--fontSectionWeight": tokens.typography.section.weight,
  "--fontNumericVariant": tokens.typography.numericVariant,
  "--freezerListSpace": `${tokens.freezer.emptyPill.bottomRatio * 100}dvh`,
  "--pagerReservedHeight": `${tokens.scene.layout.pagerReservedHeight}px`,
} as CSSProperties;
const initialPage: PageMetadata = {
  totalCount: 0,
  visibleCount: 0,
  capacity: 1,
  pageIndex: 0,
  pageCount: 1,
};

function stationButtonId(button?: HTMLButtonElement | null) {
  const lifetime = button?.dataset.lifetimeId;
  return lifetime ? Number(lifetime) : button?.dataset.agentId;
}
function semanticStationButton(id: SelectionId) {
  return [
    ...document.querySelectorAll<HTMLButtonElement>(
      ".stationA11yMirror button, .freezerInspector button",
    ),
  ].find((button) => stationButtonId(button) === id);
}

export function App() {
  const host = useRef<HTMLDivElement>(null),
    sceneRef = useRef<KitchenScene | null>(null),
    pointer = useRef<[number, number] | null>(null),
    [socket] = useState(() => {
      const protocol = location.protocol === "https:" ? "wss:" : "ws:";
      return new AgentWebSocketClient(
        `${protocol}//${location.host}/ws?paneId=1`,
        clientStore,
      );
    });
  const semanticRestoreRef = useRef<HTMLButtonElement | null>(null),
    panelTrigger = useRef<HTMLElement | null>(null),
    previousSelectedIdRef = useRef(clientStore.snapshot().selectedId),
    selectedLocationRef = useRef<Pick<
      SemanticAgent,
      "id" | "name" | "paneId" | "workspace"
    > | null>(null),
    pageRef = useRef<PageMetadata>(initialPage);
  const snapshot = useSyncExternalStore(
      clientStore.subscribe,
      clientStore.snapshot,
    ),
    agents = [...snapshot.visibleAgents.values()],
    [hits, setHits] = useState<readonly SceneHit[]>([]),
    [page, setPage] = useState<PageMetadata>(initialPage),
    [hoveredId, setHoveredId] = useState<string | null>(null),
    [focusedId, setFocusedId] = useState<SelectionId | null>(null),
    [view, setView] = useState<"kitchen" | "freezer">("kitchen"),
    [panel, setPanel] = useState<Panel | null>(null),
    [statsOpen, setStatsOpen] = useState(() =>
      new URLSearchParams(location.search).has("stats"),
    ),
    [announcement, setAnnouncement] = useState(""),
    [notificationDeliveryFailed, setNotificationDeliveryFailed] =
      useState(false);
  const [rendererFailed, setRendererFailed] = useState(false);
  if (panel && snapshot.selectedId !== null) setPanel(null);
  const selected =
    typeof snapshot.selectedId === "string"
      ? snapshot.visibleAgents.get(snapshot.selectedId)
      : undefined;
  useEffect(() => {
    const previous = selectedLocationRef.current;
    selectedLocationRef.current = selected ?? null;
    if (
      selected &&
      previous?.id === selected.id &&
      (previous.paneId !== selected.paneId ||
        previous.workspace !== selected.workspace)
    )
      setAnnouncement(
        `${selected.name} moved to ${workspaceDisplayName(selected.workspace)}${selected.paneId ? `, pane ${selected.paneId}` : ""}`,
      );
  }, [selected]);
  useEffect(() => {
    const controller = new StateAnnouncementController(
      clientStore,
      setAnnouncement,
      undefined,
      setNotificationDeliveryFailed,
    );
    return () => controller.destroy();
  }, []);
  useEffect(() => {
    if (!host.current) return;
    const scene = new KitchenScene(clientStore, host.current, {
      onHitLayout: (next) => {
        setHits(next);
        // The waiting line can advance under a stationary pointer.
        if (pointer.current) {
          const hit = scene.hitTest(...pointer.current);
          setHoveredId((active) =>
            active && hit?.kind === "station" ? hit.id : null,
          );
        }
      },
      onPageLayout: (next) => {
        if (
          pageRef.current.totalCount > 0 &&
          pageRef.current.pageIndex !== next.pageIndex
        )
          setAnnouncement(
            `Kitchen page ${next.pageIndex + 1} of ${next.pageCount}, ${next.visibleCount} of ${next.totalCount} cooks shown`,
          );
        pageRef.current = next;
        setPage(next);
      },
    });
    sceneRef.current = scene;
    if (new URLSearchParams(location.search).has("stats"))
      Object.defineProperty(window, "__miseSceneMetrics", {
        configurable: true,
        value: () => scene.metrics(),
      });
    let mounted = true;
    void scene.init().catch(() => {
      if (mounted) setRendererFailed(true);
    });
    socket.start();
    return () => {
      mounted = false;
      socket.stop();
      scene.destroy();
      delete (window as Window & { __miseSceneMetrics?: unknown })
        .__miseSceneMetrics;
      sceneRef.current = null;
    };
  }, [socket]);
  // A room's buttons exist only after React commits the view change.
  const focusOnEntry = useEffectEvent(() => {
    if (focusedId !== null) semanticStationButton(focusedId)?.focus();
  });
  useLayoutEffect(() => {
    sceneRef.current?.setView(view);
    focusOnEntry();
  }, [view]);
  useLayoutEffect(() => {
    sceneRef.current?.focus(focusedId);
  }, [focusedId]);
  const boardEntries = snapshot.board,
    endedNames = view === "freezer" ? freezerNames(boardEntries) : [],
    stations = new Map(
      hits
        .filter((hit) => hit.kind === "station")
        .map((hit, index) => [hit.id, { hit, index }]),
    ),
    blockedAgents = snapshot.blocked,
    visibleBlocked = blockedAgents.filter((agent) =>
      stations.has(agent.id),
    ).length,
    visibleSpirits = hits.filter((hit) => hit.kind === "spirit").length,
    kitchenControls = (
      page.pageCount === 1
        ? [...agents].sort(
            (left, right) =>
              (stations.get(left.id)?.index ?? Number.MAX_SAFE_INTEGER) -
              (stations.get(right.id)?.index ?? Number.MAX_SAFE_INTEGER),
          )
        : agents
    ).map((agent) => {
      const hit = stations.get(agent.id)?.hit;
      return hit ? { ...agent, blockedPlacement: hit.blockedPlacement } : agent;
    }),
    boardControls = boardEntries.filter((entry) =>
      hits.some((hit) => hit.kind === "board" && hit.id === entry.id),
    ),
    controlIds: SelectionId[] =
      view === "freezer"
        ? []
        : [
            ...kitchenControls.map((agent) => agent.id),
            ...boardControls.map((entry) => entry.id),
          ],
    preview = focusedId ?? hoveredId,
    tooltip =
      !panel && snapshot.selectedId === null && typeof preview === "string"
        ? stations.get(preview)?.hit
        : undefined,
    tooltipAgentId = tooltip?.id ?? null;
  // A removed or filtered button can disappear without firing blur.
  if (
    focusedId !== null &&
    (view === "kitchen"
      ? !controlIds.includes(focusedId)
      : !boardEntries.some((entry) => entry.id === focusedId))
  )
    setFocusedId(null);
  const clearFocus = () => {
    setHoveredId(null);
    setFocusedId(null);
  };
  const focusSemantic = useCallback((id: SelectionId) => {
    setHoveredId(null);
    setFocusedId(id);
    semanticStationButton(id)?.focus();
  }, []);
  // The next target owns focus. Don't restore the panel's old opener.
  const dismiss = () => {
    panelTrigger.current = null;
    semanticRestoreRef.current = null;
    previousSelectedIdRef.current = null;
    setPanel(null);
    clientStore.select(null);
  };
  const nextBlocked = () => {
    if (snapshot.mode !== "live" && snapshot.mode !== "demo") return;
    const next = nextBlockedAgent(
      blockedAgents,
      focusedId ?? snapshot.selectedId,
    );
    if (!next) return;
    dismiss();
    if (view === "freezer") {
      setView("kitchen");
      setFocusedId(next.id);
    } else focusSemantic(next.id);
  };
  const closePanel = () => {
    setPanel(null);
    panelTrigger.current?.focus();
    panelTrigger.current = null;
  };
  const keyboard = useEffectEvent((event: KeyboardEvent) => {
    if (snapshot.mode === "disconnected") return;
    if (isGlobalEscape(event)) {
      if (document.getElementById("source-help")?.getClientRects().length)
        return;
      if (panel) closePanel();
      else if (snapshot.selectedId) clientStore.select(null);
      else if (view === "freezer") {
        setFocusedId(null);
        setView("kitchen");
        setAnnouncement("Kitchen");
        document
          .querySelector<HTMLButtonElement>(".settingsTrigger.freezerTrigger")
          ?.focus();
      } else clearFocus();
      return;
    }
    const target = event.target instanceof Element ? event.target : null;
    const semanticNav = target?.closest(".stationA11yMirror");
    const interactive = isInteractiveKeyboardTarget(target) && !semanticNav;
    if (
      event.key.toLowerCase() === "b" &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      (!interactive ||
        target?.closest(
          ".chromeTools > button, .serviceRecap > summary, .freezerInspector button, .blockedAction, .revealCleared",
        ))
    ) {
      event.preventDefault();
      nextBlocked();
      return;
    }
    if (interactive) return;
    if (event.key === "Tab" && semanticNav) return clearFocus();
    if (event.key.toLowerCase() === "s" && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      setStatsOpen((value) => !value);
      return;
    }
    if (!controlIds.length) return;
    if (
      ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(event.key)
    ) {
      event.preventDefault();
      const direction =
          event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1,
        currentId =
          event.target instanceof Element
            ? stationButtonId(event.target.closest<HTMLButtonElement>("button"))
            : undefined,
        index = currentId ? controlIds.indexOf(currentId) : -1,
        nextIndex =
          index < 0
            ? direction > 0
              ? 0
              : controlIds.length - 1
            : (index + direction + controlIds.length) % controlIds.length,
        next = controlIds[nextIndex]!;
      focusSemantic(next);
      return;
    }
    if (event.key === "Enter" && focusedId) {
      // Native semantic buttons own activation and remember their trigger.
      // Handling Enter here as well clears it before Chrome/WebKit click.
      if (semanticNav) return;
      semanticRestoreRef.current = null;
      clientStore.select(focusedId);
    }
  });
  useLayoutEffect(() => {
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, []);
  useEffect(() => {
    if (snapshot.selectedId !== null) panelTrigger.current = null;
    else if (previousSelectedIdRef.current !== null && !panelTrigger.current) {
      const target = semanticRestoreRef.current;
      const id = stationButtonId(target);
      if (target?.isConnected && id !== undefined) focusSemantic(id);
      else if (target?.isConnected) target.focus();
      else
        document
          .querySelector<HTMLButtonElement>(
            target
              ? ".settingsTrigger.freezerTrigger"
              : ".settingsTrigger:not(.freezerTrigger)",
          )
          ?.focus();
      semanticRestoreRef.current = null;
    }
    previousSelectedIdRef.current = snapshot.selectedId;
  }, [snapshot.selectedId, focusSemantic]);
  const pointerHit = (event: React.PointerEvent<HTMLDivElement>) => {
    pointer.current = null;
    const target = event.target;
    if (!(target instanceof Element)) return;
    // The visible tip belongs to its station, even over another cook.
    if (target.closest(".stationTooltip")) return tooltip;
    if (!host.current?.contains(target)) return;
    const bounds = host.current.getBoundingClientRect();
    pointer.current = [event.clientX - bounds.left, event.clientY - bounds.top];
    return sceneRef.current?.hitTest(...pointer.current);
  };
  const openDetails = (id: SelectionId, trigger: HTMLButtonElement | null) => {
    semanticRestoreRef.current = trigger;
    setFocusedId(id);
    clientStore.select(id);
  };
  const openPanel = (next: Panel, trigger: HTMLElement) => {
    semanticRestoreRef.current = null;
    panelTrigger.current = trigger;
    clientStore.select(null);
    setFocusedId(null);
    setPanel(next);
  };
  const toggleFreezer = () => {
    clientStore.select(null);
    if (view === "kitchen") {
      setView("freezer");
      setFocusedId(boardEntries.at(-1)?.id ?? null);
    } else {
      setView("kitchen");
      setFocusedId(null);
      setAnnouncement("Kitchen");
    }
  };
  const disconnected = snapshot.mode === "disconnected";
  const canvasClass = `canvasHost${panel === "settings" ? " dimmed" : ""}${disconnected ? " disconnected" : ""}`;
  return (
    <main
      className="appShell"
      data-panel={panel}
      style={cssTokens}
      onPointerDownCapture={(event) => {
        const target = event.target;
        if (
          disconnected ||
          !(target instanceof Element) ||
          target.closest(
            ".panel, .serviceRecap > div, .visualTuiFigure, .visualExplorer",
          ) ||
          panelTrigger.current?.contains(target)
        )
          return;
        dismiss();
      }}
    >
      <div
        inert={disconnected}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          const hit = pointerHit(event);
          if (hit) {
            event.preventDefault();
            openDetails(hit.id, semanticStationButton(hit.id) ?? null);
          } else if (
            event.target instanceof Node &&
            host.current?.contains(event.target)
          )
            clearFocus();
        }}
        onPointerMove={(event) => {
          const hit = pointerHit(event);
          setHoveredId(hit?.kind === "station" ? hit.id : null);
        }}
        onPointerLeave={() => setHoveredId(null)}
      >
        <div
          ref={host}
          hidden={rendererFailed}
          className={canvasClass}
          aria-label={`Agent state ${view} scene`}
        />
        {view === "kitchen" && (
          <SemanticStationControls
            agents={kitchenControls}
            fallback={rendererFailed}
            board={boardControls}
            tooltipAgentId={tooltipAgentId}
            page={page}
            blockedTotal={blockedAgents.length}
            blockedVisible={visibleBlocked}
            onPreviousPage={() => sceneRef.current?.previousPage()}
            onNextPage={() => sceneRef.current?.nextPage()}
            onFocus={setFocusedId}
            onSelect={openDetails}
          />
        )}
        {view === "freezer" && (
          <nav className="freezerInspector" aria-label="Ended chefs">
            {boardEntries.length === 0 ? (
              <p>No ended sessions</p>
            ) : (
              boardEntries
                .map((entry, index) => (
                  <button
                    key={entry.id}
                    type="button"
                    data-agent-id={entry.sourceId}
                    data-lifetime-id={entry.id}
                    aria-current={
                      snapshot.selectedId === entry.id ? "true" : undefined
                    }
                    aria-label={`${endedNames[index]}, retained ${index + 1} of ${boardEntries.length}, ${humanStateWords.ended}, open details`}
                    onClick={(event) =>
                      openDetails(entry.id, event.currentTarget)
                    }
                  >
                    {endedNames[index]}
                  </button>
                ))
                .reverse()
            )}
          </nav>
        )}
        <div className="chromeLayer">
          <Chrome
            store={clientStore}
            tooltipAgentId={tooltipAgentId}
            focusedId={focusedId}
            hits={hits}
            panel={panel}
            notificationDeliveryFailed={notificationDeliveryFailed}
            stats={
              statsOpen && (
                <StatsOverlay
                  socket={socket}
                  drawCalls={() => sceneRef.current?.drawCalls ?? 0}
                />
              )
            }
            onClosePanel={closePanel}
            onOpenPanel={openPanel}
            view={view}
            onToggleFreezer={toggleFreezer}
            onNextBlocked={nextBlocked}
          />
        </div>
        <div
          className="liveRegion"
          aria-label="Agent state announcements"
          aria-live="polite"
          aria-atomic="true"
        >
          {view === "freezer"
            ? freezerAnnouncement(visibleSpirits, boardEntries.length)
            : announcement}
        </div>
      </div>
      <ModeTreatment
        mode={snapshot.mode}
        sourceStatus={snapshot.sourceStatus}
        sourceDiagnostic={snapshot.sourceDiagnostic}
        disconnectReason={snapshot.disconnectReason}
        lastUpdateAt={clientStore.lastUpdateAt}
        inactiveScope={
          snapshot.scope?.unavailable || snapshot.count === 0
            ? snapshot.scope
            : null
        }
        intentionalPreview={import.meta.env.MODE === "visual"}
      />
    </main>
  );
}
