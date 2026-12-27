// An approval covers exactly the content that was approved: changed content gets a new version, a version never goes
// down, and an approval from before content was recorded does not count for content it does not name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { ApprovalError, FileApprovalStore, InMemoryApprovalStore } from '../src/approval/store.ts';
import { hashDocument, hashEpicMap } from '../src/approval/content.ts';
import { GroomingWorkspace } from '../src/grooming/workspace.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { signedInAs } from './helpers/signed-in.ts';

const prd = readFileSync(new URL('../../process/templates/examples/prd.example.md', import.meta.url), 'utf8');
const epicMd = readFileSync(new URL('../../process/templates/examples/epic.example.md', import.meta.url), 'utf8');
const changedPrd = prd.replace(/demo_line: (["']?)(.)/, 'demo_line: $1Changed so $2');
const team = [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }];
const rule = { roles: ['product_owner'] };
const productId = 'widget-shop';
const propose = (w: GroomingWorkspace, text: string) => w.propose({ productId, prd: text, team, approval_rule: rule });
const approve = (w: GroomingWorkspace) => w.approveEpic({ productId, epicNumber: 1, actor: 'pat.po' });
const refused = { code: 'epic_unapproved' };

test('the fingerprint ignores the version, signatures and key order, and nothing else', () => {
  const h = hashDocument(epicMd);
  assert.equal(hashDocument(epicMd.replace(/^version: \d+$/m, 'version: 9')), h);
  assert.equal(hashDocument(epicMd.replace(/\r?\n/g, '\r\n')), h);
  assert.notEqual(hashDocument(epicMd.replace(/^title: .*/m, 'title: Something else entirely')), h);
  assert.notEqual(hashDocument(epicMd + '\nOne more line of scope.\n'), h);
  assert.equal(hashEpicMap({ a: 1, b: { c: 2, d: 3 }, version: 1 }), hashEpicMap({ version: 4, b: { d: 3, c: 2 }, a: 1 }));
  assert.notEqual(hashEpicMap({ a: [1, 2] }), hashEpicMap({ a: [2, 1] }));
});

test('proposing changed content raises the version, and the earlier approval no longer moves the epic on', () => {
  assert.notEqual(changedPrd, prd);
  const w = new GroomingWorkspace();
  propose(w, prd);
  assert.equal(approve(w).move_on.approved, true);
  w.breakdown(productId, 1);

  // The same content again: same version, and the approval still covers it.
  const same = propose(w, prd);
  assert.match(same.proposal.epics[0]!.markdown, /^version: 1$/m);
  w.breakdown(productId, 1);

  const next = propose(w, changedPrd);
  assert.match(next.proposal.epics[0]!.markdown, /^version: 2$/m);
  assert.match(next.proposal.epics[0]!.markdown, /Signatures \(epic version 2\)/);
  assert.match(next.proposal.maps[0]!.yaml, /^version: 2$/m);
  assert.equal(w.approvals.getItem(productId, 'epic-1')?.version, 2);
  assert.throws(() => w.breakdown(productId, 1), refused);
  assert.equal(approve(w).move_on.approved, true);
  w.breakdown(productId, 1);

  // Going back to the first content is a change too: the team approves it again.
  const back = propose(w, prd);
  assert.match(back.proposal.epics[0]!.markdown, /^version: 3$/m);
  assert.throws(() => w.breakdown(productId, 1), refused);
});

test('a story from a changed epic gets a new version and needs its own approval', () => {
  const w = new GroomingWorkspace();
  propose(w, prd);
  approve(w);
  const first = w.breakdown(productId, 1);
  const id = first.stories[0]!.ref.replace('#', 'story-');
  assert.equal(w.approvals.getItem(productId, id)?.version, 1);
  assert.equal(w.approvals.record(productId, id, { memberId: 'pat.po', version: 1 }, team, rule.roles).decision.counts, true);
  assert.equal(w.breakdown(productId, 1).stories[0]!.markdown, first.stories[0]!.markdown);
  propose(w, changedPrd);
  approve(w);
  const second = w.breakdown(productId, 1);
  assert.match(second.stories[0]!.markdown, /^version: 2$/m);
  assert.deepEqual(w.approvals.list(productId, id, team, rule.roles).map((a) => a.decision.class), ['stale']);
});

test('a version never goes down, and changed content never keeps its version', () => {
  const s = new InMemoryApprovalStore();
  const a = { contentHash: 'a'.repeat(64) };
  const b = { contentHash: 'b'.repeat(64) };
  s.putItem(productId, 'epic-9', 3, a);
  assert.throws(() => s.putItem(productId, 'epic-9', 2), (e: unknown) => e instanceof ApprovalError && e.code === 'item_version_conflict');
  assert.throws(() => s.putItem(productId, 'epic-9', 2, b), { code: 'item_version_conflict' });
  assert.deepEqual(s.getItem(productId, 'epic-9'), { productId, id: 'epic-9', version: 3, ...a });
  assert.equal(s.putItem(productId, 'epic-9', 3, a).version, 3);
  assert.equal(s.putItem(productId, 'epic-9', 3, b).version, 4);
  assert.throws(() => s.putItem(productId, 'epic-9', 9_999_999_999), { code: 'item_invalid' });
});

// ---- Files written before content was recorded.

const withDir = async (run: (dir: string) => Promise<void> | void) => {
  const dir = await mkdtemp(join(tmpdir(), 'approval-content-'));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
};
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Record<string, never>;
/** Takes every fingerprint out of a kept file, as a portal from before they were recorded would have written it. */
const toEarlierFormat = (file: string) => {
  const strip = (v: unknown): unknown => Array.isArray(v) ? v.map(strip) : v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'contentHash' && k !== 'documentHash').map(([k, x]) => [k, strip(x)])) : v;
  writeFileSync(file, JSON.stringify(strip(readJson(file)), null, 2) + '\n');
};
const open = (dir: string) => new GroomingWorkspace({ approvals: new FileApprovalStore(dir), dataDir: dir });

test('an approval kept without its content does not count for a grooming record, and is kept in the file', () => withDir((dir) => {
  const before = open(dir);
  propose(before, prd);
  approve(before);
  toEarlierFormat(join(dir, 'approvals.json'));
  toEarlierFormat(join(dir, 'grooming', `${productId}.json`));

  const after = open(dir);
  assert.throws(() => after.breakdown(productId, 1), refused);
  const kept = after.approvals.list(productId, 'epic-1', team, rule.roles);
  assert.equal(kept.length, 1);
  assert.equal(kept[0]!.decision.class, 'stale');
  assert.match(kept[0]!.decision.reason, /without the content it covers/);
  // One new approval, at the same version, and the epic moves on.
  assert.equal(approve(after).move_on.approved, true);
  assert.equal(after.approvals.getItem(productId, 'epic-1')?.version, 1);
  after.breakdown(productId, 1);
  assert.equal(open(dir).approvals.list(productId, 'epic-1', team, rule.roles).length, 2);
}));

test('an approval kept without its content does not count after the content is proposed again changed', () => withDir((dir) => {
  const before = open(dir);
  propose(before, prd);
  approve(before);
  toEarlierFormat(join(dir, 'approvals.json'));
  toEarlierFormat(join(dir, 'grooming', `${productId}.json`));
  const after = open(dir);
  propose(after, changedPrd);
  assert.throws(() => after.breakdown(productId, 1), refused);
}));

test('an item that only ever had a version number keeps counting approvals by version', () => withDir((dir) => {
  writeFileSync(join(dir, 'approvals.json'), JSON.stringify({ products: { [productId]: {
    items: [{ productId, id: 'release-1', version: 2 }],
    approvals: { 'release-1': [{ memberId: 'pat.po', role: 'product_owner', version: 2, recordedAt: '2026-12-01T00:00:00.000Z', decision: { class: 'counts', counts: true, reason: 'x' } }] },
  } } }));
  const s = new FileApprovalStore(dir);
  assert.equal(s.list(productId, 'release-1', team, rule.roles)[0]!.decision.counts, true);
  // Once its content is recorded, that approval does not cover it.
  s.putItem(productId, 'release-1', 2, { contentHash: 'c'.repeat(64) });
  assert.equal(s.getItem(productId, 'release-1')?.version, 3);
  assert.equal(new FileApprovalStore(dir).list(productId, 'release-1', team, rule.roles)[0]!.decision.counts, false);
}));

test('content proposed with the command-line tool does not inherit an approval the portal kept', () => withDir((dir) => {
  const w = open(dir);
  propose(w, prd);
  approve(w);
  writeFileSync(join(dir, 'changed.md'), changedPrd);
  writeFileSync(join(dir, 'team.yaml'), '- { id: pat.po, role: product_owner }\n- { id: tl.lee, role: tech_lead }\n');
  execFileSync(process.execPath, [new URL('../src/grooming/cli.ts', import.meta.url).pathname, 'propose', join(dir, 'changed.md'),
    '--product', productId, '--team', join(dir, 'team.yaml'), '--data', dir], { stdio: 'pipe' });
  for (const portal of [w, open(dir)]) assert.throws(() => portal.breakdown(productId, 1), refused);
  assert.equal(w.approvals.getItem(productId, 'epic-1')?.version, 2);
}));

// ---- Over HTTP.

async function portal(locks?: MapLockStore) {
  const registry = new InMemoryProductRegistry();
  await registry.register({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl.lee', pm: 'pat.po' });
  const server = createPortal({ registry, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'tester', ...(locks ? { locks } : {}) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const as = signedInAs('pat.po');
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await as(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as Record<string, never> & { [k: string]: unknown } };
  };
  return { call, close: () => { server.closeAllConnections(); server.close(); } };
}

test('API: an item records its content, refuses a lower version, and an approval of what was shown', async () => {
  const p = await portal();
  const items = `/api/products/${productId}/items`;
  try {
    const made = await p.call('POST', items, { id: 'epic-40', content: epicMd });
    assert.equal(made.status, 201);
    assert.equal(made.body.version, 1);
    assert.equal(made.body.contentHash, hashDocument(epicMd));
    assert.equal((await p.call('POST', `${items}/epic-40/approvals`, { version: 1, contentHash: made.body.contentHash })).status, 201);
    assert.equal(((await p.call('GET', `${items}/epic-40/approvals`)).body.counting as unknown as unknown[]).length, 1);

    // Someone edits the epic and keeps the version number: the portal raises it, and the approval stops counting.
    const edited = await p.call('PUT', `${items}/epic-40`, { version: 1, content: epicMd.replace(/^title: .*/m, 'title: Something else entirely') });
    assert.equal(edited.body.version, 2);
    assert.deepEqual((await p.call('GET', `${items}/epic-40/approvals`)).body.counting, []);
    for (const [method, path, body] of [['PUT', `${items}/epic-40`, { version: 1 }], ['POST', items, { id: 'epic-40', version: 1 }], ['POST', `${items}/epic-40/approvals`, { version: 2, contentHash: made.body.contentHash }]] as const) {
      const r = await p.call(method, path, body);
      assert.deepEqual([r.status, r.body.error], [409, 'item_version_conflict'], `${method} ${path}`);
    }
    assert.equal((await p.call('GET', `${items}/epic-40`)).body.version, 2);
    assert.equal((await p.call('PUT', `${items}/epic-40`, {})).status, 400);
    assert.equal((await p.call('PUT', `${items}/epic-40`, { content: 'not a document' })).status, 400);
  } finally { p.close(); }
});

test('API: approving an epic at the versions that were shown is refused after it was proposed again', async () => {
  const p = await portal();
  const grooming = `/api/products/${productId}/grooming`;
  try {
    assert.equal((await p.call('POST', `${grooming}/propose`, { prd })).status, 201);
    const shown = ((await p.call('GET', grooming)).body.epics as unknown as Array<{ version: number; map_version: number }>)[0]!;
    assert.deepEqual([shown.version, shown.map_version], [1, 1]);
    assert.equal((await p.call('POST', `${grooming}/propose`, { prd: changedPrd })).status, 201);
    const late = await p.call('POST', `${grooming}/epics/1/approve`, { epic_version: shown.version, map_version: shown.map_version });
    assert.deepEqual([late.status, late.body.error], [409, 'item_version_conflict']);
    assert.equal((await p.call('POST', `${grooming}/epics/1/breakdown`)).status, 409);
    assert.equal((await p.call('POST', `${grooming}/epics/1/approve`, { epic_version: 2, map_version: 2 })).status, 201);
    assert.equal((await p.call('POST', `${grooming}/epics/1/breakdown`)).status, 200);
  } finally { p.close(); }
});

test('API: Flo is not started from a map that is not the one approved', async () => {
  const locks = new MapLockStore();
  const p = await portal(locks);
  try {
    assert.equal((await p.call('POST', `/portal-api/products/${productId}/prd`, { prd })).status, 201);
    const approved = await p.call('POST', `/api/products/${productId}/maps/epic-1/approve`, {});
    assert.equal(approved.status, 201);
    const kept = (locks as unknown as { locks: Map<string, { contentHash?: string }> }).locks.get(`${productId}::epic-1`)!;
    assert.match(kept.contentHash ?? '', /^[0-9a-f]{64}$/);
    const real = kept.contentHash;
    kept.contentHash = 'd'.repeat(64);
    const refusedGo = await p.call('POST', `/api/products/${productId}/maps/epic-1/go`);
    assert.deepEqual([refusedGo.status, refusedGo.body.error], [409, 'map_changed']);
    kept.contentHash = real;
    assert.equal((await p.call('POST', `/api/products/${productId}/maps/epic-1/go`)).status, 200);
  } finally { p.close(); }
});
