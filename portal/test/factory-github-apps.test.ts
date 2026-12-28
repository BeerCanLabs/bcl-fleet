// The portal repo check and the product's green checks read each fleet agent's GitHub App from the factory, on a
// portal pointed at a factory (docs/guided-setup.md, "The repo check reads each fleet agent's GitHub App from the
// factory"; GA gap 4). The factory is a local fake. All keys are fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import type { InstallationInspector } from '../src/github/validate.ts';
import { freePort } from './helpers/free-port.ts';

type App = { installedRepos: string[]; permissions?: Record<string, string>; selection?: string; installUrl?: string; installed?: boolean; error?: string };
interface Opts {
  company?: string;
  apps?: Record<string, App | null>;
  appsStatus?: number;
  listStatus?: number;
  extraAgents?: Array<Record<string, unknown>>;
  legacyShape?: boolean;
  /** Agents on the agent list; defaults to the six `<company>-<role>` ids. */
  listed?: string[];
  /** Installations answer HTTP 404 for these agent ids. */
  apps404?: string[];
}

const PERMS: Record<string, Record<string, string>> = {
  flow: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read', administration: 'write', organization_projects: 'write', workflows: 'write' },
  archie: { metadata: 'read', contents: 'read', issues: 'write' },
  cody: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write' },
  rev: { metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read' },
  tessa: { metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'read', checks: 'read', statuses: 'read', actions: 'write' },
  thanos: { metadata: 'read', contents: 'read', pull_requests: 'read', issues: 'write', checks: 'read', statuses: 'write', actions: 'write' },
};
const ROLES = Object.keys(PERMS);

function allApps(company: string, repo = 'acme/web'): Record<string, App | null> {
  return Object.fromEntries(ROLES.map((r) => [`${company}-${r}`, { installedRepos: [repo], permissions: PERMS[r]!, installUrl: `https://github.com/apps/${company}-${r}/installations/new` }]));
}

async function fakeFactory(opts: Opts = {}) {
  const company = opts.company ?? 'acme';
  const codes = new Map<string, { challenge: string; redirect: string }>();
  const tokens = new Set<string>();
  const calls: Array<{ method: string; path: string; auth: string }> = [];
  let n = 0;
  const server = createServer(async (req, res) => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = new URL(req.url ?? '/', base);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = '';
    for await (const c of req) raw += c;
    if (url.pathname === '/.well-known/oauth-protected-resource') return json(200, { resource: `${base}/api`, authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/api/v1/auth/register` });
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
      const entry = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || entry.challenge !== challenge) return json(400, { error: 'invalid_grant' });
      n += 1;
      const t = `tok-${n}`;
      tokens.add(t);
      return json(200, { access_token: t, refresh_token: `rt-${n}`, expires_in: 600 });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (url.pathname === '/api/v1/whoami') return tokens.has(bearer) ? json(200, { actor: 'user:pat.po', roles: [] }) : json(401, { error: 'unauthorized' });
    if (url.pathname === '/api/v1/registry/agents' && req.method === 'GET') {
      calls.push({ method: 'GET', path: url.pathname, auth: bearer });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      if (opts.listStatus && opts.listStatus !== 200) return json(opts.listStatus, { error: 'refused' });
      return json(200, [...(opts.listed ?? ROLES.map((r) => `${company}-${r}`)).map((id) => ({ id, state: 'SLEEPING' })), ...(opts.extraAgents ?? [])]);
    }
    const m = /^\/api\/v1\/keymaster\/agents\/([^/]+)\/github-app\/installations$/.exec(url.pathname);
    if (m && req.method === 'GET') {
      const id = decodeURIComponent(m[1]!);
      calls.push({ method: 'GET', path: url.pathname, auth: bearer });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      if (opts.appsStatus && opts.appsStatus !== 200) return json(opts.appsStatus, { error: 'forbidden' });
      if (opts.apps404?.includes(id)) return json(404, { error: 'not_found' });
      const apps = opts.apps ?? allApps(company);
      if (!(id in apps)) return json(404, { error: 'not_found' });
      const app = apps[id];
      if (opts.legacyShape) return app ? json(200, { repositories: app.installedRepos, permissions: app.permissions }) : json(404, { error: 'not_found' });
      const owners = app ? [{
        org: 'acme', installed: app.installed ?? true, repositories: app.installedRepos,
        ...(app.permissions ? { permissions: app.permissions } : {}),
        ...(app.selection ? { repositorySelection: app.selection } : {}),
        ...(app.installUrl ? { app: 'slug', installUrl: app.installUrl } : {}),
        ...(app.error ? { error: app.error } : {}),
      }] : [];
      return json(200, { agentId: id, configured: Boolean(app), owners });
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

async function startPortal(factoryUrl: string | undefined, inspector: InstallationInspector = unconfiguredInspector) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const registry = new InMemoryProductRegistry();
  const app = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector,
    actor: () => 'unused',
    devTypedLogin: !factoryUrl,
    isAdmin: () => true,
    // GitHub's own public API knows none of these repos.
    fetch: ((url, init) => (String(url).startsWith('https://api.github.com/') ? Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 })) : fetch(url, init))) as typeof fetch,
    ...(factoryUrl ? { factorySignIn: new FactorySignIn({ factoryUrl, publicUrl: base }), factoryUrl } : {}),
  });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return { app, base, registry };
}

async function factorySignIn(base: string): Promise<string> {
  const start = await fetch(`${base}/auth/factory/start?returnTo=%2Fui%2Fproducts`, { redirect: 'manual' });
  const login = cookieOf(start, 'portal_login');
  const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const cb = new URL(auth.headers.get('location')!);
  const back = await fetch(base + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: login } });
  const session = cookieOf(back, 'portal_session');
  assert.ok(session, 'factory sign-in creates a portal session');
  return session;
}

type Check = { verdict: string; summary: string; apps: Array<{ identity: string; state: string; reason?: string; installUrl?: string }> };
async function repoCheck(base: string, cookie: string, repo = 'acme/web'): Promise<Check> {
  const r = await fetch(base + '/portal-api/repo-check', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ repo }) });
  assert.equal(r.status, 200);
  return await r.json() as Check;
}
const states = (c: Check) => Object.fromEntries(c.apps.map((a) => [a.identity, a.state]));
const close = (...s: Server[]) => Promise.all(s.map((x) => new Promise<void>((r) => x.close(() => r()))));

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of ['PORTAL_FLEET_COMPANY', 'PORTAL_FLOW_AGENT_ID', 'PORTAL_ARCHIE_AGENT_ID']) { saved[k] = process.env[k]; delete process.env[k]; }
  for (const [k, v] of Object.entries(vars)) if (v !== undefined) process.env[k] = v;
  try { await fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test('all six apps installed on the repo with their minimum permissions: every app is validated', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory();
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const c = await repoCheck(base, cookie);
      assert.equal(c.verdict, 'ok', JSON.stringify(c));
      assert.deepEqual(states(c), { flow: 'validated', archie: 'validated', cody: 'validated', rev: 'validated', tessa: 'validated', thanos: 'validated' });
      const reads = ff.calls.filter((x) => x.path.includes('github-app'));
      assert.equal(reads.length, 6);
      assert.equal(ff.calls.filter((x) => x.path === '/api/v1/registry/agents').length, 1);
      assert.ok(ff.calls.every((x) => x.auth.startsWith('tok-')), 'reads use the signed-in person\'s factory authorization');
      assert.ok(!JSON.stringify(c).includes('tok-'), 'the factory authorization is not sent to the browser');
    } finally { await close(app, ff.server); }
  });
});

test('the installed company differs from the factory host label: the agents are found on the agent list', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory({ company: 'zeta' , apps: allApps('zeta') });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const c = await repoCheck(base, cookie);
      assert.equal(c.verdict, 'ok', JSON.stringify(c));
      assert.ok(ff.calls.some((x) => x.path === '/api/v1/keymaster/agents/zeta-thanos/github-app/installations'));
    } finally { await close(app, ff.server); }
  });
});

test('PORTAL_FLEET_COMPANY names the company: no agent list read', async () => {
  await withEnv({ PORTAL_FLEET_COMPANY: 'zeta' }, async () => {
    const ff = await fakeFactory({ company: 'zeta', apps: allApps('zeta') });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const c = await repoCheck(base, cookie);
      assert.equal(c.verdict, 'ok', JSON.stringify(c));
      assert.equal(ff.calls.filter((x) => x.path === '/api/v1/registry/agents').length, 0);
    } finally { await close(app, ff.server); }
  });
});

test('an app not installed on the repo is not-installed, with the install link from the factory', async () => {
  await withEnv({}, async () => {
    const apps = allApps('acme');
    apps['acme-cody'] = { installedRepos: ['acme/other'], permissions: PERMS.cody!, installUrl: 'https://github.com/apps/acme-cody/installations/new' };
    apps['acme-tessa'] = null;
    const ff = await fakeFactory({ apps });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const c = await repoCheck(base, cookie);
      assert.equal(c.verdict, 'apps_missing', JSON.stringify(c));
      assert.equal(states(c).cody, 'not-installed');
      assert.equal(states(c).tessa, 'not-installed');
      assert.equal(c.apps.find((a) => a.identity === 'cody')?.installUrl, 'https://github.com/apps/acme-cody/installations/new');
    } finally { await close(app, ff.server); }
  });
});

test('an app installed on the repo without a minimum permission fails and names it', async () => {
  await withEnv({}, async () => {
    const apps = allApps('acme');
    apps['acme-thanos'] = { installedRepos: ['acme/web'], permissions: { ...PERMS.thanos!, statuses: 'read' } };
    const ff = await fakeFactory({ apps });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const c = await repoCheck(base, cookie);
      assert.equal(states(c).thanos, 'failed');
      assert.match(c.apps.find((a) => a.identity === 'thanos')?.reason ?? '', /missing permissions: statuses:write/);
      assert.notEqual(c.verdict, 'ok');
    } finally { await close(app, ff.server); }
  });
});

test('an installation on all repositories of the owner covers the repo; repo names compare without case', async () => {
  await withEnv({}, async () => {
    const apps = allApps('acme');
    apps['acme-rev'] = { installedRepos: [], selection: 'all', permissions: PERMS.rev! };
    apps['acme-flow'] = { installedRepos: ['Acme/Web'], permissions: PERMS.flow! };
    const ff = await fakeFactory({ apps });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const c = await repoCheck(base, cookie);
      assert.equal(c.verdict, 'ok', JSON.stringify(c));
    } finally { await close(app, ff.server); }
  });
});

test('the factory refuses the read (403): the check says it could not confirm, not that the apps are missing', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory({ appsStatus: 403 });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const c = await repoCheck(base, cookie);
      assert.equal(c.verdict, 'unknown', JSON.stringify(c));
      assert.ok(c.apps.every((a) => a.state === 'failed' && (a.reason ?? '').startsWith('lookup_error')));
    } finally { await close(app, ff.server); }
  });
});

test('the factory does not report an app\'s permissions: that app is not validated', async () => {
  await withEnv({}, async () => {
    const apps = allApps('acme');
    apps['acme-archie'] = { installedRepos: ['acme/web'] };
    const ff = await fakeFactory({ apps });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const c = await repoCheck(base, cookie);
      assert.equal(states(c).archie, 'failed');
      assert.equal(c.verdict, 'unknown');
    } finally { await close(app, ff.server); }
  });
});

test('the older answer shape { repositories, permissions } is read', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory({ legacyShape: true });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const c = await repoCheck(base, cookie);
      assert.equal(c.verdict, 'ok', JSON.stringify(c));
    } finally { await close(app, ff.server); }
  });
});

test('the product green checks read the factory too', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory();
    const { app, base, registry } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      await registry.register({
        productId: 'web', name: 'Web', kind: 'existing', repos: ['acme/web'], pm: 'user:pat.po', techLead: 'user:pat.po',
        team: [{ id: 'user:pat.po', role: 'product_owner' }], createdBy: 'user:pat.po',
      } as never);
      const r = await fetch(base + '/api/products/web/checks', { headers: { cookie } });
      assert.equal(r.status, 200);
      const body = await r.json() as Array<{ repo: string; allGreen: boolean }>;
      assert.equal(body[0]?.allGreen, true, JSON.stringify(body));
    } finally { await close(app, ff.server); }
  });
});

test('an inspector passed in is kept on a portal pointed at a factory', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory();
    const green: InstallationInspector = { installation: async () => ({ installed: true, permissions: { metadata: 'write', contents: 'write', pull_requests: 'write', issues: 'write', checks: 'write', statuses: 'write', actions: 'write', administration: 'write', organization_projects: 'write', workflows: 'write' } }), probe: async () => ({ ok: true }) };
    const { app, base } = await startPortal(ff.url, green);
    try {
      const cookie = await factorySignIn(base);
      const c = await repoCheck(base, cookie);
      assert.equal(c.verdict, 'ok');
      assert.equal(ff.calls.filter((x) => x.path.includes('github-app')).length, 0);
    } finally { await close(app, ff.server); }
  });
});

// Review of #146: the factory answers HTTP 404 on the installations read when the agent does not exist.
const LEGACY = ['archie', 'beercanlabs-coder', 'beercanlabs-conductor', 'beercanlabs-pr-reviewer', 'beercanlabs-ops-leader', 'finley'];

test('review: PORTAL_FLEET_COMPANY names agents the factory does not have: could not confirm, not not-installed', async () => {
  await withEnv({ PORTAL_FLEET_COMPANY: 'beercanlabs' }, async () => {
    const ff = await fakeFactory({ listed: LEGACY, apps: {} });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const c = await repoCheck(base, cookie, 'BeerCanLabs/bcl-fleet');
      assert.equal(c.verdict, 'unknown', JSON.stringify(c));
      assert.ok(c.apps.every((a) => a.state === 'failed' && (a.reason ?? '').startsWith('lookup_error')), JSON.stringify(c));
    } finally { await close(app, ff.server); }
  });
});

test('apps from before Rev and Cody needed Issues (write): the check says what they lack and who adds it, not to install them', async () => {
  await withEnv({}, async () => {
    const apps = allApps('acme');
    const { issues: _none, ...rev } = PERMS.rev!;
    apps['acme-rev'] = { installedRepos: ['acme/web'], permissions: rev };
    apps['acme-cody'] = { installedRepos: ['acme/web'], permissions: { ...PERMS.cody!, issues: 'read' } };
    const ff = await fakeFactory({ apps });
    const { app, base } = await startPortal(ff.url);
    try {
      const c = await repoCheck(base, await factorySignIn(base)) as unknown as { summary: string; apps: Array<{ identity: string; permissionHelp?: string }> };
      assert.match(c.summary, /These apps lack a permission, so part of their work has to wait: cody, rev\./);
      assert.deepEqual(c.apps.filter((a) => a.permissionHelp).map((a) => a.identity).sort(), ['cody', 'rev']);
      assert.match(c.apps.find((a) => a.identity === 'rev')!.permissionHelp!, /^rev's app is installed and lacks issues:write\. .*under Permissions & events, and an owner of each organization/);
    } finally { await close(app, ff.server); }
  });
});

test('review: an agent on the list whose installations read answers 404 (older factory, no app) is not-installed', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory({ apps404: ['acme-cody'] });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const c = await repoCheck(base, cookie);
      assert.equal(states(c).cody, 'not-installed', JSON.stringify(c));
      assert.equal(c.verdict, 'apps_missing', JSON.stringify(c));
    } finally { await close(app, ff.server); }
  });
});

test('review: PORTAL_FLEET_COMPANY set, installations 404, and the agent list cannot be read: could not confirm', async () => {
  await withEnv({ PORTAL_FLEET_COMPANY: 'acme' }, async () => {
    const ff = await fakeFactory({ listStatus: 500, apps404: ROLES.map((r) => `acme-${r}`) });
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const c = await repoCheck(base, cookie);
      assert.equal(c.verdict, 'unknown', JSON.stringify(c));
      assert.ok(c.apps.every((a) => a.state === 'failed'), JSON.stringify(c));
    } finally { await close(app, ff.server); }
  });
});
