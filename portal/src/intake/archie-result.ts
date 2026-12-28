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

/** The maps a product has already, so a map without an epic number does not take the place of another. */
export interface KnownMaps {
  /** The number under which the map of this epic id is kept. */
  numberOf(epicId: string): number | undefined;
  /** The number belongs to a map that may not be replaced. */
  taken(n: number): boolean;
}

/** The number a map is kept under: its epic's, else that of the same epic's map before, else the first free one. */
function epicNumberOf(map: Obj, index: number, used: Set<number>, known?: KnownMaps): number {
  const epic = isObj(map.epic) ? map.epic : {};
  if (typeof epic.number === 'number' && Number.isInteger(epic.number) && epic.number > 0) return epic.number;
  const before = typeof epic.id === 'string' ? known?.numberOf(epic.id) : undefined;
  if (before !== undefined && !used.has(before)) return before;
  let n = index + 1;
  while (used.has(n) || known?.taken(n)) n += 1;
  return n;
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
  const used = new Set<number>();
  epicMaps.forEach((map, i) => {
    const check = checkMap(map);
    if (!check.ok || check.kind !== 'epic-map') {
      errors.push(`epic map ${i + 1} is not valid: ${check.errors.join('; ') || 'not an epic map'}`);
      return;
    }
    let n = epicNumberOf(map, i, used, known);
    while (used.has(n)) n += 1;
    used.add(n);
    warnings.push(...check.warnings.map((w) => `epic map epic-${n}: ${w}`));
    epics.push({ mapId: `epic-${n}`, epicNumber: n, json: map });
  });

  if (initiative) {
    const check = checkMap(initiative);
    if (!check.ok || check.kind !== 'initiative-map') {
      errors.push(`the initiative map is not valid: ${check.errors.join('; ') || 'not an initiative map'}`);
    } else if (epics.length) {
      // Check each initiative epic points at a returned epic map. The stored map stays as Archie returned it;
      // the portal links the epics to their stored epic maps when the page is drawn.
      const list = Array.isArray(initiative.epics) ? initiative.epics.filter(isObj) : [];
      const linked = new Set<string>();
      list.forEach((card, i) => {
        const ref = typeof card.epic_map === 'string' ? fileStem(card.epic_map) : '';
        let target = epics.find((e) => e.mapId === ref)
          ?? epics.find((e) => fileStem(String((isObj(e.json.epic) ? e.json.epic.id : '') ?? '')) === ref && ref)
          ?? epics.find((e) => typeof card.number === 'number' && e.epicNumber === card.number)
          ?? epics[i];
        if (target) linked.add(target.mapId);
      });
      const missing = epics.filter((e) => !linked.has(e.mapId));
      if (missing.length && list.length) {
        // Every returned epic map should be reachable from the initiative map.
        for (const e of missing) errors.push(`epic map ${e.mapId} is not linked from the initiative map`);
      }
      delete initiative.epicMaps;
    }
  }
  if (errors.length) throw new IntentMapResultError(errors.join('; '));

  const out: ArchieIntentMap = { initiative, epics, ...(warnings.length ? { warnings } : {}) };
  try {
    assertNoSecrets(out);
  } catch {
    throw new IntentMapResultError('the intent map looks like it contains a secret');
  }
  return out;
}
