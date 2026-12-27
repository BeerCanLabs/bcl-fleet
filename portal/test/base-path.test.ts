// The Portal as a factory add-on service (docs/portal-sign-in.md, "The Portal as a factory add-on service";
// map demos d4 and d5): every page, file, API route, redirect, link and cookie under the base path, sign-in with a
// callback under the base path, server calls to the internal factory address, a health check, and data kept in
// ADDON_DATA_DIR across a restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn, factorySignInFromEnv, internalFactoryFetch } from '../src/factory-signin.ts';
import { MemorySessionStore } from '../src/session.ts';
import { FactoryAdminCheck } from '../src/admin/fleet-admin.ts';
import {
  applyAddonEnv, cookieWithBase, normalizeBasePath, rewriteDocument, rewriteJson, stripBase, withBase,
} from '../src/base-path.ts';

const BASE = '/fleet';

async function listen(app: Server): Promise<string> {
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
}

function portal(extra: Record<string, unknown> = {}): Server {
  return createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'unused',
    devTypedLogin: true,
    isAdmin: () => true,
    ...extra,
  } as Parameters<typeof createPortal>[0]);
}

const cookies = (res: Response) => res.headers.getSetCookie() ?? [];
const cookieOf = (res: Response, name: string) => cookies(res).map((c) => c.split(';')[0] ?? '').find((c) => c.startsWith(name + '=')) ?? '';
const pathOf = (res: Response, name: string) => /;\s*Path=([^;]*)/i.exec(cookies(res).find((c) => c.startsWith(name + '=')) ?? '')?.[1];

/** Every root-relative href, src, action and formaction in a page. */
function pageLinks(page: string): string[] {
  return [...page.matchAll(/\b(?:href|src|action|formaction)=["'](\/[^"']*)["']/g)].map((m) => m[1]!);
}

/** Every quoted Portal path in browser code. */
function codePaths(code: string): string[] {
  return [...code.matchAll(/["'`](\/(?:fleet\/)?(?:ui|api|portal-api|auth|settings)\b[^"'`]*)/g)].map((m) => m[1]!);
}

async function signInTyped(base: string, principal = 'user:pat.owner', returnTo = '/ui/setup'): Promise<{ res: Response; cookie: string }> {
  const res = await fetch(base + BASE + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo }).toString(),
    redirect: 'manual',
  });
  return { res, cookie: cookieOf(res, 'portal_session') };
}

// --- Pieces -------------------------------------------------------------------------------------------------------

test('base path: normalized, and a malformed one is refused', () => {
  assert.equal(normalizeBasePath(undefined), '');
  assert.equal(normalizeBasePath(''), '');
  assert.equal(normalizeBasePath('/'), '');
  assert.equal(normalizeBasePath('/fleet'), '/fleet');
  assert.equal(normalizeBasePath('/fleet/'), '/fleet');
  assert.throws(() => normalizeBasePath('fleet'));
  assert.throws(() => normalizeBasePath('/fl eet'));
  assert.throws(() => normalizeBasePath('//evil.example'));
});

test('paths, cookies, pages and JSON links get the base path; other values stay', () => {
  assert.equal(withBase('/ui/setup', BASE), '/fleet/ui/setup');
  assert.equal(withBase('/fleet/ui/setup', BASE), '/fleet/ui/setup');
  assert.equal(withBase('https://factory.example/authorize', BASE), 'https://factory.example/authorize');
  assert.equal(withBase('//evil.example/', BASE), '//evil.example/');
  assert.equal(withBase('/ui/setup', ''), '/ui/setup');
  assert.equal(stripBase('/fleet', BASE), '/');
  assert.equal(stripBase('/fleet/', BASE), '/');
  assert.equal(stripBase('/fleet?x=1', BASE), '/?x=1');
  assert.equal(stripBase('/fleet/ui/setup?a=b', BASE), '/ui/setup?a=b');
  assert.equal(stripBase('/fleetx/ui', BASE), null);
  assert.equal(stripBase('/ui/setup', BASE), null);
  assert.equal(cookieWithBase('portal_session=a; HttpOnly; SameSite=Lax; Path=/', BASE), 'portal_session=a; HttpOnly; SameSite=Lax; Path=/fleet');
  assert.equal(cookieWithBase('portal_login=a; HttpOnly; Path=/auth; Max-Age=600', BASE), 'portal_login=a; HttpOnly; Path=/fleet/auth; Max-Age=600');
  assert.equal(
    rewriteDocument(`<a href="/">x</a><a href="/ui/setup">y</a><script>api('GET','/portal-api/x'); var u = \`/ui/products/\${id}\`; s.split('/'); "/other"</script>`, BASE),
    `<a href="/fleet/">x</a><a href="/fleet/ui/setup">y</a><script>api('GET','/fleet/portal-api/x'); var u = \`/fleet/ui/products/\${id}\`; s.split('/'); "/other"</script>`,
  );
  // A quote escaped inside a string is not the start of a path.
  assert.equal(rewriteDocument('{"text":"say \\"/api/x\\""}', BASE), '{"text":"say \\"/api/x\\""}');
  assert.equal(
    rewriteJson('{"url":"/ui/products/a","approveUrl":"/api/x","epicHrefs":{"e1":"/ui/y"},"text":"/api/not-a-link","href":"https://x.example/ui"}', BASE),
    '{"url":"/fleet/ui/products/a","approveUrl":"/fleet/api/x","epicHrefs":{"e1":"/ui/y"},"text":"/api/not-a-link","href":"https://x.example/ui"}',
  );
});

test('the factory add-on variables fill the PORTAL_* settings, and a value already set is kept', () => {
  const env: NodeJS.ProcessEnv = {
    ADDON_NAME: 'fleet', ADDON_BASE_PATH: '/fleet', FACTORY_URL: 'http://control-plane.internal:4000',
    FACTORY_PUBLIC_URL: 'https://factory.example/', ADDON_DATA_DIR: '/data',
  };
  applyAddonEnv(env);
  assert.equal(env.PORTAL_BASE_PATH, '/fleet');
  assert.equal(env.PORTAL_FACTORY_URL, 'https://factory.example');
  assert.equal(env.PORTAL_PUBLIC_URL, 'https://factory.example/fleet');
  assert.equal(env.PORTAL_FACTORY_INTERNAL_URL, 'http://control-plane.internal:4000');
  assert.equal(env.PORTAL_DATA_DIR, '/data');
  assert.equal(env.BCL_FLEET_STATE_DIR, join('/data', 'fleet-state'));
  assert.equal(env.BCL_FLEET_HOME, join('/data', 'fleet-home'));

  const kept: NodeJS.ProcessEnv = { ADDON_BASE_PATH: '/fleet', FACTORY_PUBLIC_URL: 'https://factory.example', ADDON_DATA_DIR: '/data', PORTAL_DATA_DIR: '/elsewhere', PORTAL_PUBLIC_URL: 'https://portal.example' };
  applyAddonEnv(kept);
  assert.equal(kept.PORTAL_DATA_DIR, '/elsewhere');
  assert.equal(kept.PORTAL_PUBLIC_URL, 'https://portal.example');

  const none: NodeJS.ProcessEnv = {};
  applyAddonEnv(none);
  assert.deepEqual(none, {});
});

test("the factory's add-on client is used, and with it the Portal asks for admin", async () => {
  const env: NodeJS.ProcessEnv = { ADDON_BASE_PATH: '/fleet', FACTORY_PUBLIC_URL: 'https://factory.example', ADDON_OAUTH_CLIENT_ID: 'addon-fleet' };
  applyAddonEnv(env);
  assert.equal(env.PORTAL_FACTORY_CLIENT_ID, 'addon-fleet');
  assert.equal(env.PORTAL_FACTORY_SCOPE, 'admin');

  // A client the deploying team set is kept, and no scope is added for it.
  const own: NodeJS.ProcessEnv = { FACTORY_PUBLIC_URL: 'https://factory.example', ADDON_OAUTH_CLIENT_ID: 'addon-fleet', PORTAL_FACTORY_CLIENT_ID: 'team-client' };
  applyAddonEnv(own);
  assert.equal(own.PORTAL_FACTORY_CLIENT_ID, 'team-client');
  assert.equal(own.PORTAL_FACTORY_SCOPE, undefined);

  // No registration call is made, and the authorize request carries the client and scope.
  let registered = false;
  const f = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/.well-known/oauth-protected-resource')) return new Response(JSON.stringify({ resource: 'https://factory.example/api', authorization_servers: ['https://factory.example'] }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.includes('/.well-known/oauth-authorization-server')) return new Response(JSON.stringify({ issuer: 'https://factory.example', authorization_endpoint: 'https://factory.example/authorize', token_endpoint: 'https://factory.example/token', registration_endpoint: 'https://factory.example/api/v1/auth/register' }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/register')) registered = true;
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const signIn = factorySignInFromEnv(env, f)!;
  const { location } = await signIn.start('/ui/setup');
  const q = new URL(location).searchParams;
  assert.equal(q.get('client_id'), 'addon-fleet');
  assert.equal(q.get('scope'), 'admin');
  assert.equal(q.get('redirect_uri'), 'https://factory.example/fleet/auth/callback');
  assert.equal(registered, false);
});

// --- Served under /fleet ----------------------------------------------------------------------------------------

test('health check: <base>/healthz answers 200 with no sign-in; /healthz without a base path', async () => {
  const app = portal({ basePath: BASE, devTypedLogin: false });
  const base = await listen(app);
  try {
    const ok = await fetch(base + '/fleet/healthz');
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });
    assert.equal((await fetch(base + '/fleet/healthz', { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(base + '/healthz')).status, 404, 'outside the base path');
  } finally { app.close(); }
  const plain = portal({ devTypedLogin: false });
  const plainBase = await listen(plain);
  try {
    assert.equal((await fetch(plainBase + '/healthz')).status, 200);
  } finally { plain.close(); }
});

test('a path outside the base path gets 404, and the base path itself opens the start page', async () => {
  const app = portal({ basePath: BASE });
  const base = await listen(app);
  try {
    assert.equal((await fetch(base + '/ui/setup', { redirect: 'manual' })).status, 404);
    assert.equal((await fetch(base + '/api/products')).status, 404);
    assert.equal((await fetch(base + '/fleetx/ui/setup')).status, 404);
    const { cookie } = await signInTyped(base);
    const root = await fetch(base + '/fleet', { headers: { cookie }, redirect: 'manual' });
    assert.equal(root.status, 200);
    const page = await root.text();
    const links = pageLinks(page);
    assert.ok(links.length > 0);
    for (const l of links) assert.ok(l.startsWith('/fleet/'), `link ${l} stays under /fleet`);
    for (const p of codePaths(page)) assert.ok(p.startsWith('/fleet/'), `path ${p} in the page code stays under /fleet`);
  } finally { app.close(); }
});

test('sign-in page, sign-in, redirects and the session cookie are under /fleet', async () => {
  const app = portal({ basePath: BASE });
  const base = await listen(app);
  try {
    const login = await fetch(base + '/fleet/ui/setup', { redirect: 'manual' });
    assert.equal(login.status, 401);
    const loginPage = await login.text();
    for (const l of pageLinks(loginPage)) assert.ok(l.startsWith('/fleet/'), `sign-in page link ${l} stays under /fleet`);
    assert.match(loginPage, /action="\/fleet\/auth\/login"/);

    const { res, cookie } = await signInTyped(base, 'user:pat.owner', '/ui/setup');
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/fleet/ui/setup');
    assert.ok(cookie, 'a session cookie is set');
    assert.equal(pathOf(res, 'portal_session'), '/fleet');

    // The return path from the sign-in form, as the browser sends it (already under /fleet), is not doubled.
    const again = await signInTyped(base, 'user:pat.owner', '/fleet/ui/products');
    assert.equal(again.res.headers.get('location'), '/fleet/ui/products');

    const setup = await fetch(base + '/fleet/ui/setup', { headers: { cookie } });
    assert.equal(setup.status, 200);
    const setupPage = await setup.text();
    const links = pageLinks(setupPage);
    assert.ok(links.includes('/fleet/ui/flow-client.js'), 'the browser code is loaded from /fleet');
    for (const l of links) assert.ok(l.startsWith('/fleet/'), `setup page link ${l} stays under /fleet`);

    const products = await fetch(base + '/fleet/ui/products', { headers: { cookie } });
    assert.equal(products.status, 200);
    for (const l of pageLinks(await products.text())) assert.ok(l.startsWith('/fleet/'), `products page link ${l} stays under /fleet`);

    const settings = await fetch(base + '/fleet/settings', { headers: { cookie } });
    assert.equal(settings.status, 200);
    for (const p of codePaths(await settings.text())) assert.ok(p.startsWith('/fleet/'), `settings page path ${p} stays under /fleet`);

    const client = await fetch(base + '/fleet/ui/flow-client.js');
    assert.equal(client.status, 200);
    const code = await client.text();
    const paths = codePaths(code);
    assert.ok(paths.length > 5);
    for (const p of paths) assert.ok(p.startsWith('/fleet/'), `browser code path ${p} stays under /fleet`);

    assert.equal((await fetch(base + '/fleet/ui/flow-mascot.webp')).status, 200);
    assert.equal((await fetch(base + '/fleet/api/products', { headers: { cookie } })).status, 200);

    const out = await fetch(base + '/fleet/auth/logout', { method: 'POST', headers: { cookie }, redirect: 'manual' });
    assert.equal(out.headers.get('location'), '/fleet/auth/login');
    assert.equal(pathOf(out, 'portal_session'), '/fleet');
  } finally { app.close(); }
});

test('with no base path nothing changes: pages, redirects and cookies stay on /', async () => {
  const app = portal();
  const base = await listen(app);
  try {
    assert.equal((await fetch(base + '/fleet/ui/setup')).status, 404);
    const res = await fetch(base + '/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ principal: 'user:pat.owner', returnTo: '/ui/setup' }).toString(), redirect: 'manual',
    });
    assert.equal(res.headers.get('location'), '/ui/setup');
    assert.equal(pathOf(res, 'portal_session'), '/');
    const code = await (await fetch(base + '/ui/flow-client.js')).text();
    assert.ok(!code.includes('/fleet/'));
  } finally { app.close(); }
});

// --- Sign-in through the factory under /fleet -----------------------------------------------------------------------

/** A stand-in factory whose public address differs from the address the portal calls it on. */
function stubFactory(publicOrigin: string, internalOrigin: string) {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push((init?.method ?? 'GET') + ' ' + raw);
    const u = new URL(raw);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.origin !== internalOrigin) return json(599, { error: 'not reachable from inside the factory network' });
    if (u.pathname === '/.well-known/oauth-protected-resource') return json(200, { resource: `${publicOrigin}/api`, authorization_servers: [publicOrigin] });
    if (u.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, { issuer: publicOrigin, authorization_endpoint: `${publicOrigin}/authorize`, token_endpoint: `${publicOrigin}/token`, registration_endpoint: `${publicOrigin}/api/v1/auth/register` });
    }
    if (u.pathname === '/api/v1/auth/register') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { redirect_uris?: string[] };
      calls.push('redirect_uris ' + (body.redirect_uris ?? []).join(','));
      return json(201, { client_id: 'mcpc_portal' });
    }
    if (u.pathname === '/token') {
      const form = new URLSearchParams(String(init?.body ?? ''));
      calls.push('token resource ' + form.get('resource') + ' redirect ' + form.get('redirect_uri'));
      return json(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 60 });
    }
    if (u.pathname === '/api/v1/whoami') return json(200, { actor: 'user:pat.owner' });
    return json(404, { error: 'not_found' });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test('factory sign-in under /fleet: callback <public><base>/auth/callback, browser to the public factory, server calls to the internal one', async () => {
  const publicOrigin = 'https://factory.example';
  const internalOrigin = 'http://control-plane.internal:4000';
  const stub = stubFactory(publicOrigin, internalOrigin);
  const signIn = factorySignInFromEnv({
    PORTAL_FACTORY_URL: publicOrigin, PORTAL_PUBLIC_URL: publicOrigin + '/fleet', PORTAL_FACTORY_INTERNAL_URL: internalOrigin,
  }, stub.fetchImpl);
  assert.ok(signIn instanceof FactorySignIn);
  assert.equal(signIn.redirectUri, 'https://factory.example/fleet/auth/callback');
  assert.equal(signIn.apiOrigin, internalOrigin);

  const app = portal({ basePath: BASE, factorySignIn: signIn, devTypedLogin: false, fetch: stub.fetchImpl });
  const base = await listen(app);
  try {
    const start = await fetch(base + '/fleet/auth/factory/start?returnTo=%2Fui%2Fproducts', { redirect: 'manual' });
    assert.equal(start.status, 302);
    const to = new URL(start.headers.get('location')!);
    assert.equal(to.origin + to.pathname, 'https://factory.example/authorize', 'the browser goes to the public factory');
    assert.equal(to.searchParams.get('redirect_uri'), 'https://factory.example/fleet/auth/callback');
    assert.equal(to.searchParams.get('resource'), 'https://factory.example/api');
    assert.equal(pathOf(start, 'portal_login'), '/fleet/auth');
    assert.ok(stub.calls.includes('redirect_uris https://factory.example/fleet/auth/callback'));

    const back = await fetch(`${base}/fleet/auth/callback?code=c1&state=${to.searchParams.get('state')}`, {
      headers: { cookie: cookieOf(start, 'portal_login') }, redirect: 'manual',
    });
    assert.equal(back.status, 303);
    assert.equal(back.headers.get('location'), '/fleet/ui/products');
    assert.equal(pathOf(back, 'portal_session'), '/fleet');
    assert.ok(stub.calls.includes('token resource https://factory.example/api redirect https://factory.example/fleet/auth/callback'));
    const serverCalls = stub.calls.filter((c) => /^(GET|POST) /.test(c));
    assert.ok(serverCalls.length >= 4);
    for (const c of serverCalls) assert.ok(c.includes(internalOrigin), `server call ${c} goes to the internal factory address`);
  } finally { app.close(); }
});

test('internalFactoryFetch moves only public-factory requests to the internal address', async () => {
  const seen: string[] = [];
  const f = internalFactoryFetch((async (i: string | URL | Request) => { seen.push(typeof i === 'string' ? i : i instanceof URL ? i.toString() : i.url); return new Response('{}'); }) as typeof fetch,
    'https://factory.example', 'http://control-plane.internal:4000');
  await f('https://factory.example/api/v1/registry/agents?x=1');
  await f(new URL('https://api.github.com/repos/a/b'));
  await f(new Request('https://factory.example/api/v1/whoami'));
  assert.deepEqual(seen, [
    'http://control-plane.internal:4000/api/v1/registry/agents?x=1',
    'https://api.github.com/repos/a/b',
    'http://control-plane.internal:4000/api/v1/whoami',
  ]);
});

// --- The running process: ADDON_* variables and data that survives a restart ------------------------------------------

const serverTs = fileURLToPath(new URL('../src/server.ts', import.meta.url));

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

async function startAddon(dataDir: string, cwd: string): Promise<{ base: string; child: ChildProcess }> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env, NODE_TEST_CONTEXT: '', PORTAL_PORT: String(port), PORTAL_DEV_TYPED_LOGIN: '1',
    ADDON_NAME: 'fleet', ADDON_BASE_PATH: '/fleet', ADDON_DATA_DIR: dataDir, PORTAL_INTENT_MAP_CHECK_MINUTES: '0',
  };
  for (const k of ['PORTAL_FACTORY_URL', 'PORTAL_PUBLIC_URL', 'PORTAL_DATA_DIR', 'PORTAL_BASE_PATH', 'FACTORY_URL', 'FACTORY_PUBLIC_URL', 'BCL_FLEET_STATE_DIR', 'BCL_FLEET_HOME']) delete env[k];
  const child = spawn(process.execPath, [serverTs], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const base = 'http://127.0.0.1:' + port;
  let up = false;
  for (let i = 0; i < 300 && !up; i++) {
    if (child.exitCode !== null) break;
    try { up = (await fetch(base + '/fleet/healthz')).status === 200; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  assert.ok(up, 'portal answered /fleet/healthz');
  return { base, child };
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((r) => child.once('exit', () => r()));
}

test('started with the factory add-on variables: served at /fleet, data kept in ADDON_DATA_DIR across a restart', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'portal-addon-data-'));
  const cwd = await mkdtemp(join(tmpdir(), 'portal-addon-cwd-'));
  let run = await startAddon(dataDir, cwd);
  try {
    const { cookie } = await signInTyped(run.base);
    assert.ok(cookie);
    const reg = await fetch(run.base + '/fleet/api/products', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'user:pat.owner', pm: 'user:pat.owner' }),
    });
    assert.equal(reg.status, 201, await reg.clone().text());
    const before = await (await fetch(run.base + '/fleet/api/products/widget-shop', { headers: { cookie } })).json();
    assert.equal((before as { name?: string }).name, 'Widget Shop');
    assert.equal((await fetch(run.base + '/ui/setup')).status, 404, 'nothing is served outside /fleet');

    // A restart (or a new image started with the same folder) keeps the product.
    await stop(run.child);
    run = await startAddon(dataDir, cwd);
    const again = await signInTyped(run.base);
    const after = await fetch(run.base + '/fleet/api/products/widget-shop', { headers: { cookie: again.cookie } });
    assert.equal(after.status, 200);
    assert.deepEqual(await after.json(), before);

    assert.ok(existsSync(join(dataDir, 'products.json')), 'products are kept in ADDON_DATA_DIR');
    assert.deepEqual(await readdir(cwd), [], 'nothing is written to the working folder');
  } finally {
    await stop(run.child);
  }
});

// --- Review of #184 ---------------------------------------------------------------------------------------------------

test('a root link with a query or hash gets the base path', () => {
  assert.equal(rewriteDocument('<a href="/?product=x">a</a><a href=\'/#top\'>b</a><a href="/">c</a>', BASE),
    '<a href="/fleet/?product=x">a</a><a href=\'/fleet/#top\'>b</a><a href="/fleet/">c</a>');
});

/** A factory stand-in built from a metadata answer, recording each call and its redirect mode. */
function metaFactory(origin: string, meta: Record<string, unknown>, resource: string, token: (n: number) => Response) {
  const calls: Array<{ url: string; redirect?: string }> = [];
  let tokenCalls = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, ...(init?.redirect ? { redirect: init.redirect } : {}) });
    const u = new URL(url);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/.well-known/oauth-protected-resource') return json(200, { resource, authorization_servers: [origin] });
    if (u.pathname === '/.well-known/oauth-authorization-server') return json(200, meta);
    if (u.pathname === '/api/v1/auth/register') return json(201, { client_id: 'c1' });
    if (u.pathname === '/token') return token(++tokenCalls);
    if (u.pathname === '/api/v1/whoami') return json(200, { actor: 'user:pat.owner' });
    return json(404, {});
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const ORIGIN = 'https://factory.example';
const goodMeta = { issuer: ORIGIN, authorization_endpoint: `${ORIGIN}/authorize`, token_endpoint: `${ORIGIN}/token`, registration_endpoint: `${ORIGIN}/api/v1/auth/register` };

async function roundTrip(signIn: FactorySignIn) {
  const started = await signIn.start('/ui/setup');
  const state = new URL(started.location).searchParams.get('state')!;
  return signIn.finish(new URLSearchParams({ code: 'c', state }), started.browser);
}

test('registration and the code exchange never follow a redirect, and a token answer that is not 200 fails', async () => {
  const redirecting = metaFactory(ORIGIN, goodMeta, `${ORIGIN}/api`, () => new Response(null, { status: 307, headers: { location: 'https://evil.example/token' } }));
  const a = new FactorySignIn({ factoryUrl: ORIGIN, publicUrl: ORIGIN + '/fleet', fetch: redirecting.fetchImpl });
  assert.equal(await roundTrip(a), null);
  const posts = redirecting.calls.filter((c) => c.url.endsWith('/token') || c.url.endsWith('/auth/register'));
  assert.equal(posts.length, 2);
  for (const c of posts) assert.equal(c.redirect, 'manual', `${c.url} does not follow redirects`);
  assert.ok(!redirecting.calls.some((c) => c.url.includes('evil.example')));

  const created = metaFactory(ORIGIN, goodMeta, `${ORIGIN}/api`, () => new Response(JSON.stringify({ access_token: 't' }), { status: 201 }));
  const b = new FactorySignIn({ factoryUrl: ORIGIN, publicUrl: ORIGIN + '/fleet', fetch: created.fetchImpl });
  assert.equal(await roundTrip(b), null, 'only a 200 token answer counts');
});

test('a token endpoint, registration endpoint or resource off the factory origins is refused, and nothing is sent there', async () => {
  for (const [meta, resource] of [
    [{ ...goodMeta, token_endpoint: 'https://evil.example/token' }, `${ORIGIN}/api`],
    [{ ...goodMeta, registration_endpoint: 'https://evil.example/register' }, `${ORIGIN}/api`],
    [goodMeta, 'https://evil.example/api'],
  ] as const) {
    const f = metaFactory(ORIGIN, meta, resource, () => new Response(JSON.stringify({ access_token: 't' }), { status: 200 }));
    const s = new FactorySignIn({ factoryUrl: ORIGIN, publicUrl: ORIGIN + '/fleet', fetch: f.fetchImpl });
    await assert.rejects(s.start('/ui/setup'), /not the factory/);
    assert.ok(!f.calls.some((c) => c.url.includes('evil.example')), 'nothing went to the other origin');
  }
  // The internal address counts as the factory.
  const internal = 'http://control-plane.internal:4000';
  const f = metaFactory(ORIGIN, { ...goodMeta, token_endpoint: `${internal}/token` }, `${ORIGIN}/api`, () => new Response(JSON.stringify({ access_token: 't' }), { status: 200 }));
  const s = new FactorySignIn({ factoryUrl: ORIGIN, internalUrl: internal, publicUrl: ORIGIN + '/fleet', fetch: f.fetchImpl });
  assert.equal((await roundTrip(s))?.actor, 'user:pat.owner');
});

test('starting many sign-ins cannot push out someone else\'s, and a waiting sign-in runs out', async () => {
  let now = 1_000_000;
  const f = metaFactory(ORIGIN, goodMeta, `${ORIGIN}/api`, () => new Response(JSON.stringify({ access_token: 't' }), { status: 200 }));
  const s = new FactorySignIn({ factoryUrl: ORIGIN, publicUrl: ORIGIN + '/fleet', fetch: f.fetchImpl, now: () => now });
  const stateOf = (started: { location: string }) => new URL(started.location).searchParams.get('state')!;
  const first = await s.start('/ui/products');
  const slow = await s.start('/ui/setup');
  for (let i = 0; i < 3_000; i++) await s.start('/ui/setup');
  const params = () => new URLSearchParams({ code: 'c', state: stateOf(first) });
  assert.equal(await s.finish(params(), slow.browser), null, 'another browser\'s cookie');
  assert.equal(await s.finish(params(), first.browser.slice(0, -4) + 'AAAA'), null, 'a changed cookie');
  assert.equal((await s.finish(params(), first.browser))?.returnTo, '/ui/products');
  assert.equal(await s.finish(params(), first.browser), null, 'one use only');
  assert.doesNotMatch(Buffer.from(first.browser, 'base64url').toString('latin1'), /ui\/products|verifier/, 'the browser cannot read it');
  now += 11 * 60 * 1000;
  assert.equal(await s.finish(new URLSearchParams({ code: 'c', state: stateOf(slow) }), slow.browser), null, 'it ran out');
  const long = await s.start('/ui/products?x=' + 'y'.repeat(9_000));
  assert.ok(long.browser.length < 3_000);
  assert.equal((await s.finish(new URLSearchParams({ code: 'c', state: stateOf(long) }), long.browser))?.returnTo, '/ui/setup');
});

test('a token refresh never follows a redirect and needs a 200', async () => {
  const seen: Array<{ url: string; redirect?: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, ...(init?.redirect ? { redirect: init.redirect } : {}) });
    if (url.endsWith('/token')) return new Response(null, { status: 302, headers: { location: 'https://evil.example/' } });
    return new Response(JSON.stringify({ actor: 'user:pat.owner', roles: ['admin'] }), { status: 200 });
  }) as typeof fetch;
  const sessions = new MemorySessionStore();
  const session = sessions.create('user:pat.owner', {
    accessToken: 'old', refreshToken: 'r', expiresAt: 1, clientId: 'c1', tokenEndpoint: `${ORIGIN}/token`, resource: `${ORIGIN}/api`,
  });
  await new FactoryAdminCheck({ factoryUrl: ORIGIN, sessions, env: {}, fetch: fetchImpl }).isAdmin(session);
  const refresh = seen.find((c) => c.url.endsWith('/token'));
  assert.equal(refresh?.redirect, 'manual');
  assert.equal(sessions.get(session.id)?.factoryGrant?.accessToken, 'old', 'a redirected refresh changes nothing');
  // Every refresh in the portal says so.
  for (const file of ['../src/setup/factory-client.ts', '../src/setup/factory-readiness.ts', '../src/admin/fleet-admin.ts', '../src/github/factory-installations.ts']) {
    const src = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
    const at = src.indexOf('grant.tokenEndpoint, {');
    assert.ok(at > 0 && /redirect: 'manual'/.test(src.slice(at, at + 300)), `${file} refreshes without following redirects`);
  }
  // The runners refresh only through factory-client.ts.
  for (const file of ['../src/setup/factory-flow.ts', '../src/intake/factory-archie.ts']) {
    assert.doesNotMatch(readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8'), /tokenEndpoint|refresh_token/, file);
  }
});

// --- A factory whose sign-in runs on an auth hostname of its own ------------------------------------------------------

const AUTH = 'https://factory-auth.example';
const authMeta = { issuer: AUTH, authorization_endpoint: `${AUTH}/authorize`, token_endpoint: `${AUTH}/token`, registration_endpoint: `${AUTH}/api/v1/auth/register` };

test('sign-in on the factory auth hostname: the browser goes to the auth host, server calls go to the internal address', async () => {
  const internal = 'http://control-plane.internal:4000';
  const f = metaFactory(AUTH, authMeta, `${AUTH}/api`, () => new Response(JSON.stringify({ access_token: 't' }), { status: 200 }));
  const s = new FactorySignIn({ factoryUrl: ORIGIN, internalUrl: internal, publicUrl: ORIGIN + '/fleet', fetch: f.fetchImpl });
  const started = await s.start('/ui/setup');
  assert.ok(started.location.startsWith(`${AUTH}/authorize?`), started.location);
  const state = new URL(started.location).searchParams.get('state')!;
  const done = await s.finish(new URLSearchParams({ code: 'c', state }), started.browser);
  assert.equal(done?.actor, 'user:pat.owner');
  assert.equal(done?.grant?.tokenEndpoint, `${internal}/token`, 'refreshes go to the internal address too');
  for (const c of f.calls) assert.ok(c.url.startsWith(internal + '/'), `${c.url} went to the internal address`);
});

test('sign-in on the factory auth hostname without an internal address calls the auth host directly', async () => {
  const f = metaFactory(AUTH, authMeta, `${AUTH}/api`, () => new Response(JSON.stringify({ access_token: 't' }), { status: 200 }));
  const s = new FactorySignIn({ factoryUrl: ORIGIN, publicUrl: ORIGIN + '/fleet', fetch: f.fetchImpl });
  assert.equal((await roundTrip(s))?.actor, 'user:pat.owner');
  assert.ok(f.calls.some((c) => c.url === `${AUTH}/token`));
});

test('with an auth hostname, an endpoint on any other origin is still refused', async () => {
  const internal = 'http://control-plane.internal:4000';
  for (const meta of [{ ...authMeta, token_endpoint: 'https://evil.example/token' }, { ...authMeta, registration_endpoint: 'https://evil.example/register' }]) {
    const f = metaFactory(AUTH, meta, `${AUTH}/api`, () => new Response(JSON.stringify({ access_token: 't' }), { status: 200 }));
    const s = new FactorySignIn({ factoryUrl: ORIGIN, internalUrl: internal, publicUrl: ORIGIN + '/fleet', fetch: f.fetchImpl });
    await assert.rejects(s.start('/ui/setup'), /not the factory/);
    assert.ok(!f.calls.some((c) => c.url.includes('evil.example')));
  }
});

test('an authorization endpoint or resource off the factory origins is refused, with or without an auth hostname', async () => {
  const internal = 'http://control-plane.internal:4000';
  const cases: Array<[string, Record<string, unknown>, string]> = [
    [ORIGIN, { ...goodMeta, authorization_endpoint: 'https://evil.example/authorize' }, `${ORIGIN}/api`],
    [AUTH, { ...authMeta, authorization_endpoint: 'https://evil.example/authorize' }, `${AUTH}/api`],
    [AUTH, authMeta, 'https://evil.example/api'],
  ];
  for (const [server, meta, resource] of cases) {
    const f = metaFactory(server, meta, resource, () => new Response(JSON.stringify({ access_token: 't' }), { status: 200 }));
    const s = new FactorySignIn({ factoryUrl: ORIGIN, internalUrl: internal, publicUrl: ORIGIN + '/fleet', fetch: f.fetchImpl });
    await assert.rejects(s.start('/ui/setup'), /not the factory/);
    assert.ok(!f.calls.some((c) => c.url.includes('evil.example')));
  }
});

test('an authorization server named on the factory or internal origin is not treated as an auth hostname', async () => {
  const internal = 'http://control-plane.internal:4000';
  for (const server of [ORIGIN, internal]) {
    const meta = { issuer: server, authorization_endpoint: `${server}/authorize`, token_endpoint: `${server}/token`, registration_endpoint: `${server}/api/v1/auth/register` };
    const f = metaFactory(server, meta, `${server}/api`, () => new Response(JSON.stringify({ access_token: 't' }), { status: 200 }));
    const s = new FactorySignIn({ factoryUrl: ORIGIN, internalUrl: internal, publicUrl: ORIGIN + '/fleet', fetch: f.fetchImpl });
    const started = await s.start('/ui/setup');
    assert.ok(started.location.startsWith(`${ORIGIN}/authorize?`), `the browser goes to the public factory (${started.location})`);
    for (const c of f.calls) assert.ok(c.url.startsWith(internal + '/'), `${c.url} went to the internal address`);
  }
});

test('a discovery that fails leaves nothing behind: the next one starts from the factory again', async () => {
  const internal = 'http://control-plane.internal:4000';
  let bad = true;
  const good = metaFactory(ORIGIN, goodMeta, `${ORIGIN}/api`, () => new Response(JSON.stringify({ access_token: 't' }), { status: 200 }));
  const evil = metaFactory(AUTH, { ...authMeta, token_endpoint: 'https://evil.example/token' }, `${AUTH}/api`, () => new Response(null, { status: 500 }));
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => (bad ? evil : good).fetchImpl(input, init)) as typeof fetch;
  const s = new FactorySignIn({ factoryUrl: ORIGIN, internalUrl: internal, publicUrl: ORIGIN + '/fleet', fetch: fetchImpl });
  await assert.rejects(s.start('/ui/setup'), /not the factory/);
  bad = false;
  const started = await s.start('/ui/setup');
  assert.ok(started.location.startsWith(`${ORIGIN}/authorize?`), started.location);
  const state = new URL(started.location).searchParams.get('state')!;
  assert.equal((await s.finish(new URLSearchParams({ code: 'c', state }), started.browser))?.actor, 'user:pat.owner');
});
