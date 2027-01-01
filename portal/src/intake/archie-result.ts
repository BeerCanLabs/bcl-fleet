// Read the intent map from Archie's finished run result (docs/archie-intent-map.md, section 2).
// Archie returns one fenced json block holding { "intentMap": { "initiative": ..., "epics": [...] } }.
// The portal also accepts that block as an object, or a bare epic map or initiative map.

import { checkMap } from '../../../packages/map-design-system/src/validate.ts';
import { hashEpicMap } from '../approval/content.ts';
import { gaveUp, OUT_OF_STEPS } from './again.ts';
import { assertNoSecrets } from '../secrets/detect.ts';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export interface ArchieEpicMap {
  mapId: string;
  epicNumber: number;
  json: Obj;
}

export interface ArchieIntentMap {
  initiative: Obj | null;
  epics: ArchieEpicMap[];
  /** The epic map each epic of the initiative map means, by the epic's id there. */
  links?: Record<string, string>;
  /** What the map checks advise about these maps, for example a slice that waits for another slice. */
  warnings?: string[];
}

export class IntentMapResultError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

/** Collect the text parts of a run result: a string, or reply/text/output/message fields, or content parts. */
export function resultTexts(result: unknown): string[] {
  if (typeof result === 'string') return [result];
  if (Array.isArray(result)) return result.flatMap(resultTexts);
  if (!isObj(result)) return [];
  const out: string[] = [];
  for (const key of ['reply', 'text', 'output', 'message', 'content', 'result']) {
    const v = result[key];
    if (v === undefined) continue;
    out.push(...resultTexts(v));
  }
  return out;
}

/** The agent used all its steps, so this run brought no answer: the factory says so beside the answer, and an older one in a sentence instead of it. */
export const ranOutOfSteps = (result: unknown): boolean =>
  [result, isObj(result) ? result.output : undefined].some((r) => isObj(r) && r.stopped === 'step_limit') || resultTexts(result).some(gaveUp);

/**
 * What each json block of a text holds, found by its opening fence alone. The factory keeps the end of an answer that is too long,
 * so the first fence left in it may close a block whose start is gone, and pairing fences from there misses every later block.
 */
export function openedJsonBlocks(text: string): string[] {
  return [...text.matchAll(/```json[ \t]*\r?\n/gi)].flatMap((open) => {
    const from = open.index + open[0].length;
    const end = text.indexOf('```', from);
    return end < 0 ? [] : [text.slice(from, end)];
  });
}

export function jsonBlocks(text: string): unknown[] {
  const blocks: unknown[] = [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(text))) {
    try { blocks.push(JSON.parse(m[1]!.trim())); } catch { /* not json */ }
  }
  if (!blocks.length) {
    // The result is asked for at the end of the answer, so the last block comes first.
    for (const block of openedJsonBlocks(text).reverse()) {
      try { blocks.push(JSON.parse(block.trim())); } catch { /* not json */ }
    }
  }
  if (!blocks.length) {
    const t = text.trim();
    if (t.startsWith('{')) {
      try { blocks.push(JSON.parse(t)); } catch { /* not json */ }
    }
  }
  return blocks;
}

/** The maps a product has already. */
export interface KnownMaps {
  /** The approved ones in the order they were approved. Each with the id of its epic, the number of the epic's issue when the map says one, and, when the team approved it, what it says (`saidBy`) and the epic issue its approval is for (`approvalIsFor`). */
  maps: Array<{ n: number; epicId: string | null; issue: number | null; approved: string | null; approvedFor?: number | null }>;
  /** Whether something was ever kept under this number. */
  used(n: number): boolean;
}

const epicOf = (map: Obj): Obj => (isObj(map.epic) ? map.epic : {});
/** The issue number a map says its epic has. */
export const epicNumberIn = (map: unknown): number | null => { const n = isObj(map) ? epicOf(map).number : undefined; return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null; };
/** The id of a map's epic. It says which epic a map is of; a number may still be missing. */
export const epicIdOf = (map: unknown): string | null => { const id = isObj(map) ? epicOf(map).id : undefined; return typeof id === 'string' && id ? id : null; };

/** What a map says, to tell a changed one from one drawn again: without its version, its approval and the number its epic got since. */
export function saidBy(map: Obj): string {
  const { approval: _approval, ...rest } = map;
  return hashEpicMap({ ...rest, epic: { ...epicOf(map), number: undefined } });
}

/**
 * The epic issue that the approval of a map and of the others of its epic is for: the one the last of them names, else the one
 * kept for the first that was Ready with it, else null. `maps` are the approved ones in the order they were approved.
 */
export function approvalIsFor<M extends { data: unknown; epicIssue?: number }>(maps: M[], mine: M | undefined, counts: (m: M) => boolean = () => true): number | null {
  const epic = mine === undefined ? null : epicIdOf(mine.data);
  const line = maps.filter((m) => m === mine || (epic !== null && epicIdOf(m.data) === epic));
  const names = line.findLast((m) => epicNumberIn(m.data) !== null && counts(m));
  return names ? epicNumberIn(names.data) : line.find((m) => m.epicIssue !== undefined)?.epicIssue ?? null;
}

/**
 * The number each map is kept under: that of the same epic's map before, by the epic's id or its issue, unless that one is
 * approved and says something else (an approved map cannot change, so the new one is kept beside it); else its own epic's
 * number, unless a map of another epic has it; else the first that was never used.
 */
function placesOf(maps: Obj[], known?: KnownMaps): number[] {
  const places = new Map<number, number>(); // index to number
  const taken = new Set<number>();
  const give = (i: number, n: number) => { places.set(i, n); taken.add(n); };
  // Only the last approved map of an epic counts: going back to an earlier one is a change too.
  const replaced = (known?.maps ?? []).filter((m, i, all) => m.approved !== null && m.epicId !== null && all.slice(i + 1).some((x) => x.approved !== null && x.epicId === m.epicId));
  // Naming another epic than the approval is for is a change as well: the team approves that.
  const otherEpic = (m: KnownMaps['maps'][number], map: Obj) => typeof m.approvedFor === 'number' && epicNumberIn(map) !== null && epicNumberIn(map) !== m.approvedFor;
  const same = (m: KnownMaps['maps'][number], map: Obj) => m.approved === null || (!replaced.includes(m) && m.approved === saidBy(map) && !otherEpic(m, map));
  const sameAs = (fits: (m: KnownMaps['maps'][number], map: Obj) => boolean) => maps.forEach((map, i) => {
    const before = places.has(i) ? undefined : known?.maps.find((m) => !taken.has(m.n) && fits(m, map) && same(m, map));
    if (before) give(i, before.n);
  });
  sameAs((m, map) => m.epicId !== null && m.epicId === epicIdOf(map));
  sameAs((m, map) => m.issue !== null && m.issue === epicNumberIn(map));
  maps.forEach((map, i) => {
    const n = epicNumberIn(map);
    if (n !== null && !places.has(i) && !taken.has(n) && !known?.maps.some((m) => m.n === n)) give(i, n);
  });
  maps.forEach((_, i) => {
    let n = 1;
    if (places.has(i)) return;
    while (taken.has(n) || known?.used(n)) n += 1;
    give(i, n);
  });
  return maps.map((_, i) => places.get(i)!);
}

/**
 * The map each epic of an initiative map means, by the names Archie gave: the epic's id, its number, or, for maps without a
 * number, `epic-1` for the first. An epic whose map he did not draw again means the approved map the product has of it. Only then
 * does a place count, and only for a map nothing names.
 */
function linksOf(cards: Obj[], maps: ArchieEpicMap[], known?: KnownMaps): Array<string | undefined> {
  const named = cards.map((card) => {
    const ref = typeof card.epic_map === 'string' ? fileStem(card.epic_map) : '';
    const ids = [ref, ...(typeof card.id === 'string' ? [card.id] : [])].filter(Boolean);
    const find = (fits: (map: Obj, at: number) => boolean) => maps.find((m, at) => fits(m.json, at))?.mapId;
    const byId = (id: string) => find((m) => fileStem(epicIdOf(m) ?? '') === id);
    const before = known?.maps.findLast((m) => m.approved !== null && m.epicId !== null && ids.includes(fileStem(m.epicId)));
    return (ref ? byId(ref) ?? find((m) => epicNumberIn(m) !== null && ref === `epic-${epicNumberIn(m)}`) : undefined)
      ?? (typeof card.number === 'number' ? find((m) => epicNumberIn(m) === card.number) : undefined)
      ?? (typeof card.id === 'string' ? byId(card.id) : undefined)
      ?? (before ? `epic-${before.n}` : undefined)
      ?? (ref ? find((m, at) => epicNumberIn(m) === null && ref === `epic-${at + 1}`) : undefined);
  });
  const free = maps.map((m) => m.mapId).filter((id) => !named.includes(id));
  return named.map((id, i) => {
    if (id !== undefined) return id;
    const own = free.indexOf(maps[i]?.mapId ?? '');
    return free.splice(own < 0 ? 0 : own, 1)[0];
  });
}

function fileStem(path: string): string {
  return path.replace(/^.*\//, '').replace(/\.json$/i, '');
}

/** Find the intent map in a run result and check it. Throws IntentMapResultError with a plain reason. */
export function intentMapFromResult(result: unknown, known?: KnownMaps): ArchieIntentMap {
  const candidates: unknown[] = [];
  const objects = (v: unknown, depth = 0): void => {
    if (depth > 4) return;
    if (Array.isArray(v)) { for (const x of v) objects(x, depth + 1); return; }
    if (!isObj(v)) return;
    if (isObj(v.intentMap) || typeof v.kind === 'string') candidates.push(v);
    for (const key of ['result', 'output', 'content']) if (v[key] !== undefined && typeof v[key] !== 'string') objects(v[key], depth + 1);
  };
  objects(result);
  for (const text of resultTexts(result)) candidates.push(...jsonBlocks(text));

  let block: Obj | null = null;
  for (const c of candidates) {
    if (!isObj(c)) continue;
    if (isObj(c.intentMap)) { block = c.intentMap; break; }
    if (c.kind === 'epic-map' || c.kind === 'initiative-map') { block = c; break; }
  }
  if (!block) throw new IntentMapResultError(ranOutOfSteps(result) ? OUT_OF_STEPS : 'the result holds no intent map JSON block');

  let initiative: Obj | null = null;
  let epicMaps: Obj[] = [];
  if (isObj(block.intentMap)) block = block.intentMap;
  if (block.kind === 'epic-map') {
    epicMaps = [block];
  } else if (block.kind === 'initiative-map') {
    initiative = block;
    epicMaps = Array.isArray(block.epicMaps) ? block.epicMaps.filter(isObj) : [];
  } else {
    initiative = isObj(block.initiative) ? block.initiative : null;
    epicMaps = Array.isArray(block.epics) ? block.epics.filter(isObj) : [];
    if (!initiative && !epicMaps.length) throw new IntentMapResultError('the intent map block holds no epic maps');
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  if (!epicMaps.length) errors.push('the intent map has no epic map');
  const epics: ArchieEpicMap[] = [];
  const places = placesOf(epicMaps, known);
  epicMaps.forEach((map, i) => {
    // An approved map that he drew again unchanged is not held to rules made since.
    const check = checkMap(map, { stored: known?.maps.some((m) => m.approved !== null && m.approved === saidBy(map)) ?? false });
    if (!check.ok || check.kind !== 'epic-map') {
      errors.push(`epic map ${i + 1} is not valid: ${check.errors.join('; ') || 'not an epic map'}`);
      return;
    }
    const n = places[i]!;
    warnings.push(...check.warnings.map((w) => `epic map epic-${n}: ${w}`));
    epics.push({ mapId: `epic-${n}`, epicNumber: n, json: map });
  });

  let links: Record<string, string> | undefined;
  if (initiative) {
    const check = checkMap(initiative);
    if (!check.ok || check.kind !== 'initiative-map') {
      errors.push(`the initiative map is not valid: ${check.errors.join('; ') || 'not an initiative map'}`);
    } else if (epics.length) {
      // Check each initiative epic points at a returned epic map. The stored map stays as Archie returned it;
      // which stored epic map each of its epics means is kept beside it.
      const list = Array.isArray(initiative.epics) ? initiative.epics.filter(isObj) : [];
      const linked = new Set<string>();
      links = {};
      for (const [i, mapId] of linksOf(list, epics, known).entries()) {
        if (!mapId) continue;
        linked.add(mapId);
        if (typeof list[i]!.id === 'string') links[list[i]!.id as string] = mapId;
      }
      const missing = epics.filter((e) => !linked.has(e.mapId));
      if (missing.length && list.length) {
        // Every returned epic map should be reachable from the initiative map.
        for (const e of missing) errors.push(`epic map ${e.mapId} is not linked from the initiative map`);
      }
      delete initiative.epicMaps;
    }
  }
  if (errors.length) throw new IntentMapResultError(errors.join('; '));

  const out: ArchieIntentMap = { initiative, epics, ...(links ? { links } : {}), ...(warnings.length ? { warnings } : {}) };
  try {
    assertNoSecrets(out);
  } catch {
    throw new IntentMapResultError('the intent map looks like it contains a secret');
  }
  return out;
}
