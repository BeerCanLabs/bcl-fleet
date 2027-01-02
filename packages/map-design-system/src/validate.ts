/**
 * Two checks for initiative-map and epic-map JSON.
 *
 * checkMap: the rules of the intent map skill's own validator (skills/intent-map/core/validate.py) about a map's fields,
 * dependencies and what has to go together. What it says about wording (a sample or a reason that is only a placeholder) is
 * left to it: Archie's own tool says so, and the map page shows it. Used for a map before it is taken in: Archie's replies and
 * the sdlc-map command.
 * validateMap: only what drawing a map needs. Used to open maps that are already stored, whatever rules they were
 * stored under.
 *
 * packages/map-design-system/conformance/cases.json holds the sample maps both languages must agree on.
 */

import { classifyAction, executionKind } from './classify.ts';
import { chainDepths } from './graph.ts';
import { detectKind, type MapKind } from './model.ts';
import { loadSchema, schemaErrors, textLength } from './schema.ts';
import { titleProblems } from './titles.ts';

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

/** What drawing a map needs. A map that is already stored must open, so this never applies the full rules. */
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

type Obj = Record<string, any>;

export interface CheckOptions {
  /**
   * The skill's rule that a slice never waits for another slice. process/epic-map.md allows dependent slices, and
   * shipped example maps have them, so by default a map that breaks only this rule passes with a warning.
   */
  sliceIndependence?: 'warn' | 'error';
  /**
   * The map is already stored. Rules the skill got after it was made are warnings, and so is what the skill asks for only
   * before an approval: the portal approves a map, not its author.
   */
  stored?: boolean;
}

/** An https address or a relative one, as is_safe_link in the skill's core/validate.py. */
function safeLink(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  const text = v.trim();
  if (!text || textLength(text) > 300 || /[\s\\\u0000-\u001f\u007f]/.test(text) || text.startsWith('//')) return false;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(text)?.[1];
  return !scheme || (scheme.toLowerCase() === 'https' && /^https:\/\/[^/?#]/i.test(text));
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const isDate = (v: unknown): boolean => typeof v === 'string' && ISO_DATE.test(v) && !Number.isNaN(Date.parse(v))
  && new Date(`${v.slice(0, 10)}T00:00:00Z`).toISOString().startsWith(v.slice(0, 10));

const slug = (raw: unknown, prefix: string): string => {
  const s = String(raw).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return (/^[a-z]/.test(s) ? s : s ? `${prefix}-${s}` : prefix).slice(0, 48);
};
const cut = (text: string, max: number): string => [...text].slice(0, max).join('');
const short = (v: unknown, min: number): boolean => typeof v === 'string' && textLength(v.trim()) < min;

/** An epic-map-v1 (the YAML format) as epic-map-v3, the way the skill's core/convert.py converts it. */
function v1ToV3(data: Obj): Obj {
  const slices = (data.slices as unknown[]).filter((s): s is Obj => isObj(s) && typeof s.id === 'string');
  const ids = new Map(slices.map((s) => [s.id as string, slug(s.id, 's')]));
  const epic = isObj(data.epic) ? data.epic : {};
  const title = typeof epic.title === 'string' ? epic.title : 'Epic';
  return {
    kind: 'epic-map', template: 'epic-map-v3', version: data.version,
    epic: {
      id: slug(`epic-${epic.number || title}`, 'epic'), title: cut(title, 140),
      outcome: `${title}: a client or product team can observe this working end to end.`,
      ...(Number.isInteger(epic.number) ? { number: epic.number } : {}),
    },
    approval: { required: true, state: 'proposed' },
    stories: data.stories ?? [],
    lanes: slices.map((s) => ({ id: `slice-${ids.get(s.id)}`, kind: 'slice', name: cut(`Slice ${s.id}: ${s.name || s.id}`, 60) })),
    phases: Array.isArray(data.phases) ? data.phases : [],
    demos: slices.map((s) => {
      const name = String(s.name || s.id);
      const line = typeof s.demo_line === 'string' && !short(s.demo_line, 10) ? s.demo_line : `Demonstrates ${name} end to end.`;
      return {
        id: ids.get(s.id), demo: s.demo, name: cut(name, 64), lane_id: `slice-${ids.get(s.id)}`, phase: s.phase,
        value_statement: cut(line, 400), demo_line: cut(line, 240), observable: cut(line, 1200), stories: s.stories ?? [],
        actions: [{ id: 'show', summary: cut(line, 300), driver: 'human-driven', execution: 'INTERACTIVE', surfaces: ['ui'], intervention: 'person' }],
      };
    }),
    edges: slices.flatMap((s) => (s.depends_on ?? []).map((dep: unknown) => ({
      from: ids.get(String(dep)) ?? slug(dep, 's'), to: ids.get(s.id), label: 'Depends on', intent: 'This slice needs the earlier slice first.',
    }))),
  };
}

/** An epic-map-v2 as epic-map-v3: v2 had no value statement, and an action could leave out its execution. */
function v2ToV3(data: Obj): Obj {
  const out = structuredClone(data);
  out.template = 'epic-map-v3';
  for (const demo of Array.isArray(out.demos) ? out.demos : []) {
    if (!isObj(demo)) continue;
    if (!demo.value_statement) {
      const line = String(demo.demo_line || demo.name || 'Delivers demonstrable value.');
      demo.value_statement = cut(short(line, 10) ? `Delivers ${line} for the product team.` : line, 400);
    }
    for (const action of Array.isArray(demo.actions) ? demo.actions : []) {
      if (isObj(action) && !('execution' in action)) action.execution = classifyAction(action)?.execution;
    }
  }
  return out;
}

function repeated(items: Obj[], key: string, label: string, errors: string[]): void {
  const seen = new Set<unknown>();
  for (const item of items) {
    if (seen.has(item[key])) errors.push(`${label} ${item[key]} is used twice`);
    seen.add(item[key]);
  }
}

/** Columns (phases or layers) are numbered 1..N, one for each step of the longest chain, and none is empty. */
function checkColumns(label: string, columns: number[], used: number[], chain: number, errors: string[]): void {
  if ([...columns].sort((a, b) => a - b).some((n, i) => n !== i + 1)) errors.push(`${label}s must be numbered 1..${columns.length} with no gaps or repeats`);
  if (columns.length !== chain) errors.push(`${label}s must number ${chain} (the longest dependency chain), not ${columns.length}`);
  for (const n of columns) if (!used.includes(n)) errors.push(`${label} ${n} is empty`);
}

/** Shared by epic maps (demos in lanes) and initiative maps (epics in tracks): edges, depth, columns and merge spans. */
function checkGraph(o: {
  what: string; column: string; nodes: Obj[]; rows: Obj[]; edges: Obj[]; columns: number[];
  row: (n: Obj) => string; at: (n: Obj) => number;
}, errors: string[]): void {
  repeated(o.rows, 'id', 'lane', errors);
  repeated(o.nodes, 'id', o.what, errors);
  const rows = new Map(o.rows.map((r) => [r.id, r]));
  const ids = new Set(o.nodes.map((n) => n.id));
  for (const n of o.nodes) if (!rows.has(o.row(n))) errors.push(`${o.what} ${n.id} is in unknown lane ${o.row(n)}`);
  for (const e of o.edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) errors.push(`edge ${e.from} -> ${e.to} names an unknown ${o.what}`);
    else if (e.from === e.to) errors.push(`${o.what} ${e.from} depends on itself`);
    if (short(e.label, 1)) errors.push(`edge ${e.from} -> ${e.to} needs a label`);
    if (short(e.intent, 10)) errors.push(`edge ${e.from} -> ${e.to} needs an intent (at least 10 characters)`);
  }
  if (errors.length) return;
  const depths = chainDepths([...ids], o.edges as Array<{ from: string; to: string }>);
  if (!depths) { errors.push('dependencies form a cycle'); return; }
  for (const n of o.nodes) {
    if (o.at(n) !== depths.get(n.id)) errors.push(`${o.what} ${n.id} is in ${o.column} ${o.at(n)} but its dependencies require ${o.column} ${depths.get(n.id)}`);
    const { kind, span } = rows.get(o.row(n))!;
    if (kind === 'merge' && span && (o.at(n) < span[0] || o.at(n) > span[1])) errors.push(`${o.what} ${n.id} is in ${o.column} ${o.at(n)}, outside its merge lane's span ${span[0]}-${span[1]}`);
  }
  for (const r of o.rows) {
    if (r.kind === 'merge' && !r.span) errors.push(`merge lane ${r.id} needs a span of two ${o.column} numbers`);
    if (r.kind !== 'merge' && r.span) errors.push(`lane ${r.id} is not a merge lane, so it must not have a span`);
    if (short(r.name, 1)) errors.push(`lane ${r.id} needs a name`);
    if (short(r.span_label, 1)) errors.push(`lane ${r.id} span_label must not be blank`);
  }
  checkColumns(o.column, o.columns, o.nodes.map(o.at), Math.max(...depths.values()), errors);
}

function sliceProblems(data: Obj): string[] {
  const lanes = new Map((data.lanes as Obj[]).map((l) => [l.id, l]));
  const demos = new Map((data.demos as Obj[]).map((d) => [d.id, d]));
  const laneOf = (id: string) => lanes.get(demos.get(id)!.lane_id)!;
  const out: string[] = [];
  for (const e of data.edges as Obj[]) {
    const [from, to] = [laneOf(e.from), laneOf(e.to)];
    if (to.kind === 'slice' && from.id !== to.id) out.push(`dependency ${e.from} -> ${e.to} breaks slice independence: ${to.id} waits for ${from.id}. Put both demos in one slice, or move ${e.to} to a merge row`);
  }
  const feeds = new Set((data.demos as Obj[]).filter((d) => lanes.get(d.lane_id)!.kind === 'merge').map((d) => d.id as string));
  const hasMerge = feeds.size > 0;
  for (let grew = true; grew;) {
    grew = false;
    for (const e of data.edges as Obj[]) if (feeds.has(e.to) && !feeds.has(e.from)) { feeds.add(e.from); grew = true; }
  }
  for (const lane of lanes.values()) {
    const own = (data.demos as Obj[]).filter((d) => d.lane_id === lane.id);
    if (lane.kind !== 'slice' || !own.length) continue;
    const first = Math.min(...own.map((d) => d.phase));
    if (first !== 1) out.push(`slice ${lane.id} starts in phase ${first} instead of Phase 1`);
    if (hasMerge && !own.some((d) => feeds.has(d.id))) out.push(`slice ${lane.id} has no dependency edge into any Merge lane demo`);
  }
  return out;
}


const OUTPUT_KINDS = ['code', 'decision-record', 'report', 'dataset', 'document'];
const OUTPUT_KEYS = new Set(['kind', 'location', 'done_test']);
const TEST_CASE_KEYS = new Set(['given', 'expect']);
const CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const BAD_SCHEME_PREFIX = /^(?:javascript|data|vbscript|file|http):|^\/\//i;
const PLACEHOLDER_EXACT = new Set(['tbd', 'todo', 'pending', 'placeholder', 'none', 'n/a', 'na', '...', '-', 'unassigned', 'to be determined', 'to be added']);
const PLACEHOLDER_PREFIX = /^(?:tbd|todo|pending)(?:\s*[:\-\u2013\u2014]|\s+)/i;
const BRACKET_PLACEHOLDER = /^(?:<[^>]+>|\[[^\]]+\])$/;

/** Python repr of a string, so a refusal names the value the way the skill does. */
function pyRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let out = '';
  for (const ch of value) {
    if (ch === '\\') out += '\\\\';
    else if (ch === quote) out += '\\' + quote;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else out += ch;
  }
  return quote + out + quote;
}

/** An https:// URL with a host, or a relative link with no scheme (is_safe_link in core/outputs.py). */
function isSafeOutputLink(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (!text || textLength(text) > 300) return false;
  if (/[\s\\\u0000-\u001f\u007f]/.test(text)) return false;
  if (text.startsWith('//')) return false;
  const scheme = /^([a-z][a-z0-9+.\-]*):/i.exec(text)?.[1];
  if (!scheme) return true;
  if (scheme.toLowerCase() !== 'https') return false;
  const rest = text.slice(scheme.length + 1);
  if (!rest.startsWith('//')) return false;
  const host = rest.slice(2).split(/[/?#]/, 1)[0] ?? '';
  return host.length > 0;
}

function isPlaceholderText(text: string): boolean {
  const s = text.trim();
  if (!s) return true;
  return PLACEHOLDER_EXACT.has(s.toLowerCase()) || PLACEHOLDER_PREFIX.test(s) || BRACKET_PLACEHOLDER.test(s);
}

function isPlaceholderLocation(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const s = text.trim();
  if (!s) return true;
  if (BAD_SCHEME_PREFIX.test(s)) return false;
  if (PLACEHOLDER_EXACT.has(s.toLowerCase())) return true;
  if (PLACEHOLDER_PREFIX.test(s)) return true;
  if (BRACKET_PLACEHOLDER.test(s)) return true;
  return false;
}

/** The skill's checks for epic-map-v4 outputs, output home and test cases (core/outputs.py). */
function checkV4Outputs(data: Obj, errors: string[]): void {
  if (data.template !== 'epic-map-v4') return;
  if ('output_home' in data && data.output_home !== null && data.output_home !== undefined) {
    const home = data.output_home;
    if (typeof home !== 'string' || !home.trim() || textLength(home) > 300) {
      errors.push('output_home must be a non-empty string (<= 300 chars)');
    } else if (CTRL.test(home)) {
      errors.push('output_home contains control characters');
    } else if (home !== home.trim() || !isSafeOutputLink(home)) {
      errors.push(`output_home ${pyRepr(home)} is not a safe link or path: use an https:// URL or a relative path (no javascript:, data:, http:, file:, or protocol-relative // links)`);
    }
  }
  const demos = Array.isArray(data.demos) ? data.demos : [];
  for (const demo of demos) {
    if (!isObj(demo)) continue;
    const did = String(demo.id);
    if (!('output' in demo) || demo.output === null || demo.output === undefined) {
      errors.push(`demo ${did} needs an output object (kind, location, done_test)`);
    } else if (!isObj(demo.output)) {
      errors.push(`demo ${did} output must be an object with kind, location, and done_test`);
    } else {
      const out = demo.output;
      const extra = Object.keys(out).filter((k) => !OUTPUT_KEYS.has(k));
      if (extra.length) errors.push(`demo ${did} output has unknown fields: ${extra.sort().join(', ')}`);
      if (!OUTPUT_KINDS.includes(out.kind as string)) {
        errors.push(`demo ${did} output.kind must be one of ${OUTPUT_KINDS.join(', ')}, got ${pyRepr(String(out.kind))}`);
      }
      const loc = out.location;
      if (typeof loc !== 'string' || !loc.trim() || textLength(loc) > 300) {
        errors.push(`demo ${did} output.location must be a non-empty string (<= 300 chars)`);
      } else if (CTRL.test(loc)) {
        errors.push(`demo ${did} output.location contains control characters`);
      } else if (loc !== loc.trim()) {
        errors.push(`demo ${did} output.location must not have leading or trailing whitespace`);
      } else if (!isPlaceholderLocation(loc) && !isSafeOutputLink(loc)) {
        errors.push(`demo ${did} output.location ${pyRepr(loc)} is not a safe link or path: use an https:// URL, a relative path, or a placeholder (e.g. 'TBD') until the demo is done`);
      }
      const done = out.done_test;
      if (typeof done !== 'string' || !(textLength(done.trim()) >= 10 && textLength(done.trim()) <= 500)) {
        errors.push(`demo ${did} output.done_test must be 10 to 500 characters stating what the output must contain`);
      } else if (CTRL.test(done)) {
        errors.push(`demo ${did} output.done_test contains control characters`);
      } else if (isPlaceholderText(done)) {
        errors.push(`demo ${did} output.done_test cannot be a placeholder (${pyRepr(done.trim())})`);
      }
    }
    if (!('test_cases' in demo) || demo.test_cases === null || demo.test_cases === undefined) continue;
    const cases = demo.test_cases;
    if (!Array.isArray(cases) || !cases.length) {
      errors.push(`demo ${did} test_cases must be a non-empty list of {given, expect} outcomes`);
      continue;
    }
    cases.forEach((tc, i) => {
      if (!isObj(tc)) {
        errors.push(`demo ${did} test_cases[${i}] must be an object with given and expect`);
        return;
      }
      if ('kind' in tc) {
        errors.push(`demo ${did} test_cases[${i}] must state a plain outcome only (given/expect); do not include a 'kind' field (agents own test methods)`);
      }
      const extra = Object.keys(tc).filter((k) => !TEST_CASE_KEYS.has(k) && k !== 'kind');
      if (extra.length) errors.push(`demo ${did} test_cases[${i}] has unknown fields: ${extra.sort().join(', ')}`);
      const given = tc.given;
      if (typeof given !== 'string' || !(textLength(given.trim()) >= 3 && textLength(given.trim()) <= 300)) {
        errors.push(`demo ${did} test_cases[${i}].given must be 3 to 300 characters`);
      } else if (CTRL.test(given)) {
        errors.push(`demo ${did} test_cases[${i}].given contains control characters`);
      } else if (isPlaceholderText(given)) {
        errors.push(`demo ${did} test_cases[${i}].given cannot be a placeholder`);
      }
      const expect = tc.expect;
      if (typeof expect !== 'string' || !(textLength(expect.trim()) >= 5 && textLength(expect.trim()) <= 300)) {
        errors.push(`demo ${did} test_cases[${i}].expect must be 5 to 300 characters`);
      } else if (CTRL.test(expect)) {
        errors.push(`demo ${did} test_cases[${i}].expect contains control characters`);
      } else if (isPlaceholderText(expect)) {
        errors.push(`demo ${did} test_cases[${i}].expect cannot be a placeholder`);
      }
    });
  }
}

/** The parts maps have since the skill's v0.4: people's steps, decisions, progress, handoff and parallel demos. */
function checkNewerParts(data: Obj, errors: string[]): void {
  const demos = data.demos as Obj[];
  const ids = new Set(demos.map((d) => d.id));
  const marked = data.handoff === 'v1';
  const approved = data.approval.state === 'approved';
  for (const demo of demos) {
    const who = `demo ${demo.id}`;
    if (demo.completed === true && demo.progress) errors.push(`${who} cannot be completed and have progress`);
    if (demo.progress?.since !== undefined && !isDate(demo.progress.since)) errors.push(`${who} progress.since must be an ISO 8601 date or date-time`);
    if (demo.sign_off && demo.completed !== true) errors.push(`${who} sign_off needs completed: true`);
    if (demo.sign_off && !isDate(demo.sign_off.at)) errors.push(`${who} sign_off.at must be an ISO 8601 date or date-time`);
    repeated(demo.human_steps ?? [], 'id', `${who} human step`, errors);
    for (const step of demo.human_steps ?? []) {
      if (step.skippable && step.kind === 'acceptance' && !step.risk_acknowledged?.trim()) errors.push(`${who} human step ${step.id} may be skipped, so it needs risk_acknowledged`);
    }
    if (marked && textLength(demo.observable.trim()) > 1000) errors.push(`${who} observable must be at most 1000 characters`);
    // Demos stacked in one cell of the map say that none of them waits for another.
    const beside = demos.filter((d) => d !== demo && d.lane_id === demo.lane_id && d.phase === demo.phase).map((d) => d.id);
    const joined = (data.edges as Obj[]).some((e) => (e.from === demo.id && beside.includes(e.to)) || (e.to === demo.id && beside.includes(e.from)));
    if (marked && beside.length && !joined && !demo.independent_because?.trim()) errors.push(`${who} is beside ${beside.join(', ')} in one slice and phase: it needs independent_because, or a dependency between them`);
  }
  const decisions = (data.upfront_decisions ?? []) as Obj[];
  repeated(decisions, 'id', 'upfront decision', errors);
  for (const [label, items] of [['upfront decision', decisions], ['edge case', data.edge_cases ?? []]] as Array<[string, Obj[]]>) {
    for (const item of items) for (const ref of item.applies_to ?? []) if (!ids.has(ref)) errors.push(`${label} ${item.id ?? item.case} applies_to names an unknown demo ${ref}`);
  }
  const open = decisions.filter((d) => d.status !== 'answered').length;
  if (approved && open) errors.push(`the map is approved while ${open} upfront decision(s) are open`);
  for (const item of data.shared_contract ?? []) if (item.schema_url !== undefined && !safeLink(item.schema_url)) errors.push(`shared_contract ${item.name} schema_url must be an https or relative address`);
  checkV4Outputs(data, errors);
  const read = data.cold_read as Obj | undefined;
  if (!read) return;
  if (!isDate(read.at)) errors.push('cold_read.at must be an ISO 8601 date or date-time');
  const known = new Set(decisions.flatMap((d, i) => [d.id, d.code ?? `D${i + 1}`]));
  for (const g of read.guesses as Obj[]) if (g.decision !== undefined && !known.has(g.decision)) errors.push(`cold_read names an unknown decision ${g.decision}`);
  if (!marked || !approved) return;
  if (read.map_version !== data.version) errors.push(`the map is approved, and its cold_read is of version ${read.map_version}, not ${data.version}`);
  if ((read.guesses as Obj[]).some((g) => !g.resolution?.trim() && !g.decision)) errors.push('the map is approved, and its cold_read has an open guess');
}

/** `newer` gets what breaks only a rule the skill got later. */
function checkEpicRules(data: Obj, coverStories: boolean, errors: string[], newer: string[]): void {
  const { epic, lanes, demos, closure } = data;
  if (short(epic.title, 3)) errors.push('epic.title is too short');
  if (short(epic.outcome, 10)) errors.push('epic.outcome must state the client-facing outcome (at least 10 characters)');
  if (/no\s+(user|client)[\s-]*facing\s+(change|outcome|value)/i.test(epic.outcome)) errors.push('epic.outcome cannot say there is no user-facing or client-facing change');
  for (const p of data.phases) if (short(p.working, 10)) errors.push(`phase ${p.phase} needs a working summary (at least 10 characters)`);
  for (const [key, want] of [['check', 'DETERMINISTIC'], ['confirm', 'INTERACTIVE']] as const) {
    if (closure && closure[key].execution !== want) errors.push(`closure.${key} must be ${want}`);
  }
  if (closure && closure.criteria.some((c: string) => !c.trim())) errors.push('closure.criteria must not be blank');
  const stories = data.stories ? new Set<string>(data.stories) : undefined;
  const covered = new Set<string>();
  for (const demo of demos as Obj[]) {
    if (closure && demo.id === 'closure') errors.push('a demo id must not be closure: closure is a footer, not a demo');
    if (short(demo.name, 3)) errors.push(`demo ${demo.id} name is too short`);
    for (const key of ['value_statement', 'demo_line', 'observable']) {
      if (short(demo[key], 10)) errors.push(`demo ${demo.id} ${key} needs at least 10 characters`);
    }
    for (const c of demo.acceptance_criteria ?? []) if (short(c, 5)) errors.push(`demo ${demo.id} has a blank acceptance criterion`);
    repeated(demo.actions, 'id', `demo ${demo.id} action`, errors);
    for (const action of demo.actions as Obj[]) {
      const want = classifyAction(action);
      if (!want) errors.push(`action ${action.id} on demo ${demo.id} needs user_facing: true or false`);
      else if (executionKind(action.execution) !== want.execution) newer.push(`action ${action.id} on demo ${demo.id} is ${want.execution}, not ${action.execution}. ${want.why}`);
      if (action.user_sees !== undefined && action.user_facing !== true) errors.push(`action ${action.id} on demo ${demo.id} has user_sees, so it needs user_facing: true`);
    }
    for (const ref of demo.stories ?? []) {
      covered.add(ref);
      if (stories && !stories.has(ref)) errors.push(`demo ${demo.id} lists ${ref}, which is not in the epic's stories list`);
    }
  }
  if (coverStories) for (const ref of stories ?? []) if (!covered.has(ref)) newer.push(`story ${ref} is not in any demo`);
  checkGraph({
    what: 'demo', column: 'phase', nodes: demos, rows: lanes, edges: data.edges, columns: data.phases.map((p: Obj) => p.phase),
    row: (d) => d.lane_id, at: (d) => d.phase,
  }, errors);
  const order = [...(demos as Obj[])].sort((a, b) => a.demo - b.demo);
  order.forEach((d, i) => {
    if (d.demo !== i + 1) errors.push(`demos must be numbered 1..${order.length} with no gaps: expected Demo ${i + 1}, found Demo ${d.demo}`);
    if (i && d.phase < order[i - 1]!.phase) errors.push(`demos must be numbered in phase order: Demo ${d.demo} is in phase ${d.phase}`);
  });
  const known = new Set((lanes as Obj[]).map((l) => l.id));
  repeated(data.shared_contract ?? [], 'name', 'shared_contract name', errors);
  for (const item of data.shared_contract ?? []) {
    for (const lane of [item.owner_slice, ...item.consumers]) if (!known.has(lane)) errors.push(`shared_contract ${item.name} names unknown lane ${lane}`);
  }
}

function checkInitiativeRules(data: Obj, errors: string[], newer: string[]): void {
  const { initiative, epics, tracks } = data;
  if (short(initiative.title, 3)) errors.push('initiative.title is too short');
  if (short(initiative.summary, 10)) errors.push('initiative.summary must describe the outcome');
  for (const l of data.layers) if (short(l.summary, 10)) errors.push(`layer ${l.layer} needs a summary`);
  for (const e of epics as Obj[]) {
    if (short(e.title, 3)) errors.push(`epic ${e.id} needs a title`);
    if (short(e.summary, 10)) errors.push(`epic ${e.id} needs a summary`);
    if (short(e.epic_map, 1)) errors.push(`epic ${e.id} epic_map must not be blank`);
    else if (e.epic_map !== undefined && !safeLink(e.epic_map)) newer.push(`epic ${e.id} epic_map must be an https or relative address`);
    if ((e.child_issues ?? []).some((c: unknown) => short(c, 1))) errors.push(`epic ${e.id} has a blank child issue`);
  }
  for (const t of tracks as Obj[]) if (t.span && t.span[0] > t.span[1]) errors.push(`merge track ${t.id} span must run from its first layer to its last`);
  checkGraph({
    what: 'epic', column: 'layer', nodes: epics, rows: tracks, edges: data.edges, columns: data.layers.map((l: Obj) => l.layer),
    row: (e) => e.track_id, at: (e) => e.layer,
  }, errors);
}

/** Every rule a new map must meet. Does not change the map. */
export function checkMap(data: unknown, opts: CheckOptions = {}): MapCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isObj(data)) return { ok: false, errors: ['map JSON must be an object'], warnings };
  let kind: MapKind;
  try { kind = detectKind(data); } catch (e) { return { ok: false, errors: [(e as Error).message], warnings }; }
  const newer = opts.stored ? warnings : errors;
  const result = (): MapCheck => ({ ok: !errors.length, errors, warnings, kind });
  if (kind === 'initiative-map') {
    errors.push(...schemaErrors(data, loadSchema('initiative-map-v1')));
    if (!errors.length) {
      checkInitiativeRules(data, errors, newer);
      warnings.push(...titleProblems((data.initiative as Obj).title, 'initiative.title'));
    }
    return result();
  }
  const v1 = data.template === 'epic-map-v1';
  if (v1) {
    const slices = Array.isArray(data.slices) ? data.slices : [];
    if (!slices.length) errors.push('slices must list every slice');
    slices.forEach((s, i) => {
      if (!isObj(s) || typeof s.id !== 'string' || !(s.depends_on == null || (Array.isArray(s.depends_on) && s.depends_on.every((d) => typeof d === 'string')))) {
        errors.push(`slices[${i}] needs a text id, and depends_on must be a list of slice ids`);
      }
    });
  }
  if (errors.length) return result();
  let map: Obj = v1 ? v1ToV3(data) : data.template === 'epic-map-v2' ? v2ToV3(data) : data;
  if (opts.stored && isObj(map.approval)) map = { ...map, approval: { ...map.approval, state: 'proposed' } };
  errors.push(...schemaErrors(map, loadSchema(map.template === 'epic-map-v4' ? 'epic-map-v4' : 'epic-map-v3')));
  const wellFormed = !errors.length;
  if (!errors.length) checkNewerParts(map, errors);
  if (!errors.length) checkEpicRules(map, data.template !== 'epic-map-v2', errors, newer);
  if (!errors.length) (opts.sliceIndependence === 'error' ? errors : warnings).push(...sliceProblems(map));
  // Last, so a title does not keep the other problems from being named.
  if (wellFormed) (map.handoff === 'v1' ? newer : warnings).push(...titleProblems(map.epic.title, 'epic.title'));
  return result();
}
