// Epic map validator (process/epic-map.md). Pure functions, no model in the loop.
// Input: the epic map data file (YAML). Output: errors that say what to change, and warnings.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { type Schema, validateSchema } from '../dor/jsonschema.ts';

const TEMPLATES = new URL('../../../process/templates/', import.meta.url);
const schema = JSON.parse(readFileSync(fileURLToPath(new URL('epic-map.schema.json', TEMPLATES)), 'utf8')) as Schema;

export interface Slice { id: string; demo: number; name: string; phase: number; stories: string[]; note?: string; demo_line: string; depends_on: string[] }
export interface EpicMap {
  kind: 'epic-map'; template: 'epic-map-v1'; version: number;
  epic: { number: number; repo?: string; title: string };
  stories: string[];
  related?: Array<{ refs: string[]; about: string }>;
  phases: Array<{ phase: number; working: string }>;
  slices: Slice[];
}
export interface MapResult { ok: boolean; errors: string[]; warnings: string[] }

export function parseEpicMap(yamlText: string): EpicMap {
  const data = parse(yamlText) as unknown;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('epic map file is not a YAML mapping');
  return data as EpicMap;
}

/** Slices in demo order (Demo 1 first). */
export function inDemoOrder(map: Pick<EpicMap, 'slices'>): Slice[] {
  return [...map.slices].sort((a, b) => a.demo - b.demo);
}

export function checkEpicMap(map: EpicMap, epicStories?: string[]): MapResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  errors.push(...validateSchema(schema, map));
  if (errors.length) return { ok: false, errors, warnings };
  const unfilled = JSON.stringify(map).match(/<[^<>"]+>/g);
  if (unfilled) errors.push(`unfilled template placeholders: ${[...new Set(unfilled)].slice(0, 5).join(' ')}`);

  // slice ids and demo numbers are unique
  const byId = new Map<string, Slice>();
  for (const s of map.slices) {
    if (byId.has(s.id)) errors.push(`slice id ${s.id} is used twice`);
    byId.set(s.id, s);
  }
  const demoSeen = new Map<number, string>();
  for (const s of map.slices) {
    const other = demoSeen.get(s.demo);
    if (other) errors.push(`Demo ${s.demo} is used by both slice ${other} and slice ${s.id}: each slice has its own demo number`);
    demoSeen.set(s.demo, s.id);
  }

  // phases are 1..N, each has a "working at end" line and at least one slice
  const nums = map.phases.map((p) => p.phase).sort((a, b) => a - b);
  if (nums.some((n, i) => n !== i + 1)) errors.push(`phases must be numbered 1..${nums.length} with no gaps or repeats`);
  for (const p of map.phases) if (!map.slices.some((s) => s.phase === p.phase)) errors.push(`phase ${p.phase} has no slice`);
  for (const s of map.slices) if (!nums.includes(s.phase)) errors.push(`slice ${s.id} is in phase ${s.phase}, which has no "working at end" line`);

  // demos are numbered 1..N in phase order
  const order = inDemoOrder(map);
  order.forEach((s, i) => { if (s.demo !== i + 1) errors.push(`demos must be numbered 1..${order.length} with no gaps: expected Demo ${i + 1}, found Demo ${s.demo} (slice ${s.id})`); });
  for (let i = 1; i < order.length; i++) {
    const a = order[i - 1]!;
    const b = order[i]!;
    if (b.phase < a.phase) errors.push(`demos must be numbered in phase order: Demo ${b.demo} (slice ${b.id}) is in phase ${b.phase} but Demo ${a.demo} (slice ${a.id}) is in phase ${a.phase}`);
  }

  // dependencies: known, not self, never inside the same phase, never forward
  for (const s of map.slices) {
    for (const d of s.depends_on) {
      const dep = byId.get(d);
      if (!dep) errors.push(`slice ${s.id} depends on unknown slice ${d}`);
      else if (d === s.id) errors.push(`slice ${s.id} depends on itself`);
      else if (dep.phase === s.phase) errors.push(`slice ${s.id} depends on slice ${d} in the same phase ${s.phase}: a dependency must be in an earlier phase (move ${s.id} to phase ${s.phase + 1}, or cut the dependency)`);
      else if (dep.phase > s.phase) errors.push(`slice ${s.id} (phase ${s.phase}) depends on slice ${d} in later phase ${dep.phase}`);
    }
  }

  // phases come from dependencies only: phase = 1 + the latest phase among dependencies
  const state = new Map<string, 'visiting' | 'done'>();
  const depth = new Map<string, number>();
  let cyclic = false;
  const visit = (id: string): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (state.get(id) === 'visiting') { cyclic = true; return 1; }
    state.set(id, 'visiting');
    let d = 1;
    for (const dep of byId.get(id)!.depends_on) if (byId.has(dep) && dep !== id) d = Math.max(d, visit(dep) + 1);
    state.set(id, 'done');
    depth.set(id, d);
    return d;
  };
  for (const s of map.slices) visit(s.id);
  if (cyclic) errors.push('slices depend on each other in a cycle');
  else {
    for (const s of map.slices) {
      const want = depth.get(s.id)!;
      if (s.phase > want) errors.push(`slice ${s.id} is in phase ${s.phase} but its dependencies only require phase ${want}: phases come from dependencies, so move it to phase ${want}, or add the dependency that holds it back`);
    }
  }

  // every story is in some slice; slices hold only epic stories
  const epicSet = new Set(map.stories);
  const covered = new Map<string, number>();
  for (const s of map.slices) for (const st of s.stories) {
    if (!epicSet.has(st)) errors.push(`slice ${s.id} lists ${st}, which is not one of the epic's stories`);
    covered.set(st, (covered.get(st) ?? 0) + 1);
  }
  for (const st of map.stories) if (!covered.has(st)) errors.push(`story ${st} is not in any slice`);
  for (const [st, n] of covered) if (n > 1) warnings.push(`story ${st} spans ${n} slices: split the issue to match before phase planning`);
  if (epicStories) {
    const issue = new Set(epicStories);
    for (const st of map.stories) if (!issue.has(st)) errors.push(`the map lists ${st}, which the epic issue does not list`);
    for (const st of epicStories) if (!epicSet.has(st)) errors.push(`the epic issue lists ${st}, which the map does not cover`);
  }
  return { ok: errors.length === 0, errors, warnings };
}

export function checkEpicMapText(yamlText: string, epicStories?: string[]): MapResult {
  try { return checkEpicMap(parseEpicMap(yamlText), epicStories); }
  catch (err) { return { ok: false, errors: [(err as Error).message], warnings: [] }; }
}
