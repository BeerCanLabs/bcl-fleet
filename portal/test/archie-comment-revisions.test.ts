// "Send comments to Archie" starts Archie in the factory with the current epic map, the team's comments and the
// intent map skill; Archie's revised map becomes the next revision (docs/archie-intent-map.md, section 6, gap 11).
// The factory here is a local fake.
import { wokenWith } from './helpers/woken-with.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { ArchieIntakeStore } from '../src/intake/store.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { ArchieRunStore } from '../src/intake/archie-runs.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { MapCommentStore } from '../src/maps/comments.ts';
import { ArchieRevisionStore, revisedEpicFor } from '../src/intake/archie-revisions.ts';
import { archieAgentIdFromEnv } from '../src/intake/factory-archie.ts';
import { intentMapFromResult } from '../src/intake/archie-result.ts';
import { freePort } from './helpers/free-port.ts';
import '../../fleet/test/no-lookup.ts';

type Call = { method: string; path: string; auth: string; body: unknown };

interface FactoryOpts { wakeStatus?: number; wakeState?: string; noRunId?: boolean; who?: { actor: string }; read?: { mode: 'ok' | 'forbid' | 'down' } }

async function fakeFactory(opts: FactoryOpts = {}) {
  const codes = new Map<string, { challenge: string; redirect: string }>();
  const tokens = new Set<string>();
  const calls: Call[] = [];
  const runs = new Map<string, Record<string, unknown>>();
  let n = 0;
  const server = createServer(async (req, res) => {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const url = new URL(req.url ?? '/', base);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = '';
    for await (const c of req) raw += c;
    if (url.pathname === '/.well-known/oauth-protected-resource') return json(200, { resource: base + '/api', authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, { issuer: base, authorization_endpoint: base + '/authorize', token_endpoint: base + '/token', registration_endpoint: base + '/api/v1/auth/register' });
    }
    if (url.pathname === '/api/v1/auth/register' && req.method === 'POST') return json(201, { client_id: 'mcpc_portal' });
    if (url.pathname === '/authorize') {
      const back = new URL(url.searchParams.get('redirect_uri')!);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      const code = 'code-' + Math.random().toString(36).slice(2);
      codes.set(code, { challenge: url.searchParams.get('code_challenge')!, redirect: url.searchParams.get('redirect_uri')! });
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(raw);
      const code = form.get('code') ?? '';
      const entry = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || entry.challenge !== challenge) return json(400, { error: 'invalid_grant' });
      n += 1;
      const t = 'tok-' + n;
      tokens.add(t);
      return json(200, { access_token: t, refresh_token: 'rt-' + n, expires_in: 600 });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (url.pathname === '/api/v1/whoami') {
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      return json(200, { actor: opts.who?.actor ?? 'user:pat.po', roles: [] });
    }
    const wake = url.pathname.match(/^\/api\/v1\/agents\/([^/]+)\/wake$/);
    if (wake && req.method === 'POST') {
      calls.push({ method: 'POST', path: url.pathname, auth: bearer, body: raw ? JSON.parse(raw) : null });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      if (opts.wakeStatus && opts.wakeStatus !== 202) return json(opts.wakeStatus, { error: 'refused' });
      const runId = 'run-' + calls.filter((c) => c.method === 'POST').length;
      const run = { runId, agentId: wake[1], state: opts.wakeState ?? 'STARTING' };
      runs.set(runId, { ...run, state: 'WORKING' });
      return json(202, opts.noRunId ? { agentId: wake[1] } : run);
    }
    const get = url.pathname.match(/^\/api\/v1\/runs\/([^/]+)$/);
    if (get && req.method === 'GET') {
      calls.push({ method: 'GET', path: url.pathname, auth: bearer, body: null });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      if (opts.read?.mode === 'forbid') return json(403, { error: 'forbidden' });
      if (opts.read?.mode === 'down') { req.socket.destroy(); return; }
      const run = runs.get(get[1]!);
      return run ? json(200, run) : json(404, { error: 'not_found' });
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return { server, url, calls, runs };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

async function startPortal(factoryUrl: string | null, dataDir?: string) {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const registry = new InMemoryProductRegistry();
  const stores = {
    intake: new ArchieIntakeStore({ dataDir }),
    drafts: new DraftStore({ dataDir }),
    archieRuns: new ArchieRunStore({ dataDir }),
    revisions: new MapRevisionStore({ dataDir }),
    comments: new MapCommentStore({ dataDir }),
    archieRevisions: new ArchieRevisionStore({ dataDir }),
  };
  const app = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'unused',
    devTypedLogin: !factoryUrl,
    isAdmin: () => false,
    factorySignIn: factoryUrl ? new FactorySignIn({ factoryUrl, publicUrl: base }) : null,
    ...(factoryUrl ? { factoryUrl } : {}),
    ...stores,
  });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return { app, base, registry, ...stores };
}

async function factorySignIn(base: string): Promise<string> {
  const start = await fetch(base + '/auth/factory/start?returnTo=%2Fui%2Fproducts', { redirect: 'manual' });
  const login = cookieOf(start, 'portal_login');
  const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const cb = new URL(auth.headers.get('location')!);
  const back = await fetch(base + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: login } });
  const session = cookieOf(back, 'portal_session');
  assert.ok(session, 'factory sign-in creates a portal session');
  return session;
}

async function typedSignIn(base: string, principal: string): Promise<string> {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/products' }),
    redirect: 'manual',
  });
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

async function register(base: string, cookie: string) {
  const reg = await fetch(base + '/portal-api/products', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Pantry List', repos: ['example-org/pantry-list'], techLead: 'user:pat.po', pm: 'user:pat.po',
      team: [{ id: 'user:pat.po', role: 'product_owner' }],
    }),
  });
  assert.ok(reg.status < 300, 'product registered: ' + reg.status);
}

const PRD = readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8');
/** The sample names the fleet's own repo; here it is the product's map. */
const epicExample = () => {
  const map = JSON.parse(readFileSync(new URL('../../packages/map-design-system/examples/onboarding-maps/epic-18-grooming.json', import.meta.url), 'utf8'));
  return { ...map, epic: { ...map.epic, repo: 'example-org/pantry-list' } };
};
const epic = (n: number, title: string) => {
  const e = epicExample();
  e.epic.number = n;
  e.epic.title = title;
  return e;
};
const initiativeExample = () => JSON.parse(readFileSync(new URL('../../packages/map-design-system/examples/onboarding-maps/initiative-onboarding-planning.json', import.meta.url), 'utf8'));

function archieReply(block: unknown): { reply: string } {
  return { reply: 'Here is the intent map for Pantry List.\n\n```json\n' + JSON.stringify(block, null, 2) + '\n```\n' };
}

const submitForm = (base: string, cookie: string, prd: string) =>
  fetch(base + '/ui/products/pantry-list/prd', {
    method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ prd }), redirect: 'manual',
  });

async function closeAll(...servers: Server[]) {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
}


const MAP = '/api/products/pantry-list/maps/epic-18';
const PAGE = '/ui/products/pantry-list/maps/epic-18';

/** Submit the PRD, let the fake Archie finish with one epic map (epic 18), and return the run. */
async function archieDraftsEpic(base: string, cookie: string, ff: Awaited<ReturnType<typeof fakeFactory>>) {
  const res = await submitForm(base, cookie, PRD);
  assert.equal(res.status, 303);
  const runId = [...ff.runs.keys()].at(-1)!;
  ff.runs.set(runId, { runId, state: 'DONE', result: archieReply({ intentMap: { initiative: null, epics: [epic(18, 'Pantry list')] } }) });
  const page = await fetch(base + res.headers.get('location')!, { headers: { cookie } });
  assert.equal(page.status, 200);
}

const comment = (base: string, cookie: string, text: string, id = 'gr-propose') =>
  fetch(base + MAP + '/comments', {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ target: { kind: 'demo', id }, text }),
  });
const sendToArchie = (base: string, cookie: string) => fetch(base + MAP + '/send-to-archie', { method: 'POST', headers: { cookie } });
const wakes = (ff: Awaited<ReturnType<typeof fakeFactory>>) => ff.calls.filter((c) => c.method === 'POST');

function revisedEpic(observable: string) {
  const e = epic(18, 'Pantry list');
  e.version = (e.version ?? 1) + 1;
  e.demos[0].observable = observable;
  return e;
}

test('with a factory, sending comments starts Archie with the map, the comments and the skill; the portal does not revise the map', async () => {
  const ff = await fakeFactory();
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    await archieDraftsEpic(p.base, cookie, ff);
    assert.equal(p.revisions.stored('pantry-list', 'epic-18').length, 1);

    const empty = await sendToArchie(p.base, cookie);
    assert.equal(empty.status, 400);

    assert.equal((await comment(p.base, cookie, 'Show the pantry count on the demo.')).status, 201);
    const before = wakes(ff).length;
    const sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 202);
    const body = (await sent.json()) as { runner: string; revision: number; href: string; archieRevision: { state: string; runId: string; fromRevision: number } };
    assert.equal(body.runner, 'factory');
    assert.equal(body.revision, 1);
    assert.equal(body.href, PAGE);
    assert.equal(body.archieRevision.state, 'running');
    assert.equal(wakes(ff).length, before + 1);
    const call = wakes(ff).at(-1)!;
    assert.match(call.path, /\/api\/v1\/agents\/[^/]*-archie\/wake$/);
    assert.ok(call.auth.startsWith('tok-'), 'wake uses the signed-in person factory token');
    const input = wokenWith((call.body as { input: Record<string, any> }).input);
    assert.deepEqual(input.event, { type: 'map-comments-sent', product: 'pantry-list', map: 'epic-18', revision: 1 });
    assert.equal(input.map.id, 'epic-18');
    assert.equal(input.map.revision, 1);
    assert.equal(input.map.data.kind, 'epic-map');
    assert.equal(input.comments.length, 1);
    assert.equal(input.comments[0].text, 'Show the pantry count on the demo.');
    assert.deepEqual(input.comments[0].target, { kind: 'demo', id: 'gr-propose' });
    assert.equal(input.comments[0].author, 'user:pat.po');
    assert.equal(input.skill.id, 'intent-map');
    assert.deepEqual(input.skill, { id: 'intent-map', source: 'BeerCanLabs/intent-map', installed: true }, 'the skill is named; its text is not sent');
    assert.match(input.message, /revise the map with the intent-map skill/);
    assert.match(readFileSync(new URL('../../skills/rules/sheets/archie.md', import.meta.url), 'utf8'), /map-comments-sent[\s\S]*revision loop: patch only what the comments change/);

    // The portal did not revise the map, and the comment is not marked sent yet.
    assert.equal(p.revisions.stored('pantry-list', 'epic-18').length, 1);
    const page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /Revision 1 of 1/);
    assert.match(page, /id="archie-revision-panel"/);
    assert.match(page, /data-archie-revision-state="running"/);
    assert.match(page, /Archie is revising epic-18 in the factory/);
    assert.doesNotMatch(page, /Team asked:/);

    // A second send, and a new comment, are refused while Archie is revising.
    const again = await sendToArchie(p.base, cookie);
    assert.equal(again.status, 409);
    assert.equal(((await again.json()) as { error: string }).error, 'revision_in_progress');
    assert.equal((await comment(p.base, cookie, 'Another thought.', 'gr-approve')).status, 409);
    assert.equal(wakes(ff).length, before + 1);

    // Archie finishes with the revised map.
    const runId = body.archieRevision.runId;
    ff.runs.set(runId, { runId, state: 'DONE', result: archieReply({ intentMap: { initiative: null, epics: [revisedEpic('Archie revised: the pantry count is shown.')] } }) });
    const [a, b] = await Promise.all([
      fetch(p.base + PAGE, { headers: { cookie } }),
      fetch(p.base + PAGE, { headers: { cookie } }),
    ]);
    const done = await a.text();
    await b.text();
    assert.match(done, /Revision 2 of 2/);
    assert.match(done, /Archie revised this epic map from the team's comments in the factory \(run run-/);
    assert.match(done, /Archie revised: the pantry count is shown\./);
    assert.match(done, /data-archie-revision-state="succeeded"/);
    assert.match(done, /published revision 2 of epic-18/);
    const stored = p.revisions.stored('pantry-list', 'epic-18');
    assert.equal(stored.length, 2, 'simultaneous reads store the finished run once');
    assert.equal(stored[1]!.publishedBy, 'archie');
    assert.equal((stored[1]!.data as { demos: Array<{ observable: string }> }).demos[0]!.observable, 'Archie revised: the pantry count is shown.');
    const old = (await (await fetch(p.base + MAP + '/comments?revision=1', { headers: { cookie } })).json()) as { comments: Array<{ sentToArchie: boolean }> };
    assert.equal(old.comments.length, 1);
    assert.equal(old.comments[0]!.sentToArchie, true);

    // Nothing new to send.
    assert.equal((await sendToArchie(p.base, cookie)).status, 400);
  } finally { await closeAll(p.app, ff.server); }
});

test('a revision run that fails, or returns no map for this epic, publishes nothing and leaves the comments unsent', async () => {
  const ff = await fakeFactory();
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    await archieDraftsEpic(p.base, cookie, ff);
    assert.equal((await comment(p.base, cookie, 'Split the first slice.')).status, 201);

    let sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 202);
    let runId = ((await sent.json()) as { archieRevision: { runId: string } }).archieRevision.runId;
    ff.runs.set(runId, { runId, state: 'FAILED', error: 'The model call failed.' });
    let page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /data-archie-revision-state="failed"/);
    assert.match(page, /ended FAILED\. The model call failed\./);
    assert.match(page, /Revision 1 of 1/);

    sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 202, 'the comments are still unsent, so they can be sent again');
    runId = ((await sent.json()) as { archieRevision: { runId: string } }).archieRevision.runId;
    ff.runs.set(runId, { runId, state: 'DONE', result: { reply: 'I could not revise the map.' } });
    page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /finished without a valid intent map: the result holds no intent map JSON block\.<\/p><p [^>]*>A possible cause: the factory did not say which skill versions Archie has/);

    sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 202);
    runId = ((await sent.json()) as { archieRevision: { runId: string } }).archieRevision.runId;
    const other = epic(25, 'Other epic');
    ff.runs.set(runId, { runId, state: 'DONE', result: archieReply({ intentMap: { initiative: initiativeExample(), epics: [other, epic(42, 'Another')] } }) });
    page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /finished without a revised map for epic-18/);
    assert.equal(p.revisions.stored('pantry-list', 'epic-18').length, 1);
    const list = (await (await fetch(p.base + MAP + '/comments', { headers: { cookie } })).json()) as { comments: Array<{ sentToArchie: boolean }> };
    assert.equal(list.comments[0]!.sentToArchie, false);
  } finally { await closeAll(p.app, ff.server); }
});

test('a start the factory refuses is recorded as failed and answers 503', async () => {
  const ff = await fakeFactory();
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    await archieDraftsEpic(p.base, cookie, ff);
    assert.equal((await comment(p.base, cookie, 'Rename the demo.')).status, 201);
    // Point the runner at a factory that refuses: stop the fake.
    await new Promise<void>((r) => ff.server.close(() => r()));
    const sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 503);
    const body = (await sent.json()) as { error: string; errors: string[] };
    assert.equal(body.error, 'archie_not_started');
    assert.match(body.errors.join(' '), /could not be reached, so Archie was not started\. Send the comments again/);
    assert.equal(p.revisions.stored('pantry-list', 'epic-18').length, 1);
    const page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /data-archie-revision-state="failed"/);
  } finally { await closeAll(p.app, ff.server); }
});

test('a map locked by approval while Archie was revising keeps the approved revision', async () => {
  const ff = await fakeFactory();
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    await archieDraftsEpic(p.base, cookie, ff);
    assert.equal((await comment(p.base, cookie, 'Add a demo for exports.')).status, 201);
    const sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 202);
    const runId = ((await sent.json()) as { archieRevision: { runId: string } }).archieRevision.runId;
    const approve = await fetch(p.base + MAP + '/approve', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ revision: 1 }),
    });
    assert.equal(approve.status, 201);
    ff.runs.set(runId, { runId, state: 'DONE', result: archieReply({ intentMap: { initiative: null, epics: [revisedEpic('Archie revised after approval.')] } }) });
    const page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /the revised map was not stored: the map is locked by approval/);
    assert.equal(p.revisions.stored('pantry-list', 'epic-18').length, 1);
  } finally { await closeAll(p.app, ff.server); }
});

test('revision requests survive a portal restart when a data folder is set', async () => {
  const ff = await fakeFactory();
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-archie-revisions-'));
  let p = await startPortal(ff.url, dataDir);
  try {
    let cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    await archieDraftsEpic(p.base, cookie, ff);
    assert.equal((await comment(p.base, cookie, 'Show totals.')).status, 201);
    const sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 202);
    const runId = ((await sent.json()) as { archieRevision: { runId: string } }).archieRevision.runId;
    await new Promise<void>((r) => p.app.close(() => r()));
    p = await startPortal(ff.url, dataDir);
    cookie = await factorySignIn(p.base);
    // The test registry is in memory; the portal process keeps products on disk.
    await register(p.base, cookie);
    assert.equal(p.archieRevisions.latestForMap('pantry-list', 'epic-18')?.state, 'running', 'the request is kept across the restart');
    ff.runs.set(runId, { runId, state: 'DONE', result: archieReply({ intentMap: { initiative: null, epics: [revisedEpic('Archie revised: totals are shown.')] } }) });
    const page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /Revision 2 of 2/);
    assert.match(page, /Archie revised: totals are shown\./);
  } finally { await closeAll(p.app, ff.server); }
});

test('without a factory the local stand-in still revises the map and labels the revision a local stand-in', async () => {
  const p = await startPortal(null);
  try {
    const cookie = await typedSignIn(p.base, 'user:pat.po');
    await register(p.base, cookie);
    assert.equal((await submitForm(p.base, cookie, PRD)).status, 303);
    const draft = p.drafts.current('pantry-list')!;
    assert.equal(draft.runner, 'local-stand-in');
    const maps = await (await fetch(p.base + '/ui/products/pantry-list/maps', { headers: { cookie } })).text();
    const m = maps.match(/\/ui\/products\/pantry-list\/maps\/(epic-[a-z0-9-]+)/);
    assert.ok(m, 'the stand-in drafted an epic map');
    const api = '/api/products/pantry-list/maps/' + m![1];
    const page = await (await fetch(p.base + '/ui/products/pantry-list/maps/' + m![1], { headers: { cookie } })).text();
    const ids = [...page.matchAll(/data-demo-id="([^"]+)"/g)].map((x) => x[1]!);
    const src = JSON.parse(page.match(/<script type="application\/json" id="source-map">([\s\S]*?)<\/script>/)![1]!);
    const demoId = ids[0] ?? src.demos[0].id;
    const c = await fetch(p.base + api + '/comments', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ target: { kind: 'demo', id: demoId }, text: 'Show the count.' }),
    });
    assert.equal(c.status, 201, await c.clone().text());
    const sent = await fetch(p.base + api + '/send-to-archie', { method: 'POST', headers: { cookie } });
    assert.equal(sent.status, 201);
    const body = (await sent.json()) as { revision: number; runner: string; summary: string[] };
    assert.equal(body.revision, 2);
    assert.equal(body.runner, 'local-stand-in');
    assert.match(body.summary[0]!, /Local stand-in/);
    const after = await (await fetch(p.base + '/ui/products/pantry-list/maps/' + m![1], { headers: { cookie } })).text();
    assert.doesNotMatch(after, /id="archie-revision-panel"/);
  } finally { await closeAll(p.app); }
});


test('review #133: a reply whose only epic map names a different epic is not stored; the same epic renumbered is', async () => {
  const ff = await fakeFactory();
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    await archieDraftsEpic(p.base, cookie, ff);
    assert.equal((await comment(p.base, cookie, 'Show the pantry count.')).status, 201);
    let sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 202);
    let runId = ((await sent.json()) as { archieRevision: { runId: string } }).archieRevision.runId;
    const other = revisedEpic('Archie revised: other epic.');
    other.epic.number = 99;
    other.epic.id = 'other-99';
    ff.runs.set(runId, { runId, state: 'DONE', result: archieReply({ intentMap: { initiative: null, epics: [other] } }) });
    let page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /finished without a revised map for epic-18/);
    assert.match(page, /Revision 1 of 1/);
    assert.equal(p.revisions.stored('pantry-list', 'epic-18').length, 1);
    let list = (await (await fetch(p.base + MAP + '/comments?revision=1', { headers: { cookie } })).json()) as { comments: Array<{ sentToArchie: boolean }> };
    assert.equal(list.comments[0]!.sentToArchie, false);

    // The same epic, with its number changed but its epic id kept, is still this epic's revised map.
    sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 202);
    runId = ((await sent.json()) as { archieRevision: { runId: string } }).archieRevision.runId;
    const same = revisedEpic('Archie revised: same epic.');
    same.epic.number = 19;
    ff.runs.set(runId, { runId, state: 'DONE', result: archieReply({ intentMap: { initiative: null, epics: [same] } }) });
    page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /Revision 2 of 2/);
    list = (await (await fetch(p.base + MAP + '/comments?revision=1', { headers: { cookie } })).json()) as { comments: Array<{ sentToArchie: boolean }> };
    assert.equal(list.comments[0]!.sentToArchie, true);
  } finally { await closeAll(p.app, ff.server); }
});

test('review #133: a run the factory does not know (404) fails the request, and the comments can be sent again', async () => {
  const ff = await fakeFactory();
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    await archieDraftsEpic(p.base, cookie, ff);
    assert.equal((await comment(p.base, cookie, 'Show the pantry count.')).status, 201);
    const sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 202);
    const runId = ((await sent.json()) as { archieRevision: { runId: string } }).archieRevision.runId;
    ff.runs.delete(runId);
    const page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /data-archie-revision-state="failed"/);
    assert.match(page, /does not know Archie/);
    assert.equal((await comment(p.base, cookie, 'Another thought.', 'gr-approve')).status, 201);
    assert.equal((await sendToArchie(p.base, cookie)).status, 202);
  } finally { await closeAll(p.app, ff.server); }
});

test('review #133: while Archie is revising, someone not on the product team is refused a comment as before (404)', async () => {
  const who = { actor: 'user:pat.po' };
  const ff = await fakeFactory({ who });
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    await archieDraftsEpic(p.base, cookie, ff);
    assert.equal((await comment(p.base, cookie, 'Show the pantry count.')).status, 201);
    assert.equal((await sendToArchie(p.base, cookie)).status, 202);
    who.actor = 'user:kim.outsider';
    const outsider = await factorySignIn(p.base);
    ff.calls.length = 0;
    const refused = await comment(p.base, outsider, 'Outsider comment.', 'gr-approve');
    assert.equal(refused.status, 404);
    assert.equal(((await refused.json()) as { error: string }).error, 'comment_forbidden');
    assert.equal(ff.calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/v1/runs/')).length, 0, 'no run is read for someone not on the team');
    assert.equal((await sendToArchie(p.base, outsider)).status, 404);
  } finally { await closeAll(p.app, ff.server); }
});

test('review #133: the request panel shows a failure once', async () => {
  const ff = await fakeFactory();
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    await archieDraftsEpic(p.base, cookie, ff);
    assert.equal((await comment(p.base, cookie, 'Show the pantry count.')).status, 201);
    const sent = await sendToArchie(p.base, cookie);
    const runId = ((await sent.json()) as { archieRevision: { runId: string } }).archieRevision.runId;
    ff.runs.set(runId, { runId, state: 'DONE', result: { reply: 'No map.' } });
    const page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    const panel = page.match(/<section id="archie-revision-panel"[\s\S]*?<\/section>/)![0]!;
    assert.equal(panel.split('finished without a valid intent map').length - 1, 1);
    assert.match(panel, /send them again when the map is ready/);
  } finally { await closeAll(p.app, ff.server); }
});

test('review #133 follow-up: a reply whose only epic map has no epic number and a different epic id is not stored', async () => {
  const ff = await fakeFactory();
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    await archieDraftsEpic(p.base, cookie, ff);
    assert.equal((await comment(p.base, cookie, 'Show the pantry count.')).status, 201);
    let sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 202);
    let runId = ((await sent.json()) as { archieRevision: { runId: string } }).archieRevision.runId;
    const other = revisedEpic('Archie revised: another epic.');
    delete other.epic.number;
    other.epic.id = 'other-epic-without-number';
    ff.runs.set(runId, { runId, state: 'DONE', result: archieReply({ intentMap: { initiative: null, epics: [other] } }) });
    let page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /finished without a revised map for epic-18/);
    assert.equal(p.revisions.stored('pantry-list', 'epic-18').length, 1);
    let list = (await (await fetch(p.base + MAP + '/comments?revision=1', { headers: { cookie } })).json()) as { comments: Array<{ sentToArchie: boolean }> };
    assert.equal(list.comments[0]!.sentToArchie, false);

    // The same epic with no epic number but its own epic id is still this epic's revision.
    sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 202, 'the comments are still unsent, so they can be sent again');
    runId = ((await sent.json()) as { archieRevision: { runId: string } }).archieRevision.runId;
    const same = revisedEpic('Archie revised: same epic, no number.');
    delete same.epic.number;
    ff.runs.set(runId, { runId, state: 'DONE', result: archieReply({ intentMap: { initiative: null, epics: [same] } }) });
    page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /Revision 2 of 2/);
    list = (await (await fetch(p.base + MAP + '/comments?revision=1', { headers: { cookie } })).json()) as { comments: Array<{ sentToArchie: boolean }> };
    assert.equal(list.comments[0]!.sentToArchie, true);
  } finally { await closeAll(p.app, ff.server); }
});

test('review #133 follow-up: a run the factory refuses to show (403) fails the request; an unreachable factory leaves it pending', async () => {
  const read = { mode: 'ok' as 'ok' | 'forbid' | 'down' };
  const ff = await fakeFactory({ read });
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    await archieDraftsEpic(p.base, cookie, ff);
    assert.equal((await comment(p.base, cookie, 'Show the pantry count.')).status, 201);
    let sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 202);

    read.mode = 'down';
    let page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /data-archie-revision-state="running"/, 'an unreachable factory leaves the request pending');
    assert.equal((await sendToArchie(p.base, cookie)).status, 409);

    read.mode = 'forbid';
    page = await (await fetch(p.base + PAGE, { headers: { cookie } })).text();
    assert.match(page, /data-archie-revision-state="failed"/);
    assert.match(page, /refused to show Archie/);
    assert.equal(p.revisions.stored('pantry-list', 'epic-18').length, 1);
    const list = (await (await fetch(p.base + MAP + '/comments?revision=1', { headers: { cookie } })).json()) as { comments: Array<{ sentToArchie: boolean }> };
    assert.equal(list.comments[0]!.sentToArchie, false);

    read.mode = 'ok';
    assert.equal((await comment(p.base, cookie, 'Another thought.', 'gr-approve')).status, 201);
    sent = await sendToArchie(p.base, cookie);
    assert.equal(sent.status, 202, 'the comments can be sent again');
  } finally { await closeAll(p.app, ff.server); }
});

test('a revised map is found by its epic, not by a number only the portal gave it', () => {
  const map = (id: string, number?: number) => ({ epic: { id, title: id, ...(number ? { number } : {}) } });
  const answer = (...maps: Array<ReturnType<typeof map>>) => ({ initiative: null, epics: maps.map((json, i) => ({ mapId: `epic-${i + 1}`, epicNumber: i + 1, json })) });
  assert.equal((revisedEpicFor(answer(map('share'), map('print')), 'epic-7', map('print'))?.json.epic as { id: string }).id, 'print');
  assert.equal(revisedEpicFor(answer(map('other', 2), map('more', 3)), 'epic-2', map('print')), null, 'issue 2 is another epic');
  assert.equal((revisedEpicFor(answer(map('renamed', 2), map('more', 3)), 'epic-2', map('print', 2))?.json.epic as { id: string }).id, 'renamed');
});
