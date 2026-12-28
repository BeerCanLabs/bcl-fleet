// Read the intent map from Archie's finished run result (docs/archie-intent-map.md, section 2).
// Archie returns one fenced json block holding { "intentMap": { "initiative": ..., "epics": [...] } }.
// The portal also accepts that block as an object, or a bare epic map or initiative map.

import { checkMap } from '../../../packages/map-design-system/src/validate.ts';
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

function jsonBlocks(text: string): unknown[] {
  const blocks: unknown[] = [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(text))) {
    try { blocks.push(JSON.parse(m[1]!.trim())); } catch { /* not json */ }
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
  /** Each with the id of its epic, and whether the team approved it. */
  maps: Array<{ n: number; epicId: string | null; approved: boolean }>;
  /** Whether something was ever kept under this number. */
  used(n: number): boolean;
}

const epicOf = (map: Obj): Obj => (isObj(map.epic) ? map.epic : {});
const numberIn = (map: Obj): number | null => { const n = epicOf(map).number; return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null; };
/** The id of a map's epic. It says which epic a map is of; a number may still be missing. */
export const epicIdOf = (map: unknown): string | null => { const id = isObj(map) ? epicOf(map).id : undefined; return typeof id === 'string' && id ? id : null; };

/**
 * The number each map is kept under: that of the same epic's map before; else its own epic's number, unless an approved map
 * of another epic has it; else the first that was never used.
 */
function placesOf(maps: Obj[], known?: KnownMaps): number[] {
  const places = new Map<number, number>(); // index to number
  const taken = new Set<number>();
  const give = (i: number, n: number) => { places.set(i, n); taken.add(n); };
  maps.forEach((map, i) => {
    const id = epicIdOf(map);
    const same = id === null ? undefined : known?.maps.find((m) => m.epicId === id && !taken.has(m.n));
    if (same) give(i, same.n);
  });
  maps.forEach((map, i) => {
    const n = numberIn(map);
    if (n !== null && !places.has(i) && !taken.has(n) && !known?.maps.some((m) => m.n === n && m.approved)) give(i, n);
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
 * number, `epic-1` for the first. What names nothing counts by its place.
 */
function linksOf(cards: Obj[], maps: Obj[]): Array<number | undefined> {
  return cards.map((card, i) => {
    const ref = typeof card.epic_map === 'string' ? fileStem(card.epic_map) : '';
    const find = (fits: (map: Obj, at: number) => boolean) => { const at = maps.findIndex(fits); return at < 0 ? undefined : at; };
    return (ref ? find((m) => fileStem(epicIdOf(m) ?? '') === ref) ?? find((m) => numberIn(m) !== null && ref === `epic-${numberIn(m)}`) : undefined)
      ?? (typeof card.number === 'number' ? find((m) => numberIn(m) === card.number) : undefined)
      ?? (ref ? find((m, at) => numberIn(m) === null && ref === `epic-${at + 1}`) : undefined)
      ?? (i < maps.length ? i : undefined);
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
  if (!block) throw new IntentMapResultError('the result holds no intent map JSON block');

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
    const check = checkMap(map);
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
      for (const [i, at] of linksOf(list, epics.map((e) => e.json)).entries()) {
        const target = at === undefined ? undefined : epics[at];
        if (!target) continue;
        linked.add(target.mapId);
        if (typeof list[i]!.id === 'string') links[list[i]!.id as string] = target.mapId;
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
