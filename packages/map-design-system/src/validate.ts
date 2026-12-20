/** Structural checks for initiative-map and epic-map JSON. Extra fields on valid maps are allowed. */

import { detectKind, type MapKind } from './model.ts';

export interface MapCheck {
  ok: boolean;
  errors: string[];
  warnings: string[];
  kind?: MapKind;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function idsOf(items: unknown[], key: string, label: string, errors: string[]): Set<string> {
  const ids = new Set<string>();
  items.forEach((raw, i) => {
    if (!isObj(raw)) {
      errors.push(`${label}[${i}] must be an object`);
      return;
    }
    const id = str(raw[key]);
    if (!id) errors.push(`${label}[${i}] needs ${key}`);
    else if (ids.has(id)) errors.push(`${label} id ${id} is repeated`);
    else ids.add(id);
  });
  return ids;
}

function checkEdges(edges: unknown, known: Set<string>, errors: string[]): void {
  if (!Array.isArray(edges)) {
    errors.push('edges must be an array');
    return;
  }
  edges.forEach((raw, i) => {
    if (!isObj(raw)) {
      errors.push(`edges[${i}] must be an object`);
      return;
    }
    const from = str(raw.from);
    const to = str(raw.to);
    if (!from || !known.has(from)) errors.push(`edges[${i}] from ${from || '(missing)'} is unknown`);
    if (!to || !known.has(to)) errors.push(`edges[${i}] to ${to || '(missing)'} is unknown`);
  });
}

function checkEpic(data: Record<string, unknown>, errors: string[]): void {
  if (!isObj(data.epic)) errors.push('epic map needs an epic object');
  else if (!str(data.epic.title)) errors.push('epic map needs epic.title');
  if (!Array.isArray(data.lanes) || !data.lanes.length) errors.push('epic map needs lanes');
  if (!Array.isArray(data.phases) || !data.phases.length) errors.push('epic map needs phases');
  if (!Array.isArray(data.demos) || !data.demos.length) errors.push('epic map needs demos');
  const lanes = Array.isArray(data.lanes) ? idsOf(data.lanes, 'id', 'lanes', errors) : new Set<string>();
  const phases = new Set<number>();
  if (Array.isArray(data.phases)) {
    data.phases.forEach((raw, i) => {
      if (!isObj(raw) || typeof raw.phase !== 'number') errors.push(`phases[${i}] needs a phase number`);
      else phases.add(raw.phase);
    });
  }
  const demos = Array.isArray(data.demos) ? data.demos : [];
  const demoIds = idsOf(demos, 'id', 'demos', errors);
  const demoNums = new Set<number>();
  demos.forEach((raw, i) => {
    if (!isObj(raw)) return;
    if (!str(raw.name)) errors.push(`demos[${i}] needs a name`);
    if (!str(raw.demo_line)) errors.push(`demos[${i}] needs a demo_line`);
    const lane = str(raw.lane_id);
    if (!lane || !lanes.has(lane)) errors.push(`demos[${i}] lane_id ${lane || '(missing)'} is unknown`);
    if (typeof raw.phase !== 'number' || !phases.has(raw.phase)) {
      errors.push(`demos[${i}] phase ${String(raw.phase ?? '(missing)')} is unknown`);
    }
    if (typeof raw.demo !== 'number') errors.push(`demos[${i}] needs a demo number`);
    else if (demoNums.has(raw.demo)) errors.push(`demo number ${raw.demo} is repeated`);
    else demoNums.add(raw.demo);
  });
  checkEdges(data.edges ?? [], demoIds, errors);
}

function checkInitiative(data: Record<string, unknown>, errors: string[]): void {
  if (!isObj(data.initiative)) errors.push('initiative map needs an initiative object');
  else if (!str(data.initiative.title)) errors.push('initiative map needs initiative.title');
  if (!Array.isArray(data.tracks) || !data.tracks.length) errors.push('initiative map needs tracks');
  if (!Array.isArray(data.layers) || !data.layers.length) errors.push('initiative map needs layers');
  if (!Array.isArray(data.epics) || !data.epics.length) errors.push('initiative map needs epics');
  const tracks = Array.isArray(data.tracks) ? idsOf(data.tracks, 'id', 'tracks', errors) : new Set<string>();
  const layers = new Set<number>();
  if (Array.isArray(data.layers)) {
    data.layers.forEach((raw, i) => {
      if (!isObj(raw) || typeof raw.layer !== 'number') errors.push(`layers[${i}] needs a layer number`);
      else layers.add(raw.layer);
    });
  }
  const epics = Array.isArray(data.epics) ? data.epics : [];
  const epicIds = idsOf(epics, 'id', 'epics', errors);
  epics.forEach((raw, i) => {
    if (!isObj(raw)) return;
    if (!str(raw.title)) errors.push(`epics[${i}] needs a title`);
    const track = str(raw.track_id);
    if (!track || !tracks.has(track)) errors.push(`epics[${i}] track_id ${track || '(missing)'} is unknown`);
    if (typeof raw.layer !== 'number' || !layers.has(raw.layer)) {
      errors.push(`epics[${i}] layer ${String(raw.layer ?? '(missing)')} is unknown`);
    }
    if (raw.epic_map != null && (typeof raw.epic_map !== 'string' || !raw.epic_map.endsWith('.json'))) {
      errors.push(`epics[${i}] epic_map must be a .json path`);
    }
  });
  checkEdges(data.edges ?? [], epicIds, errors);
}

/** Validate one parsed map. Does not rewrite the JSON. */
export function validateMap(data: unknown): MapCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isObj(data)) return { ok: false, errors: ['map JSON must be an object'], warnings };
  let kind: MapKind;
  try {
    kind = detectKind(data);
  } catch (e) {
    return { ok: false, errors: [(e as Error).message], warnings };
  }
  if (typeof data.version !== 'number') errors.push('map needs a numeric version');
  if (kind === 'epic-map') checkEpic(data, errors);
  else checkInitiative(data, errors);
  return { ok: errors.length === 0, errors, warnings, kind };
}

export function parseMapJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    throw new Error(`map JSON is not valid JSON: ${(e as Error).message}`);
  }
}
