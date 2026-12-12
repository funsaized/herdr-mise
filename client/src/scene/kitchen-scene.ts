import {
  Application,
  type WebGLRenderer,
  CanvasTextMetrics,
  CanvasTextPipe,
  CanvasTextSystem,
  Container,
  extensions,
  Graphics,
  GraphicsContextSystem,
  GraphicsPipe,
  Text,
  TextureStyle,
  Ticker,
} from "pixi.js";
import {
  escalationStage,
  type ObservedAgent,
  type AgentStore,
  type BoardEntry,
  type SelectionId,
  type StoreEvent,
} from "../state/store";
import { paletteIndex, resolveTheme, type ResolvedTheme } from "../theme/theme";
import { tokens } from "../theme/tokens";
import {
  computeFreezerLayout,
  computeLayout,
  reconcileStationSlots,
  stationNameSize,
  type FreezerLayout,
  type Rect,
  type SceneLayout,
} from "./layout";
import { ParticlePool } from "./particles";
import { TransitionEngine } from "./transition";
import {
  drawIdlePose,
  drawPrepPose,
  drawStatePose,
  idleAnimationFrame,
  idlePoseIsAnimated,
  IdlePoseAssignments,
  prepFrameInterval,
  reducedIdlePoseSample,
  sampleIdlePose,
  samplePrepPose,
  type IdlePose,
} from "./idle-poses";
import {
  reducedMotionPreference,
  type ReducedMotionPreference,
} from "../runtime";
import {
  blockedPlacements,
  compactPixelText,
  donePlateGeometry,
  doorGeometry,
  passBellGeometry,
  sceneIdentityHash,
  stationName,
  stationStatus,
  stationCollisionIds,
  stationTicketGeometry,
  type BlockedPlacement,
} from "./geometry";

import {
  busserSweepSample,
  sceneContinuousMotion,
  sceneDiscreteWakeDelay,
} from "./lifecycle";

export type SceneHit = { rect: Rect } & (
  | { kind: "station"; id: string; blockedPlacement?: BlockedPlacement }
  | { kind: "board" | "spirit"; id: number; blockedPlacement?: never }
);
export interface PageMetadata {
  totalCount: number;
  visibleCount: number;
  capacity: number;
  pageIndex: number;
  pageCount: number;
}
export interface KitchenSceneOptions {
  onHitLayout?: (hits: readonly SceneHit[]) => void;
  onPageLayout?: (page: PageMetadata) => void;
  systemDark?: MediaQueryList;
  reducedMotion?: ReducedMotionPreference;
}
type TextBounds = Rect & { text: string };
function textBounds(label: Text): TextBounds {
  const { x, y, width, height } = label.getBounds();
  return { x, y, width, height, text: label.text };
}
export interface SceneMetrics {
  renderCount: number;
  rafCount: number;
  drawCalls: number;
  stationRebuilds: number;
  stationDisposals: number;
  idlePoses: Record<string, IdlePose>;
  stationVisuals: Record<
    string,
    { accent: string; idlePose: IdlePose | null; prepStep: 0 | 1 | null }
  >;
  spiritAccents: Record<string, string>;
  spiritPoseBounds: Record<string, Rect>;
  stationCells: Record<string, Rect>;
  stationNameBounds: Record<string, TextBounds>;
  stationStatusBounds: Record<string, TextBounds>;
  activeFocusBounds: Record<string, Rect>;
  activeFocusCornerSizes: Record<string, number>;
  blockedPlacements: Record<
    string,
    BlockedPlacement & {
      timerText: TextBounds;
      exiting: boolean;
      ticketText: TextBounds | null;
      stubText: TextBounds | null;
    }
  >;
  blockedIndicators: number;
  escalationBlockedAgents: number;
  page: PageMetadata & { visibleIds: readonly string[] };
  stateIndicators: Record<string, number>;
  endedEntries: number;
  view: "kitchen" | "freezer";
  visibleSpirits: number;
  board: {
    headers: string[];
    frame: Rect | null;
    rows: { id: number; text: string[]; rect: Rect }[];
    strokedIds: number[];
  };
  atmosphere: {
    window: number;
    shelf: number;
    pass: number;
    workingContact: number;
    freezerAccents: number;
  };
  materials: {
    wallPlanes: number;
    floorSeams: number;
    fixtureShadows: number;
    passEdges: number;
    stationGroundings: number;
  };
  motion: {
    reduced: boolean;
    activeParticles: number;
    activeTransitions: number;
    activeBusserSweeps: number;
    continuous: boolean;
    preferenceChanges: number;
  };
}
export const BOARD_HEADERS = ["COOK", "MISE TIME"] as const;
export function boardPaintStrings(entry: Pick<BoardEntry, "name" | "session">) {
  return [
    entry.name.toUpperCase(),
    entry.session.runtimeMs === 0
      ? "—"
      : formatElapsed(entry.session.runtimeMs),
  ] as const;
}
interface StationView {
  node: Container;
  staticBody: Graphics;
  dynamicBody: Graphics;
  selection: Graphics;
  selectionCornerSize: number | null;
  name: Text;
  label: Text;
  timer: Text;
  ticket: Text;
  stub: Text;
  staticSignature: string;
  dynamicSignature: string;
}
function sameIds(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}
const worldText = (fill: string, fontSize: number) => ({
  fontFamily: tokens.typography.worldFamily,
  fontSize,
  fill,
  align: "center" as const,
});
extensions.add(
  GraphicsPipe,
  GraphicsContextSystem,
  CanvasTextPipe,
  CanvasTextSystem,
);

const MOTION_INTERVAL_MS = 125;

export class KitchenScene {
  readonly app = new Application<WebGLRenderer>();
  readonly particles = new ParticlePool();
  readonly transitions = new TransitionEngine();
  private frame: number | null = null;
  private wakeTimer: number | null = null;
  private pending: "stations" | "render" = "stations";
  private renderCount = 0;
  private rafCount = 0;
  private readonly renderFrame = () => {
    this.frame = null;
    this.rafCount++;
    if (!this.canRun()) return;
    const now = performance.now();
    if (this.view === "kitchen") this.updateEffects(now);
    if (this.pending === "stations") this.drawStations(now);
    this.drawCalls = 0;
    Ticker.system.update(now);
    this.app.render();
    this.renderCount++;
    this.waitForMotion();
  };
  private room = new Container();
  private stationLayer = new Container();
  private particleLayer = new Graphics();
  private escalationLayer = new Container();
  private escalationGraphic = new Graphics();
  private escalationSignature = "";
  private escalationBlockedAgents = 0;
  private busserLayer = new Container();
  private readonly busserSweeps = new Map<
    string,
    { rect: Rect; startedAt: number; graphic: Graphics }
  >();
  private boardLayer = new Container();
  private stationViews = new Map<string, StationView>();
  private stationRebuilds = 0;
  private stationDisposals = 0;
  private readonly idlePoses = new IdlePoseAssignments();
  private readonly stationVisuals: SceneMetrics["stationVisuals"] = {};
  private spiritAccents: SceneMetrics["spiritAccents"] = {};
  private spiritPoseBounds: SceneMetrics["spiritPoseBounds"] = {};
  private readonly retainedBlocked = new Map<string, BlockedPlacement>();
  private hits: SceneHit[] = [];
  private lastHitSignature = "";
  private lastPageSignature = "";
  private requestedPage = 0;
  private focusedId: SelectionId | null = null;
  private lastTheme: ResolvedTheme | null = null;
  private lastAtmosphere: boolean | null = null;
  private boardSelection: number | null = null;
  private boardMetrics: SceneMetrics["board"] = {
    headers: [],
    frame: null,
    rows: [],
    strokedIds: [],
  };
  private atmosphereMetrics: SceneMetrics["atmosphere"] = {
    window: 0,
    shelf: 0,
    pass: 0,
    workingContact: 0,
    freezerAccents: 0,
  };
  private materialMetrics: Omit<
    SceneMetrics["materials"],
    "stationGroundings"
  > = {
    wallPlanes: 0,
    floorSeams: 0,
    fixtureShadows: 0,
    passEdges: 0,
  };
  private layout!: SceneLayout;
  private stationSlots: (string | null)[] = [];
  private freezerLayout: FreezerLayout | null = null;
  private view: "kitchen" | "freezer" = "kitchen";
  private lastLiveIds: readonly string[] = [];
  private lastBoard: readonly BoardEntry[] = [];
  private collisionIds = new Set<string>();
  private unsubscribe: (() => void) | null = null;
  private unsubscribeEvents: (() => void) | null = null;
  private unsubscribeMotion: (() => void) | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private visibleHandler = () => this.onVisibility();
  private themeHandler = () => this.redraw();
  private lastSteam = new Map<string, number>();
  private lastVisualUpdate = 0;
  private destroyed = false;
  drawCalls = 0;
  private reducedMotion: boolean;
  private preferenceChanges = 0;
  private systemDark: MediaQueryList;
  private motionPreference: ReducedMotionPreference;
  constructor(
    private store: AgentStore,
    private host: HTMLElement,
    private options: KitchenSceneOptions = {},
  ) {
    this.systemDark =
      options.systemDark ?? matchMedia("(prefers-color-scheme: dark)");
    this.motionPreference = options.reducedMotion ?? reducedMotionPreference;
    this.reducedMotion = this.motionPreference.current();
  }
  async init() {
    // This page owns one Pixi scene. Run its maintenance on actual draws,
    // so idle and hidden kitchens need no background animation loop.
    Ticker.system.autoStart = false;
    TextureStyle.defaultOptions.scaleMode = "nearest";
    // Pixi caches text measurements. Load the kitchen font before the
    // first draw so labels and their hit boxes use the same glyphs.
    await Promise.all([
      document.fonts
        .load(`10px ${tokens.typography.worldFamily}`)
        .catch(() => {}),
      this.app.init({
        width: this.host.clientWidth || innerWidth,
        height: this.host.clientHeight || innerHeight,
        antialias: false,
        // Only WebGL has the registered pipes. Otherwise use the agent list.
        preference: ["webgl"],
        resolution: devicePixelRatio || 1,
        autoStart: false,
        skipExtensionImports: true,
      }),
    ]);
    if (this.destroyed) {
      this.app.destroy(true);
      return;
    }
    this.app.canvas.className = "sceneCanvas";
    this.host.appendChild(this.app.canvas);
    this.app.stage.addChild(
      this.room,
      this.stationLayer,
      this.particleLayer,
      this.escalationLayer,
      this.busserLayer,
    );
    this.escalationLayer.addChild(this.escalationGraphic);
    this.instrumentDrawCalls();
    // Pixi 8.23 returns textures to the pool but leaves the old text keys
    // set to null. Include that table in Pixi's own periodic sweep.
    const { canvasText, gc } = this.app.renderer;
    if ("_activeTextures" in canvasText)
      gc.addCollection(canvasText, "_activeTextures", "hash");
    this.unsubscribe = this.store.subscribe((change) => {
      if (change.type === "kitchen") this.reconcile();
      else if (
        change.type === "station" &&
        this.view === "kitchen" &&
        this.layout?.visibleIds.includes(change.agentId)
      )
        this.invalidate();
    });
    this.unsubscribeEvents = this.store.onEvent((event) =>
      this.onStoreEvent(event),
    );
    this.unsubscribeMotion = this.motionPreference.subscribe((reduced) =>
      this.onMotionPreference(reduced),
    );
    this.resizeObserver = new ResizeObserver(() => this.redraw());
    this.resizeObserver.observe(this.host);
    document.addEventListener("visibilitychange", this.visibleHandler);
    this.systemDark.addEventListener("change", this.themeHandler);
    this.reconcile(true);
  }
  destroy() {
    this.destroyed = true;
    this.unsubscribe?.();
    this.unsubscribeEvents?.();
    this.unsubscribeMotion?.();
    this.unsubscribe = null;
    this.unsubscribeEvents = null;
    this.unsubscribeMotion = null;
    this.resizeObserver?.disconnect();
    document.removeEventListener("visibilitychange", this.visibleHandler);
    this.systemDark.removeEventListener("change", this.themeHandler);
    this.suspend();
    this.particles.releaseAll();
    if (this.app.renderer) this.app.destroy(true);
  }
  hitTest(x: number, y: number) {
    // Browsers can report whole pixels for a fractional layout. Assign
    // each shared edge to the station that starts there.
    const contains = (box: Rect) =>
      x >= Math.floor(box.x) &&
      y >= Math.floor(box.y) &&
      x < Math.floor(box.x + box.width) &&
      y < Math.floor(box.y + box.height);
    return this.hits.find(
      ({ rect, blockedPlacement: placement }) =>
        contains(rect) ||
        (placement?.kind === "pass" &&
          (contains(placement.cookBounds) || contains(placement.ticket))),
    );
  }
  focus(id: SelectionId | null) {
    if (this.focusedId === id) {
      if (typeof id === "string") this.reveal(id);
      return;
    }
    this.focusedId = id;
    if (typeof id === "string" && this.reveal(id)) return;
    if (this.layout && this.view === "kitchen") {
      destroyChildren(this.boardLayer);
      this.drawBoard(paletteIndex(this.resolvedTheme()));
      this.layoutChanged();
    } else if (this.view === "freezer") {
      this.redraw();
    }
  }
  setView(view: "kitchen" | "freezer") {
    if (this.view === view) return;
    this.view = view;
    this.redraw();
  }
  previousPage() {
    this.setPage(this.requestedPage - 1);
  }
  nextPage() {
    this.setPage(this.requestedPage + 1);
  }
  reveal(id: string) {
    if (!this.layout || this.view !== "kitchen") return false;
    const index = this.stationSlots.filter((slot) => slot !== null).indexOf(id);
    return index >= 0 && this.setPage(Math.floor(index / this.layout.capacity));
  }
  private setPage(page: number) {
    if (
      !this.layout ||
      this.view !== "kitchen" ||
      page === this.layout.pageIndex ||
      page < 0 ||
      page >= this.layout.pageCount
    )
      return false;
    this.requestedPage = page;
    this.redraw();
    return true;
  }
  metrics(): SceneMetrics {
    const idlePoses: Record<string, IdlePose> = {},
      stateIndicators: Record<string, number> = {},
      stationCells: Record<string, Rect> = {},
      stationNameBounds: Record<string, TextBounds> = {},
      stationStatusBounds: Record<string, TextBounds> = {},
      blockedPlacements: SceneMetrics["blockedPlacements"] = {},
      activeFocusBounds: Record<string, Rect> = {},
      activeFocusCornerSizes: Record<string, number> = {},
      snapshot = this.store.snapshot(),
      agents = [...snapshot.visibleAgents.values()];
    for (const agent of agents) {
      const pose = this.idlePoses.get(agent.id);
      if (agent.state === "idle" && pose) idlePoses[agent.id] = pose;
      const state = agent.stateKnown === false ? "unknown" : agent.state;
      stateIndicators[state] = (stateIndicators[state] ?? 0) + 1;
    }
    for (const station of this.layout?.stations ?? []) {
      const view = this.stationViews.get(station.id);
      if (!view) continue;
      stationCells[station.id] = {
        x: station.x,
        y: station.y,
        width: station.width,
        height: station.height,
      };
      stationNameBounds[station.id] = textBounds(view.name);
      stationStatusBounds[station.id] = textBounds(view.label);
      const placement = this.retainedBlocked.get(station.id);
      if (this.stationLayer.visible && placement)
        blockedPlacements[station.id] = {
          ...placement,
          exiting: !view.timer.visible,
          timerText: textBounds(view.timer),
          ticketText: view.ticket.visible ? textBounds(view.ticket) : null,
          stubText: view.stub.visible ? textBounds(view.stub) : null,
        };
      if (this.stationLayer.visible && view.selectionCornerSize !== null) {
        const focus = view.selection.getBounds();
        activeFocusBounds[station.id] = {
          x: focus.x,
          y: focus.y,
          width: focus.width,
          height: focus.height,
        };
        activeFocusCornerSizes[station.id] = view.selectionCornerSize;
      }
    }
    const activeParticles = this.particles.activeCount,
      activeTransitions = this.transitions.activeCount(),
      activeBusserSweeps = this.busserSweeps.size,
      blockedIndicators = snapshot.blocked.length;
    return {
      renderCount: this.renderCount,
      rafCount: this.rafCount,
      drawCalls: this.drawCalls,
      stationRebuilds: this.stationRebuilds,
      stationDisposals: this.stationDisposals,
      idlePoses,
      stationVisuals: { ...this.stationVisuals },
      spiritAccents: { ...this.spiritAccents },
      spiritPoseBounds: { ...this.spiritPoseBounds },
      stationCells,
      stationNameBounds,
      stationStatusBounds,
      activeFocusBounds,
      activeFocusCornerSizes,
      blockedPlacements,
      blockedIndicators,
      escalationBlockedAgents: this.escalationBlockedAgents,
      page: {
        ...this.pageMetadata(),
        visibleIds: this.layout?.visibleIds ?? [],
      },
      stateIndicators,
      endedEntries: snapshot.board.length,
      view: this.view,
      visibleSpirits: this.freezerLayout?.spirits.length ?? 0,
      board: this.boardMetrics,
      atmosphere: this.atmosphereMetrics,
      materials: {
        ...this.materialMetrics,
        stationGroundings:
          this.view === "kitchen" ? (this.layout?.stations.length ?? 0) : 0,
      },
      motion: {
        reduced: this.reducedMotion,
        activeParticles,
        activeTransitions,
        activeBusserSweeps,
        continuous: this.view === "kitchen" && this.hasContinuousMotion(),
        preferenceChanges: this.preferenceChanges,
      },
    };
  }
  resolvedTheme(): ResolvedTheme {
    return resolveTheme(
      this.store.snapshot().settings.theme,
      this.systemDark.matches,
    );
  }
  private reconcile(force = false) {
    const snapshot = this.store.snapshot();
    this.idlePoses.retain(snapshot.agents);
    if (this.reducedMotion || !this.atmosphereHasWork(snapshot)) {
      this.lastSteam.clear();
      this.particles.releaseAll();
      this.drawParticles();
    }
    if (document.hidden) {
      this.suspend();
      return;
    }
    if (snapshot.mode === "disconnected") this.suspend();
    if (force) {
      this.transitions.reconcile();
      this.retainedBlocked.clear();
    }
    this.collisionIds = stationCollisionIds([
      ...snapshot.visibleAgents.values(),
    ]);
    const liveIds = [...snapshot.visibleAgents.keys()],
      boardSelection =
        typeof snapshot.selectedId === "number" ? snapshot.selectedId : null;
    if (
      !this.layout ||
      !sameIds(liveIds, this.lastLiveIds) ||
      snapshot.board !== this.lastBoard ||
      boardSelection !== this.boardSelection ||
      this.lastTheme !== this.resolvedTheme() ||
      this.lastAtmosphere !== snapshot.settings.atmosphere
    )
      this.redraw(liveIds);
    else this.invalidate();
  }
  private redraw(liveIds = [...this.store.snapshot().visibleAgents.keys()]) {
    if (!this.app.renderer) return;
    const snapshot = this.store.snapshot();
    this.lastTheme = this.resolvedTheme();
    this.lastAtmosphere = snapshot.settings.atmosphere;
    this.lastLiveIds = liveIds;
    this.lastBoard = snapshot.board;
    this.boardSelection =
      typeof snapshot.selectedId === "number" ? snapshot.selectedId : null;
    const width = this.host.clientWidth || innerWidth,
      height = this.host.clientHeight || innerHeight,
      nextSlots = reconcileStationSlots(this.stationSlots, liveIds);
    let nextLayout = computeLayout(
      width,
      height,
      nextSlots,
      this.requestedPage,
    );
    const occupiedIds = nextSlots.filter((id): id is string => id !== null),
      anchor = [this.focusedId, snapshot.selectedId].find(
        (id): id is string =>
          typeof id === "string" && occupiedIds.includes(id),
      );
    if (
      anchor &&
      this.layout?.pageIndex === this.requestedPage &&
      this.layout.visibleIds.includes(anchor) &&
      !nextLayout.visibleIds.includes(anchor)
    )
      nextLayout = computeLayout(
        width,
        height,
        nextSlots,
        Math.floor(occupiedIds.indexOf(anchor) / nextLayout.capacity),
      );
    this.requestedPage = nextLayout.pageIndex;
    const resized =
      this.app.screen.width !== width || this.app.screen.height !== height;
    if (
      this.layout &&
      (resized ||
        nextSlots.length !== this.stationSlots.length ||
        !sameIds(this.layout.visibleIds, nextLayout.visibleIds))
    ) {
      this.transitions.reconcile();
      this.retainedBlocked.clear();
    }
    // A departing cook can finish the sweep only while its station is vacant.
    for (const [id, { rect }] of this.busserSweeps) {
      if (
        resized ||
        this.view !== "kitchen" ||
        snapshot.visibleAgents.has(id) ||
        nextLayout.stations.some(
          (station) =>
            station.x < rect.x + rect.width &&
            rect.x < station.x + station.width &&
            station.y < rect.y + rect.height &&
            rect.y < station.y + station.height,
        )
      )
        this.finishSweep(id);
    }
    this.stationSlots = nextSlots;
    this.layout = nextLayout;
    this.publishPage();
    if (resized) this.app.renderer.resize(width, height);
    const kitchen = this.view === "kitchen";
    this.stationLayer.visible = kitchen;
    this.particleLayer.visible = kitchen;
    this.escalationLayer.visible = kitchen;
    this.busserLayer.visible = kitchen;
    this.atmosphereMetrics = {
      window: 0,
      shelf: 0,
      pass: 0,
      workingContact: 0,
      freezerAccents: 0,
    };
    // Only objects in the room being painted can receive a click.
    this.hits = [];
    this.spiritAccents = {};
    this.spiritPoseBounds = {};
    this.materialMetrics = {
      wallPlanes: 0,
      floorSeams: 0,
      fixtureShadows: 0,
      passEdges: 0,
    };
    if (kitchen) {
      this.freezerLayout = null;
      this.drawRoom();
    } else {
      this.particles.releaseAll();
      this.freezerLayout = computeFreezerLayout(
        width,
        height,
        snapshot.board.map((entry) => entry.id),
      );
      this.drawFreezer();
    }
    this.layoutChanged();
  }
  private drawFreezer() {
    const layout = this.freezerLayout;
    if (!layout) return;
    const index = paletteIndex(this.resolvedTheme()),
      g = new Graphics();
    destroyChildren(this.room);
    g.rect(0, 0, layout.room.width, layout.room.height)
      .fill(tokens.scene.steel[2][index])
      .rect(
        layout.inner.x,
        layout.inner.y,
        layout.inner.width,
        layout.inner.height,
      )
      .fill(tokens.scene.steel[0][index])
      .rect(
        layout.floor.x,
        layout.floor.y,
        layout.floor.width,
        layout.floor.height,
      )
      .fill(tokens.freezer.floor[index]);
    const stockFill = {
      meat: tokens.freezer.meat,
      crate: tokens.freezer.crate,
      produce: tokens.freezer.produce,
      sack: tokens.scene.coat[index],
    } as const;
    const cube = tokens.freezer.cubes,
      cubeSize = cube.size,
      cubeGap = cube.gap;
    for (const stack of cube.stacks) {
      const originX = layout.floor.x + stack.x * layout.floor.width,
        originY = layout.floor.y + stack.y * layout.floor.height;
      stack.cols.forEach((height, col) => {
        for (let level = 0; level < height; level++)
          g.rect(
            originX + col * (cubeSize + cubeGap),
            originY - (level + 1) * (cubeSize + cubeGap),
            cubeSize,
            cubeSize,
          ).fill({
            color: tokens.freezer.ice[index],
            alpha: level % 2 ? 0.7 : 0.95,
          });
      });
    }
    g.rect(
      layout.door.x - tokens.freezer.door.frame,
      layout.door.y - tokens.freezer.door.frame,
      layout.door.width + tokens.freezer.door.frame * 2,
      layout.door.height + tokens.freezer.door.frame * 2,
    )
      .fill(tokens.scene.ink)
      .rect(layout.door.x, layout.door.y, layout.door.width, layout.door.height)
      .fill(tokens.scene.steel[1][index])
      .rect(
        layout.door.x + tokens.freezer.door.panelInset,
        layout.door.y + tokens.freezer.door.panelInset,
        layout.door.width - tokens.freezer.door.panelInset * 2,
        layout.door.height - tokens.freezer.door.panelInset * 2,
      )
      .stroke({
        color: tokens.scene.steel[2][index],
        width: tokens.freezer.door.panelStroke,
      })
      .rect(
        layout.door.x + tokens.freezer.door.hinge.x,
        layout.door.y + tokens.freezer.door.hinge.top,
        tokens.freezer.door.hinge.width,
        tokens.freezer.door.hinge.height,
      )
      .fill(tokens.scene.ink)
      .rect(
        layout.door.x + tokens.freezer.door.hinge.x,
        layout.door.y + layout.door.height - tokens.freezer.door.hinge.bottom,
        tokens.freezer.door.hinge.width,
        tokens.freezer.door.hinge.height,
      )
      .fill(tokens.scene.ink)
      .rect(
        layout.door.x + layout.door.width - tokens.freezer.door.latch.right,
        layout.door.y + layout.door.height / 2,
        tokens.freezer.door.latch.width,
        tokens.freezer.door.latch.height,
      )
      .fill(tokens.scene.ink);
    for (const [rackIndex, rack] of layout.racks.entries()) {
      g.rect(rack.x, rack.y, rack.width, rack.height).stroke({
        color: tokens.scene.ink,
        width: tokens.freezer.rack.borderWidth,
      });
      for (let shelf = 1; shelf <= tokens.freezer.rack.shelfCount; shelf++) {
        const y =
          rack.y + (rack.height * shelf) / (tokens.freezer.rack.shelfCount + 1);
        g.rect(rack.x, y, rack.width, tokens.freezer.rack.shelfWidth).fill(
          tokens.scene.ink,
        );
        for (const item of tokens.freezer.rack.stock[rackIndex]![shelf - 1] ??
          []) {
          const lift = item.h * 0.55;
          for (let layer = 0; layer < item.stack; layer++)
            drawShelfFood(
              g,
              rack.x + item.x * rack.width + layer,
              y - item.h - layer * lift,
              item.w * rack.width,
              item.h,
              item.fill,
              stockFill[item.fill],
              tokens.scene.ink,
              tokens.freezer.ice[index],
              tokens.freezer.rack.fat,
              tokens.freezer.rack.crateRim,
            );
        }
      }
    }
    if (this.lastAtmosphere) {
      for (const frost of layout.frost)
        g.rect(frost.x, frost.y, frost.width, frost.height).fill({
          color: tokens.scene.steel[1][index],
          alpha: tokens.freezer.frost.alpha,
        });
      for (const [snowX, snowY] of tokens.freezer.snow.points)
        g.circle(
          layout.inner.x + snowX * layout.inner.width,
          layout.inner.y + snowY * layout.inner.height,
          tokens.freezer.snow.radius,
        ).fill({
          color: tokens.freezer.ice[index],
          alpha: tokens.freezer.snow.alpha,
        });
      this.atmosphereMetrics.freezerAccents =
        layout.frost.length + tokens.freezer.snow.points.length;
    }
    for (
      let x = tokens.freezer.rivet.start;
      x < layout.room.width;
      x += tokens.freezer.rivet.pitch
    )
      g.circle(x, tokens.freezer.rivet.y, tokens.freezer.rivet.radius)
        .fill(tokens.scene.ink)
        .circle(
          x,
          layout.room.height - tokens.freezer.rivet.y,
          tokens.freezer.rivet.radius,
        )
        .fill(tokens.scene.ink);
    this.room.addChild(g);
    const snapshot = this.store.snapshot();
    for (const slot of layout.spirits) {
      const entry = snapshot.board.find((item) => item.id === slot.id);
      if (!entry) continue;
      const spirit = new Graphics(),
        u = Math.max(
          tokens.freezer.spirit.scale.min,
          Math.min(
            tokens.freezer.spirit.scale.max,
            slot.width / tokens.freezer.spirit.scale.slotDivisor,
          ),
        ),
        base = slot.y + slot.height - tokens.freezer.spirit.baseInset;
      const spiritAccent = tokens.accents[entry.accentIndex]!;
      this.spiritAccents[entry.id] = spiritAccent;
      this.spiritPoseBounds[entry.id] = drawFrozenCook(
        spirit,
        slot.x + slot.width / 2,
        base - tokens.freezer.cook.baseOffset * u,
        u,
        {
          coat: tokens.freezer.spirit.body,
          shadow: tokens.freezer.spirit.shadow,
          ink: tokens.scene.ink,
          tongue: tokens.freezer.tongue,
        },
        slot.x > layout.floor.x + layout.floor.width / 2 ? -1 : 1,
        sceneIdentityHash(entry.sourceId) % tokens.freezer.cook.poses.length,
      );
      if (snapshot.selectedId === entry.id || this.focusedId === entry.id)
        spirit
          .rect(
            slot.x + tokens.freezer.spirit.focusInset,
            slot.y + tokens.freezer.spirit.focusInset,
            slot.width - tokens.freezer.spirit.focusInset * 2,
            slot.height - tokens.freezer.spirit.focusInset * 2,
          )
          .stroke({
            color: tokens.scene.ink,
            width: tokens.freezer.spirit.focusStroke,
          });
      const name = new Text({
        text: compactPixelText(
          entry.name.toUpperCase(),
          tokens.freezer.slot.nameCharacters,
        ),
        style: worldText(
          tokens.scene.ink,
          Math.max(
            tokens.freezer.spirit.nameFont.min,
            u * tokens.freezer.spirit.nameFont.scale,
          ),
        ),
      });
      name.anchor.set(0.5, 0);
      name.position.set(
        slot.x + slot.width / 2,
        base + tokens.freezer.spirit.nameOffset,
      );
      spirit
        .circle(
          slot.x + tokens.freezer.spirit.accentMarker.inset,
          base +
            tokens.freezer.spirit.nameOffset +
            tokens.freezer.spirit.accentMarker.radius,
          tokens.freezer.spirit.accentMarker.radius,
        )
        .fill(spiritAccent);
      this.room.addChild(spirit, name);
      this.hits.push({ kind: "spirit", id: entry.id, rect: slot });
    }
    const hidden = layout.totalSpirits - layout.spirits.length,
      statusText =
        layout.totalSpirits === 0
          ? "FREEZER EMPTY"
          : hidden > 0
            ? `SHOWING ${layout.spirits.length} OF ${layout.totalSpirits}`
            : "";
    if (statusText) {
      const status = new Text({
        text: statusText,
        style: worldText(tokens.scene.ink, tokens.freezer.emptyPill.fontSize),
      });
      status.anchor.set(0.5);
      status.position.set(
        layout.emptyPill.x + layout.emptyPill.width / 2,
        layout.emptyPill.y + layout.emptyPill.height / 2,
      );
      this.room.addChild(status);
    }
    this.publishHits();
  }
  private drawRoom() {
    const index = paletteIndex(this.resolvedTheme()),
      l = this.layout,
      u = l.unit,
      materials = tokens.scene.materials,
      horizon = l.wall.height,
      wainscotY = l.wall.height * materials.wall.wainscotStart;
    destroyChildren(this.room);
    this.boardLayer = new Container();
    const room = new Graphics()
      .rect(0, 0, l.wall.width, l.wall.height)
      .fill(tokens.scene.wall[index])
      .rect(0, wainscotY, l.wall.width, l.wall.height - wainscotY)
      .fill(tokens.scene.wainscot[index]);
    const tileW = 9 * u,
      tileH = 4.5 * u;
    for (let y = wainscotY; y < l.wall.height; y += tileH) {
      const row = Math.round(y / tileH);
      for (let x = row % 2 ? -tileW / 2 : 0; x < l.wall.width; x += tileW)
        room.rect(x, y, tileW, tileH).stroke({
          color: tokens.scene.grout[index],
          width: Math.max(1, u * 0.25),
        });
    }
    room
      .rect(0, wainscotY, l.wall.width, materials.highlight.height * u)
      .fill({
        color: tokens.scene.wall[index],
        alpha: materials.highlight.alpha,
      })
      .rect(0, l.wall.height - u, l.wall.width, u)
      .fill(tokens.scene.trim[index])
      .rect(
        0,
        l.wall.height,
        l.wall.width,
        this.app.screen.height - l.wall.height,
      )
      .fill(tokens.scene.floor[index]);
    for (let x = 0; x <= l.wall.width; x += materials.seam.spacing * u) {
      room
        .moveTo(
          l.wall.width / 2 +
            (x - l.wall.width / 2) * materials.seam.perspective,
          horizon,
        )
        .lineTo(x, this.app.screen.height)
        .stroke({
          color: tokens.scene.floorSeam[index],
          width: Math.max(1, materials.seam.width * u),
          alpha: materials.seam.alpha,
        });
      this.materialMetrics.floorSeams++;
    }
    this.materialMetrics.wallPlanes = 3;
    this.room.addChild(room);
    this.drawWindow(index);
    this.drawBoard(index);
    this.drawShelfAndDoor(index);
    this.drawPass(index);
    this.room.addChild(this.boardLayer);
  }
  private drawWindow(index: 0 | 1) {
    const atmosphere = tokens.scene.atmosphere.window,
      u = this.layout.unit,
      dark = index === 1,
      x = 8 * u,
      y = 6 * u,
      w = 26 * u,
      h = 17 * u,
      g = new Graphics()
        .rect(
          x - 2 * u + tokens.scene.materials.contactShadow.offset * u,
          y - 2 * u + tokens.scene.materials.contactShadow.offset * u,
          w + 4 * u,
          h + 4 * u,
        )
        .fill({
          color: tokens.scene.shadow,
          alpha: tokens.scene.materials.contactShadow.alpha,
        })
        .rect(x - 2 * u, y - 2 * u, w + 4 * u, h + 4 * u)
        .fill(tokens.scene.wood[index])
        .rect(x, y, w, h)
        .fill(tokens.scene.sky[index]);
    if (this.lastAtmosphere && dark) {
      const [moonX, moonY, moonRadius] = atmosphere.moon;
      g.circle(x + moonX * u, y + moonY * u, moonRadius * u).fill(
        tokens.scene.cloud,
      );
      for (const point of atmosphere.stars)
        g.circle(
          x + point[0] * u,
          y + point[1] * u,
          Math.max(1, atmosphere.starRadius * u),
        ).fill(tokens.scene.cloud);
      this.atmosphereMetrics.window = atmosphere.stars.length + 1;
    } else if (this.lastAtmosphere) {
      for (const [cloudX, cloudY, width, height] of atmosphere.clouds)
        g.ellipse(x + cloudX * u, y + cloudY * u, width * u, height * u).fill(
          tokens.scene.cloud,
        );
      this.atmosphereMetrics.window = atmosphere.clouds.length;
    }
    g.rect(x + w / 2 - u / 2, y, u, h)
      .fill(tokens.scene.wood[index])
      .rect(x, y + h / 2 - u / 2, w, u)
      .fill(tokens.scene.wood[index])
      .rect(x + 20 * u, y + h - 4 * u, 3 * u, 3 * u)
      .fill(tokens.scene.ink)
      .rect(x + 19 * u, y + h - 2 * u, 5 * u, 2 * u)
      .fill(tokens.scene.ink);
    this.room.addChild(g);
    this.materialMetrics.fixtureShadows++;
  }
  private drawBoard(index: 0 | 1) {
    const { unit: u, wall } = this.layout,
      compact = wall.width <= 600,
      width = Math.min(92 * u, wall.width * (compact ? 0.48 : 0.36)),
      x = (wall.width - width) / 2,
      y = compact ? 64 + 2 * u : 4 * u,
      height = wall.height - y - 10 * u,
      rowHeight = Math.floor((height - 2 * u) / 4);
    this.boardMetrics = { frame: null, headers: [], rows: [], strokedIds: [] };
    this.hits = this.hits.filter((hit) => hit.kind !== "board");
    // If the toolbar leaves no room for legible rows, the Freezer still
    // lists every retained session.
    if (rowHeight < 11) return;
    const frame = {
        x: x - 2 * u,
        y: y - 2 * u,
        width: width + 4 * u,
        height: height + 4 * u,
      },
      chalk = tokens.scene.chalk[index],
      style = worldText(
        chalk,
        Math.max(8, Math.min(12, Math.floor(rowHeight * 0.63))),
      ),
      top = y + u,
      left = x + 3 * u,
      right = x + width - 3 * u;
    this.boardMetrics.frame = frame;
    this.boardLayer.addChild(
      new Graphics()
        .rect(frame.x, frame.y, frame.width, frame.height)
        .fill(tokens.scene.wood[index])
        .rect(x, y, width, height)
        .fill(tokens.scene.chalkboard[index])
        .rect(left, top + rowHeight - 1, right - left, 1)
        .fill(chalk),
    );
    const title = new Text({
        text: "86",
        style: worldText(chalk, Math.min(4 * u, rowHeight - 2)),
      }),
      cook = new Text({ text: BOARD_HEADERS[0], style }),
      time = new Text({ text: BOARD_HEADERS[1], style });
    title.anchor.set(0, 0.5);
    title.position.set(left, top + rowHeight / 2);
    cook.anchor.set(0, 0.5);
    cook.position.set(left + title.width + u, title.y);
    time.anchor.set(1, 0.5);
    time.position.set(right, title.y);
    this.boardLayer.addChild(title, cook, time);
    this.boardMetrics.headers = [cook.text, time.text];
    const { selectedId, board } = this.store.snapshot();
    for (const [i, entry] of board.slice(-3).entries()) {
      const rect = {
        x: left,
        y: top + rowHeight * (i + 1),
        width: right - left,
        height: rowHeight,
      };
      if (selectedId === entry.id || this.focusedId === entry.id) {
        this.boardLayer.addChild(
          new Graphics()
            .rect(left - u, rect.y, rect.width + 2 * u, rect.height)
            .stroke({ color: chalk, width: Math.max(1, u * 0.5) }),
        );
        this.boardMetrics.strokedIds.push(entry.id);
      }
      const [fullName, elapsed] = boardPaintStrings(entry),
        facts = new Text({ text: elapsed, style }),
        name = new Text({ text: fullName, style }),
        available = rect.width - facts.width - 2 * u;
      // Measure with the same pixel font and fallback glyphs that Pixi draws.
      for (
        let limit = Math.min(48, Array.from(fullName).length - 1);
        limit >= 0 && name.width > available;
        limit--
      )
        name.text = compactPixelText(fullName, limit);
      name.anchor.set(0, 0.5);
      name.position.set(left, rect.y + rect.height / 2);
      facts.anchor.set(1, 0.5);
      facts.position.set(right, name.y);
      this.boardLayer.addChild(name, facts);
      this.boardMetrics.rows.push({
        id: entry.id,
        text: [name.text, facts.text],
        rect,
      });
      this.hits.push({ kind: "board", id: entry.id, rect });
    }
  }
  private drawShelfAndDoor(index: 0 | 1) {
    const atmosphere = tokens.scene.atmosphere.shelf,
      u = this.layout.unit,
      x = this.layout.wall.width - 73 * u;
    const shelf = new Graphics()
      .rect(
        x + tokens.scene.materials.contactShadow.offset * u,
        9 * u + tokens.scene.materials.contactShadow.offset * u,
        30 * u,
        2 * u,
      )
      .fill({
        color: tokens.scene.shadow,
        alpha: tokens.scene.materials.contactShadow.alpha,
      })
      .rect(x, 9 * u, 30 * u, 2 * u)
      .fill(tokens.scene.wood[index]);
    if (this.lastAtmosphere) {
      for (const [potX, potY, width, height] of atmosphere.pots)
        shelf.ellipse(x + potX * u, potY * u, width * u, height * u).stroke({
          color: tokens.scene.stationName[index],
          width: atmosphere.strokeWidth * u,
        });
      this.atmosphereMetrics.shelf = atmosphere.pots.length;
    }
    this.room.addChild(shelf);
    const door = doorGeometry(
      this.layout,
      this.store.snapshot().mode === "empty",
    );
    this.room.addChild(
      new Graphics()
        .rect(
          door.frame.x + tokens.scene.materials.contactShadow.offset * u,
          door.frame.y + tokens.scene.materials.contactShadow.offset * u,
          door.frame.width,
          door.frame.height,
        )
        .fill({
          color: tokens.scene.shadow,
          alpha: tokens.scene.materials.contactShadow.alpha,
        })
        .rect(door.frame.x, door.frame.y, door.frame.width, door.frame.height)
        .fill(tokens.scene.wood[index])
        .rect(
          door.innerPanel.x,
          door.innerPanel.y,
          door.innerPanel.width,
          door.innerPanel.height,
        )
        .fill(tokens.scene.ink)
        .circle(door.knob.x, door.knob.y, door.knob.radius)
        .fill(tokens.scene.brass),
    );
    this.materialMetrics.fixtureShadows += 2;
  }
  private drawPass(index: 0 | 1) {
    const atmosphereTokens = tokens.scene.atmosphere.pass,
      materialTokens = tokens.scene.materials,
      passTokens = materialTokens.pass,
      u = this.layout.unit,
      pass = this.layout.pass,
      g = new Graphics(),
      poolAlpha = atmosphereTokens.poolAlpha[index],
      light = atmosphereTokens.light[index];
    const atmosphere = this.lastAtmosphere;
    if (atmosphere && index === 1) {
      const [poolY, poolWidth, poolHeight, poolOpacity] =
        atmosphereTokens.ambientPool;
      g.ellipse(
        pass.x + pass.width / 2,
        pass.y + poolY * u,
        pass.width * poolWidth,
        poolHeight * u,
      ).fill({ color: tokens.semantic.tungstenDark, alpha: poolOpacity });
      this.atmosphereMetrics.pass++;
    }
    if (atmosphere)
      for (let i = 1; i <= atmosphereTokens.lampCount; i++) {
        const x = pass.x + (pass.width * i) / (atmosphereTokens.lampCount + 1),
          [stemX, stemY, stemWidth, stemHeight] = atmosphereTokens.stem,
          [topX, topY, topWidth, topHeight] = atmosphereTokens.shadeTop,
          [shadeX, shadeY, shadeWidth, shadeHeight] = atmosphereTokens.shade,
          [rimX, rimY, rimWidth, rimHeight] = atmosphereTokens.rim,
          [bulbX, bulbY, bulbWidth, bulbHeight] = atmosphereTokens.bulb,
          [lightY, lightWidth, lightHeight] = atmosphereTokens.pool;
        g.rect(x + stemX * u, pass.y + stemY * u, stemWidth * u, stemHeight * u)
          .fill(tokens.scene.ink)
          .rect(x + topX * u, pass.y + topY * u, topWidth * u, topHeight * u)
          .fill(tokens.scene.brass)
          .rect(
            x + shadeX * u,
            pass.y + shadeY * u,
            shadeWidth * u,
            shadeHeight * u,
          )
          .fill(tokens.scene.brass)
          .rect(x + rimX * u, pass.y + rimY * u, rimWidth * u, rimHeight * u)
          .fill(tokens.scene.copper)
          .rect(
            x + bulbX * u,
            pass.y + bulbY * u,
            bulbWidth * u,
            bulbHeight * u,
          )
          .fill(light)
          .ellipse(x, pass.y + lightY * u, lightWidth * u, lightHeight * u)
          .fill({
            color: light,
            alpha: poolAlpha,
          });
        this.atmosphereMetrics.pass += 2;
      }
    g.rect(
      pass.x + materialTokens.contactShadow.offset * u,
      pass.y + (passTokens.topY + materialTokens.contactShadow.offset) * u,
      pass.width,
      (passTokens.shadowHeight + materialTokens.contactShadow.height) * u,
    )
      .fill({
        color: tokens.scene.shadow,
        alpha: materialTokens.contactShadow.alpha,
      })
      .rect(
        pass.x,
        pass.y + passTokens.topY * u,
        pass.width,
        passTokens.topHeight * u,
      )
      .fill(tokens.scene.steel[1][index])
      .rect(
        pass.x,
        pass.y + passTokens.topY * u,
        pass.width,
        materialTokens.bevel.topHeight * u,
      )
      .fill({
        color: tokens.scene.steel[0][index],
        alpha: materialTokens.highlight.alpha,
      })
      .rect(
        pass.x,
        pass.y + (passTokens.topY + passTokens.topHeight) * u,
        pass.width,
        passTokens.frontHeight * u,
      )
      .fill(tokens.scene.steel[0][index])
      .rect(
        pass.x,
        pass.y +
          (passTokens.topY +
            passTokens.topHeight +
            passTokens.frontHeight -
            materialTokens.bevel.frontHeight) *
            u,
        pass.width,
        materialTokens.bevel.frontHeight * u,
      )
      .fill(tokens.scene.steel[2][index])
      .rect(pass.x, pass.y + 16 * u, pass.width, 2 * u)
      .fill(tokens.scene.steel[2][index])
      .rect(pass.x + 2 * u, pass.y + 11 * u, pass.width - 4 * u, 0.7 * u)
      .fill(tokens.scene.steel[1][index])
      .rect(pass.x + 3 * u, pass.y + 18 * u, pass.width - 6 * u, 3 * u)
      .fill({ color: tokens.scene.shadow, alpha: 0.3 });
    const bell = passBellGeometry(this.layout);
    g.rect(bell.base.x, bell.base.y, 6 * u, 1.4 * u)
      .fill(tokens.scene.copper)
      .ellipse(bell.base.x + 3 * u, pass.y + 3.3 * u, 2 * u, 2.6 * u)
      .fill(tokens.scene.brass)
      .rect(bell.base.x + 2.6 * u, pass.y + 0.2 * u, 0.8 * u, u)
      .fill(tokens.scene.ink);
    this.room.addChild(g);
    this.materialMetrics.fixtureShadows++;
    this.materialMetrics.passEdges = 3;
  }
  private drawStations(now: number) {
    if (this.view !== "kitchen") return;
    const snapshot = this.store.snapshot(),
      index = paletteIndex(this.resolvedTheme()),
      active = new Set<string>();
    this.atmosphereMetrics.workingContact =
      this.lastAtmosphere &&
      (snapshot.mode === "live" || snapshot.mode === "demo")
        ? snapshot.working
        : 0;
    for (const id of this.retainedBlocked.keys()) {
      const agent = snapshot.visibleAgents.get(id);
      if (!agent || (this.reducedMotion && agent.state !== "blocked"))
        this.retainedBlocked.delete(id);
    }
    const blockedIds = snapshot.blocked.map((agent) => agent.id),
      exiting = [...this.retainedBlocked.values()].filter(
        (retained) =>
          snapshot.visibleAgents.get(retained.id)?.state !== "blocked",
      ),
      placements = blockedPlacements(this.layout, blockedIds, exiting);
    for (const [id, placement] of placements)
      this.retainedBlocked.set(id, placement);
    this.hits = this.hits.filter((hit) => hit.kind !== "station");
    for (const station of this.layout.stations) {
      const agent = snapshot.visibleAgents.get(station.id);
      if (!agent) continue;
      active.add(agent.id);
      let view = this.stationViews.get(agent.id);
      if (!view) {
        view = this.createStationView();
        this.stationViews.set(agent.id, view);
      }
      this.updateStation(
        view,
        agent,
        station,
        index,
        now,
        this.retainedBlocked.get(agent.id),
        this.collisionIds.has(agent.id),
      );
      this.stationLayer.addChild(view.node);
      this.hits.push({
        kind: "station",
        id: agent.id,
        rect: station,
        blockedPlacement: placements.get(agent.id),
      });
    }
    for (const [id, view] of this.stationViews)
      if (!active.has(id) && !this.busserSweeps.has(id))
        this.disposeStation(id, view);
    this.drawEscalation(now);
    this.publishHits();
  }
  private publishHits() {
    const signature = this.hits
      .map(
        (hit) =>
          `${hit.kind}:${JSON.stringify(hit.id)}:${hit.rect.x}:${hit.rect.y}:${hit.rect.width}:${hit.rect.height}:${hit.blockedPlacement?.ticket.x ?? ""}:${hit.blockedPlacement?.kind ?? ""}:${hit.blockedPlacement?.queueOrdinal ?? ""}:${hit.blockedPlacement?.queueTotal ?? ""}`,
      )
      .join("|");
    if (signature !== this.lastHitSignature) {
      this.lastHitSignature = signature;
      this.options.onHitLayout?.(this.hits);
    }
  }
  private pageMetadata(): PageMetadata {
    return {
      totalCount: this.layout?.totalCount ?? 0,
      visibleCount: this.layout?.visibleIds.length ?? 0,
      capacity: this.layout?.capacity ?? 1,
      pageIndex: this.layout?.pageIndex ?? 0,
      pageCount: this.layout?.pageCount ?? 1,
    };
  }
  private publishPage() {
    const page = this.pageMetadata(),
      signature = `${page.totalCount}:${page.visibleCount}:${page.capacity}:${page.pageIndex}:${page.pageCount}`;
    if (signature === this.lastPageSignature) return;
    this.lastPageSignature = signature;
    this.options.onPageLayout?.(page);
  }
  private createStationView(): StationView {
    const node = new Container(),
      staticBody = new Graphics(),
      dynamicBody = new Graphics(),
      selection = new Graphics(),
      name = new Text({
        text: "",
        style: worldText(tokens.scene.ink, 8),
      }),
      label = new Text({ text: "", style: worldText(tokens.scene.muted, 8) }),
      ticket = new Text({ style: worldText(tokens.white, 16) }),
      stub = new Text({ style: worldText(tokens.white, 16) }),
      timer = new Text({
        text: "",
        style: worldText(tokens.semantic.blockedText, 8),
      });
    name.anchor.set(0.5, 0);
    label.anchor.set(0.5, 0);
    for (const badge of [ticket, stub, timer]) badge.anchor.set(0.5);
    node.addChild(
      staticBody,
      dynamicBody,
      ticket,
      stub,
      timer,
      selection,
      name,
      label,
    );
    return {
      node,
      staticBody,
      dynamicBody,
      selection,
      selectionCornerSize: null,
      name,
      label,
      timer,
      ticket,
      stub,
      staticSignature: "",
      dynamicSignature: "",
    };
  }
  private updateStation(
    view: StationView,
    agent: ObservedAgent,
    rect: Rect & { scale: number },
    index: 0 | 1,
    now: number,
    placement?: BlockedPlacement,
    colliding = false,
  ) {
    const snapshot = this.store.snapshot(),
      u = this.layout.unit * rect.scale,
      {
        node,
        staticBody,
        dynamicBody: g,
        selection,
        name,
        label,
        timer,
      } = view,
      animate = !this.reducedMotion;
    node.position.set(rect.x, rect.y);
    const state = agent.state;
    const transition = animate ? this.transitions.sample(agent.id, now) : null;
    const counterY = 19 * u,
      home = { x: rect.x + rect.width / 2, y: rect.y + counterY },
      slot = placement?.cook ?? home,
      blockedProgress =
        transition?.to === "blocked"
          ? transition.progress
          : transition?.from === "blocked"
            ? 1 - transition.progress
            : state === "blocked"
              ? 1
              : 0,
      eased =
        blockedProgress < 0.5
          ? 2 * blockedProgress * blockedProgress
          : 1 - Math.pow(-2 * blockedProgress + 2, 2) / 2,
      cookX = home.x + (slot.x - home.x) * eased - rect.x,
      cookY = home.y + (slot.y - home.y) * eased - rect.y,
      passX = slot.x - rect.x,
      passY = slot.y - rect.y,
      pane = colliding ? (agent.paneId ?? agent.id) : undefined,
      staticSignature = JSON.stringify([
        index,
        u,
        rect.width,
        rect.height,
        agent.accentIndex,
        agent.name,
        agent.workspace,
        pane,
      ]);
    if (view.staticSignature !== staticSignature) {
      const counterWidth = Math.max(20 * u, rect.width - 9 * u),
        left = 4.5 * u,
        materialTokens = tokens.scene.materials,
        stationTokens = materialTokens.station,
        accent = tokens.accents[agent.accentIndex]!;
      view.staticSignature = staticSignature;
      view.dynamicSignature = "";
      // The name and counter stay put while the cook animates.
      const available = rect.width - 2 * u;
      name.style.fontSize = stationNameSize(u);
      let limit = Math.max(
        tokens.scene.layout.stationNameMinCharacters,
        Math.floor(
          available /
            (name.style.fontSize *
              tokens.scene.layout.stationNameCharacterWidth),
        ),
      );
      let text = stationName(agent, limit, pane);
      while (
        limit > 1 &&
        CanvasTextMetrics.measureText(text, name.style).width > available
      )
        text = stationName(agent, --limit, pane);
      name.text = text;
      staticBody
        .clear()
        .rect(
          left + materialTokens.contactShadow.offset * u,
          counterY + materialTokens.contactShadow.offset * u,
          counterWidth,
          (stationTokens.topHeight +
            stationTokens.frontHeight +
            materialTokens.contactShadow.height) *
            u,
        )
        .fill({
          color: tokens.scene.shadow,
          alpha: materialTokens.contactShadow.alpha,
        })
        .rect(left, 1.5 * u, counterWidth, u)
        .fill(tokens.scene.steel[2][index])
        .rect(left, 1.5 * u, u, 6 * u)
        .fill(tokens.scene.steel[2][index])
        .rect(rect.width - 7 * u, -2 * u, u, 6 * u)
        .fill(tokens.scene.steel[2][index])
        .rect(rect.width - 6 * u, -2 * u, 5 * u, 3 * u)
        .fill(accent)
        .rect(left, counterY, counterWidth, stationTokens.topHeight * u)
        .fill(tokens.scene.steel[1][index])
        .rect(left, counterY, counterWidth, materialTokens.bevel.topHeight * u)
        .fill({
          color: tokens.scene.steel[0][index],
          alpha: materialTokens.highlight.alpha,
        })
        .rect(
          left,
          counterY + stationTokens.topHeight * u,
          counterWidth,
          stationTokens.frontHeight * u,
        )
        .fill(tokens.scene.steel[0][index])
        .rect(left, counterY + 3 * u, counterWidth, 0.7 * u)
        .fill({ color: tokens.scene.steel[1][index], alpha: 0.65 })
        .rect(
          left,
          counterY + (stationTokens.topHeight + stationTokens.frontHeight) * u,
          counterWidth,
          1.5 * u,
        )
        .fill(tokens.scene.steel[2][index])
        .rect(left + 2 * u, counterY + 10.5 * u, 2 * u, 3 * u)
        .fill(tokens.scene.steel[2][index])
        .rect(left + counterWidth - 4 * u, counterY + 10.5 * u, 2 * u, 3 * u)
        .fill(tokens.scene.steel[2][index]);
      this.stationRebuilds++;
    }
    const idlePose = this.idlePoses.assign(agent),
      wallNow = Date.now(),
      elapsed =
        state === "blocked"
          ? Math.max(0, wallNow - Date.parse(agent.stateEnteredAt))
          : 0,
      elapsedText = state === "blocked" ? formatElapsed(elapsed) : "",
      selected = snapshot.selectedId === agent.id,
      focused = this.focusedId === agent.id,
      blockedStage = escalationStage(elapsed, snapshot.settings),
      prepSample = samplePrepPose(animate ? now : 0, agent.progress),
      doneElapsed = Math.max(0, wallNow - Date.parse(agent.stateEnteredAt)),
      doneFlourish =
        animate &&
        state === "done" &&
        doneElapsed < tokens.scene.cook.done.flourishMs,
      animationFrame =
        animate && idlePose
          ? idleAnimationFrame(idlePose, now)
          : animate && state === "working"
            ? prepSample.prepStep
            : animate && state === "blocked"
              ? Math.floor(
                  now / tokens.scene.cook.blocked.frameMs[blockedStage ? 1 : 0],
                )
              : doneFlourish
                ? Math.floor(doneElapsed / tokens.scene.cook.done.frameMs)
                : 0,
      transitionFrame =
        transition && transition.progress < 1
          ? Math.round(transition.progress * 1000)
          : 1000,
      progress =
        agent.progress === null ? "null" : Math.round(agent.progress * 1000),
      status = stationStatus(agent, wallNow, placement),
      dynamicSignature = `${status}:${placement?.queueOrdinal}:${state}:${agent.stateKnown}:${idlePose ?? "none"}:${progress}:${elapsedText}:${selected}:${focused}:${passX}:${passY}:${this.reducedMotion}:${this.lastAtmosphere}:${animationFrame}:${transitionFrame}`,
      exitComplete =
        state !== "blocked" &&
        transition?.from === "blocked" &&
        transition.progress >= 1;
    if (exitComplete) this.retainedBlocked.delete(agent.id);
    if (view.dynamicSignature === dynamicSignature) return;
    view.dynamicSignature = dynamicSignature;
    g.clear();
    selection.clear();
    view.selectionCornerSize = null;
    if (state === "working" || state === "done") {
      const ticketColor =
        state === "done" ? tokens.scene.ticketDone : tokens.scene.ticket;
      const {
        x: ticketX,
        y: ticketY,
        width: ticketWidth,
        height: ticketHeight,
      } = stationTicketGeometry(u);
      g.rect(ticketX, ticketY, ticketWidth, ticketHeight)
        .fill(ticketColor)
        .rect(ticketX + u, ticketY + 1.5 * u, ticketWidth - 2 * u, 0.7 * u)
        .fill(tokens.scene.shadow)
        .rect(ticketX + u, ticketY + 3.5 * u, ticketWidth - 2 * u, 0.7 * u)
        .fill(tokens.scene.shadow);
      if (state === "working")
        g.rect(
          ticketX,
          ticketY + 8 * u,
          ticketWidth * Math.max(0, Math.min(1, agent.progress ?? 0)),
          u,
        ).fill(tokens.semantic.done);
      if (state === "done")
        g.moveTo(ticketX + u, ticketY + 4.5 * u)
          .lineTo(ticketX + 3 * u, ticketY + 6.5 * u)
          .lineTo(ticketX + 6 * u, ticketY + 1.5 * u)
          .stroke({ color: tokens.semantic.done, width: Math.max(1, u) });
    }
    if (state === "blocked")
      g.rect(
        3 * u,
        counterY,
        Math.max(20 * u, rect.width - 6 * u),
        9 * u,
      ).stroke({ color: tokens.semantic.blocked, width: Math.max(1, u * 0.5) });
    const bob =
        animate && state === "blocked"
          ? Math.sin(
              (now +
                (sceneIdentityHash(agent.id) %
                  tokens.scene.cook.blocked.identitySpreadMs)) /
                tokens.scene.cook.blocked.bobPeriodMs[blockedStage ? 1 : 0],
            ) *
            u *
            tokens.scene.cook.blocked.bobUnits[blockedStage]
          : 0,
      accent = tokens.accents[agent.accentIndex]!,
      poseColors = {
        coat: tokens.scene.coat[index],
        skin: tokens.scene.skin,
        ink: tokens.scene.ink,
        accent,
        wood: tokens.scene.wood[index],
        boot: tokens.scene.boot,
        chair: tokens.scene.chair,
      };
    this.stationVisuals[agent.id] = {
      accent,
      idlePose,
      prepStep: state === "working" ? prepSample.prepStep : null,
    };
    if (idlePose) {
      const sample = animate
        ? sampleIdlePose(idlePose, now)
        : reducedIdlePoseSample(idlePose);
      drawIdlePose(g, idlePose, sample, cookX, cookY, u, poseColors);
    } else if (state === "working")
      drawPrepPose(g, prepSample, cookX, cookY, u, poseColors);
    else if (state === "blocked" || state === "done")
      drawStatePose(g, state, cookX, cookY + bob, u, poseColors);
    if (state === "working") {
      const flicker = prepSample.prepStep,
        potX = rect.width / 2 + 5 * u,
        [glowWidth, glowHeight, glowY, glowAlpha] =
          tokens.scene.atmosphere.working.contactGlow[index],
        dimFrame = tokens.scene.atmosphere.working.contactGlowDimFrame;
      if (
        this.lastAtmosphere &&
        (snapshot.mode === "live" || snapshot.mode === "demo")
      )
        g.ellipse(
          potX,
          counterY + glowY * u,
          glowWidth * u,
          glowHeight * u,
        ).fill({
          color: tokens.scene.atmosphere.pass.light[index],
          alpha: glowAlpha * (flicker ? 1 : dimFrame),
        });
      g.rect(potX - 5 * u, counterY - 4 * u, 10 * u, 4 * u)
        .fill(tokens.scene.ink)
        .rect(potX - 4 * u, counterY - 5 * u, 8 * u, u)
        .fill(tokens.scene.steel[2][index])
        .rect(potX + 5 * u, counterY - 3 * u, 3 * u, u)
        .fill(tokens.scene.steel[2][index])
        .rect(potX - 3 * u, counterY, 2 * u, u)
        .fill(
          flicker ? tokens.semantic.flameHighDark : tokens.semantic.flameDark,
        )
        .rect(potX + u, counterY, 2 * u, u)
        .fill(
          flicker ? tokens.semantic.flameDark : tokens.semantic.flameHighDark,
        );
    }
    // Match each cook at the pass to the stub left at the station.
    view.ticket.visible = view.stub.visible = timer.visible = false;
    if (state === "blocked" && placement) {
      const local = ({ x, y, width, height }: Rect) => ({
        x: x - rect.x,
        y: y - rect.y,
        width,
        height,
      });
      const ordinal = String(placement.queueOrdinal);
      drawBadge(
        g,
        view.ticket,
        local(placement.ticket),
        ordinal,
        tokens.semantic.blocked,
      );
      if (placement.kind === "pass")
        drawBadge(
          g,
          view.stub,
          stationTicketGeometry(u),
          ordinal,
          tokens.semantic.blocked,
        );
      drawBadge(
        g,
        timer,
        local(placement.timer),
        elapsedText,
        tokens.scene.blockedChip,
      );
    }
    if (state === "done") {
      const plate = donePlateGeometry(rect.width, u, counterY),
        emphasis =
          index === 1 ? tokens.semantic.tungstenDark : tokens.semantic.tungsten;
      if (doneFlourish)
        for (const ray of plate.rays)
          g.rect(ray.x, ray.y, ray.width, ray.height).fill(emphasis);
      g.ellipse(plate.center.x, plate.center.y, plate.radius.x, plate.radius.y)
        .fill(tokens.scene.ticket)
        .ellipse(
          plate.center.x,
          plate.center.y,
          plate.radius.x - u,
          Math.max(u, plate.radius.y - u),
        )
        .fill({ color: tokens.semantic.done, alpha: 0.22 })
        .ellipse(
          plate.center.x,
          plate.center.y,
          plate.radius.x - u,
          Math.max(u, plate.radius.y - u),
        )
        .stroke({ color: tokens.semantic.done, width: Math.max(1, u) });
    }
    if (selected || focused) {
      const color =
          index === 1 ? tokens.semantic.flameHighDark : tokens.scene.ink,
        strokeWidth = Math.max(1, u),
        inset = strokeWidth,
        w = Math.max(
          0,
          Math.min(rect.width - strokeWidth * 2, rect.width - 2 * u),
        ),
        h = Math.max(0, Math.min(rect.height - strokeWidth * 2, 47 * u)),
        size = Math.min(
          tokens.scene.layout.selectionCornerSize * u,
          w / 2,
          h / 2,
        );
      view.selectionCornerSize = size;
      selection
        .moveTo(inset, inset + size)
        .lineTo(inset, inset)
        .lineTo(inset + size, inset)
        .moveTo(inset + w - size, inset)
        .lineTo(inset + w, inset)
        .lineTo(inset + w, inset + size)
        .moveTo(inset, inset + h - size)
        .lineTo(inset, inset + h)
        .lineTo(inset + size, inset + h)
        .moveTo(inset + w - size, inset + h)
        .lineTo(inset + w, inset + h)
        .lineTo(inset + w, inset + h - size)
        .stroke({ color, width: strokeWidth });
    }
    const colors = tokens.scene.stationState;
    name.style.fill = tokens.scene.stationName[index];
    name.position.set(rect.width / 2, 32 * u);
    label.text = status;
    label.style.fill = colors[state][index];
    label.style.fontSize = Math.max(8, 1.8 * u);
    label.style.wordWrap = true;
    label.style.breakWords = false;
    label.style.wordWrapWidth = Math.max(0, rect.width - 2 * u);
    label.position.set(rect.width / 2, name.y + name.height + Math.max(1, u));
    // Leave room for the toque on the cook in the next row.
    const labelOverflow = Math.max(
      0,
      label.y + label.height + 7 * u - rect.height,
    );
    name.y -= labelOverflow;
    label.y -= labelOverflow;
    node.alpha = 1;
  }
  private updateEffects(now: number) {
    if (now - this.lastVisualUpdate < MOTION_INTERVAL_MS) return;
    const snapshot = this.store.snapshot();
    const visualDelta = this.lastVisualUpdate ? now - this.lastVisualUpdate : 0;
    this.lastVisualUpdate = now;
    const animate = !this.reducedMotion;
    if (animate && this.atmosphereHasWork(snapshot)) {
      for (const rect of this.layout.stations) {
        const agent = snapshot.visibleAgents.get(rect.id);
        if (agent?.state !== "working") continue;
        const lastSteam = this.lastSteam.get(agent.id) ?? 0;
        if (now - lastSteam < prepFrameInterval(agent.progress)) continue;
        const [steamX, steamY] = tokens.scene.atmosphere.working.steamAnchor;
        this.particles.acquire(
          rect.x + rect.width / 2 + steamX * this.layout.unit * rect.scale,
          rect.y + steamY * this.layout.unit * rect.scale,
        );
        this.lastSteam.set(agent.id, now);
      }
      for (const id of this.lastSteam.keys())
        if (!snapshot.visibleAgents.has(id)) this.lastSteam.delete(id);
      this.particles.update(visualDelta);
    } else {
      this.lastSteam.clear();
      this.particles.releaseAll();
    }
    this.drawParticles();
    if (animate) this.drawBusserSweeps(now);
  }
  private onStoreEvent(event: StoreEvent) {
    if (event.type === "state") {
      if (
        event.from &&
        !this.reducedMotion &&
        !document.hidden &&
        this.view === "kitchen" &&
        this.layout?.visibleIds.includes(event.agentId)
      )
        this.transitions.begin(
          event.agentId,
          event.from,
          event.to,
          performance.now(),
        );
      return;
    }
    if (
      event.type !== "cleared" ||
      this.reducedMotion ||
      document.hidden ||
      this.view !== "kitchen" ||
      !this.layout
    )
      return;
    const startedAt = performance.now();
    for (const rect of this.layout.stations) {
      if (!event.agentIds.includes(rect.id)) continue;
      this.finishSweep(rect.id);
      this.busserSweeps.set(rect.id, {
        rect,
        startedAt,
        graphic: this.busserLayer.addChild(new Graphics()),
      });
    }
    this.invalidate();
  }
  private finishSweep(id: string) {
    this.busserSweeps.get(id)?.graphic.destroy();
    this.busserSweeps.delete(id);
  }
  private finishSweeps() {
    for (const id of this.busserSweeps.keys()) this.finishSweep(id);
  }
  private drawBusserSweeps(now: number) {
    const index = paletteIndex(this.resolvedTheme()),
      u = this.layout.unit;
    for (const [id, { rect, startedAt, graphic }] of this.busserSweeps) {
      const sample = busserSweepSample(rect, startedAt, now);
      if (sample) {
        graphic
          .clear()
          .roundRect(sample.x - 5 * u, sample.y - 1.5 * u, 10 * u, 3 * u, u)
          .fill(tokens.scene.ticket)
          .rect(sample.x - 4 * u, sample.y + 1.5 * u, 8 * u, u)
          .fill(tokens.scene.steel[2][index])
          .rect(sample.x - 3 * u, sample.y + 2.5 * u, u, 2 * u)
          .fill(tokens.scene.chalk[index])
          .rect(sample.x - u, sample.y + 2.5 * u, u, 2 * u)
          .fill(tokens.scene.chalk[index])
          .rect(sample.x + u, sample.y + 2.5 * u, u, 2 * u)
          .fill(tokens.scene.chalk[index])
          .rect(sample.x + 3 * u, sample.y + 2.5 * u, u, 2 * u)
          .fill(tokens.scene.chalk[index]);
        graphic.alpha = sample.alpha;
        continue;
      }
      this.finishSweep(id);
      const view = this.stationViews.get(id);
      if (view && !this.store.snapshot().visibleAgents.has(id))
        this.disposeStation(id, view);
    }
  }
  private disposeStation(id: string, view: StationView) {
    this.stationViews.delete(id);
    delete this.stationVisuals[id];
    this.stationLayer.removeChild(view.node);
    view.node.destroy(true);
    this.stationDisposals++;
  }
  private drawEscalation(now: number) {
    const { settings, blocked, blockedElsewhere, oldestBlockedAt } =
        this.store.snapshot(),
      count = blocked.length + blockedElsewhere,
      elapsed =
        oldestBlockedAt === null
          ? 0
          : Math.max(0, Date.now() - oldestBlockedAt),
      stage = escalationStage(elapsed, settings),
      animate = !this.reducedMotion,
      pulseFrame = animate && count ? Math.floor(now / 125) : 0,
      signature = `${count}:${stage}:${pulseFrame}:${this.reducedMotion}:${this.resolvedTheme()}:${this.layout.unit}:${this.app.screen.width}:${this.app.screen.height}`;
    this.escalationBlockedAgents = count;
    if (signature === this.escalationSignature) return;
    this.escalationSignature = signature;
    const g = this.escalationGraphic,
      bell = passBellGeometry(this.layout).center;
    g.clear();
    if (count) {
      const period = tokens.scene.cook.blocked.visualBellMs[stage >= 1 ? 1 : 0];
      if (!animate || now % period < period / 2)
        for (const radius of stage >= 1 ? [3.5, 5.5, 7.5] : [3.5, 5.5])
          g.arc(
            bell.x,
            bell.y,
            radius * this.layout.unit,
            -Math.PI * 0.85,
            -Math.PI * 0.15,
          ).stroke({
            color: tokens.semantic.blocked,
            width: Math.max(1, this.layout.unit),
          });
    }
    if (stage >= 1)
      g.circle(bell.x, bell.y, 10 * this.layout.unit).fill({
        color: tokens.semantic.blocked,
        alpha: 0.12,
      });
    if (stage === 2) {
      const pulse = animate ? 0.2 + Math.sin(now / 400) * 0.06 : 0.2,
        width = this.app.screen.width,
        height = this.app.screen.height,
        edge = Math.max(12 * this.layout.unit, Math.min(width, height) * 0.12);
      g.rect(0, 0, width, edge)
        .fill({ color: tokens.semantic.blocked, alpha: pulse })
        .rect(0, height - edge, width, edge)
        .fill({ color: tokens.semantic.blocked, alpha: pulse })
        .rect(0, edge, edge, height - edge * 2)
        .fill({ color: tokens.semantic.blocked, alpha: pulse })
        .rect(width - edge, edge, edge, height - edge * 2)
        .fill({ color: tokens.semantic.blocked, alpha: pulse });
    }
  }
  private drawParticles() {
    const steam = this.particleLayer.clear();
    for (const particle of this.particles.particles) {
      if (particle.active)
        steam
          .circle(particle.x, particle.y, Math.max(1, this.layout.unit))
          .fill({
            color: tokens.scene.cloud,
            alpha:
              Math.max(0, 1 - particle.age / particle.life) *
              tokens.scene.atmosphere.working.steamAlpha,
          });
    }
  }
  private atmosphereHasWork(snapshot = this.store.snapshot()) {
    return (
      this.view === "kitchen" &&
      snapshot.settings.atmosphere &&
      (snapshot.mode === "live" || snapshot.mode === "demo") &&
      this.layout?.visibleIds.some(
        (id) => snapshot.visibleAgents.get(id)?.state === "working",
      )
    );
  }
  private onMotionPreference(reduced: boolean) {
    if (this.reducedMotion === reduced) return;
    this.reducedMotion = reduced;
    this.preferenceChanges++;
    if (reduced) {
      this.particles.releaseAll();
      this.transitions.reconcile();
      this.finishSweeps();
      this.drawParticles();
    }
    for (const view of this.stationViews.values()) view.dynamicSignature = "";
    this.escalationSignature = "";
    this.reconcile(true);
  }
  private onVisibility() {
    if (document.hidden) this.suspend();
    else this.reconcile(true);
  }
  private layoutChanged() {
    // Keep labels, keyboard focus and hit areas on the same layout. Progress
    // samples can wait for the next frame and share one station update.
    this.drawStations(performance.now());
    this.invalidate("render");
  }
  private invalidate(next: "stations" | "render" = "stations") {
    if (!this.canRun()) return;
    this.clearWakeTimer();
    this.pending = next;
    this.frame ??= requestAnimationFrame(this.renderFrame);
  }
  private canRun() {
    return (
      !this.destroyed &&
      !document.hidden &&
      this.store.snapshot().mode !== "disconnected"
    );
  }
  private pageAgents() {
    const agents = this.store.snapshot().visibleAgents;
    return (this.layout?.visibleIds ?? [])
      .map((id) => agents.get(id))
      .filter((agent) => agent !== undefined);
  }
  private hasContinuousMotion(agents = this.pageAgents()) {
    const now = Date.now();
    return sceneContinuousMotion(this.reducedMotion, agents, {
      transitions: this.transitions.activeCount(),
      particles: this.particles.activeCount,
      busserSweeps: this.busserSweeps.size,
      doneFlourish: agents.some(
        (agent) =>
          agent.state === "done" &&
          now - Date.parse(agent.stateEnteredAt) <
            tokens.scene.cook.done.flourishMs,
      ),
    });
  }
  private waitForMotion() {
    if (this.view !== "kitchen") return;
    const agents = this.pageAgents();
    const delay = this.hasContinuousMotion(agents)
      ? Math.max(
          0,
          this.lastVisualUpdate + MOTION_INTERVAL_MS - performance.now(),
        )
      : sceneDiscreteWakeDelay(
          this.reducedMotion,
          this.store.snapshot().oldestBlockedAt !== null,
          agents.some(
            (agent) =>
              agent.state === "idle" &&
              idlePoseIsAnimated(this.idlePoses.get(agent.id) ?? "lean"),
          ),
        );
    if (delay !== null)
      this.wakeTimer = window.setTimeout(() => {
        this.wakeTimer = null;
        this.invalidate();
      }, delay);
  }
  private clearWakeTimer() {
    if (this.wakeTimer === null) return;
    window.clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
  }
  private suspend() {
    this.finishSweeps();
    this.clearWakeTimer();
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }
  private instrumentDrawCalls() {
    const gl = this.app.renderer.gl,
      drawElements = gl.drawElements.bind(gl),
      drawArrays = gl.drawArrays.bind(gl);
    gl.drawElements = (...args) => {
      this.drawCalls++;
      drawElements(...args);
    };
    gl.drawArrays = (...args) => {
      this.drawCalls++;
      drawArrays(...args);
    };
  }
}
function drawShelfFood(
  g: Graphics,
  x: number,
  y: number,
  width: number,
  height: number,
  kind: "meat" | "crate" | "produce" | "sack",
  fill: string,
  ink: string,
  ice: string,
  fat: string,
  crateRim: string,
) {
  if (kind === "meat") {
    g.rect(x, y, width, height).fill(fill);
    g.rect(x + width * 0.12, y + height * 0.28, width * 0.76, height * 0.16)
      .fill(fat)
      .rect(x + width * 0.18, y + height * 0.58, width * 0.5, height * 0.12)
      .fill(ice);
    g.rect(x + 1, y + 1, width - 2, height - 2).stroke({
      color: ink,
      width: 1,
      alpha: 0.35,
    });
    return;
  }
  if (kind === "sack") {
    g.rect(x + width * 0.28, y, width * 0.44, height * 0.28)
      .fill(fill)
      .rect(x, y + height * 0.18, width, height * 0.82)
      .fill(fill)
      .rect(x + width * 0.12, y + height * 0.4, width * 0.76, 2)
      .fill({ color: ink, alpha: 0.2 });
    return;
  }
  g.rect(x, y, width, height).fill(fill).stroke({ color: crateRim, width: 2 });
  g.rect(x + 4, y + 4, width * 0.32, height * 0.38)
    .fill(ice)
    .rect(x + width * 0.42, y + height * 0.32, width * 0.4, height * 0.42)
    .fill(kind === "produce" ? ice : fat);
}
function drawFrozenCook(
  g: Graphics,
  cx: number,
  cy: number,
  u: number,
  colors: {
    coat: string;
    shadow: string;
    ink: string;
    tongue: string;
  },
  flip: number,
  poseIndex: number,
) {
  const cook = tokens.freezer.cook,
    pose = cook.poses[poseIndex]!;
  for (const part of pose.parts) {
    const [x, y, width, height] = part.geometry,
      sx = flip < 0 ? -x - width : x;
    g.rect(cx + sx * u, cy + y * u, width * u, height * u).fill(
      colors[part.color],
    );
  }
  const eye = cook.eye;
  for (const [ex, ey] of pose.eyes) {
    const x = cx + (flip < 0 ? -ex : ex) * u,
      y = cy + ey * u;
    g.moveTo(x - eye.size * u, y + eye.y0 * u)
      .lineTo(x + eye.size * u, y + eye.y1 * u)
      .moveTo(x + eye.size * u, y + eye.y0 * u)
      .lineTo(x - eye.size * u, y + eye.y1 * u)
      .stroke({ color: colors.ink, width: Math.max(1, u * eye.width) });
  }
  const { x, y, width, height } = g.getLocalBounds();
  return { x, y, width, height };
}
function drawBadge(
  g: Graphics,
  label: Text,
  box: Rect,
  value: string,
  color: string,
) {
  const { x, y, width, height } = box;
  g.rect(x, y, width, height).fill(color);
  label.text = value;
  label.style.fontSize = Math.max(8, Math.round(height * 0.8));
  const bounds = label.getLocalBounds();
  label.scale.set(
    Math.min(1, (width - 2) / bounds.width, height / bounds.height),
  );
  label.position.set(Math.round(x + width / 2), Math.round(y + height / 2));
  label.visible = true;
}
function formatElapsed(elapsed: number) {
  const seconds = Math.floor(elapsed / 1000),
    minutes = Math.floor(seconds / 60);
  if (minutes >= 60)
    return (
      String(Math.floor(minutes / 60)) +
      "h" +
      String(minutes % 60).padStart(2, "0")
    );
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}
function destroyChildren(container: Container) {
  for (const child of container.removeChildren()) child.destroy(true);
}
