// Pages that stay quick at any size: a page view writes nothing, reading approvals does not read the whole file again,
// setup pages answer within one time limit, data is compressed, and a save that waits holds up nobody.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { FileAdminSettingsStore } from '../src/admin/store.ts';
import { FileApprovalStore } from '../src/approval/store.ts';
import { FileConfigStore } from '../src/config/store.ts';
import { GroomingWorkspace } from '../src/grooming/workspace.ts';
import { ArchieRevisionStore } from '../src/intake/archie-revisions.ts';
import { ArchieRunStore } from '../src/intake/archie-runs.ts';
import { ArchieIntakeStore } from '../src/intake/store.ts';
import { MapCommentStore } from '../src/maps/comments.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { ProductDraftStore } from '../src/product-drafts.ts';
import { FileProductRegistry, type FlowRunRecord } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector, type PortalDeps } from '../src/server.ts';
import { MemorySessionStore } from '../src/session.ts';
import { SharedReads } from '../src/setup/shared-reads.ts';

const FACTORY = 'http://factory.test';
const PAT = 'user:pat';
const PRD = readFileSync(new URL('../../process/templates/examples/prd.example.md', import.meta.url), 'utf8');
const prdFor = (id: string) => PRD.replace(/^product: .*/m, `product: ${id}`);
const sleep = (ms: number) => new Promise((r) => { setTimeout(r, ms); });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const inFolder = (run: (dir: string) => Promise<void>) => async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fast-pages-'));
  try { await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};

/** Every file under a folder with what would change if it were written, even with the same content. */
function files(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const path = join(e.parentPath, e.name);
    const s = statSync(path, { bigint: true });
    if (e.isFile()) out[path] = `${s.ino} ${s.size} ${s.mtimeNs} ${s.ctimeNs}`;
  }
  return out;
}

/** The portal on a data folder, as its entrypoint builds it, with a factory that answers as `answer` says. */
async function portalOn(dir: string, answer: (path: string, method: string) => Response | Promise<Response>, extra: Partial<PortalDeps> = {}) {
  const sessions = new MemorySessionStore();
  const approvals = new FileApprovalStore(dir, { lockWaitMs: 0 });
  const deps = {
    registry: new FileProductRegistry(dir), configs: new FileConfigStore(dir), approvals, grooming: new GroomingWorkspace({ approvals, dataDir: dir }),
    comments: new MapCommentStore({ dataDir: dir }), revisions: new MapRevisionStore({ dataDir: dir }), locks: new MapLockStore({ dataDir: dir }),
    intake: new ArchieIntakeStore({ dataDir: dir }), drafts: new ProductDraftStore(dir), archieRuns: new ArchieRunStore({ dataDir: dir }),
    archieRevisions: new ArchieRevisionStore({ dataDir: dir }), adminSettings: new FileAdminSettingsStore(dir),
  };
  const asked: string[] = [];
  const server = createPortal({
    ...deps, sessions, apps: [], inspector: unconfiguredInspector, actor: () => 'x', factoryUrl: FACTORY, fleetStateDir: join(dir, 'fleet-state'), isAdmin: () => true,
    fetch: (async (url: string | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === '/api/v1/whoami') return json(200, { actor: new Headers(init?.headers).get('authorization')!.replace('Bearer t-', '') });
      asked.push(`${init?.method ?? 'GET'} ${path}`);
      return answer(path, init?.method ?? 'GET');
    }) as typeof fetch,
    ...extra,
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const signIn = (who: string) => `portal_session=${sessions.create(who, { accessToken: `t-${who}`, clientId: 'c', tokenEndpoint: `${FACTORY}/token`, resource: `${FACTORY}/api` }).id}`;
  const cookie = signIn(PAT);
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const from = performance.now();
    const res = await fetch(base + path, { method, redirect: 'manual', headers: { cookie, 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, text, ms: performance.now() - from, json: () => JSON.parse(text) };
  };
  return { ...deps, base, asked, call, signIn, cookie, close: () => { server.closeAllConnections(); server.close(); } };
}

// ---- Viewing a page writes nothing.

/** A product with a run of each kind still going, a grooming record from before approvals.json, and a map never opened. */
async function inUse(dir: string) {
  const registry = new FileProductRegistry(dir);
  await registry.register({ name: 'Shop', repos: ['o/shop'], techLead: PAT, pm: PAT });
  const run = (runId: string, more: Partial<FlowRunRecord> = {}): FlowRunRecord => ({ runId, state: 'queued', progress: 'Queued.', startedBy: PAT, ...more });
  await registry.recordFlowRun('shop', run('flow-run'));
  const draft = new ProductDraftStore(dir).publish({ productId: 'shop', sessionId: 's', actor: PAT, prd: prdFor('shop') });
  const maps = draft.maps.map((m) => `epic-${m.epicNumber}`);
  new MapLockStore({ dataDir: dir }).lock({ productId: 'shop', mapId: maps[0]!, revision: 1, approvedBy: PAT, role: 'product_owner', lockedAt: '', flow: run('go-run') });
  const at = new Date().toISOString();
  new ArchieRunStore({ dataDir: dir }).put({ sessionId: 's', productId: 'shop', submittedBy: PAT, runner: 'factory', archieAgentId: 'a', runId: 'archie-run', state: 'queued', progress: 'x', submittedAt: at, updatedAt: at });
  const session = new ArchieIntakeStore({ dataDir: dir }).open({ productId: 'shop', productName: 'Shop', actor: PAT, prd: prdFor('shop'), runner: 'factory' });
  new ArchieRunStore({ dataDir: dir }).put({ sessionId: session.id, productId: 'shop', submittedBy: PAT, runner: 'factory', archieAgentId: 'a', runId: 'archie-run-2', state: 'queued', progress: 'x', submittedAt: at, updatedAt: at });
  new ArchieRevisionStore({ dataDir: dir }).put({ id: 'r', productId: 'shop', mapId: maps.at(-1)!, fromRevision: 1, sentBy: PAT, commentIds: [], archieAgentId: 'a', runId: 'revision-run', state: 'queued', progress: 'x', sentAt: at, updatedAt: at });
  const grooming = new GroomingWorkspace({ dataDir: dir });
  grooming.propose({ productId: 'shop', prd: prdFor('shop'), team: [{ id: PAT, role: 'product_owner' }], approval_rule: { roles: ['product_owner'] } });
  grooming.approveEpic({ productId: 'shop', epicNumber: 1, actor: PAT });
  return { session: session.id, maps };
}
const pagesOf = (w: { session: string; maps: string[] }) => [
  '/ui/products', '/ui/products/shop', '/ui/products/shop/drafts', `/ui/products/shop/drafts/maps/${w.maps[0]}`, `/ui/products/shop/archie/${w.session}`, '/ui/products/shop/maps',
  ...w.maps.map((m) => `/ui/products/shop/maps/${m}`), ...w.maps.map((m) => `/api/products/shop/maps/${m}/comments`), ...w.maps.map((m) => `/api/products/shop/maps/${m}/revisions`),
  '/ui/setup', '/ui/setup/product', '/portal-api/guided-setup', '/portal-api/fleet-settings', '/portal-api/products', '/portal-api/products/shop', '/portal-api/products/shop/drafts',
  '/portal-api/products/shop/drafts/1', `/portal-api/products/shop/archie/${w.session}`, '/portal-api/thanos-environments/shop',
  '/api/fleet', '/api/products', '/api/products/shop', '/api/products/shop/team', '/api/products/shop/config', '/api/products/shop/grooming', '/api/products/shop/review-rounds',
  '/api/products/shop/items/epic-1', '/api/products/shop/items/epic-1/approvals', '/api/repos/o/shop', '/api/small-work', '/api/start-state/shop', '/api/admin/settings',
];

test('looking at every page writes no file while runs go on, move on, or are not known to the factory', inFolder(async (dir) => {
  const w = await inUse(dir);
  let factory = (_path: string): Response => json(404, {});
  const p = await portalOn(dir, (path) => (path.startsWith('/api/v1/runs/') ? factory(path) : json(404, {})));
  try {
    await sleep(50); // the portal writes Thanos's setting when it starts
    const before = files(dir);
    const look = async (what: string) => {
      for (const page of pagesOf(w)) {
        const r = await p.call('GET', page);
        assert.equal(r.status, 200, `${page} (${what}): ${r.text.slice(0, 200)}`);
        assert.deepEqual(files(dir), before, `${page} (${what}) wrote a file`);
      }
    };
    // A request to revise a map ends when the factory does not know its run; every other run is looked for again.
    factory = (path) => (path.endsWith('/revision-run') ? json(200, { state: 'QUEUED' }) : json(404, {}));
    await look('no such run');
    await look('no such run, again');
    for (const state of ['QUEUED', 'WORKING', 'BLOCKED_FOR_HUMAN']) { factory = () => json(200, { state }); await look(state); }
    factory = () => { throw new TypeError('fetch failed'); };
    await look('factory gone');
    // What was learnt is shown all the same.
    assert.match((await p.call('GET', '/portal-api/products/shop')).json().flowRun.progress, /BLOCKED_FOR_HUMAN/);
    assert.match((await p.call('GET', `/ui/products/shop/maps/${w.maps[0]}`)).text, /BLOCKED_FOR_HUMAN/);
    assert.deepEqual([p.archieRuns.get(w.session)!.state, p.archieRevisions.get('r')!.watch?.factoryState], ['running', 'BLOCKED_FOR_HUMAN']);
    // And stored with the next change, or by the run checks.
    assert.equal((await new FileProductRegistry(dir).get('shop'))!.flowRun!.state, 'queued');
    await p.registry.saveNoted();
    for (const s of [p.locks, p.archieRuns, p.archieRevisions, p.intake]) s.saveNoted();
    assert.equal((await new FileProductRegistry(dir).get('shop'))!.flowRun!.watch!.factoryState, 'BLOCKED_FOR_HUMAN');
    assert.equal(new MapLockStore({ dataDir: dir }).get('shop', w.maps[0]!)!.flow.watch!.factoryState, 'BLOCKED_FOR_HUMAN');
    assert.equal(new ArchieRunStore({ dataDir: dir }).get(w.session)!.watch!.factoryState, 'BLOCKED_FOR_HUMAN');
    assert.equal(new ArchieRevisionStore({ dataDir: dir }).get('r')!.watch!.factoryState, 'BLOCKED_FOR_HUMAN');
    const saved = files(dir);
    await p.registry.saveNoted();
    for (const s of [p.locks, p.archieRuns, p.archieRevisions, p.intake]) s.saveNoted();
    assert.deepEqual(files(dir), saved, 'nothing new, nothing stored');
  } finally { p.close(); }
}));

test('a run that ended is stored by the first view that sees it, and later views write nothing', inFolder(async (dir) => {
  const w = await inUse(dir);
  const p = await portalOn(dir, (path) => (path.startsWith('/api/v1/runs/') ? json(200, { state: 'FAILED', error: 'It broke.' }) : json(404, {})));
  try {
    for (const page of pagesOf(w)) await p.call('GET', page);
    assert.equal((await new FileProductRegistry(dir).get('shop'))!.flowRun!.state, 'failed');
    assert.equal(new MapLockStore({ dataDir: dir }).get('shop', w.maps[0]!)!.flow.state, 'failed');
    assert.equal(new ArchieRunStore({ dataDir: dir }).get(w.session)!.state, 'failed');
    const before = files(dir);
    for (const page of pagesOf(w)) await p.call('GET', page);
    assert.deepEqual(files(dir), before);
  } finally { p.close(); }
}));

test('a change after a view stores what the view only showed: the first map revision, and approvals from an older record', inFolder(async (dir) => {
  const w = await inUse(dir);
  const p = await portalOn(dir, () => json(404, {}));
  const map = w.maps.at(-1)!;
  try {
    assert.equal((await p.call('GET', `/ui/products/shop/maps/${map}`)).status, 200);
    const shown = (await p.call('GET', '/api/products/shop/items/epic-1/approvals')).json();
    assert.equal(shown.counting.length, 1);
    assert.deepEqual(new MapRevisionStore({ dataDir: dir }).stored('shop', map), []);
    p.archieRevisions.put({ ...p.archieRevisions.get('r')!, state: 'failed' }); // so that the map can be approved
    if (map !== w.maps[0]) {
      assert.equal((await p.call('POST', `/api/products/shop/maps/${map}/approve`, {})).status, 201);
      assert.equal(new MapRevisionStore({ dataDir: dir }).stored('shop', map).length, 1);
    }
    assert.equal((await p.call('POST', '/api/products/shop/items', { id: 'note-1', version: 1 })).status, 201);
    const kept = new FileApprovalStore(dir);
    assert.equal(kept.list('shop', 'epic-1', [{ id: PAT, role: 'product_owner' }], ['product_owner']).filter((a) => a.decision.counts).length, 1);
    assert.ok(kept.getItem('shop', 'note-1'));
  } finally { p.close(); }
}));

test('telling Flo to go works from what a view learnt: a run the factory lost is started again', inFolder(async (dir) => {
  const locks = new MapLockStore({ dataDir: dir });
  const flow: FlowRunRecord = { runId: 'r', state: 'running', progress: 'x', startedBy: PAT };
  locks.lock({ productId: 'shop', mapId: 'm', revision: 1, approvedBy: PAT, role: 'r', lockedAt: '', flow });
  locks.noteFlow('shop', 'm', { ...flow, state: 'lost' });
  assert.equal(locks.get('shop', 'm')!.flow.state, 'lost');
  // Something newer in the file, from another process, comes first.
  new MapLockStore({ dataDir: dir }).setFlow('shop', 'm', { ...flow, runId: 'r2' });
  assert.deepEqual([locks.get('shop', 'm')!.flow.runId, locks.get('shop', 'm')!.flow.state], ['r2', 'running']);
  // Storing exactly what was noted is a change.
  locks.noteFlow('shop', 'm', { ...flow, runId: 'r2', state: 'stuck' });
  locks.setFlow('shop', 'm', { ...flow, runId: 'r2', state: 'stuck' });
  assert.equal(new MapLockStore({ dataDir: dir }).get('shop', 'm')!.flow.state, 'stuck');
}));

// ---- Reading approvals.

test('reading a product\'s approvals does not read the file of every product\'s approvals again', inFolder(async (dir) => {
  const team = [{ id: PAT, role: 'product_owner' }];
  const seeded = new FileApprovalStore(dir);
  for (let i = 0; i < 20; i++) seeded.putItem(`product-${i}`, 'epic-1', 1);
  await sleep(80);
  const store = new FileApprovalStore(dir);
  const real = fs.readFileSync;
  let reads = 0;
  // A descriptor is how the store reads the file; nothing else in this test reads by one.
  fs.readFileSync = ((file: number | string, ...rest: unknown[]) => { if (typeof file === 'number' || String(file).endsWith('approvals.json')) reads += 1; return (real as (...a: unknown[]) => unknown)(file, ...rest); }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    const readAll = () => { for (let i = 0; i < 20; i++) { store.getItem(`product-${i}`, 'epic-1'); store.list(`product-${i}`, 'epic-1', team, ['product_owner']); store.exportProduct(`product-${i}`); } };
    readAll();
    assert.equal(reads, 0, 'reads with nothing changed');
    store.record('product-3', 'epic-1', { memberId: PAT, version: 1 }, team, ['product_owner']);
    reads = 0;
    readAll();
    assert.equal(reads, 0, 'reads after the portal\'s own change');
    // Another process, such as the command-line tool, changes the file: the very next read sees it.
    seeded.putItem('product-4', 'epic-1', 2);
    assert.equal(store.getItem('product-4', 'epic-1')!.version, 2);
    // A change of the same length right after another one is seen too.
    seeded.putItem('product-4', 'epic-1', 3);
    assert.equal(store.getItem('product-4', 'epic-1')!.version, 3);
    await sleep(80);
    readAll();
    reads = 0;
    readAll();
    assert.equal(reads, 0, 'reads once the other process is done');
  } finally {
    fs.readFileSync = real;
    syncBuiltinESMExports();
  }
}));

// ---- Setup pages.

const AGENTS = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];
const working = (path: string): Response =>
  path === '/api/v1/registry/agents' ? json(200, { agents: [...AGENTS.map((r) => ({ id: `factory-${r}`, name: r, state: 'SLEEPING' })), { id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'SLEEPING' }] })
  : path === '/api/v1/models' ? json(200, { models: [{ name: 'm1' }] })
  : path.endsWith('/models') ? json(200, { currentModel: 'm1' })
  : path.endsWith('/installations') ? json(200, { configured: true, owners: [{ org: 'acme', installed: true, repositories: [], permissions: {} }] })
  : path.endsWith('/policy') ? json(200, { budgetUsd: { perMonth: 10 } })
  : path === '/api/v1/spend/budgets' ? json(200, { current: { budgets: { totalMonthUsd: 100 } } })
  : json(404, {});
const FLEET = { company_name: 'Acme', cloud: { target: 'aws', region: 'us-east-1', environment: 'prod' }, new_product: { github_org: 'acme', backlog_tool: 'github' } };
const SETUP: Array<[string, string, unknown?]> = [
  ['GET', '/portal-api/guided-setup'], ['GET', '/portal-api/fleet-settings'], ['GET', '/portal-api/github-org-access?org=acme'], ['GET', '/portal-api/github-apps'],
  ['GET', '/portal-api/fleet-budget'], ['GET', '/portal-api/fleet-test-product'], ['POST', '/portal-api/repo-check', { repo: 'o/shop' }],
];

test('a setup page answers within its one time limit, whatever the factory and the cloud do', inFolder(async (dir) => {
  await new FileAdminSettingsStore(dir).put(FLEET, PAT);
  const registry = new FileProductRegistry(dir);
  await registry.register({ name: 'Fleet test product', productId: 'fleet-test-product', kind: 'new', repos: [], techLead: PAT, pm: PAT, fleetTest: true });
  await registry.recordFlowRun('fleet-test-product', { runId: 'r', state: 'running', progress: 'Working.', startedBy: PAT });
  // Each answer alone is inside the limit; a few one after another are not. The third kind never answers.
  for (const [name, answer] of [
    ['slow', async (path: string) => { await sleep(250); return working(path); }],
    ['silent', () => new Promise<Response>(() => {})],
  ] as const) {
    const p = await portalOn(dir, answer, { setupLimitMs: 400, pageWaitMs: 400 });
    try {
      for (const [method, path, body] of SETUP) {
        const r = await p.call(method, path, body);
        assert.equal(r.status, 200, `${name} ${path}: ${r.text}`);
        assert.ok(r.ms < 900, `${name} ${path} took ${Math.round(r.ms)} ms`);
      }
      const items = (await p.call('GET', '/portal-api/guided-setup')).json().readiness as Array<{ id: string; state: string; detail: string }>;
      if (name === 'silent') assert.match(items.find((i) => i.id === 'agents')!.detail, /the factory did not answer/);
      // Answers that came after the page had given up are there for the next try, so checking again gets on.
      if (name === 'slow') {
        for (let i = 0; i < 4; i++) { await sleep(300); await p.call('GET', '/portal-api/guided-setup', undefined, { 'cache-control': 'no-cache' }); }
        await sleep(300);
        const then = (await p.call('GET', '/portal-api/guided-setup')).json().readiness as typeof items;
        assert.equal(then.find((i) => i.id === 'agents')!.state, 'ready', JSON.stringify(then.find((i) => i.id === 'agents')));
      }
    } finally { p.close(); }
  }
}));

test('a cloud check that takes long does not hold the page; its answer is there the next time', inFolder(async (dir) => {
  await new FileAdminSettingsStore(dir).put(FLEET, PAT);
  await new FileProductRegistry(dir).register({ name: 'Fleet test product', productId: 'fleet-test-product', kind: 'new', repos: [], techLead: PAT, pm: PAT, fleetTest: true });
  let checks = 0;
  const p = await portalOn(dir, working, { setupLimitMs: 200, thanosCredentialCheck: async () => { checks += 1; await sleep(400); return { ok: true, detail: 'it works' } as never; } });
  try {
    const saved = await p.call('PUT', '/portal-api/thanos-environments/fleet-test-product', { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'prod', credentialRef: 'keymaster:thanos/prod' });
    assert.equal(saved.status, 200, saved.text);
    const thanos = async () => { const r = await p.call('GET', '/portal-api/guided-setup'); return { ms: r.ms, item: (r.json().readiness as Array<{ id: string; detail: string }>).find((i) => i.id === 'thanos')! }; };
    const first = await thanos();
    assert.ok(first.ms < 380, `${Math.round(first.ms)} ms`);
    assert.match(first.item.detail, /taking longer than this page waits/);
    await sleep(350);
    const second = await thanos();
    assert.doesNotMatch(second.item.detail, /taking longer/);
    assert.equal(checks, 1);
  } finally { p.close(); }
}));

test('setup pages share what they read for a few seconds, never between people, never past a change or a check again', inFolder(async (dir) => {
  await new FileAdminSettingsStore(dir).put(FLEET, PAT);
  const p = await portalOn(dir, (path, method) => (method === 'GET' ? working(path) : json(200, {})));
  const LIST = 'GET /api/v1/registry/agents';
  const lists = () => p.asked.filter((a) => a === LIST).length;
  try {
    await p.call('GET', '/portal-api/guided-setup');
    const once = p.asked.length;
    await p.call('GET', '/portal-api/guided-setup');
    await p.call('GET', '/portal-api/github-org-access?org=acme');
    assert.equal(p.asked.length, once, 'nothing is asked twice');
    await p.call('GET', '/portal-api/guided-setup', undefined, { 'cache-control': 'no-cache' });
    assert.equal(lists(), 2, 'check again asks again');
    await p.call('GET', '/portal-api/guided-setup', undefined, { cookie: p.signIn('user:lee') });
    assert.equal(lists(), 3, 'another person\'s sign-in asks for itself');
    const set = await p.call('POST', '/portal-api/fleet-budget', { monthlyUsd: 50 });
    assert.equal(set.status, 200, set.text);
    const after = lists();
    await p.call('GET', '/portal-api/guided-setup');
    assert.ok(after > 3 && lists() >= after, 'a change is made on fresh answers');
    p.asked.length = 0;
    await p.call('POST', '/portal-api/fleet-budget', { monthlyUsd: 50 });
    const lastWrite = p.asked.findLastIndex((a) => a.startsWith('PUT '));
    assert.ok(p.asked.slice(lastWrite).includes(LIST), 'and what is read after it is read again');
  } finally { p.close(); }
}));

test('a refusal is not kept, and an answer is kept for ten seconds', async () => {
  let now = 0;
  const reads = new SharedReads(() => now);
  let n = 0;
  const get = (ok: boolean) => reads.get('s /a', async () => { n += 1; return ok; }, (v) => v);
  await get(false); await get(false);
  assert.equal(n, 2);
  await get(true); now = 9_999; await get(true);
  assert.equal(n, 3);
  now = 10_000; await get(true);
  assert.equal(n, 4);
  await assert.rejects(reads.get('s /b', async () => { throw new Error('no'); }, () => true), /no/);
  assert.equal(await reads.get('s /b', async () => 1, () => true), 1);
});

test('a page does not wait long for the factory to say how a run is going', inFolder(async (dir) => {
  await inUse(dir);
  const p = await portalOn(dir, () => new Promise<Response>(() => {}));
  try {
    const r = await p.call('GET', '/portal-api/products/shop');
    assert.deepEqual([r.status, r.json().flowRun.state], [200, 'queued']);
    assert.ok(r.ms < 4_000, `${Math.round(r.ms)} ms`);
  } finally { p.close(); }
}));

// ---- Compressed data.

test('data answers are sent compressed, with the base path in their links, and small ones as they are', inFolder(async (dir) => {
  const registry = new FileProductRegistry(dir);
  for (let i = 0; i < 12; i++) await registry.register({ name: `Product ${i}`, repos: [`o/p${i}`], techLead: PAT, pm: PAT, purpose: 'See "url":"/ui/x" for it.' });
  const raw = (url: string, headers: Record<string, string>) => new Promise<{ headers: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
    httpGet(url, { headers }, (res) => { const c: Buffer[] = []; res.on('data', (x: Buffer) => c.push(x)); res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(c) })); }).on('error', reject);
  });
  for (const basePath of ['', '/fleet']) {
    const p = await portalOn(dir, () => json(404, {}), { basePath });
    try {
      for (const path of ['/api/products', '/portal-api/products', '/portal-api/guided-setup']) {
        const url = p.base + basePath + path;
        const plain = await raw(url, { cookie: p.cookie });
        const small = await raw(url, { cookie: p.cookie, 'accept-encoding': 'gzip, deflate, br' });
        assert.deepEqual([plain.headers['content-encoding'], small.headers['content-encoding']], [undefined, 'gzip'], path);
        assert.deepEqual([plain.headers.vary, small.headers.vary], ['accept-encoding', 'accept-encoding']);
        assert.match(String(small.headers['content-type']), /application\/json/);
        assert.ok(small.body.length < plain.body.length / 2, path);
        assert.equal(gunzipSync(small.body).toString(), plain.body.toString(), path);
        assert.equal((await raw(url, { cookie: p.cookie, 'accept-encoding': 'gzip;q=0' })).headers['content-encoding'], undefined);
      }
      assert.equal((await raw(`${p.base}${basePath}/healthz`, { 'accept-encoding': 'gzip' })).headers['content-encoding'], undefined);
    } finally { p.close(); }
  }
}));

// ---- A save that waits.

test('while another process holds the approvals lock, the health check and product pages answer, and the save goes through after it', inFolder(async (dir) => {
  const w = await inUse(dir);
  const p = await portalOn(dir, () => json(404, {}));
  const lock = join(dir, 'approvals.json.lock');
  const holder = spawn(process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(lock)}, process.pid + ' ' + require('os').hostname() + ' its-mark\\n'); console.log('held'); setInterval(() => {}, 1000)`], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((r) => { holder.stdout.once('data', r); });
    let done = 0;
    const saves = [
      p.call('POST', '/api/products/shop/items', { id: 'one', version: 1 }),
      p.call('POST', '/api/products/shop/items/epic-1/approvals', { version: 1 }),
      p.call('POST', '/api/products/shop/grooming/epics/1/approve', {}),
    ].map((s) => s.then((r) => { done += 1; return r; }));
    await sleep(50);
    const slowest: Record<string, number> = {};
    for (let i = 0; i < 15; i++) {
      for (const path of ['/healthz', '/ui/products/shop', '/api/products/shop', '/api/products/shop/items/epic-1/approvals', `/ui/products/shop/maps/${w.maps[0]}`]) {
        const r = await p.call('GET', path);
        assert.equal(r.status, 200, path);
        if (i > 0) slowest[path] = Math.max(slowest[path] ?? 0, r.ms); // the first round loads what is read once
      }
    }
    assert.ok(slowest['/healthz']! < 100, `the health check took ${Math.round(slowest['/healthz']!)} ms`);
    for (const [path, ms] of Object.entries(slowest)) assert.ok(ms < 250, `${path} took ${Math.round(ms)} ms`);
    assert.equal(done, 0, 'the saves are still waiting');
    rmSync(lock);
    assert.deepEqual((await Promise.all(saves)).map((r) => r.status), [201, 201, 201]);
    assert.ok(new FileApprovalStore(dir).getItem('shop', 'one'));
  } finally { holder.kill('SIGKILL'); p.close(); }
}));

test('a change that fails is not tried again, and one that never gets the lock has done nothing', inFolder(async (dir) => {
  const store = new FileApprovalStore(dir, { lockWaitMs: 0 });
  let runs = 0;
  await assert.rejects(store.whenFree(() => { runs += 1; throw new Error('no good'); }, 1_000), /no good/);
  assert.equal(runs, 1);
  writeFileSync(join(dir, 'approvals.json.lock'), `${process.ppid} ${execFileSync('hostname').toString().trim()} m\n`);
  await assert.rejects(store.whenFree(() => { runs += 1; }, 60), /approvals_lock_timeout/);
  assert.equal(runs, 1);
}));

// ---- The container's health check.

test('the container\'s health check starts no node process and asks the portal where it is served', inFolder(async (dir) => {
  const text = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8').replaceAll('\\\n', ' ');
  const command = /^HEALTHCHECK .*? CMD (.*)$/m.exec(text)![1]!;
  assert.doesNotMatch(command, /\bnode\b|\bnpm\b|\bnpx\b/);
  assert.doesNotMatch(command, /^\s*\[/, 'the shell form, which reads the settings');
  // A stand-in for the image's wget that says how it was called. Nothing else is on the path, so nothing else can start.
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'wget'), '#!/bin/sh\necho "$@"\nexit ${WGET_EXIT:-0}\n');
  chmodSync(join(bin, 'wget'), 0o755);
  const run = (env: Record<string, string>) => execFileSync('/bin/sh', ['-c', command], { env: { PATH: bin, ...env }, encoding: 'utf8' }).trim().split(' ').at(-1);
  assert.equal(run({}), 'http://127.0.0.1:8080/healthz');
  assert.equal(run({ PORTAL_PORT: '9000', ADDON_BASE_PATH: '/fleet' }), 'http://127.0.0.1:9000/fleet/healthz');
  assert.equal(run({ ADDON_BASE_PATH: '/fleet/' }), 'http://127.0.0.1:8080/fleet/healthz');
  assert.equal(run({ PORTAL_BASE_PATH: '/portal', ADDON_BASE_PATH: '/fleet' }), 'http://127.0.0.1:8080/portal/healthz');
  assert.throws(() => run({ WGET_EXIT: '1' }));
}));
