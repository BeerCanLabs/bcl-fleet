// The vendored intent map renderer: links, embedded data, length limits and text wrapping
// (docs/archie-intent-map.md, section 9).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { bases } = JSON.parse(readFileSync(root + 'packages/map-design-system/conformance/cases.json', 'utf8')) as { bases: Record<string, any> };

function py<T>(code: string, input: unknown): T {
  const out = execFileSync('python3', ['-B', '-c', 'import json, sys, time; sys.path.insert(0, sys.argv[1]); data = json.load(sys.stdin)\n' + code, root + 'skills/intent-map'],
    { input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 50_000_000, timeout: 60_000 });
  return JSON.parse(out) as T;
}

const render = (map: unknown) => py<string>('from render.html import render_html\nprint(json.dumps(render_html(data)))', map);
const embedded = (html: string) => /<script type="application\/json" id="map-data">([\s\S]*?)<\/script>/.exec(html)![1]!;

test('an epic map link is made only for a relative or https address', () => {
  // Both places decide: the page's own script, and the validator that refuses the map.
  const page = render(bases['initiative']);
  const href = new Function(`${/function safeHref\(value\) \{[\s\S]*?\n  \}/.exec(page)![0]}; return safeHref;`)() as (v: unknown) => boolean;
  const link = (address: string) => {
    const map = structuredClone(bases['initiative']);
    map.epics[0].epic_map = address;
    const refused = py<string[]>('from core.validate import check_map\nprint(json.dumps(check_map(data)["errors"]))', map).some((e) => /epic_map/.test(e));
    return { page: href(address), valid: !refused };
  };
  for (const ok of ['epic-7.json', './maps/epic-7.html', '../epic-7.html#demo', '/maps/epic-7', 'https://example.com/maps/7', 'HTTPS://example.com/7', 'maps/a:b.json']) {
    assert.deepEqual(link(ok), { page: true, valid: true }, ok);
  }
  for (const no of ['javascript:void(0)', ' JavaScript:void(0)', 'java\tscript:void(0)', 'http://example.com/7', 'data:text/html,x', 'file:///x', '//example.com/7', '/\\example.com/7', '\\\\example.com', '\u0001https://example.com']) {
    assert.deepEqual(link(no), { page: false, valid: false }, JSON.stringify(no));
  }
  assert.equal(link('https:example.com').valid, false);
  const used = [...page.matchAll(/href="' \+ esc\((?:String\()?epic\.epic_map/g)];
  assert.equal(used.length, 2);
  assert.equal([...page.matchAll(/mapRef = safeHref\(epic\.epic_map(?:\.url)?\)\s*\? '<p><a href=/g)].length, 2, 'the page links only a checked address');
});

test('the data in the page can not end its script, and reads back unchanged', () => {
  const map = structuredClone(bases['epic-v3']);
  map.demos[0].observable = 'Shows a <b>row</b>, a <!-- note -->, a <script>, a </script> and a \\u003c/ name.';
  const data = embedded(render(map));
  assert.doesNotMatch(data, /<(?!\\\/)/);
  assert.equal(JSON.parse(data).demos[0].observable, map.demos[0].observable);
});

test('wrapping 40 KB of text is quick, and each line is what it was before', () => {
  const long = 40_000;
  const texts = ['x'.repeat(long), 'word '.repeat(long / 5), 'W'.repeat(long / 2) + ' ' + 'i'.repeat(long / 2), 'aW '.repeat(long / 3)];
  const r = py<{ seconds: number; same: boolean }>(`
import random
from render.layout import wrap_text, approx_text_w
def before(text, max_w, font_size, bold, max_lines, split_long):
    words = (text or "").strip().split()
    if split_long:
        out = []
        for w in words:
            while len(w) > 1 and approx_text_w(w, font_size, bold) > max_w:
                k = len(w) - 1
                while k > 1 and approx_text_w(w[:k], font_size, bold) > max_w:
                    k -= 1
                out.append(w[:k])
                w = w[k:]
            out.append(w)
        words = out
    if not words:
        return [""]
    lines, cur = [], words[0]
    for word in words[1:]:
        if approx_text_w(cur + " " + word, font_size, bold) <= max_w:
            cur = cur + " " + word
        else:
            lines.append(cur)
            cur = word
            if len(lines) == max_lines - 1:
                break
    rest = " ".join(words[sum(len(l.split()) for l in lines):])
    if rest:
        if approx_text_w(rest, font_size, bold) > max_w and len(lines) == max_lines - 1:
            while len(rest) > 4 and approx_text_w(rest + "…", font_size, bold) > max_w:
                rest = rest[:-1].rstrip()
            rest = rest + "…"
        lines.append(rest)
    return lines[:max_lines]
random.seed(7)
same = True
for _ in range(3000):
    text = "".join(random.choice("abWMil. ,Zé  ") for _ in range(random.randrange(0, 160)))
    args = (random.choice([5.0, 40.0, 90.5, 152.0, 300.0]), random.choice([11.0, 12.5, 14.5]), random.random() < .5, random.choice([1, 2, 3, 4, 50]), random.random() < .5)
    same = same and wrap_text(text, *args) == before(text, *args)
start = time.perf_counter()
for text in data:
    for split in (False, True):
        for lines in (4, 100000):
            wrap_text(text, 152.0, 13.0, True, lines, split)
print(json.dumps({"seconds": time.perf_counter() - start, "same": same}))`, texts);
  assert.ok(r.same, 'the same lines as the earlier wrapping');
  assert.ok(r.seconds < 5, `took ${r.seconds.toFixed(2)} s`);
});

test('a map with text over a schema limit is refused before it is drawn', () => {
  const map = structuredClone(bases['epic-v3']);
  map.epic.outcome = 'x'.repeat(40_000);
  const r = py<{ ok: boolean; errors: string[] }>('from core.validate import check_map\nr = check_map(data)\nprint(json.dumps({"ok": r["ok"], "errors": r["errors"]}))', map);
  assert.equal(r.ok, false);
  assert.match(r.errors.join('; '), /epic\.outcome must be at most 500 characters, got 40000/);
});

test('the vendored skill is the upstream commit unchanged, and a sync keeps it so', () => {
  const work = mkdtempSync(join(tmpdir(), 'intent-map-sync-'));
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: work };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, env, encoding: 'utf8', stdio: 'pipe' });
  assert.equal(existsSync(root + 'factory/intent-map/local-changes.patch'), false, 'the fleet keeps no patch of its own');
  const upstream = join(work, 'upstream');
  cpSync(root + 'skills/intent-map', upstream, { recursive: true, filter: (f) => !/SOURCE\.md$|__pycache__/.test(f) });
  git(upstream, 'init', '-q', '-b', 'main');
  cpSync(join(upstream, 'README.md'), join(upstream, 'NEW.md'));
  git(upstream, 'add', '-A');
  git(upstream, 'commit', '-q', '-m', 'newer');
  git(upstream, 'tag', '-a', 'v9.9.9', '-m', 'newer');

  const fleet = join(work, 'fleet');
  for (const p of ['scripts', 'skills', 'factory', 'installer/src', 'installer/artifacts', 'fleet']) cpSync(root + p, join(fleet, p), { recursive: true });
  for (const p of ['package.json', 'installer/package.json']) cpSync(root + p, join(fleet, p));
  execFileSync('node', ['scripts/sync-intent-map.mjs', '--source', upstream, '--tag', 'v9.9.9'], { cwd: fleet, env, stdio: 'pipe' });
  for (const f of ['core/validate.py', 'core/schema_check.py', 'render/html.py', 'render/layout.py', 'core/derive.py']) {
    assert.equal(readFileSync(join(fleet, 'skills/intent-map', f), 'utf8'), readFileSync(join(upstream, f), 'utf8'), f);
  }
  assert.equal(readFileSync(join(fleet, 'skills/intent-map/NEW.md'), 'utf8'), readFileSync(join(upstream, 'NEW.md'), 'utf8'));
  const note = readFileSync(join(fleet, 'skills/intent-map/SOURCE.md'), 'utf8');
  assert.match(note, /\(committed \S+Z\), tag v9\.9\.9,/);
  assert.doesNotMatch(note, /local-changes\.patch/);
  execFileSync('node', ['scripts/sync-intent-map.mjs', '--source', upstream, '--tag', 'v9.9.9', '--check'], { cwd: fleet, env, stdio: 'pipe' });
});

test('a chain of 1,500 demos gets its phases, passes the check and draws', () => {
  const map = structuredClone(bases['epic-v3']);
  const [first] = map.demos;
  const n = 1500;
  map.stories = Array.from({ length: n }, (_, i) => `#${i + 1}`);
  // Listed last demo first, the order in which the earlier walk went deepest.
  map.demos = map.stories.map((s: string, i: number) => ({ ...structuredClone(first), id: `d${i + 1}`, demo: i + 1, phase: 1, stories: [s] })).reverse();
  map.lanes = [map.lanes[0]];
  map.edges = Array.from({ length: n - 1 }, (_, i) => ({ from: `d${i + 1}`, to: `d${i + 2}`, label: 'next', intent: 'The next demo builds on this one.' }));
  delete map.shared_contract;
  const r = py<{ errors: string[]; last: number; phases: number; cards: number; cycle: string }>(`
from core.derive import derive_epic_schedule, longest_chain_depths
from core.validate import check_map
from render.html import render_html
out = derive_epic_schedule(data)
page = render_html(out)
ids = [d["id"] for d in data["demos"]]
try:
    longest_chain_depths(ids, data["edges"] + [{"from": ids[0], "to": ids[-1]}])
    cycle = ""
except ValueError as err:
    cycle = str(err)
print(json.dumps({"errors": check_map(out)["errors"], "last": max(d["phase"] for d in out["demos"]), "phases": len(out["phases"]),
  "cards": sum(f'"{i}"' in page for i in ids), "cycle": cycle}))`, map);
  assert.deepEqual(r, { errors: [], last: n, phases: n, cards: n, cycle: 'dependencies form a cycle' });
});
