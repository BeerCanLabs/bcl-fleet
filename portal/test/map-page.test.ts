// The portal's map page is the page the intent map skill draws, with the portal's own parts around it
// (docs/archie-intent-map.md, section 11).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MapDrawer, MapDrawError, MAX_MAP_CARDS, MAX_MAP_EDGES, mapDrawer, skillPageScripts } from '../src/maps/draw.ts';
import { MAP_PAGE_SCRIPT, mapNotDrawn, mapPage } from '../src/maps/map-page.ts';
import { withGoPanel } from '../src/maps/go-panel.ts';
import { inlineScripts, securityHeaders } from '../src/security-headers.ts';
import { rewriteDocument } from '../src/base-path.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (file: string) => JSON.parse(readFileSync(root + file, 'utf8'));
const EPIC = 'skills/intent-map/examples/webhook-delivery.json';
const INITIATIVE = 'skills/intent-map/examples/platform-modernization.json';
const DRAWN = [EPIC, INITIATIVE, 'docs/maps/fleet-install-portal.epic-map.json', 'packages/map-design-system/examples/epic-25-portal-setup.json', 'packages/map-design-system/examples/initiative-onboarding-planning.json'];

/** The page the skill's own command writes. */
function skillPage(map: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'skill-page-'));
  writeFileSync(join(dir, 'map.json'), JSON.stringify(map));
  execFileSync('python3', ['-B', root + 'skills/intent-map/cli/map.py', 'render', join(dir, 'map.json'), '--format', 'html', '--theme', 'default', '--out', join(dir, 'map.html')]);
  return readFileSync(join(dir, 'map.html'), 'utf8');
}
const withoutPortal = (page: string) => page.replace(/<!--portal-->[\s\S]*?<!--\/portal-->/g, '');
const allParts = (map: string) => ({
  mapsHref: '/ui/products/shop/maps', initiativeHref: '/ui/products/shop/maps/initiative', initiativeTitle: 'All of it',
  comments: { productId: 'shop', mapId: map, actor: 'pat.po', commentsUrl: '/api/c', sendUrl: '/api/s', revision: 1 },
  revision: { viewing: 1, current: 1, summary: ['First <draft>.'], history: [{ revision: 1, href: '/r/1', current: true }], canSend: true },
  approval: { revision: 1, current: 1, locked: false, viewingCurrent: true, actor: 'pat.po', role: 'product_owner', canApprove: true, approveUrl: '/api/a', authorityRoles: ['product_owner'] },
});

test('without the portal\'s parts, a map page is byte for byte the page the skill\'s own command writes', async () => {
  for (const file of DRAWN) {
    const map = read(file);
    const page = withGoPanel(await mapPage(map, allParts('m')), '<section id="flow-go-panel">Flo</section>');
    assert.match(page, /id="approve-map"/, file);
    assert.match(page, /<!--portal-panels--><section id="flow-go-panel">/, file);
    assert.ok(withoutPortal(page) === skillPage(map), `${file}: the skill's page is unchanged`);
  }
});

test('a map with a slice that waits for another, which only the portal accepts, is drawn by the skill too, with what the skill says', async () => {
  const page = await mapPage(read('packages/map-design-system/examples/epic-40-engagement-loop.json'));
  assert.match(page, /class="epic-map-svg"/);
  assert.match(page, /id="map-note"[^>]*>The intent map skill's own rules are against this map: .*slice independence/);
});

test('a map that does not follow today\'s rules keeps the earlier design and says so', async () => {
  const old = read(EPIC);
  old.demos[0].demo = 99;
  const page = await mapPage(old, {}, new MapDrawer({ command: ['/does/not/exist'] }));
  assert.match(page, /data-design-system=/);
  assert.match(page, /It is shown in the earlier design\./);
});

test('a map the skill cannot draw is an error, never the earlier design', async () => {
  const map = read(EPIC);
  const with_ = (command: [string, ...string[]], more = {}) => mapPage(map, {}, new MapDrawer({ command, ...more }));
  await assert.rejects(with_(['/does/not/exist']), (e: MapDrawError) => e.code === 'python3_missing');
  await assert.rejects(with_(['python3', '-c', 'raise SystemExit("broken")']), (e: Error) => e instanceof MapDrawError && /broken/.test(e.message));
  await assert.rejects(with_(['python3', '-c', 'print("no page")']), MapDrawError);
  await assert.rejects(with_(['python3', '-c', 'import json; print(json.dumps({"html": "<p>half</p>", "refused": []}))']), MapDrawError);
  await assert.rejects(with_(['python3', '-c', 'print("x" * 100000)'], { maxBytes: 1000 }), /too large/);
  const started = Date.now();
  await assert.rejects(with_(['python3', '-c', 'import time; time.sleep(60)'], { timeoutMs: 300 }), /longer than 300 ms/);
  assert.ok(Date.now() - started < 10_000);
});

test('the same map is drawn once, a failure is tried again, and only so many are kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'draws-'));
  const log = join(dir, 'log');
  const code = `import json,sys\nd=sys.stdin.read()\nopen(${JSON.stringify(log)},"a").write(d+"\\n")\nif "bad" in d: raise SystemExit(1)\nprint(json.dumps({"html": d, "refused": []}))`;
  const drawer = new MapDrawer({ command: ['python3', '-c', code], keep: 2, atOnce: 1 });
  const draws = () => readFileSync(log, 'utf8').trim().split('\n').length;
  await Promise.all([drawer.draw({ n: 1 }), drawer.draw({ n: 1 }), drawer.draw({ n: 2 })]);
  assert.equal(draws(), 2);
  assert.equal((await drawer.draw({ n: 1 })).html, '{"n":1}');
  assert.equal(draws(), 2);
  await assert.rejects(drawer.draw({ bad: 1 }));
  await assert.rejects(drawer.draw({ bad: 1 }));
  assert.equal(draws(), 4);
  await drawer.draw({ n: 3 });
  await drawer.draw({ n: 4 });
  await drawer.draw({ n: 1 });
  assert.equal(draws(), 7, 'the oldest page was let go');
});

test('a map too large to draw never starts the renderer, and one that ran out of time is not tried again at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'draws-'));
  const log = join(dir, 'log');
  writeFileSync(log, '');
  const code = `import json,sys,time\nd=json.load(sys.stdin)\nopen(${JSON.stringify(log)},"a").write("x")\ntime.sleep(d.get("sleep",0))\nprint(json.dumps({"html": "", "refused": []}))`;
  const drawer = new MapDrawer({ command: ['python3', '-c', code], timeoutMs: 700, slowMs: 1000 });
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `n${i}` }));
  for (const map of [{ demos: many(MAX_MAP_CARDS + 1) }, { epics: many(MAX_MAP_CARDS + 1) }, { edges: many(MAX_MAP_EDGES + 1) }, { slices: [{ depends_on: many(MAX_MAP_EDGES) }, { depends_on: many(1) }] }])
    await assert.rejects(drawer.draw(map), (e: MapDrawError) => e.code === 'map_too_large');
  assert.equal(readFileSync(log, 'utf8'), '');
  await drawer.draw({ demos: many(MAX_MAP_CARDS), edges: many(MAX_MAP_EDGES) });
  const timedOut = (e: MapDrawError) => e.code === 'map_draw_timeout';
  await assert.rejects(drawer.draw({ sleep: 30 }), timedOut);
  await assert.rejects(drawer.draw({ sleep: 30 }), timedOut);
  assert.equal(readFileSync(log, 'utf8'), 'xx', 'the second time nothing was started');
  await new Promise((r) => setTimeout(r, 1100));
  await assert.rejects(drawer.draw({ sleep: 30 }), timedOut);
  assert.equal(readFileSync(log, 'utf8'), 'xxx');
});

test('only so many draws wait, and not for long; the others are told to come back', async () => {
  const code = 'import json,sys,time; d=json.load(sys.stdin); time.sleep(d["s"]); print(json.dumps({"html": "", "refused": []}))';
  const busy = (e: MapDrawError) => e.code === 'map_draw_busy';
  const drawer = new MapDrawer({ command: ['python3', '-c', code], atOnce: 1, maxWaiting: 1, waitMs: 200 });
  const first = drawer.draw({ s: 1 });
  const second = assert.rejects(drawer.draw({ s: 0 }), busy);
  await assert.rejects(drawer.draw({ s: 0.01 }), busy);
  await second;
  await first;
  await drawer.draw({ s: 0 });
  assert.equal(mapNotDrawn(new MapDrawError('x', 'map_draw_busy'), '/').status, 503);
  assert.ok(mapNotDrawn(new MapDrawError('x', 'map_draw_busy'), '/').headers['retry-after']);
  const large = mapNotDrawn(new MapDrawError('x', 'map_too_large'), '/');
  assert.equal(large.status, 422);
  assert.match(large.page, /The map is too large to draw/);
});

test('under a base path only the portal\'s parts get it, and the browser may run both scripts as they are sent', async () => {
  const map = read(EPIC);
  map.demos[0].name = '/api/orders';
  map.shared_contract[0].name = '/api/orders';
  const page = rewriteDocument(await mapPage(map, allParts('m')), '/fleet');
  assert.ok(withoutPortal(page) === skillPage(map));
  assert.ok(page.includes('href="/fleet/ui/products/shop/maps"'));
  assert.ok(page.includes('"commentsUrl":"/fleet/api/c"'));
  const csp = securityHeaders({ scripts: [MAP_PAGE_SCRIPT], scriptsAsTheyAre: ['f("/api/x")', ...skillPageScripts()], basePath: '/fleet', formTargets: [], https: false })['content-security-policy']!;
  for (const s of [...inlineScripts(page), 'f("/api/x")']) assert.ok(csp.includes(createHash('sha256').update(s).digest('base64')));
});

test('whatever a map uses of the skill, the browser may run the script its page has', async () => {
  const allowed = skillPageScripts();
  const seen = new Set<string>();
  const maps = readdirSync(root + 'skills/intent-map/examples').filter((f) => f.endsWith('.json')).map((f) => read('skills/intent-map/examples/' + f));
  for (const map of maps) {
    for (const change of [
      (_: any) => {},
      (m: any) => { delete m.edge_cases; },
      (m: any) => { for (const d of m.demos ?? []) delete d.independent_because; },
      (m: any) => { if (m.demos) m.demos[0].independent_because = 'It needs nothing from the others.'; },
      (m: any) => { if (m.demos) m.demos[0].status = 'done'; },
      (m: any) => { for (const d of m.demos ?? []) { delete d.status; delete d.sign_off; delete d.completed; delete d.progress; } },
    ]) {
      const m = structuredClone(map);
      change(m);
      const script = inlineScripts((await mapDrawer.draw(m)).html)[0]!;
      assert.ok(allowed.includes(script), m.epic?.title ?? m.initiative?.title);
      seen.add(script);
    }
  }
  assert.ok(seen.size >= 5, `${seen.size} of ${allowed.length} forms were drawn`);
});

test('an epic named like something every object has gets no link of its own', async () => {
  const map = read(INITIATIVE);
  const was = map.epics[0].id;
  map.epics[0].id = 'constructor';
  for (const e of map.edges) { if (e.from === was) e.from = 'constructor'; if (e.to === was) e.to = 'constructor'; }
  const page = await mapPage(map, { epicHrefs: { [map.epics[1].id]: '/ui/products/shop/maps/epic-2' } });
  assert.equal(page.match(/<a class="epic-link"/g)!.length, 1);
  assert.doesNotMatch(page, /native code/);
});

test('the renderer gets none of the portal\'s settings', async () => {
  process.env.PORTAL_TEST_SECRET = 'do-not-pass-on';
  try {
    const out = await new MapDrawer({ command: ['python3', '-c', 'import json,os; print(json.dumps({"html": " ".join(os.environ), "refused": []}))'] }).draw({});
    assert.doesNotMatch(out.html, /PORTAL|HOME/);
  } finally { delete process.env.PORTAL_TEST_SECRET; }
});

test('text in a map never becomes part of the page', async () => {
  const map = read(EPIC);
  const bad = '</script><script>alert(1)</script><!--portal--><img src=x onerror=alert(1)>"\'';
  map.epic.title = bad.slice(0, 80);
  map.epic.outcome = bad;
  map.demos[0].observable = bad;
  map.demos[0].name = '"><script>alert(1)</script>';
  map.lanes[0].name = '<img src=x onerror=alert(1)>';
  map.edges[0].intent = bad;
  map.edges[0].label = '"><script>alert(1)</script>';
  const page = await mapPage(map, allParts('"><script>alert(1)</script>'));
  assert.match(page, /class="epic-map-svg"/);
  const [skills, ...others] = inlineScripts(page);
  assert.ok(skillPageScripts().includes(skills!));
  assert.deepEqual(others, [MAP_PAGE_SCRIPT]);
  assert.doesNotMatch(page, /<img/);
  assert.equal(page.match(/<!--portal-->/g)!.length, 3);
  assert.ok(withoutPortal(page) === skillPage(map));
});

test('an initiative page links each epic to its own page, and comments can be about each part', async () => {
  const map = read(INITIATIVE);
  const page = await mapPage(map, { ...allParts('initiative'), epicHrefs: { [map.epics[0].id]: '/ui/products/shop/maps/epic-1' } });
  assert.ok(page.includes(`<a class="epic-link" href="/ui/products/shop/maps/epic-1">`));
  assert.ok(page.includes(`<option value="epic:${map.epics[1].id}"`));
  assert.ok(page.includes(`<option value="dependency:${map.edges[0].from}-&gt;${map.edges[0].to}"`));
});

test('a draft and a published map are shown as the skill draws them, with scripts the browser may run; a failure says so', async () => {
  const drafts = new DraftStore();
  const map = read(EPIC);
  drafts.publishFromArchie({ productId: 'widget-shop', sessionId: 's', actor: 'fixture', prdTitle: 'P', runId: 'r', initiative: null, epics: [{ epicNumber: map.epic.number, json: map }] });
  const log: unknown[] = [];
  const server = createPortal({ registry: new InMemoryProductRegistry(), configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, drafts, actor: () => 'pat.po', sessions: new MemorySessionStore(), log: (e) => { log.push(e); } });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const draw = mapDrawer.draw;
  try {
    const login = await fetch(base + '/auth/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ principal: 'pat.po', returnTo: '/' }) });
    const headers = { cookie: login.headers.get('set-cookie')!.split(';')[0]! };
    const reg = await fetch(base + '/api/products', { method: 'POST', headers, body: JSON.stringify({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'pat.po', pm: 'pat.po', team: [{ id: 'pat.po', role: 'product_owner' }] }) });
    assert.equal(reg.status, 201, await reg.text());
    const n = map.epic.number;
    for (const path of [`/ui/products/widget-shop/drafts/maps/epic-${n}`, `/ui/products/widget-shop/maps/epic-${n}`, `/ui/products/widget-shop/maps/epic-${n}/revisions/1`]) {
      const res = await fetch(base + path, { headers });
      const page = await res.text();
      assert.equal(res.status, 200, path);
      assert.ok(withoutPortal(page) === skillPage(map), `${path} is the skill's page`);
      assert.equal(/id="map-comments"/.test(page), !path.includes('/drafts/'), 'a draft takes no comments');
      const csp = res.headers.get('content-security-policy')!;
      const scripts = inlineScripts(page);
      assert.equal(scripts.length, 2);
      for (const s of scripts) assert.ok(csp.includes(`'sha256-${createHash('sha256').update(s).digest('base64')}'`), path);
    }
    mapDrawer.draw = () => Promise.reject(new MapDrawError('python is gone', 'python3_missing'));
    for (const path of [`/ui/products/widget-shop/drafts/maps/epic-${n}`, `/ui/products/widget-shop/maps/epic-${n}`]) {
      const res = await fetch(base + path, { headers });
      const page = await res.text();
      assert.equal(res.status, 500);
      assert.match(page, /The map could not be drawn/);
      assert.doesNotMatch(page, /python is gone|data-design-system|approve-map/);
    }
    assert.equal(log.filter((e) => /python3_missing/.test(JSON.stringify(e))).length, 2, 'the log says why');
  } finally { mapDrawer.draw = draw; server.close(); }
});
