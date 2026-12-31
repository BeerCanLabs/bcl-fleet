// One set of sample maps, run through every map validator the fleet ships: the intent map skill's Python validator,
// the map design system, what the portal accepts from Archie, and the YAML epic map check
// (docs/archie-intent-map.md, section 9).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { checkMap, validateMap } from '../../packages/map-design-system/src/validate.ts';
import { intentMapFromResult } from '../src/intake/archie-result.ts';
import { checkEpicMap, type EpicMap } from '../src/epicmap/validate.ts';

type Json = Record<string, any>;
interface Case { name: string; base: string; expect: 'valid' | 'invalid' | 'slice-dependency' | 'portal-refuses'; set: Array<{ path: string; value?: unknown }> }

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (p: string) => JSON.parse(readFileSync(root + p, 'utf8')) as Json;
const suite = read('packages/map-design-system/conformance/cases.json') as unknown as { bases: Record<string, Json>; cases: Case[] };

function build(c: Case): Json {
  const map = structuredClone(suite.bases[c.base]!);
  for (const change of c.set) {
    const keys = change.path.slice(1).split('/');
    const last = keys.pop()!;
    const at = keys.reduce((o: any, k) => o[k], map);
    if ('value' in change) at[last] = change.value;
    else if (Array.isArray(at)) at.splice(Number(last), 1);
    else delete at[last];
  }
  return map;
}

function python(maps: unknown[]): Array<{ ok: boolean; errors: string[] }> {
  const code = 'import json, sys; sys.path.insert(0, sys.argv[1]); from core.validate import check_map; '
    + 'print(json.dumps([{k: r[k] for k in ("ok", "errors")} for r in map(check_map, json.load(sys.stdin))]))';
  return JSON.parse(execFileSync('python3', ['-B', '-c', code, root + 'skills/intent-map'], { input: JSON.stringify(maps), encoding: 'utf8', maxBuffer: 50_000_000 }));
}

const SLICE_RULE = /independence|instead of Phase 1|no dependency edge into any Merge/;
const maps = suite.cases.map(build);
const fromPython = python(maps);

test('the Python validator gives the expected answer for every sample map', () => {
  suite.cases.forEach((c, i) => {
    const r = fromPython[i]!;
    assert.equal(r.ok, c.expect === 'valid' || c.expect === 'portal-refuses', `${c.name}: ${r.errors.join('; ')}`);
    if (c.expect === 'slice-dependency') assert.ok(r.errors.every((e) => SLICE_RULE.test(e)), `${c.name}: ${r.errors.join('; ')}`);
  });
});

test('the map design system agrees with the Python validator; slice dependencies are warnings unless asked for', () => {
  suite.cases.forEach((c, i) => {
    const r = checkMap(maps[i]);
    assert.equal(r.ok, c.expect !== 'invalid' && c.expect !== 'portal-refuses', `${c.name}: ${r.errors.join('; ')}`);
    if (c.expect === 'portal-refuses') {
      assert.deepEqual(r.errors, ['map.epic.title must be at most 140 characters, got 141'], 'the one rule that only the portal has');
      return;
    }
    if (c.expect === 'slice-dependency') assert.ok(r.warnings.some((w) => SLICE_RULE.test(w)), c.name);
    assert.equal(checkMap(maps[i], { sliceIndependence: 'error' }).ok, fromPython[i]!.ok, `${c.name} with the slice rule on`);
  });
});

test('both validators say the same of a title, and an earlier map only gets a warning for it', () => {
  const titled = suite.cases.flatMap((c, i) => (c.name.includes('title') && c.set[0]!.path !== '/epics/0/title' && !c.name.startsWith('too long') ? [i] : []));
  assert.ok(titled.length >= 24, `${titled.length} titles`);
  const code = 'import json, sys; sys.path.insert(0, sys.argv[1]); from core.titles import title_findings; '
    + 'print(json.dumps([[m for m, objective in title_findings(d) if objective] for d in json.load(sys.stdin)]))';
  const said = JSON.parse(execFileSync('python3', ['-B', '-c', code, root + 'skills/intent-map'], { input: JSON.stringify(titled.map((i) => maps[i])), encoding: 'utf8' })) as string[][];
  const about = (list: string[]) => list.filter((m) => /^(epic|initiative)\.title /.test(m));
  titled.forEach((i, at) => {
    const { name, base } = suite.cases[i]!;
    const now = checkMap(maps[i]);
    assert.deepEqual(about(base === 'handoff' ? now.errors : now.warnings), said[at], name);
    assert.deepEqual(about(base === 'handoff' ? now.warnings : now.errors), [], name);
    const stored = checkMap(maps[i], { stored: true });
    assert.equal(stored.ok, true, `${name}: ${stored.errors.join('; ')}`);
    assert.deepEqual(about(stored.warnings), said[at], name);
  });
});

test('the portal accepts from Archie exactly the maps the shared rules accept', () => {
  suite.cases.forEach((c, i) => {
    if (c.base === 'epic-v1') return; // the YAML format, not a reply format
    const map = maps[i]!;
    const block = c.base === 'initiative'
      ? { initiative: map, epics: [7, 8].map((n) => ({ ...structuredClone(suite.bases['epic-v3']!), epic: { ...suite.bases['epic-v3']!.epic, number: n } })) }
      : { initiative: null, epics: [map] };
    const run = () => intentMapFromResult({ intentMap: structuredClone(block) });
    if (c.expect === 'invalid' || c.expect === 'portal-refuses') assert.throws(run, /not valid|no intent map/, c.name);
    else assert.doesNotThrow(run, c.name);
  });
});

test('the YAML epic map check agrees on every epic-map-v1 sample', () => {
  suite.cases.forEach((c, i) => {
    if (c.base !== 'epic-v1') return;
    const r = checkEpicMap(maps[i] as unknown as EpicMap);
    assert.equal(r.ok, c.expect !== 'invalid', `${c.name}: ${r.errors.join('; ')}`);
  });
});

test('every shipped example still passes, and the Python validator refuses one only for a slice dependency', () => {
  const dirs = ['packages/map-design-system/examples/', 'packages/map-design-system/examples/onboarding-maps/', 'skills/intent-map/examples/'];
  const files = dirs.flatMap((d) => readdirSync(root + d).filter((f) => f.endsWith('.json')).map((f) => d + f));
  const yaml = ['process/templates/examples/epic-map-40.yaml', 'process/templates/examples/epic-map-986.yaml'];
  assert.ok(files.length >= 14, `${files.length} examples`);
  const examples = [...files.map(read), ...yaml.map((f) => parse(readFileSync(root + f, 'utf8')) as Json)];
  python(examples).forEach((py, i) => {
    const name = [...files, ...yaml][i]!;
    const ts = checkMap(examples[i]);
    assert.deepEqual(ts.errors, [], name);
    assert.ok(py.errors.every((e) => SLICE_RULE.test(e)), `${name}: ${py.errors.join('; ')}`);
    assert.equal(checkMap(examples[i], { sliceIndependence: 'error' }).ok, py.ok, name);
  });
});

test('a map stored before these rules still opens: validateMap checks only what drawing a map needs', () => {
  const stored = build(suite.cases.find((c) => c.name === 'dependency cycle')!);
  stored.demos[0].actions[0].execution = 'DETERMINISTIC';
  assert.equal(checkMap(stored).ok, false);
  assert.deepEqual(validateMap(stored).errors, []);
});
