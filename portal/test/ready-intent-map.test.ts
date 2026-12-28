// A story from an intent map (epic-map-v3) that the team approved on the map page becomes Ready (docs/flow-handoff.md,
// "Stories of an approved intent map"). The approval that counts is the map's lock: that revision, with that content.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashTicketText } from '../../skills/review/src/ticket.ts';
import { hashContent } from '../src/approval/content.ts';
import { AgentCredentials } from '../src/agent-credential.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { signedInAs } from './helpers/signed-in.ts';

const read = (path: string) => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const template = (file: string) => read('process/templates/examples/' + file);
type IntentMap = { version: number; approval: { state: string }; epic: { number?: number }; demos: Array<{ id: string; lane_id: string; demo_line: string }> };
const v3 = (): IntentMap => JSON.parse(read('skills/intent-map/examples/webhook-delivery.json')) as IntentMap;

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
  const server = createPortal({
    registry, drafts, locks, revisions, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector,
    actor: () => 'tester', agentCredentials: new AgentCredentials(`rev=${revToken}`),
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
    locks, call,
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
    writeFileSync(join(dir, 'map-locks', 'widget-shop.json'), 'private-content');
    const answer = await p.call('POST', '/api/products/widget-shop/ready', { stories: [{ markdown: onMap, epic: epicMd }] });
    assert.equal(answer.status, 500);
    assert.doesNotMatch(JSON.stringify(answer.body), /private/);
  } finally { p.close(); }
});

test('the agents can ask whether a map is approved, and why not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ready-map-'));
  const p = await portal(v3(), dir);
  const ask = async (q = p, map = 'epic-104') => q.call('GET', `/api/products/widget-shop/map-approvals/${map}`);
  try {
    const before = await ask();
    assert.deepEqual([before.status, before.body.approved, before.body.epicNumber], [200, false, 104]);
    assert.match(String(before.body.reason), /not approved this map/);
    assert.equal((await ask(p, 'epic-9')).status, 404);
    await p.approveMap();
    const { approvedAt, ...after } = (await ask()).body;
    assert.deepEqual(after, { productId: 'widget-shop', map: 'epic-104', approved: true, revision: 1, contentHash: hashContent(v3()), epicNumber: 104, approvedBy: 'pat.po', role: 'product_owner' });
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
