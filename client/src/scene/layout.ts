import { tokens } from "../theme/tokens";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface StationLayout extends Rect {
  id: string;
  scale: number;
  row: number;
  column: number;
}
export interface SceneLayout {
  unit: number;
  wall: Rect;
  pass: Rect;
  stations: StationLayout[];
  columns: number;
  rows: number;
  banquet: boolean;
  totalCount: number;
  capacity: number;
  pageIndex: number;
  pageCount: number;
  visibleIds: readonly string[];
}
export interface FreezerLayout {
  room: Rect;
  inner: Rect;
  door: Rect;
  racks: readonly Rect[];
  frost: readonly Rect[];
  emptyPill: Rect;
  floor: Rect;
  spirits: readonly (Rect & { id: number })[];
  totalSpirits: number;
}
export function columnCount(count: number) {
  if (count <= 4) return Math.max(1, count);
  if (count <= 6) return 3;
  if (count <= 8) return 4;
  return Math.min(tokens.scene.layout.maxStationColumns, count);
}

export function stationSlotCapacity(count: number) {
  return count <= 2 ? Math.max(0, count) : Math.ceil(count / 6) * 6;
}

export function reconcileStationSlots(
  previous: readonly (string | null)[],
  liveIds: readonly string[],
): (string | null)[] {
  const capacity = stationSlotCapacity(liveIds.length),
    remaining = new Set(liveIds),
    slots = previous.map((id) =>
      id !== null && remaining.delete(id) ? id : null,
    );
  if (previous.length !== capacity) {
    const compact = slots.filter((id) => id !== null);
    return [
      ...compact,
      ...remaining,
      ...Array<null>(capacity - compact.length - remaining.size).fill(null),
    ];
  }
  const newcomers = remaining.values();
  return slots.map((id) => id ?? newcomers.next().value ?? null);
}

export function computeLayout(
  width: number,
  height: number,
  ids: readonly (string | null)[],
  requestedPage = 0,
): SceneLayout {
  const t = tokens.scene.layout;
  // The controls and pager share one edge. A station always has the full
  // space between that edge and the serving counter, including on page one.
  const minWall = 37,
    // The pass ends 21 units below the wall. Standing hats reach six
    // units above the station, or nine for a large solo cook.
    sparse = ids.length <= 2,
    passSpace = sparse ? 35 : 32,
    room = height - t.pagerReservedHeight,
    unit = Math.max(
      room < 3 * (minWall + passSpace + t.stationHeight) ? 2 : 3,
      Math.floor(Math.min(width / 300, height / 185) + 0.75),
    ),
    sceneWidth = width / unit,
    preferred = columnCount(ids.length),
    banquet = ids.length > 6,
    available = room / unit - passSpace,
    gridWidth = sceneWidth - t.stationGridHorizontalInset,
    occupiedIds = ids.filter((id): id is string => id !== null),
    passWidth = Math.min(sparse ? t.sparsePassWidth : 132, sceneWidth * 0.52),
    // A bigger cook needs room both at the station and at the pass.
    passTop = 3,
    largeWall = Math.max(
      minWall,
      t.pagerReservedHeight / unit +
        t.blocked.cookHeight * t.sparseScale -
        passTop -
        t.blocked.cookY,
    ),
    labelSpace = unit === 2 ? 42 : 30,
    rowHeight = (scale: number) =>
      Math.max(t.stationHeight * scale, 36 * scale + labelSpace / unit),
    scale = banquet
      ? t.banquetScale
      : sparse &&
          available - largeWall >= rowHeight(t.sparseScale) &&
          gridWidth >=
            t.stationWidth * t.sparseScale * preferred +
              t.stationGutter * (preferred - 1)
        ? t.sparseScale
        : 1,
    gutter = banquet ? 0 : t.stationGutter,
    maxColumns = Math.max(
      1,
      Math.min(
        t.maxStationColumns,
        Math.floor((gridWidth + gutter) / (t.stationWidth * scale + gutter)),
      ),
    ),
    minRow = rowHeight(scale),
    maxRows = Math.max(1, Math.floor((available - minWall) / minRow)),
    paged = preferred > maxColumns || ids.length > preferred * maxRows,
    capacity = paged ? maxColumns * maxRows : Math.max(1, occupiedIds.length),
    pageCount = Math.max(1, Math.ceil(occupiedIds.length / capacity)),
    pageIndex = Math.max(0, Math.min(Math.trunc(requestedPage), pageCount - 1)),
    visibleIds = occupiedIds.slice(
      pageIndex * capacity,
      (pageIndex + 1) * capacity,
    ),
    slots = paged ? visibleIds : ids,
    columns = paged
      ? Math.min(maxColumns, Math.max(1, slots.length))
      : preferred,
    rows = Math.max(1, Math.ceil(slots.length / columns)),
    // Fit the rows before spending any spare room on the back wall.
    gridRows = paged ? maxRows : rows,
    wallHeight = Math.max(
      scale > 1 ? largeWall : minWall,
      Math.min(56, (room / unit) * 0.29, available - gridRows * minRow),
    ),
    gridTop = wallHeight + passSpace,
    cellHeight = Math.min(
      Math.max(minRow, t.maxStationHeight * scale),
      (available - wallHeight) / gridRows,
    ),
    cellWidth = Math.min(
      t.stationMaxWidth * scale,
      (gridWidth - gutter * (columns - 1)) / columns,
    ),
    left = (sceneWidth - cellWidth * columns - gutter * (columns - 1)) / 2,
    // Share exact edges for drawing and clicks. Half pixels preserve
    // the width of a 1.5× station when the base unit is odd.
    edge = (value: number) => Math.round(value * unit * 2) / 2,
    columnLeft = (column: number) => edge(left + column * (cellWidth + gutter)),
    rowTop = (row: number) => edge(gridTop + row * cellHeight);
  const stations: StationLayout[] = [];
  slots.forEach((id, index) => {
    if (id === null) return;
    const row = Math.floor(index / columns),
      column = index % columns,
      x = columnLeft(column),
      y = rowTop(row);
    stations.push({
      id,
      row,
      column,
      scale,
      x,
      y,
      width: columnLeft(column + 1) - x - gutter * unit,
      height: rowTop(row + 1) - y,
    });
  });
  return {
    unit,
    wall: { x: 0, y: 0, width, height: wallHeight * unit },
    pass: {
      x: ((sceneWidth - passWidth) * unit) / 2,
      y: (wallHeight + passTop) * unit,
      width: passWidth * unit,
      height: 18 * unit,
    },
    stations,
    columns,
    rows,
    banquet,
    totalCount: occupiedIds.length,
    capacity,
    pageIndex,
    pageCount,
    visibleIds,
  };
}
export function stationNameSize(unit: number) {
  return Math.max(10, 2.5 * unit);
}

export function computeFreezerLayout(
  width: number,
  height: number,
  boardIds: readonly number[],
): FreezerLayout {
  const freezer = tokens.freezer,
    frame = Math.max(
      freezer.frame.min,
      Math.min(freezer.frame.max, width * freezer.frame.widthRatio),
    ),
    inner = {
      x: frame,
      y: frame,
      width: Math.max(0, width - frame * 2),
      height: Math.max(0, height - frame * 2),
    },
    rackWidth = Math.min(
      freezer.rack.maxWidth,
      Math.max(freezer.rack.minWidth, inner.width * freezer.rack.widthRatio),
    ),
    doorWidth = Math.min(
      freezer.door.maxWidth,
      Math.max(freezer.door.minWidth, inner.width * freezer.door.widthRatio),
    ),
    doorHeight = Math.min(
      freezer.door.maxHeight,
      Math.max(freezer.door.minHeight, inner.height * freezer.door.heightRatio),
    ),
    door = {
      x: width / 2 - doorWidth / 2,
      y: frame + freezer.door.top,
      width: doorWidth,
      height: doorHeight,
    },
    racks = [
      {
        x: frame + freezer.rack.inset,
        y: frame + freezer.rack.top,
        width: rackWidth,
        height: Math.max(
          freezer.rack.minHeight,
          inner.height - freezer.rack.top - freezer.rack.bottom,
        ),
      },
      {
        x: width - frame - rackWidth - freezer.rack.inset,
        y: frame + freezer.rack.top,
        width: rackWidth,
        height: Math.max(
          freezer.rack.minHeight,
          inner.height - freezer.rack.top - freezer.rack.bottom,
        ),
      },
    ],
    frost = [
      {
        x: frame + freezer.rack.inset,
        y: frame,
        width: rackWidth,
        height: freezer.frost.topHeight,
      },
      {
        x: width - frame - freezer.rack.inset - rackWidth,
        y: frame,
        width: rackWidth,
        height: freezer.frost.topHeight,
      },
      {
        x: door.x - freezer.frost.door.x,
        y: door.y + door.height - freezer.frost.door.y,
        width: door.width + freezer.frost.door.x * 2,
        height: freezer.frost.door.height,
      },
      ...racks.map((rack) => ({
        x: rack.x - freezer.frost.rack.x,
        y: rack.y + rack.height - freezer.frost.rack.y,
        width: rack.width + freezer.frost.rack.x * 2,
        height: freezer.frost.rack.height,
      })),
    ],
    emptyPill = {
      x: width / 2 - Math.min(freezer.emptyPill.width, inner.width) / 2,
      y:
        height * (1 - freezer.emptyPill.bottomRatio) - freezer.emptyPill.height,
      width: Math.min(freezer.emptyPill.width, inner.width),
      height: freezer.emptyPill.height,
    },
    floor = {
      x: racks[0]!.x + racks[0]!.width + freezer.rack.floorGap,
      y: door.y + door.height + freezer.door.floorGap,
      width: Math.max(
        0,
        racks[1]!.x -
          (racks[0]!.x + racks[0]!.width) -
          freezer.rack.floorGap * 2,
      ),
      height: Math.max(
        0,
        emptyPill.y - (door.y + door.height + freezer.door.floorGap),
      ),
    },
    slotWidth = freezer.slot.width,
    slotHeight = freezer.slot.height,
    sideColumns = Math.max(
      0,
      Math.floor((floor.width - freezer.slot.aisleWidth) / (slotWidth * 2)),
    ),
    columns = sideColumns * 2 || (floor.width >= slotWidth ? 1 : 0),
    rows = Math.max(0, Math.floor(floor.height / slotHeight)),
    capacity = columns * rows,
    visible = capacity ? boardIds.slice(-capacity) : [],
    spirits = visible.map((id, index) => {
      const row = Math.floor(index / columns),
        column = index % columns,
        depth = Math.floor(column / 2),
        x =
          column % 2 === 0
            ? floor.x + depth * slotWidth
            : floor.x + floor.width - (depth + 1) * slotWidth;
      return {
        id,
        x,
        y: floor.y + row * slotHeight,
        width: slotWidth,
        height: slotHeight,
      };
    });
  return {
    room: { x: 0, y: 0, width, height },
    inner,
    door,
    racks,
    frost,
    emptyPill,
    floor,
    spirits,
    totalSpirits: boardIds.length,
  };
}
