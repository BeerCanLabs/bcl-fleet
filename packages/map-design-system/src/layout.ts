import type { Lane, MapCard, NormalizedMap } from './model.ts';
import { textBlockHeight, wrap } from './wrap.ts';

export const MARGIN = 16;
export const LABEL_W = 176;
export const LABEL_GAP = 16;
export const CARD_W = 208;
export const COL_GAP = 52;
export const CARD_PAD = 12;
export const STACK_GAP = 12;
export const ROW_PAD = 14;
export const TITLE_SIZE = 14;
export const TITLE_LH = 18;
export const LABEL_SIZE = 13;
export const LABEL_LH = 17;
export const KICKER_LH = 16;
export const BADGE_H = 20;
export const PHASE_TITLE_LH = 20;
export const PHASE_SUM_SIZE = 11;
export const PHASE_SUM_LH = 14;

export interface Rect { x: number; y: number; w: number; h: number }

export interface LaidCard extends Rect {
  card: MapCard;
  title: string[];
  kicker: string;
  laneColor: string;
  merge: boolean;
}

export interface LaidLabel extends Rect {
  lane_id: string;
  lines: string[];
  color: string;
  merge: boolean;
}

export interface LaidPhase extends Rect {
  phase: number;
  title: string;
  summary: string[];
}

export interface LaidEdge {
  from: string;
  to: string;
  d: string;
  label: string;
}

export interface MapLayout {
  width: number;
  height: number;
  mapTop: number;
  labels: LaidLabel[];
  phases: LaidPhase[];
  cards: LaidCard[];
  edges: LaidEdge[];
  rows: Array<{ lane_id: string; y: number; h: number }>;
}

function cardInner(): number {
  return CARD_W - 2 * CARD_PAD;
}

export function measureCard(card: MapCard, merge = false): { title: string[]; h: number; kicker: string } {
  const title = wrap(card.title, cardInner(), TITLE_SIZE, true);
  const kicker = card.kind === 'demo'
    ? `Demo ${card.index}`
    : card.number
      ? `Epic #${card.number}`
      : 'Epic';
  const rows = 1 + (merge ? 1 : 0) + 1 + (card.status ? 1 : 0) + (card.execution ? 1 : 0);
  let h = CARD_PAD * 2 + KICKER_LH + textBlockHeight(title, TITLE_LH) + Math.max(0, rows - 1) * 4;
  if (merge) h += 14;
  if (card.status) h += 16;
  if (card.execution) h += BADGE_H;
  h += 6;
  return { title, h, kicker };
}

function lanePalette(map: NormalizedMap, sliceColors: string[], trackColors: string[], merge: string): Map<string, string> {
  const colors = new Map<string, string>();
  let si = 0;
  let ti = 0;
  for (const lane of map.lanes) {
    if (lane.kind === 'merge') colors.set(lane.id, merge);
    else if (lane.kind === 'track') {
      colors.set(lane.id, trackColors[ti % trackColors.length]!);
      ti += 1;
    } else {
      colors.set(lane.id, sliceColors[si % sliceColors.length]!);
      si += 1;
    }
  }
  return colors;
}

function feedingLaneIds(map: NormalizedMap, mergeLane: Lane, mergeCards: MapCard[]): string[] {
  const ids = new Set<string>();
  const mergeIds = new Set(mergeCards.map((c) => c.id));
  const byId = new Map(map.cards.map((c) => [c.id, c]));
  for (const e of map.edges) {
    if (!mergeIds.has(e.to)) continue;
    const src = byId.get(e.from);
    if (src && src.lane_id !== mergeLane.id) ids.add(src.lane_id);
  }
  if (!ids.size) {
    for (const lane of map.lanes) {
      if (lane.kind !== 'merge') ids.add(lane.id);
    }
  }
  return [...ids];
}

function colX(phaseIndex: number): number {
  return MARGIN + LABEL_W + LABEL_GAP + phaseIndex * (CARD_W + COL_GAP);
}

function overlaps(a: Rect, b: Rect, pad = 0): boolean {
  return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
}

export function layoutMap(
  map: NormalizedMap,
  colors: { slice: string[]; track: string[]; merge: string },
): MapLayout {
  const palette = lanePalette(map, colors.slice, colors.track, colors.merge);
  const phaseIndex = new Map(map.phases.map((p, i) => [p.phase, i]));
  const sliceLanes = map.lanes.filter((l) => l.kind !== 'merge');
  const mergeLanes = map.lanes.filter((l) => l.kind === 'merge');

  const phaseSummaries = map.phases.map((p) => wrap(p.summary, CARD_W, PHASE_SUM_SIZE));
  const phaseHeadH = 8 + PHASE_TITLE_LH + Math.max(1, ...phaseSummaries.map((s) => s.length)) * PHASE_SUM_LH + 10;
  const mapTop = 8 + phaseHeadH;

  const mergeLaneIds = new Set(map.lanes.filter((l) => l.kind === 'merge').map((l) => l.id));
  const measured = new Map(map.cards.map((c) => [c.id, measureCard(c, mergeLaneIds.has(c.lane_id))]));

  const rows: Array<{ lane: Lane; y: number; h: number; labelLines: string[] }> = [];
  let y = mapTop;
  for (const lane of sliceLanes) {
    const labelLines = wrap(lane.name, LABEL_W, LABEL_SIZE, true);
    let stackH = 0;
    for (const phase of map.phases) {
      const cell = map.cards
        .filter((c) => c.lane_id === lane.id && c.phase === phase.phase)
        .sort((a, b) => a.index - b.index || a.id.localeCompare(b.id));
      const h = cell.reduce((sum, c, i) => sum + measured.get(c.id)!.h + (i ? STACK_GAP : 0), 0);
      stackH = Math.max(stackH, h);
    }
    const labelH = textBlockHeight(labelLines, LABEL_LH);
    const h = ROW_PAD * 2 + Math.max(stackH, labelH, 36);
    rows.push({ lane, y, h, labelLines });
    y += h;
  }

  const rowByLane = new Map(rows.map((r) => [r.lane.id, r]));
  const cards: LaidCard[] = [];

  for (const row of rows) {
    for (const phase of map.phases) {
      const cell = map.cards
        .filter((c) => c.lane_id === row.lane.id && c.phase === phase.phase)
        .sort((a, b) => a.index - b.index || a.id.localeCompare(b.id));
      const stackH = cell.reduce((sum, c, i) => sum + measured.get(c.id)!.h + (i ? STACK_GAP : 0), 0);
      let cy = row.y + Math.max(ROW_PAD, Math.round((row.h - stackH) / 2));
      const pi = phaseIndex.get(phase.phase) ?? 0;
      for (const card of cell) {
        const m = measured.get(card.id)!;
        cards.push({
          card,
          title: m.title,
          kicker: m.kicker,
          laneColor: palette.get(row.lane.id) ?? colors.merge,
          merge: false,
          x: colX(pi),
          y: cy,
          w: CARD_W,
          h: m.h,
        });
        cy += m.h + STACK_GAP;
      }
    }
  }

  // Merge points: centered choke among feeding lanes, in the merge demo's phase column.
  for (const mergeLane of mergeLanes) {
    const mergeCards = map.cards
      .filter((c) => c.lane_id === mergeLane.id)
      .sort((a, b) => a.phase - b.phase || a.index - b.index);
    const feedIds = feedingLaneIds(map, mergeLane, mergeCards);
    const feedRows = feedIds.map((id) => rowByLane.get(id)).filter((r): r is NonNullable<typeof r> => !!r);
    const spanTop = feedRows.length ? Math.min(...feedRows.map((r) => r.y)) : mapTop;
    const spanBot = feedRows.length ? Math.max(...feedRows.map((r) => r.y + r.h)) : y;
    const labelLines = wrap(`Merge point: ${mergeLane.name}`, LABEL_W, LABEL_SIZE, true);

    for (const card of mergeCards) {
      const m = measured.get(card.id)!;
      const pi = phaseIndex.get(card.phase) ?? 0;
      const x = colX(pi);
      let cy = Math.round((spanTop + spanBot) / 2 - m.h / 2);
      const trial = (): Rect => ({ x, y: cy, w: CARD_W, h: m.h });
      let guard = 0;
      while (cards.some((c) => overlaps(trial(), c, 8)) && guard < 40) {
        cy += 8;
        guard += 1;
      }
      cards.push({
        card,
        title: m.title,
        kicker: m.kicker,
        laneColor: colors.merge,
        merge: true,
        x,
        y: cy,
        w: CARD_W,
        h: m.h,
      });
    }

    const mergeLaid = cards.filter((c) => c.card.lane_id === mergeLane.id);
    if (mergeLaid.length) {
      const top = Math.min(...mergeLaid.map((c) => c.y));
      rows.push({
        lane: mergeLane,
        y: top,
        h: Math.max(...mergeLaid.map((c) => c.y + c.h)) - top,
        labelLines,
      });
    }
  }

  const labels: LaidLabel[] = [];
  for (const row of rows) {
    if (row.lane.kind === 'merge') continue;
    const lh = textBlockHeight(row.labelLines, LABEL_LH);
    labels.push({
      lane_id: row.lane.id,
      lines: row.labelLines,
      color: palette.get(row.lane.id) ?? colors.merge,
      merge: false,
      x: MARGIN,
      y: row.y + Math.round((row.h - lh) / 2),
      w: LABEL_W,
      h: lh,
    });
  }
  // Merge labels sit with the choke card so the merge point stays readable beside the lanes that feed it.
  for (const row of rows) {
    if (row.lane.kind !== 'merge') continue;
    const mergeLaid = cards.filter((c) => c.card.lane_id === row.lane.id);
    if (!mergeLaid.length) continue;
    const lines = ['Merge point', ...wrap(row.lane.name, CARD_W, LABEL_SIZE, true)];
    const lh = textBlockHeight(lines, LABEL_LH);
    const anchor = mergeLaid[0]!;
    // Keep the merge name under the choke card so it cannot cover the card or the incoming arrows.
    const y = Math.max(...mergeLaid.map((c) => c.y + c.h)) + 8;
    labels.push({
      lane_id: row.lane.id,
      lines,
      color: colors.merge,
      merge: true,
      x: anchor.x,
      y,
      w: CARD_W,
      h: lh,
    });
  }

  const phases: LaidPhase[] = map.phases.map((p, i) => ({
    phase: p.phase,
    title: `Phase ${p.phase}`,
    summary: phaseSummaries[i] ?? [''],
    x: colX(i),
    y: mapTop - phaseHeadH,
    w: CARD_W,
    h: phaseHeadH,
  }));

  const cardById = new Map(cards.map((c) => [c.card.id, c]));
  const grouped = new Map<string, number>();
  const edges: LaidEdge[] = [];
  const sortedEdges = [...map.edges].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  for (const edge of sortedEdges) {
    const src = cardById.get(edge.from);
    const dst = cardById.get(edge.to);
    if (!src || !dst) continue;
    const key = `${src.card.phase}->${dst.card.phase}`;
    const n = grouped.get(key) ?? 0;
    grouped.set(key, n + 1);
    const fan = (n % 5) - 2;
    const x1 = src.x + src.w;
    const y1 = src.y + src.h / 2 + fan * 5;
    const x2 = dst.x;
    const y2 = dst.y + dst.h / 2 + fan * 5;
    const bend = Math.max(28, (x2 - x1) / 2);
    const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + bend).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - bend).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    edges.push({ from: edge.from, to: edge.to, d, label: edge.label });
  }

  const maxCardBot = cards.reduce((m, c) => Math.max(m, c.y + c.h), mapTop);
  const maxLabelBot = labels.reduce((m, l) => Math.max(m, l.y + l.h), mapTop);
  const maxRowBot = rows.reduce((m, r) => Math.max(m, r.y + r.h), mapTop);
  const height = Math.max(maxCardBot, maxLabelBot, maxRowBot) + MARGIN;
  const width = colX(Math.max(0, map.phases.length - 1)) + CARD_W + MARGIN;

  return {
    width,
    height,
    mapTop,
    labels,
    phases,
    cards,
    edges,
    rows: rows.filter((r) => r.lane.kind !== 'merge').map((r) => ({ lane_id: r.lane.id, y: r.y, h: r.h })),
  };
}

export function rectsOverlap(a: Rect, b: Rect): boolean {
  return overlaps(a, b, 0);
}
