// Someone not on a product's team gets 404 on its map addresses before any lock or other map-specific check
// (docs/guided-setup.md, "Check that a signed-in person is on the product team before any other answer on a
// product's map addresses").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { MapCommentStore } from '../src/maps/comments.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { publishOwnMaps } from './fixtures/own-maps.ts';

async function fakeFactory(who: { actor: string }) {
  const codes = new Map<string, { challenge: string }>();
  // Each token belongs to the person who was signed in when it was made, as on the real factory.
  const tokens = new Map<string, string>();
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
      codes.set(code, { challenge: url.searchParams.get('code_challenge')! });
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(raw);
      const entry = codes.get(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || entry.challenge !== challenge) return json(400, { error: 'invalid_grant' });
      const tk = 'tok-' + Math.random().toString(36).slice(2);
      tokens.set(tk, who.actor);
      return json(200, { access_token: tk, token_type: 'Bearer' });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (url.pathname === '/api/v1/whoami') return tokens.has(bearer) ? json(200, { actor: tokens.get(bearer), roles: [] }) : json(401, { error: 'unauthorized' });
    if (/\/wake$/.test(url.pathname) && req.method === 'POST') return json(202, { runId: 'run-1', agentId: 'archie', state: 'STARTING' });
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port };
}

async function startPortal(factoryUrl: string | null) {
  const drafts = new DraftStore();
  publishOwnMaps(drafts, 'pantry-list');
  publishOwnMaps(drafts, 'recipe-box');
  const comments = new MapCommentStore();
  const revisions = new MapRevisionStore();
  const locks = new MapLockStore();
  const app = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'unused',
    devTypedLogin: !factoryUrl,
    isAdmin: () => false,
    factorySignIn: factoryUrl ? new FactorySignIn({ factoryUrl, publicUrl: 'http://127.0.0.1' }) : null,
    ...(factoryUrl ? { factoryUrl } : {}),
    drafts,
    comments,
    revisions,
    locks,
  } as Parameters<typeof createPortal>[0]);
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + (app.address() as AddressInfo).port;
  return { app, base, comments, revisions, locks };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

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

async function register(base: string, cookie: string, id: string, who: string) {
  const reg = await fetch(base + '/api/products', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: id, repos: ['example-org/' + id], techLead: who, pm: who, team: [{ id: who, role: 'product_owner' }] }),
  });
  assert.equal(reg.status, 201, 'product registered: ' + (await reg.text()));
}

type Answer = { status: number; error?: string; text: string };
async function call(base: string, cookie: string | null, method: string, path: string, body?: unknown): Promise<Answer> {
  const res = await fetch(base + path, {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    redirect: 'manual',
  });
  const text = await res.text();
  let error: string | undefined;
  try { error = (JSON.parse(text) as { error?: string }).error; } catch { /* an HTML page */ }
  return { status: res.status, error, text };
}

const COMMENT = { target: { kind: 'demo', id: 'el-review' }, text: 'A comment from outside the team.' };

/** Every address of a product's map, with every method, including requests that are malformed or name a missing revision. */
function everyMapRequest(product: string, map: string): [string, string, unknown?][] {
  const ui = '/ui/products/' + product + '/maps/' + map;
  const api = '/api/products/' + product + '/maps/' + map;
  const out: [string, string, unknown?][] = [];
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    out.push([method, ui], [method, ui + '/revisions/1'], [method, ui + '/revisions/5']);
    out.push([method, '/ui/products/' + product + '/drafts/maps/' + map]);
    for (const tail of ['', '/comments', '/revisions', '/approve', '/go', '/send-to-archie']) {
      out.push([method, api + tail, method === 'GET' ? undefined : { revision: 1, ...COMMENT }]);
    }
    out.push([method, api + '/comments?revision=0', method === 'GET' ? undefined : COMMENT]);
    out.push([method, api + '/comments?revision=5', method === 'GET' ? undefined : COMMENT]);
    out.push([method, api + '/comments?revision=abc', method === 'GET' ? undefined : COMMENT]);
    if (method !== 'GET') out.push([method, api + '/comments', 'not json']);
  }
  return out;
}

function snapshot(p: Awaited<ReturnType<typeof startPortal>>, product: string) {
  return JSON.stringify({
    comments: ['epic-40', 'initiative'].map((m) => p.comments.list(product, m, [{ id: 'pat.po', role: 'product_owner' }] as never, 'pat.po')),
    lock: p.locks.get(product, 'epic-40') ?? null,
  });
}

async function runCase(factory: boolean) {
  const who = { actor: 'user:pat.po' };
  const ff = factory ? await fakeFactory(who) : null;
  const p = await startPortal(ff ? ff.url : null);
  try {
    const signIn = async (principal: string) => {
      if (!ff) return typedSignIn(p.base, principal);
      who.actor = 'user:' + principal;
      return factorySignIn(p.base);
    };
    const id = (x: string) => (ff ? 'user:' + x : x);
    const pat = await signIn('pat.po');
    await register(p.base, pat, 'pantry-list', id('pat.po'));
    const rita = await signIn('rita.po');
    await register(p.base, rita, 'recipe-box', id('rita.po'));
    const sam = await signIn('sam.outsider');

    const A = '/api/products/pantry-list/maps/epic-40';
    // Before the lock, someone outside the team is refused a comment and sending to Archie with 404.
    for (const outsider of [rita, sam]) {
      assert.equal((await call(p.base, outsider, 'POST', A + '/comments', COMMENT)).status, 404);
      assert.equal((await call(p.base, outsider, 'POST', A + '/send-to-archie', {})).status, 404);
    }
    const approved = await call(p.base, pat, 'POST', A + '/approve', { revision: 1 });
    assert.equal(approved.status, 201, 'pat.po approves and locks the map: ' + approved.text);
    assert.ok(p.locks.get('pantry-list', 'epic-40'), 'the map is locked');
    const before = snapshot(p, 'pantry-list');

    // The gap: an outsider POST to the locked map answers 404, not 409 map_locked.
    for (const [name, outsider] of [['rita.po (Recipe Box team)', rita], ['sam.outsider (no team)', sam]] as const) {
      for (const tail of ['/comments', '/send-to-archie', '/approve', '/go']) {
        const a = await call(p.base, outsider, 'POST', A + tail, tail === '/comments' ? COMMENT : { revision: 1 });
        assert.equal(a.status, 404, name + ' POST ' + tail + ' on the locked map answers 404, got ' + a.status + ' ' + a.text.slice(0, 120));
        assert.notEqual(a.error, 'map_locked', name + ' POST ' + tail + ' does not say the map is locked');
      }
    }

    // Every map address and method, for maps that exist (locked epic map, initiative map) and one that does not.
    for (const [name, outsider] of [['rita.po', rita], ['sam.outsider', sam]] as const) {
      for (const map of ['epic-40', 'initiative', 'epic-99']) {
        for (const [method, path, body] of everyMapRequest('pantry-list', map)) {
          const a = await call(p.base, outsider, method, path, body);
          assert.equal(a.status, 404, name + ' ' + method + ' ' + path + ' answers 404, got ' + a.status + ' ' + a.text.slice(0, 120));
        }
      }
    }
    assert.equal(snapshot(p, 'pantry-list'), before, 'no comment was added and the lock is unchanged');
    assert.equal(snapshot(p, 'recipe-box'), JSON.stringify({ comments: [[], []], lock: null }), "Recipe Box's own maps are unchanged");

    // A request with no sign-in on a map address is refused with 401.
    assert.equal((await call(p.base, null, 'POST', A + '/comments', COMMENT)).status, 401);
    assert.equal((await call(p.base, null, 'GET', A + '/go')).status, 401);

    // Unchanged for the owning team: 409 map_locked on the locked map, and the other answers as before.
    const ownerComment = await call(p.base, pat, 'POST', A + '/comments', { ...COMMENT, text: 'Owner comment.' });
    assert.equal(ownerComment.status, 409, 'the owning team still gets 409 on its locked map: ' + ownerComment.text);
    assert.equal(ownerComment.error, 'map_locked');
    const ownerSend = await call(p.base, pat, 'POST', A + '/send-to-archie', {});
    assert.equal(ownerSend.status, 409, 'the owning team still gets 409 sending a locked map to Archie: ' + ownerSend.text);
    assert.equal(ownerSend.error, 'map_locked');
    const ownerApprove = await call(p.base, pat, 'POST', A + '/approve', { revision: 1 });
    assert.equal(ownerApprove.status, 409);
    assert.equal(ownerApprove.error, 'map_locked');
    assert.equal((await call(p.base, pat, 'GET', A + '/comments')).status, 200);
    assert.equal((await call(p.base, pat, 'GET', A + '/revisions')).status, 200);
    assert.equal((await call(p.base, pat, 'GET', '/ui/products/pantry-list/maps/epic-40')).status, 200);
    assert.equal((await call(p.base, pat, 'GET', A + '/go')).status, 405);
    assert.equal((await call(p.base, pat, 'POST', A + '/comments?revision=0', COMMENT)).status, 400);
    assert.equal(snapshot(p, 'pantry-list'), before, 'the locked map is unchanged');

    // Unchanged for the owning team of an unlocked map: Recipe Box's own epic map still takes a comment.
    const own = await call(p.base, rita, 'POST', '/api/products/recipe-box/maps/epic-40/comments', { ...COMMENT, text: 'Owner comment.' });
    assert.equal(own.status, 201, 'Recipe Box comments on its own unlocked map: ' + own.text);
  } finally {
    await new Promise<void>((r) => p.app.close(() => r()));
    if (ff) await new Promise<void>((r) => ff.server.close(() => r()));
  }
}

test("someone not on the team gets 404, not 409, when posting to another product's locked map, on every map address and method (development sign-in)", () => runCase(false));
test("someone not on the team gets 404, not 409, when posting to another product's locked map, on every map address and method (factory sign-in)", () => runCase(true));
