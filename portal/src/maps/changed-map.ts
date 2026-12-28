// When the team approves a changed map of an epic, the last approved one counts, and what was recorded on an earlier one
// follows it (docs/map-progress.md, "When a changed map is approved"). A demo that is the same on both goes on there with
// its stories, checks and sign-offs; a changed one starts anew. Worked out when somebody asks: no record is rewritten.

import { hashContent } from '../approval/content.ts';
import { epicIdOf } from '../intake/archie-result.ts';
import type { LeftBehind, ProgressRecords, SignOff } from './progress.ts';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** What moves by itself, so it does not make a demo another one: its number, its phase and its progress, today's fields and the coming ones. */
const MOVES = ['demo', 'phase', 'status', 'status_tone', 'completed', 'progress', 'sign_off'];
const WORDS: Record<string, string> = { lane_id: 'slice', name: 'name', demo_line: 'demo line', observable: 'what can be observed', value_statement: 'value', actions: 'steps' };

const demoOn = (map: unknown, id: string): Obj | undefined => {
  const demos = isObj(map) ? map.demos : undefined;
  return Array.isArray(demos) ? demos.find((d): d is Obj => isObj(d) && d.id === id) : undefined;
};

/** An approved map. Lists of them are in the order in which they were approved. */
export interface Approved { mapId: string; data: unknown }

/** The approved maps of the epic of this one, from this one to the last. Only itself when it is the last, none when it is not approved. */
export function fromMapOn<M extends Approved>(maps: M[], mapId: string): M[] {
  const at = maps.findIndex((m) => m.mapId === mapId);
  if (at < 0) return [];
  const epic = epicIdOf(maps[at]!.data);
  return maps.slice(at).filter((m, i) => i === 0 || (epic !== null && epicIdOf(m.data) === epic));
}

/** The maps that count now: the last approved one of each epic. */
export const currentMaps = <M extends Approved>(maps: M[]): M[] => maps.filter((m) => fromMapOn(maps, m.mapId).length === 1);

/** What is different about a demo on a later map of the epic, in plain words; null when it is the same. */
export function demoChange(from: Approved, to: Approved, demo: string): string | null {
  const [was, is] = [demoOn(from.data, demo), demoOn(to.data, demo)];
  if (from.mapId === to.mapId) return null;
  if (!was || !is) return `demo ${demo} of ${from.mapId} is not on ${to.mapId}, which the team approved after it`;
  const differs = [...new Set([...Object.keys(was), ...Object.keys(is)])].filter((k) => !MOVES.includes(k) && hashContent(was[k] ?? null) !== hashContent(is[k] ?? null));
  if (!differs.length) return null;
  return `demo ${demo} of ${from.mapId} was changed on ${to.mapId}, which the team approved after it. Different: ${differs.map((k) => WORDS[k] ?? k).join(', ')}`;
}

/** Where a demo of an approved map is now. */
export interface PlaceNow {
  /** The last approved map of the epic when the demo is the same there, else the map it was on. */
  map: string;
  /** Why it is not on the last one, and which that is. */
  reason?: string;
  now?: string;
  /** Also the same on every map approved in between, so what was seen of it still holds. */
  steady: boolean;
}

export function placeNow(maps: Approved[]): (map: string, demo: string) => PlaceNow {
  const known = new Map<string, PlaceNow>();
  return (map, demo) => {
    const key = JSON.stringify([map, demo]);
    let place = known.get(key);
    if (!place) {
      const [first, ...later] = fromMapOn(maps, map);
      const last = later.at(-1);
      const reason = first && last ? demoChange(first, last, demo) : null;
      place = reason === null ? { map: last?.mapId ?? map, steady: later.every((m) => demoChange(first!, m, demo) === null) } : { map, reason, now: last!.mapId, steady: false };
      known.set(key, place);
    }
    return place;
  };
}

/**
 * The records as they count now: those of a demo that is the same on the last approved map of its epic stand on that map.
 * A story goes by the two maps alone. A check, a sign-off and what the team said about it also need the demo to have stayed the
 * same in between: when it was changed and changed back, something else was built since.
 */
export function currentRecords(records: Readonly<ProgressRecords>, maps: Approved[]): ProgressRecords & { left: LeftBehind[] } {
  const at = placeNow(maps);
  const moved = <T extends { map: string; demo: string }>(list: T[], steady: boolean): T[] => list.map((r) => { const p = at(r.map, r.demo); return p.map === r.map || (steady && !p.steady) ? r : { ...r, map: p.map }; });
  const checks = new Map<string, ProgressRecords['checks'][number]>();
  // One check counts for a demo: the last. That an earlier one failed still counts against a sign-off from before it.
  for (const c of moved(records.checks, true).sort((a, b) => a.at.localeCompare(b.at))) {
    const key = JSON.stringify([c.map, c.demo]);
    const failedAt = [checks.get(key)?.failedAt, c.failedAt].filter((x) => x !== undefined).sort().at(-1);
    checks.set(key, { ...c, ...(failedAt ? { failedAt } : {}) });
  }
  return {
    ...records,
    links: moved(records.links, false), changes: moved(records.changes, false), checks: [...checks.values()],
    signOffs: moved(records.signOffs, true).map((s, i): SignOff => { const was = records.signOffs[i]!.map; return s.map === was ? s : { ...s, signed_on: was }; }),
    // The team's last words count, on whichever map they were written.
    interactions: moved([...records.interactions].sort((a, b) => b.at.localeCompare(a.at)), true),
    // Who was named for a whole map is named for the demos of it that are the same, and for no new one.
    delegations: records.delegations.flatMap((d) => {
      if (d.demo !== undefined) return moved([d as typeof d & { demo: string }], true);
      if (fromMapOn(maps, d.map).length < 2) return [d];
      const { demos } = maps.find((m) => m.mapId === d.map)!.data as { demos?: Array<{ id: string }> };
      return (demos ?? []).flatMap(({ id }) => { const p = at(d.map, id); return p.steady ? [{ ...d, map: p.map, demo: id }] : []; });
    }),
    left: records.links.flatMap((l) => { const p = at(l.map, l.demo); return p.reason ? [{ ...l, now: p.now!, reason: p.reason }] : []; }),
  };
}
