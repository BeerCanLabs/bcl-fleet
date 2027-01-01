// A story from an intent map (epic-map-v3) that the team approved on the map page becomes Ready (docs/flow-handoff.md,
// "Stories of an approved intent map"). The approval that counts is the map's lock: that revision, with that content.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashTicketText } from '../../skills/review/src/ticket.ts';
import { checkMap } from '../../packages/map-design-system/src/validate.ts';
import { checkIntentMap } from '../src/dor/intent-map.ts';
import { hashContent } from '../src/approval/content.ts';
import { AgentCredentials } from '../src/agent-credential.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { mapPage } from '../src/maps/map-page.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { signedInAs } from './helpers/signed-in.ts';

const read = (path: string) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const template = (file: string) => read('process/templates/examples/' + file);
type IntentMap = { version: number; approval: { state: string }; epic: { number?: number }; demos: Array<{ id: string; lane_id: string; demo_line: string }> };
/** The example, for the example epic (#40). */
const v3 = (): IntentMap => {
  const map = JSON.parse(read('skills/intent-map/examples/webhook-delivery.json')) as IntentMap;
  map.epic.number = 40;
  return map;
};
/** As Archie draws it before the epic has an issue. */
const unnumbered = (): IntentMap => { const map = v3(); delete map.epic.number; return map; };

const LENSES = 'product, design, architecture, security, testability';
const epicMd = template('epic.example.md');
const story = (fields: string) => template('story.example.md')
  .replace(/^slice: .*$/m, fields)
  .replace(/signatures:[\s\S]*?(?=\n---)/, `signatures:\n  - role: product_owner\n    signer: pat.po\n    lenses: [${LENSES}]\n    version: 2\n    signed_at: "2026-12-06T20:10:00Z"\n`);
const onMap = story('slice: slice-1\nmap: epic-104\ndemo: d1');

interface Ready { ready: boolean; stories: Array<{ ready: boolean; errors: string[]; unverified: string[] }> }

async function portal(map: unknown = v3(), dataDir?: string) {
  const drafts = new DraftStore();
  const registry = new InMemoryProductRegistry();
  const locks = new MapLockStore({ dataDir });
  const revisions = new MapRevisionStore({ dataDir });
  const revToken = 'rev-test-credential-0123456789abcdef';
  const flowToken = 'flow-test-credential-0123456789abcdef';
  const archieToken = 'archie-test-credential-0123456789abcdef';
  const server = createPortal({
    registry, drafts, locks, revisions, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector,
    actor: () => 'tester', agentCredentials: new AgentCredentials(`rev=${revToken}\nflow=${flowToken}\narchie=${archieToken}`),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fetch = signedInAs('pat.po');
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  assert.equal((await call('POST', '/api/products', { name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl.lee', pm: 'pat.po', team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }] })).status, 201);
  assert.equal((await call('PUT', '/api/products/widget-shop/config', { dor: { signers: [{ role: 'product_owner', lenses: LENSES.split(', '), min: 1 }] } })).status, 200);
  drafts.publishFromArchie({ productId: 'widget-shop', sessionId: 's', actor: 'archie', prdTitle: 'PRD', runId: 'r', initiative: null, epics: [{ epicNumber: 104, json: map }] } as never);
  assert.equal((await globalThis.fetch(base + '/api/products/widget-shop/epic-reviews/40', {
    method: 'PUT', headers: { authorization: `Bearer ${revToken}` }, body: JSON.stringify({ outcome: 'pass_to_approval', text_sha256: hashTicketText(epicMd) }),
  })).status, 200);
  return {
    registry, locks, call, base, flowToken, archieToken,
    /** The team approves another map of the same epic, as epic-<n>. */
    change: async (n: number, to: unknown, approve = true) => {
      const approved = drafts.current('widget-shop')!.maps.map((m) => ({ epicNumber: m.epicNumber, json: m.json as unknown as Record<string, unknown> }));
      drafts.publishFromArchie({ productId: 'widget-shop', sessionId: 's', actor: 'archie', prdTitle: 'PRD', runId: `r${n}`, initiative: null, epics: [{ epicNumber: n, json: to }], approved } as never);
      if (!approve) return;
      assert.equal((await call('POST', `/api/products/widget-shop/maps/epic-${n}/approve`, {})).status, 201);
    },
    close: () => server.close(),
    approveMap: async () => assert.equal((await call('POST', '/api/products/widget-shop/maps/epic-104/approve', {})).status, 201),
    /** The product owner signs the story in the portal, then Flo asks whether it is Ready. */
    ready: async (markdown: string, more: object = { map: map }) => {
      await call('POST', '/api/products/widget-shop/items', { id: 'story-42', version: 2, content: markdown });
      await call('POST', '/api/products/widget-shop/items/story-42/approvals', { version: 2 });
      const answer = await call('POST', '/api/products/widget-shop/ready', { stories: [{ markdown, epic: epicMd, ...more }] });
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return (answer.body as unknown as Ready).stories[0]!;
    },
  };
}

test('a story of an intent map is not Ready before the map is approved on its page, and is Ready after', async () => {
  const p = await portal();
  try {
    const before = await p.ready(onMap);
    assert.equal(before.ready, false);
    assert.match(before.errors.join('\n'), /epic map is not approved/);
    assert.equal(before.errors.length, 1, before.errors.join('\n'));
    await p.approveMap();
    const after = await p.ready(onMap);
    assert.deepEqual([after.errors, after.unverified, after.ready], [[], [], true]);
  } finally { p.close(); }
});

test('a rule the skill got after a map was approved does not take Ready from its stories', async () => {
  const map = v3() as unknown as { demos: Array<{ actions: Array<Record<string, unknown>> }> };
  // An action as maps had it before each one said whether a user sees it.
  const { id } = map.demos[0]!.actions[0]!;
  map.demos[0]!.actions[0] = { id, summary: 'Review the import log through the admin API and check the row count', driver: 'harness-driven', execution: 'DETERMINISTIC', surfaces: ['api'], intervention: 'none' };
  assert.equal(checkMap(map).ok, false, 'a map drawn today has to say it is user-facing');
  assert.deepEqual(checkIntentMap(map as never, {}, null), []);
});

test('a map approved before the rule for titles stays approved: its story is Ready, and its page is the skill\'s, with nothing said against it', async () => {
  const map = JSON.parse(read('skills/intent-map/examples/complete-handoff.json')) as IntentMap & { epic: { title: string }; upfront_decisions: unknown };
  map.epic.number = 40;
  map.epic.title = 'Library branch pickup notices v2 and reservation handover for members (#40)';
  assert.match(checkMap(map).errors.join('; '), /epic\.title is \d+ characters/, 'a new map with this title is refused');
  const p = await portal(map);
  try {
    await p.approveMap();
    const ready = await p.ready(story(`slice: ${map.demos[0]!.lane_id}\nmap: epic-104\ndemo: ${map.demos[0]!.id}`), {});
    assert.deepEqual([ready.errors, ready.unverified, ready.ready], [[], [], true]);
    for (const state of ['approved', 'proposed']) {
      const page = await mapPage({ ...map, approval: { ...map.approval, state } });
      assert.match(page, /class="epic-map-svg"/);
      assert.doesNotMatch(page, /id="map-note"/, state);
    }
  } finally { p.close(); }
});

test('the map can be left out: the portal reads the approved revision the story names', async () => {
  const p = await portal();
  try {
    assert.match((await p.ready(onMap, {})).errors.join('\n'), /has no epic map/);
    await p.approveMap();
    assert.deepEqual((await p.ready(onMap, {})).errors, []);
  } finally { p.close(); }
});

test('a map that says something else than the approved one is not approved; how its approval is written down does not matter', async () => {
  const p = await portal();
  try {
    await p.approveMap();
    const other = v3();
    other.demos[0]!.demo_line = 'Something nobody on the team has agreed to show';
    assert.match((await p.ready(onMap, { map: other })).errors.join('\n'), /epic map is not approved/);
    const newer = v3();
    newer.version += 1;
    assert.match((await p.ready(onMap, { map: newer })).errors.join('\n'), /epic map is not approved/);
    const marked = v3();
    marked.approval.state = 'approved';
    assert.deepEqual((await p.ready(onMap, { map: marked })).errors, []);
    assert.deepEqual((await p.ready(onMap, { map: JSON.stringify(marked) })).errors, [], 'as text');
  } finally { p.close(); }
});

test('the story names a demo of that map and the slice the demo is in', async () => {
  const p = await portal();
  try {
    await p.approveMap();
    const map = v3();
    for (const [fields, want] of [
      ['slice: slice-1\ndemo: d1', /map is missing/],
      ['slice: slice-1\nmap: epic-104\ndemo: {a: 1}', /demo \(none\), which is not on the epic map/],
      ['slice: slice-1', /demo.*missing/],
      ['slice: slice-1\nmap: epic-104\ndemo: d99', /demo d99, which is not on the epic map/],
      ['slice: slice-2\nmap: epic-104\ndemo: d1', /demo d1 is in slice slice-1 of the epic map, not slice-2/],
      ['slice: slice-1\nmap: epic-7\ndemo: d1', /epic map is not approved/],
    ] as const) {
      const got = await p.ready(story(fields), { map });
      assert.equal(got.ready, false, fields);
      assert.match(got.errors.join('\n'), want);
    }
    const elsewhere = onMap.replace('ref: "#42"', 'ref: "#77"');
    assert.notEqual(elsewhere, onMap);
    assert.match((await p.ready(elsewhere)).errors.join('\n'), /story #77 is not one of the epic's stories/);
  } finally { p.close(); }
});

test('a lock that does not fit its stored revision approves nothing; one from before the content was recorded still counts', async () => {
  for (const [hash, ready] of [['0'.repeat(64), false], [undefined, true]] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'ready-map-'));
    const first = await portal(v3(), dir);
    await first.approveMap();
    first.close();
    const file = join(dir, 'map-locks', 'widget-shop.json');
    const kept = JSON.parse(readFileSync(file, 'utf8')) as { locks: Array<{ contentHash?: string }> };
    kept.locks[0]!.contentHash = hash;
    writeFileSync(file, JSON.stringify(kept));
    const p = await portal(v3(), dir);
    try { assert.equal((await p.ready(onMap)).ready, ready); } finally { p.close(); }
  }
});

test('a map approved as a grooming item, or a value of the wrong type, does not make a story of an intent map Ready', async () => {
  const p = await portal();
  try {
    await p.call('POST', '/api/products/widget-shop/items', { id: 'map-40', version: 1, content: JSON.stringify(v3()) });
    await p.call('POST', '/api/products/widget-shop/items/map-40/approvals', { version: 1 });
    assert.match((await p.ready(onMap)).errors.join('\n'), /epic map is not approved/);
    await p.approveMap();
    for (const map of [5, true, [], { template: ['epic-map-v3'] }, { template: 'epic-map-v3', demos: null }]) {
      assert.equal((await p.ready(onMap, { map })).ready, false, JSON.stringify(map));
    }
    assert.deepEqual((await p.ready(onMap)).errors, []);
  } finally { p.close(); }
});

test('a lock file that cannot be read is reported as the portal\'s problem, not as a fault of the story', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ready-map-'));
  const p = await portal(v3(), dir);
  try {
    await p.approveMap();
    writeFileSync(join(dir, 'map-locks', 'widget-shop.json'), 'not JSON');
    const answer = await p.call('POST', '/api/products/widget-shop/ready', { stories: [{ markdown: onMap, epic: epicMd }] });
    assert.equal(answer.status, 500);
  } finally { p.close(); }
});

test('for a new product that deploys, the map approval says so, for the first story', async () => {
  const p = await portal();
  const ask = async () => (await p.call('GET', '/api/products/widget-shop/map-approvals/epic-104')).body;
  try {
    await p.approveMap();
    assert.equal((await ask()).newDeploy, undefined, 'the product has its repo already');
    (p.registry as unknown as { products: Map<string, { kind?: string }> }).products.get('widget-shop')!.kind = 'new';
    assert.equal((await ask()).newDeploy, true);
    assert.equal((await p.call('PUT', '/api/products/widget-shop/config', { deploy: { enabled: false } })).status, 200);
    assert.equal((await ask()).newDeploy, undefined);
  } finally { p.close(); }
});

test('the agents can ask whether a map is approved, and why not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ready-map-'));
  const p = await portal(v3(), dir);
  const ask = async (q = p, map = 'epic-104') => q.call('GET', `/api/products/widget-shop/map-approvals/${map}`);
  try {
    const before = await ask();
    assert.deepEqual([before.status, before.body.approved, before.body.epicNumber, before.body.data], [200, false, 40, undefined]);
    assert.match(String(before.body.reason), /not approved this map/);
    assert.equal((await ask(p, 'epic-9')).status, 404);
    await p.approveMap();
    const { approvedAt, ...after } = (await ask()).body;
    assert.deepEqual(after, { productId: 'widget-shop', map: 'epic-104', approved: true, revision: 1, contentHash: hashContent(v3()), epicNumber: 40, approvedBy: 'pat.po', role: 'product_owner', data: v3() });
    assert.ok(Date.parse(String(approvedAt)));
  } finally { p.close(); }
  const change = async (file: string, edit: (kept: any) => void, want: RegExp) => {
    const path = join(dir, file, 'widget-shop.json');
    const was = readFileSync(path, 'utf8');
    const kept = JSON.parse(was);
    edit(kept);
    writeFileSync(path, JSON.stringify(kept));
    const q = await portal(v3(), dir);
    try { const { body } = await ask(q); assert.equal(body.approved, false); assert.match(String(body.reason), want); } finally { q.close(); writeFileSync(path, was); }
  };
  await change('map-locks', (k) => { k.locks[0].contentHash = '0'.repeat(64); }, /not the one the team approved/);
  await change('map-revisions', (k) => { k.revisions.push({ ...k.revisions[0], revision: 2 }); }, /approved revision 1, and there is a newer one, 2/);
});

test('while a changed map waits for approval, the stories of the last approved one stay Ready', async () => {
  const p = await portal();
  try {
    await p.approveMap();
    const next = v3();
    next.demos[0]!.demo_line = 'A signed delivery arrives and the log shows who sent it';
    await p.change(105, next, false);
    for (const more of [{}, { map: v3() }]) assert.deepEqual((await p.ready(onMap, more)).errors, []);
    assert.match((await p.ready(onMap, { map: next })).errors.join(), /epic map is not approved/, 'the changed one itself is not approved yet');
    assert.equal((await p.call('POST', '/api/products/widget-shop/maps/epic-105/approve', {})).status, 201);
    assert.match((await p.ready(onMap, {})).errors.join(), /^demo d1 of epic-104 was changed on epic-105/);
  } finally { p.close(); }
});

test('a story of an earlier approved map counts for the changed one when its demo is the same, and is not Ready with the reason when it is not', async () => {
  const p = await portal();
  try {
    await p.approveMap();
    const next = v3();
    next.version = 2;
    next.demos[1]!.demo_line = 'A failed delivery is tried again and the log shows every try';
    await p.change(105, next);
    // With the map left out, with the file in the repo as it was, and once it is the new one.
    const files = [{}, { map: v3() }, { map: next }, { map: JSON.stringify(next) }];
    for (const more of files) {
      const got = await p.ready(onMap, more);
      assert.deepEqual([got.errors, got.unverified, got.ready], [[], [], true], JSON.stringify(more).slice(0, 80));
    }
    const said = async (markdown: string, more: object = {}) => { const r = await p.ready(markdown, more); assert.equal(r.ready, r.errors.length === 0); return r.errors.filter((e) => !e.startsWith('lens ')); };
    for (const more of files) assert.deepEqual(await said(onMap.replace('demo: d1', 'demo: d2').replace('slice: slice-1', 'slice: slice-2'), more), ['demo d2 of epic-104 was changed on epic-105, which the team approved after it. Different: demo line']);
    assert.deepEqual(await said(onMap.replace('epic-104', 'epic-105')), [], 'one that names the new map');
    assert.match((await said(onMap.replace('epic-104', 'epic-105'), { map: v3() })).join(), /epic map is not approved/, 'not with the earlier map');
    // A third one without the demo.
    const third = v3() as IntentMap & { edges: Array<{ from: string }> };
    third.demos = third.demos.filter((d) => d.id !== 'd1');
    third.edges = third.edges.filter((e) => e.from !== 'd1');
    third.version = 3;
    await p.change(106, third);
    assert.deepEqual(await said(onMap), ['demo d1 of epic-104 is not on epic-106, which the team approved after it']);
  } finally { p.close(); }
});

test('when the last approved map of the epic is not what was approved, no story of the epic is Ready on it or on an earlier one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ready-map-'));
  const p = await portal(v3(), dir);
  try {
    await p.approveMap();
    await p.change(105, { ...v3(), version: 2 });
    assert.equal((await p.ready(onMap, {})).ready, true);
  } finally { p.close(); }
  const file = join(dir, 'map-locks', 'widget-shop.json');
  const kept = JSON.parse(readFileSync(file, 'utf8')) as { locks: Array<{ contentHash?: string }> };
  kept.locks[1]!.contentHash = '0'.repeat(64);
  writeFileSync(file, JSON.stringify(kept));
  const q = await portal(v3(), dir);
  try { assert.match((await q.ready(onMap, {})).errors.join(), /epic map is not approved/); } finally { q.close(); }
});

// ---- Flo's own tool (skills/flow-ops, flow_ops_check_ready), with a stand-in GitHub that has the issues and the map file.

const FLO = `
import json, sys, urllib.request, urllib.error
given = json.load(sys.stdin)
sys.path.insert(0, given["skill"])
from unittest import mock
import fleet_portal, flow_ops
from tests.fake_hub import REPO, EPIC, Hub, call
requests = []
def portal(method, path, body=None):
    data = json.dumps(body).encode("utf-8")
    requests.append(len(data))
    req = urllib.request.Request(given["base"] + path, data=data, method=method, headers={"Authorization": "Bearer " + given["token"], "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read())
hub = Hub()
hub.issue(EPIC, given["epic"])
for number, body in given["stories"].items():
    hub.issue(int(number), body)
if given.get("map"):
    hub.files["docs/epic-maps/epic-%d.json" % EPIC] = given["map"]
with mock.patch.object(fleet_portal, "call", portal):
    out = call(hub, flow_ops.tools, "flow_ops_check_ready", repo=REPO, product_id="widget-shop", stories=[int(n) for n in given["stories"]])
print(json.dumps({"out": out, "requests": requests}))
`;

async function floAsks(p: { base: string; flowToken: string }, stories: Record<string, string>, map: string | null, epic = epicMd) {
  const child = spawn('python3', ['-B', '-c', FLO], { stdio: ['pipe', 'pipe', 'pipe'], timeout: 60_000 });
  let said = '', wrong = '';
  child.stdout.setEncoding('utf8').on('data', (d: string) => { said += d; });
  child.stderr.setEncoding('utf8').on('data', (d: string) => { wrong += d; });
  child.stdin.end(JSON.stringify({ skill: fileURLToPath(new URL('../../skills/flow-ops', import.meta.url)), base: p.base, token: p.flowToken, epic, stories, map }));
  await new Promise((r) => child.on('close', r));
  assert.notEqual(said, '', wrong);
  return JSON.parse(said) as { out: { stories?: Array<{ story: number; ready: boolean; errors: string[] }>; error?: string; reason?: string }; requests: number[] };
}

test('Flo\'s own tool gets the same answer: Ready with the approved map from the repo, and not with one that has moved on', async () => {
  const p = await portal();
  try {
    const file = (m: IntentMap) => JSON.stringify(m, null, 2) + '\n';
    await p.ready(onMap); // the product owner signs the story
    assert.match((await floAsks(p, { 42: onMap }, file(v3()))).out.stories![0]!.errors.join(), /epic map is not approved/);
    await p.approveMap();
    const oneLine = JSON.stringify(v3()).replaceAll('":', '": ').replaceAll(',"', ', "'); // as Python writes it
    for (const map of [file(v3()), oneLine, null]) {
      const { out } = await floAsks(p, { 42: onMap }, map);
      assert.deepEqual(out.stories, [{ story: 42, ready: true, errors: [] }], JSON.stringify(out));
    }
    const newer = v3();
    newer.version += 1;
    assert.match((await floAsks(p, { 42: onMap }, file(newer))).out.stories![0]!.errors.join(), /epic map is not approved/);
  } finally { p.close(); }
});

// ---- Archie's own tool (skills/plan-ops, plan_ops_save_stories): it makes a story only for the approved map.

const ARCHIE = `
import json, sys, urllib.request, urllib.error
given = json.load(sys.stdin)
sys.path.insert(0, given["skill"])
from unittest import mock
import fleet_portal, issue_docs, plan_ops
from tests.fake_hub import ARCHIE, REPO, EPIC, Hub, call
def portal(method, path, body=None):
    req = urllib.request.Request(given["base"] + path, method=method, headers={"Authorization": "Bearer " + given["token"]})
    try:
        with urllib.request.urlopen(req) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read())
hub = Hub(ARCHIE)
hub.issues[EPIC]["body"] = given["epic"]
hub.files["docs/epic-maps/epic-%d.json" % EPIC] = given["map"]
with mock.patch.object(fleet_portal, "call", portal):
    out = call(hub, plan_ops.tools, "plan_ops_save_stories", repo=REPO, epic=EPIC, stories=[{**issue_docs.STORY_EXAMPLE[0], "key": "d1"}], product_id="widget-shop", map=given["id"])
print(json.dumps({**out, "number": out["stories"][0]["number"]} if out["ok"] else out))
`;

function archieAsks(p: { base: string; archieToken: string }, map: string, id = 'epic-104'): Promise<{ number?: number; error?: string; reason?: string }> {
  return new Promise((done, fail) => {
    const child = spawn('python3', ['-B', '-c', ARCHIE], { stdio: ['pipe', 'pipe', 'pipe'], timeout: 60_000 });
    let said = '', wrong = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => { said += d; });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { wrong += d; });
    child.stdin.end(JSON.stringify({ skill: fileURLToPath(new URL('../../skills/plan-ops', import.meta.url)), base: p.base, token: p.archieToken, map, id, epic: epicMd }));
    child.on('close', () => { if (said) done(JSON.parse(said)); else fail(new Error(wrong)); });
  });
}

test('Archie\'s own tool makes a story only when the epic\'s map file is the map that was approved', async () => {
  const map = { ...v3(), note: 'é € 😀 "' };
  const p = await portal(map);
  try {
    const file = JSON.stringify(map, null, 2);
    assert.match((await archieAsks(p, file)).reason!, /not approved this map/);
    await p.approveMap();
    assert.equal((await archieAsks(p, file)).number, 41, 'also when the map says another issue number');
    assert.equal((await archieAsks(p, JSON.stringify({ ...map, approval: { required: true, state: 'approved' } }))).number, 41);
    const other = await archieAsks(p, JSON.stringify({ ...map, version: map.version + 1 }));
    assert.deepEqual([other.error, /is not the map epic-104 that was approved/.test(other.reason!)], ['epic_unapproved', true]);
    assert.match((await archieAsks(p, file, 'epic-9')).reason!, /has no map epic-9/);
  } finally { p.close(); }
});

test('Flo can check many stories of a large map: it is read once, and every story gets its answer', async () => {
  const big = v3() as IntentMap & { phases: unknown[]; edges: unknown[] };
  const first = big.demos[0]!;
  big.demos = Array.from({ length: 80 }, (_, i) => ({ ...structuredClone(first), id: `d${i + 1}`, demo: i + 1, phase: 1, observable: `Demo ${i + 1}: ${'the row shows what was sent, and the log says when. '.repeat(20)}` }));
  big.phases = big.phases.slice(0, 1);
  big.edges = [];
  const p = await portal(big);
  try {
    await p.ready(onMap);
    await p.approveMap();
    const stories = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [i ? 100 + i : 42, i ? onMap.replace('ref: "#42"', `ref: "#${100 + i}"`) : onMap]));
    let slowest = 0, going = true;
    const health = (async () => { while (going) { const at = performance.now(); await (await fetch(p.base + '/healthz')).arrayBuffer(); slowest = Math.max(slowest, performance.now() - at); await new Promise((r) => setTimeout(r, 5)); } })();
    const { out, requests } = await floAsks(p, stories, JSON.stringify(big, null, 2) + '\n');
    going = false;
    await health;
    assert.ok(slowest < 1000, `the health check took ${Math.round(slowest)} ms`);
    assert.ok(requests.length > 1 && requests.every((n) => n <= 512_000), `${requests}`);
    assert.equal(out.stories?.length, 20, JSON.stringify(out).slice(0, 500));
    assert.deepEqual(out.stories!.find((s) => s.story === 42), { story: 42, ready: true, errors: [] });
    for (const s of out.stories!.filter((x) => x.story !== 42)) {
      assert.match(s.errors.join('\n'), /is not one of the epic's stories/);
      assert.doesNotMatch(s.errors.join('\n'), /limit|too long|time|keys|epic map/);
    }
  } finally { p.close(); }
});

test('a map made to be slow, as JSON text, is refused quickly', async () => {
  const p = await portal();
  try {
    await p.approveMap();
    const old = { kind: 'epic-map', template: 'epic-map-v1', version: 1, epic: { number: 40, title: 'An old map' }, stories: ['#42', '#43'],
      phases: [{ phase: 1, working: 'the first part works' }, { phase: 2, working: 'the second part works' }],
      slices: [{ id: 'A', demo: 1, name: 'First', phase: 1, stories: ['#42'], demo_line: 'You see the first', depends_on: [] },
        { id: 'B', demo: 2, name: 'Second', phase: 2, stories: ['#43'], demo_line: 'You see the second', depends_on: Array.from({ length: 49_000 }, () => 'A') }] };
    const wide = v3() as unknown as { edges: unknown[] };
    wide.edges = Array.from({ length: 6_000 }, () => ({ from: 'd1', to: 'd2', label: 'x', intent: 'y' }));
    const deep = '{"template": "epic-map-v3", "a": ' + '['.repeat(200_000) + ']'.repeat(200_000) + '}';
    for (const [name, map] of [['repeated', JSON.stringify(old)], ['wide', JSON.stringify(wide)], ['deep', deep]] as const) {
      const at = performance.now();
      const answer = await p.call('POST', '/api/products/widget-shop/ready', { stories: [{ markdown: onMap, epic: epicMd, map, mapLabel: 'epic-map:approved' }] });
      const ms = performance.now() - at;
      assert.equal(answer.status, 200, name);
      assert.equal((answer.body as unknown as Ready).stories[0]!.ready, false, name);
      assert.ok(ms < 1000, `${name} took ${Math.round(ms)} ms`);
    }
  } finally { p.close(); }
});

test('nobody signs a story of an approved intent map; without that approval, or on an older kind of map, signatures are asked for', async () => {
  const p = await portal();
  try {
    // The shipped signers: a product owner and a tech lead, two people.
    assert.equal((await p.call('PUT', '/api/products/widget-shop/config', {})).status, 200);
    const unsigned = onMap.replace(/signatures:[\s\S]*?(?=\n---)/, 'signatures: []');
    assert.notEqual(unsigned, onMap);
    const check = async (more: object) => ((await p.call('POST', '/api/products/widget-shop/ready', { stories: [{ markdown: unsigned, epic: epicMd, ...more }] })).body as unknown as Ready).stories[0]!;
    const before = await check({ map: v3() });
    assert.equal(before.ready, false);
    assert.match(before.errors.join('\n'), /needs 1 signature\(s\) from product_owner/);
    // The request says the map is approved; the portal has no record of it.
    assert.match((await check({ map: v3(), mapLabel: 'epic-map:approved', mapApprovedVersion: v3().version })).errors.join('\n'), /needs 1 signature/);
    await p.approveMap();
    assert.deepEqual([(await check({ map: v3() })).errors, (await check({})).ready], [[], true]);
    const other = v3();
    other.demos[0]!.demo_line = 'Something nobody on the team has agreed to show';
    assert.match((await check({ map: other })).errors.join('\n'), /needs 1 signature/);
    assert.match((await check({ map: template('epic-map-40.yaml') })).errors.join('\n'), /needs 1 signature/);
  } finally { p.close(); }
});

test('one approval of a map is for one epic: another epic with the same map still needs signatures, also after a restart and on a changed map', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ready-map-'));
  let p = await portal(unnumbered(), dir);
  const unsigned = onMap.replace(/signatures:[\s\S]*?(?=\n---)/, 'signatures: []');
  const other = (text: string) => text.replaceAll('#40', '#41').replace(/^number: 40$/m, 'number: 41');
  const check = async (markdown: string, epic: string, more: object = {}) =>
    ((await p.call('POST', '/api/products/widget-shop/ready', { stories: [{ markdown, epic, ...more }] })).body as unknown as { stories: Array<{ ready: boolean; errors: string[]; warnings: string[] }> }).stories[0]!;
  const review = async (epic: number, text: string) => assert.equal((await globalThis.fetch(`${p.base}/api/products/widget-shop/epic-reviews/${epic}`, {
    method: 'PUT', headers: { authorization: 'Bearer rev-test-credential-0123456789abcdef' }, body: JSON.stringify({ outcome: 'pass_to_approval', text_sha256: hashTicketText(text) }),
  })).status, 200);
  const refused = (r: { ready: boolean; errors: string[]; warnings: string[] }, map: string) => {
    assert.equal(r.ready, false);
    assert.match(r.errors.join('\n'), /needs 1 signature/);
    assert.match(r.warnings.join('\n'), new RegExp(`the approval of ${map} is for epic #40, so epic #41 and its stories need signatures`));
  };
  try {
    await p.approveMap();
    await review(41, other(epicMd));
    // A story that is not Ready for another reason does not take the approval for its epic.
    assert.equal((await check(unsigned.replace('demo: d1', 'demo: d99'), epicMd)).ready, false);
    assert.equal(p.locks.get('widget-shop', 'epic-104')!.epicIssue, undefined);
    assert.deepEqual((await check(unsigned, epicMd)).errors, []);
    assert.equal(p.locks.get('widget-shop', 'epic-104')!.epicIssue, 40);
    refused(await check(other(unsigned), other(epicMd)), 'epic-104');
    refused(await check(other(epicMd), other(epicMd), { map: unnumbered() }), 'epic-104');
    p.close();
    p = await portal(unnumbered(), dir);
    await review(41, other(epicMd));
    refused(await check(other(unsigned), other(epicMd)), 'epic-104');
    await p.change(105, { ...unnumbered(), version: 2 });
    refused(await check(other(unsigned).replace('epic-104', 'epic-105'), other(epicMd)), 'epic-105');
    assert.deepEqual((await check(unsigned.replace('epic-104', 'epic-105'), epicMd)).errors, []);
    assert.deepEqual((await check(unsigned, epicMd)).errors, []);
  } finally { p.close(); }
});

test('a map that names its epic is approved for that one, whoever asks first; approving one that does puts a wrong tie right', async () => {
  const unsigned = onMap.replace(/signatures:[\s\S]*?(?=\n---)/, 'signatures: []');
  const numbered = (n: number) => { const map = v3(); map.epic.number = n; return map; };
  const p = await portal(numbered(104));
  const q = await portal(unnumbered());
  const check = async (at: typeof p, more: object = {}) =>
    ((await at.call('POST', '/api/products/widget-shop/ready', { stories: [{ markdown: unsigned, epic: epicMd, ...more }] })).body as unknown as { stories: Array<{ ready: boolean; warnings: string[] }> }).stories[0]!;
  try {
    await p.approveMap();
    const wrong = await check(p);
    assert.equal(wrong.ready, false);
    assert.match(wrong.warnings.join(), /the approval of epic-104 is for epic #104, so epic #40/);
    assert.equal(p.locks.get('widget-shop', 'epic-104')!.epicIssue, undefined);
    await q.approveMap();
    q.locks.tieEpic('widget-shop', 'epic-104', 41);
    assert.match((await check(q)).warnings.join(), /is for epic #41/);
    await q.change(105, { ...numbered(40), version: 2 });
    assert.equal((await check(q)).ready, true);
  } finally { p.close(); q.close(); }
});

test('when another portal kept another epic for the approval meanwhile, the story is not Ready', async () => {
  const p = await portal(unnumbered());
  try {
    await p.approveMap();
    const keep = p.locks.tieEpic.bind(p.locks);
    p.locks.tieEpic = (product, map, epic) => { keep(product, map, 41); return keep(product, map, epic); };
    const markdown = onMap.replace(/signatures:[\s\S]*?(?=\n---)/, 'signatures: []');
    const r = ((await p.call('POST', '/api/products/widget-shop/ready', { stories: [{ markdown, epic: epicMd }] })).body as unknown as { stories: Array<{ ready: boolean; warnings: string[] }> }).stories[0]!;
    assert.equal(r.ready, false);
    assert.match(r.warnings.join(), /is for epic #41, so epic #40/);
  } finally { p.close(); }
});

test('with only Rev\'s review not recorded, an unsigned story of an approved map would be ready if the claimed review holds', async () => {
  const p = await portal();
  try {
    await p.approveMap();
    const markdown = onMap.replace(/signatures:[\s\S]*?(?=\n---)/, 'signatures: []');
    const epic = epicMd + '\nOne more line.\n';
    const epicReview = { outcome: 'pass_to_approval', text_sha256: hashTicketText(epic), author: 'rev' };
    const r = ((await p.call('POST', '/api/products/widget-shop/ready', { stories: [{ markdown, epic, epicReview }] })).body as unknown as { stories: Array<{ ready: boolean; ready_if_claims_hold: boolean }> }).stories[0]!;
    assert.deepEqual([r.ready, r.ready_if_claims_hold], [false, true]);
  } finally { p.close(); }
});

test('an approved map of the version before (epic-map-v2) still needs signatures', async () => {
  const v2 = { ...v3(), template: 'epic-map-v2' };
  const p = await portal(v2);
  try {
    await p.approveMap();
    const unsigned = onMap.replace(/signatures:[\s\S]*?(?=\n---)/, 'signatures: []');
    const r = ((await p.call('POST', '/api/products/widget-shop/ready', { stories: [{ markdown: unsigned, epic: epicMd, map: v2 }] })).body as unknown as Ready).stories[0]!;
    assert.match(r.errors.join('\n'), /needs 1 signature/);
  } finally { p.close(); }
});
