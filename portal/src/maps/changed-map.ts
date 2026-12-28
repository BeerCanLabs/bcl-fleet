// When the team approves a changed map of an epic, the last approved one counts, and what was recorded on an earlier one
// follows it (docs/map-progress.md, "When a changed map is approved"). A demo that is the same on both goes on there with
// its stories, checks and sign-offs; a changed one starts anew. Worked out when somebody asks: no record is rewritten.

import { hashContent } from '../approval/content.ts';
import { epicIdOf } from '../intake/archie-result.ts';
import type { ProgressRecords, SignOff, StoryLink } from './progress.ts';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** What moves by itself, so it does not make a demo another one: its number, its phase and its progress. */
const MOVES = ['demo', 'phase', 'completed', 'progress', 'sign_off'];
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

/** A story on a demo that is changed or gone on the map that counts now. */
export interface LeftBehind extends StoryLink { now: string; reason: string }

export interface CurrentRecords { records: ProgressRecords; left: LeftBehind[] }

/** Where a demo of an approved map is now: on the last approved map of the epic when it is the same there, else where it was. */
export function placeNow(maps: Approved[]): (map: string, demo: string) => { map: string; reason?: string; now?: string } {
  const known = new Map<string, { map: string; reason?: string; now?: string }>();
  return (map, demo) => {
    const key = JSON.stringify([map, demo]);
    let place = known.get(key);
    if (!place) {
      const line = fromMapOn(maps, map);
      const [first, last] = [line[0], line.at(-1)];
      const reason = first && last ? demoChange(first, last, demo) : null;
      place = reason === null ? { map: last?.mapId ?? map } : { map, reason, now: last!.mapId };
      known.set(key, place);
    }
    return place;
  };
}

/** The records as they count now: those of a demo that is the same on the last approved map of its epic stand on that map. */
export function currentRecords(records: Readonly<ProgressRecords>, maps: Approved[]): CurrentRecords {
  const at = placeNow(maps);
  const moved = <T extends { map: string; demo: string }>(list: T[]): T[] => list.map((r) => { const { map } = at(r.map, r.demo); return map === r.map ? r : { ...r, map }; });
  const checks = new Map<string, ProgressRecords['checks'][number]>();
  // One check counts for a demo: the last. That an earlier one failed still counts against a sign-off from before it.
  for (const c of moved(records.checks).sort((a, b) => a.at.localeCompare(b.at))) {
    const key = JSON.stringify([c.map, c.demo]);
    const failedAt = [checks.get(key)?.failedAt, c.failedAt].filter((x) => x !== undefined).sort().at(-1);
    checks.set(key, { ...c, ...(failedAt ? { failedAt } : {}) });
  }
  return {
    records: {
      ...records,
      links: moved(records.links), changes: moved(records.changes), checks: [...checks.values()],
      signOffs: records.signOffs.map((s): SignOff => { const { map } = at(s.map, s.demo); return map === s.map ? s : { ...s, map, signed_on: s.map }; }),
      // The team's last words count, on whichever map they were written.
      interactions: moved([...records.interactions].sort((a, b) => b.at.localeCompare(a.at))),
      // Who was named for a whole map is named for the demos of it that are the same, and for no new one.
      delegations: records.delegations.flatMap((d) => {
        if (d.demo !== undefined) return moved([d as typeof d & { demo: string }]);
        const line = fromMapOn(maps, d.map);
        const demos = line.length > 1 ? (line[0]!.data as { demos?: Array<{ id: string }> }).demos ?? [] : [];
        return line.length > 1 ? demos.flatMap(({ id }) => { const p = at(d.map, id); return p.reason ? [] : [{ ...d, map: p.map, demo: id }]; }) : [d];
      }),
    },
    left: records.links.flatMap((l) => { const p = at(l.map, l.demo); return p.reason ? [{ ...l, now: p.now!, reason: p.reason }] : []; }),
  };
}
