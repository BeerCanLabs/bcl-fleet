// Guided setup readiness on a portal pointed at a factory checks each fleet agent's GitHub App and its permissions
// from the factory (docs/guided-setup.md, "Readiness checks each fleet agent's GitHub App from the factory"; GA gap 4).
// The factory is a local fake. All keys are fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { freePort } from './helpers/free-port.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';

const PERMS: Record<string, Record<string, string>> = {
  flow: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read', administration: 'write', organization_projects: 'write', workflows: 'write' },
  archie: { metadata: 'read', contents: 'read', issues: 'write' },
  cody: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write' },
  rev: { metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read' },
  tessa: { metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'read', checks: 'read', statuses: 'read', actions: 'write' },
  thanos: { metadata: 'read', contents: 'read', pull_requests: 'read', issues: 'write', checks: 'read', statuses: 'write', actions: 'write' },
};
const ROLES = Object.keys(PERMS);
type App = { installedRepos?: string[]; permissions?: Record<string, string>; selection?: string; installed?: boolean; org?: string; app?: string };
type Row = Record<string, unknown>;
interface Opts {
  company?: string;
  apps?: Record<string, App | null>;
  appsStatus?: number;
  appStatusFor?: Record<string, number>;
  listStatus?: number;
  listed?: string[];
  apps404?: string[];
  legacyShape?: boolean;
  fleetOrg?: string;
}

function allApps(company: string): Record<string, App | null> {
  return Object.fromEntries(ROLES.map((r) => [`${company}-${r}`, { installedRepos: ['acme/web'], permissions: PERMS[r]! }]));
}

async function fakeFactory(opts: Opts = {}) {
  const company = opts.company ?? 'acme';
  const codes = new Map<string, { challenge: string }>();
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
      codes.set(code, { challenge: url.searchParams.get('code_challenge')! });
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
      const tk = `tok-${n}`;
      tokens.add(tk);
      return json(200, { access_token: tk, refresh_token: `rt-${n}`, expires_in: 600 });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (url.pathname === '/api/v1/whoami') return tokens.has(bearer) ? json(200, { actor: 'user:pat.po', roles: [] }) : json(401, { error: 'unauthorized' });
    calls.push({ method: req.method ?? '', path: url.pathname, auth: bearer });
    if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
    if (url.pathname === '/api/v1/registry/agents') {
      if (opts.listStatus && opts.listStatus !== 200) return json(opts.listStatus, { error: 'refused' });
      return json(200, [...(opts.listed ?? ROLES.map((r) => `${company}-${r}`)).map((id) => ({ id, state: 'SLEEPING' })),
        { id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'SLEEPING' }]);
    }
    if (url.pathname === '/api/v1/models') return json(200, { items: [{ id: 'model-economy', approved: true }] });
    let m = /^\/api\/v1\/agents\/([^/]+)\/models$/.exec(url.pathname);
    if (m) return json(200, { currentModel: 'model-economy', models: [] });
    m = /^\/api\/v1\/agents\/([^/]+)\/policy$/.exec(url.pathname);
    if (m) return json(200, {});
    m = /^\/api\/v1\/keymaster\/agents\/([^/]+)\/github-app\/installations$/.exec(url.pathname);
    if (m && req.method === 'GET') {
      const id = decodeURIComponent(m[1]!);
      if (opts.appsStatus && opts.appsStatus !== 200) return json(opts.appsStatus, { error: 'forbidden' });
      const s = opts.appStatusFor?.[id];
      if (s) return json(s, { error: 'refused' });
      if (opts.apps404?.includes(id)) return json(404, { error: 'not_found' });
      const apps = opts.apps ?? allApps(company);
      if (!(id in apps)) return json(404, { error: 'not_found' });
      const app = apps[id];
      if (opts.legacyShape) return app ? json(200, { repositories: app.installedRepos ?? [], permissions: app.permissions }) : json(404, { error: 'not_found' });
      const owners = app ? [{
        org: app.org ?? 'acme', ...(app.app ? { app: app.app } : {}), installed: app.installed ?? true, repositories: app.installedRepos ?? [],
        ...(app.permissions ? { permissions: app.permissions } : {}),
        ...(app.selection ? { repositorySelection: app.selection } : {}),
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

async function startPortal(factoryUrl: string | undefined, admin = true, org = 'acme') {
  const adminSettings = new InMemoryAdminSettingsStore();
  if (org) await adminSettings.put({ company_name: 'Acme', new_product: { github_org: org } }, 'user:pat.po');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const app = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    adminSettings,
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'user:pat.po',
    devTypedLogin: !factoryUrl,
    isAdmin: () => admin,
    ...(factoryUrl ? { factorySignIn: new FactorySignIn({ factoryUrl, publicUrl: base }), factoryUrl } : {}),
  });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return { app, base };
}

async function factorySignIn(base: string): Promise<string> {
  const start = await fetch(`${base}/auth/factory/start?returnTo=%2Fui%2Fsetup`, { redirect: 'manual' });
  const login = cookieOf(start, 'portal_login');
  const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const cb = new URL(auth.headers.get('location')!);
  const back = await fetch(base + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: login } });
  const session = cookieOf(back, 'portal_session');
  assert.ok(session, 'factory sign-in creates a portal session');
  return session;
}

type Item = { id: string; state: string; detail: string; permissions?: Array<{ app: string; permissions: string[]; links: Array<{ label: string; url: string }> }> };
const close = (...s: Server[]) => Promise.all(s.map((x) => new Promise<void>((r) => x.close(() => r()))));

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of ['PORTAL_FLEET_COMPANY', 'PORTAL_FLOW_AGENT_ID', 'PORTAL_ARCHIE_AGENT_ID', 'PORTAL_FLEET_ADMINS']) { saved[k] = process.env[k]; delete process.env[k]; }
  for (const [k, v] of Object.entries(vars)) if (v !== undefined) process.env[k] = v;
  try { await fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

async function run(opts: Opts, check: (item: Item, calls: Array<{ method: string; path: string; auth: string }>, text: string) => void, env: Record<string, string> = {}) {
  await withEnv(env, async () => {
    const ff = await fakeFactory(opts);
    const { app, base } = await startPortal(ff.url, true, opts.fleetOrg ?? 'acme');
    try {
      const cookie = await factorySignIn(base);
      ff.calls.length = 0;
      const r = await fetch(base + '/portal-api/guided-setup', { headers: { cookie } });
      const text = await r.text();
      assert.equal(r.status, 200);
      const body = JSON.parse(text) as { readiness?: Item[] };
      const item = (body.readiness ?? []).find((i) => i.id === 'github-apps')!;
      assert.ok(item, 'readiness has the GitHub Apps item');
      check(item, ff.calls, text);
      assert.ok(ff.calls.every((c) => c.method === 'GET'), 'readiness only reads: ' + JSON.stringify(ff.calls));
      assert.ok(!ff.calls.some((c) => /wake|resume/.test(c.path)), 'no agent is woken');
      for (const tk of ['tok-1', 'rt-1']) assert.ok(!text.includes(tk), 'no factory authorization in the answer');
      assert.doesNotMatch(item.detail, /Nothing checks yet/);
    } finally { await close(app, ff.server); }
  });
}

const appsWith = (over: Record<string, App | null>, company = 'acme') => ({ ...allApps(company), ...Object.fromEntries(Object.entries(over).map(([r, a]) => [`${company}-${r}`, a])) });

test('all six apps installed with their minimum permissions: the GitHub Apps item is Ready', async () => {
  await run({}, (item, calls) => {
    assert.equal(item.state, 'ready', item.detail);
    assert.match(item.detail, /^Ready: all six fleet agents have a GitHub App with the permissions correct for that agent/);
    assert.equal(calls.filter((c) => c.path.includes('github-app')).length, 6);
    assert.ok(calls.filter((c) => c.path.includes('github-app')).every((c) => c.auth === 'tok-1'), 'read with the signed-in person\'s factory authorization');
    assert.equal(calls.filter((c) => c.path === '/api/v1/registry/agents').length, 1, 'one agent list read');
  });
});

test('an app missing minimum permissions is named, and the item is Not ready', async () => {
  await run({ apps: appsWith({ thanos: { installedRepos: ['acme/web'], permissions: { ...PERMS.thanos!, statuses: 'read', actions: undefined as unknown as string } } }) }, (item) => {
    assert.equal(item.state, 'not-ready', item.detail);
    assert.match(item.detail, /Thanos \(acme-thanos\) missing permissions: statuses:write, actions:write/);
    assert.match(item.detail, /The other 5 of six have their minimum permissions/);
  });
});

test('apps from before Rev and Cody needed Issues (write) are named with who adds it where', async () => {
  const { issues: _none, ...rev } = PERMS.rev!;
  await run({ apps: appsWith({ rev: { installedRepos: ['acme/web'], permissions: rev }, cody: { installedRepos: ['acme/web'], permissions: { ...PERMS.cody!, issues: 'read' } } }) }, (item) => {
    assert.equal(item.state, 'not-ready', item.detail);
    for (const who of ['Rev \\(acme-rev\\)', 'Cody \\(acme-cody\\)']) assert.match(item.detail, new RegExp(`${who}[^.]*issues:write`));
    assert.match(item.detail, /accepts the request in the organization's Settings, GitHub Apps/);
  });
});

test('write satisfies read: an app with more than its minimum is Ready', async () => {
  await run({ apps: appsWith({ archie: { installedRepos: ['acme/web'], permissions: { metadata: 'read', contents: 'write', issues: 'write', pull_requests: 'write' } } }) }, (item) => {
    assert.equal(item.state, 'ready', item.detail);
  });
});

test('an agent with no GitHub App configured is named not configured', async () => {
  await run({ apps: appsWith({ cody: null }) }, (item) => {
    assert.equal(item.state, 'not-ready', item.detail);
    assert.match(item.detail, /Cody \(acme-cody\) not configured: no GitHub App is configured/);
  });
});

test('an app whose only installation is not installed is not configured', async () => {
  await run({ apps: appsWith({ rev: { installedRepos: [], installed: false, permissions: PERMS.rev! } }) }, (item) => {
    assert.equal(item.state, 'not-ready', item.detail);
    assert.match(item.detail, /Rev \(acme-rev\) not configured: its GitHub App is not installed on acme/);
  });
});

test('only the fleet\'s configured GitHub organization counts for the GitHub Apps item', async () => {
  await run({ apps: appsWith({ rev: { org: 'someone-else', permissions: PERMS.rev! } }) }, (item) => {
    assert.equal(item.state, 'not-ready', item.detail);
    assert.match(item.detail, /Rev \(acme-rev\) not configured: its GitHub App is not installed on acme/);
  });
  await run({ fleetOrg: 'ACME' }, (item) => assert.equal(item.state, 'ready', item.detail));
  await run({ fleetOrg: '' }, (item) => {
    assert.equal(item.state, 'not-checked', item.detail);
    assert.match(item.detail, /save the fleet's GitHub organization/);
  });
});

test('a missing permission links to the app\'s Permissions & events page and to the installation', async () => {
  await run({ apps: appsWith({ rev: { app: 'rev-acme', permissions: { ...PERMS.rev!, issues: 'read' } } }) }, (item) => {
    const help = item.permissions![0]!;
    assert.equal(help.app, 'rev-acme');
    assert.deepEqual(help.permissions, ['Issues: Read and write']);
    assert.deepEqual(help.links.map((l) => l.url), [
      'https://github.com/organizations/acme/settings/apps/rev-acme/permissions',
      'https://github.com/organizations/acme/settings/installations',
      'https://github.com/organizations/acme/settings/apps',
    ]);
  });
});

test('an app installed on all repositories is checked by its permissions', async () => {
  await run({ apps: appsWith({ flow: { installedRepos: [], selection: 'all', permissions: PERMS.flow! } }) }, (item) => {
    assert.equal(item.state, 'ready', item.detail);
  });
});

test('the factory refusing every installations read (HTTP 403): Not checked, not not configured', async () => {
  await run({ appsStatus: 403 }, (item) => {
    assert.equal(item.state, 'not-checked', item.detail);
    assert.match(item.detail, /^Not checked: /);
    assert.match(item.detail, /refused to show its GitHub App \(HTTP 403\)/);
    assert.doesNotMatch(item.detail, /not configured/);
  });
});

test('one installations read failing (HTTP 500), the others meeting their minimum: Not checked', async () => {
  await run({ appStatusFor: { 'acme-tessa': 500 } }, (item) => {
    assert.equal(item.state, 'not-checked', item.detail);
    assert.match(item.detail, /Tessa \(acme-tessa\) unknown: the factory could not report its GitHub App \(HTTP 500\)/);
  });
});

test('one installations read failing while another app is missing permissions: Not ready', async () => {
  await run({ appStatusFor: { 'acme-tessa': 500 }, apps: appsWith({ cody: { installedRepos: ['acme/web'], permissions: { metadata: 'read' } } }) }, (item) => {
    assert.equal(item.state, 'not-ready', item.detail);
    assert.match(item.detail, /Cody \(acme-cody\) missing permissions/);
    assert.match(item.detail, /Tessa \(acme-tessa\) unknown/);
  });
});

test('permissions not reported: Not checked, not missing', async () => {
  await run({ apps: appsWith({ rev: { installedRepos: ['acme/web'] } }) }, (item) => {
    assert.equal(item.state, 'not-checked', item.detail);
    assert.match(item.detail, /Rev \(acme-rev\) unknown: the factory did not report its GitHub App permissions/);
  });
});

test('installations 404 for an agent on the agent list: not configured', async () => {
  await run({ apps404: ['acme-cody'] }, (item) => {
    assert.equal(item.state, 'not-ready', item.detail);
    assert.match(item.detail, /Cody \(acme-cody\) not configured: no GitHub App is configured/);
  });
});

test('PORTAL_FLEET_COMPANY names agents the factory does not list, and installations answer 404: could not confirm', async () => {
  await run({ company: 'acme', listed: ['archie', 'beercanlabs-coder'] }, (item) => {
    assert.equal(item.state, 'not-checked', item.detail);
    assert.match(item.detail, /could not be confirmed/);
    assert.doesNotMatch(item.detail, /not configured/);
  }, { PORTAL_FLEET_COMPANY: 'zeta' });
});

test('agents registered under another company slug are found by the -<role> ending', async () => {
  await run({ company: 'zeta' }, (item) => {
    assert.equal(item.state, 'ready', item.detail);
    assert.match(item.detail, /Flo zeta-flow/);
  });
});

test('the older answer shape { repositories, permissions } is read', async () => {
  await run({ legacyShape: true }, (item) => {
    assert.equal(item.state, 'ready', item.detail);
  });
});

test('the factory refusing the agent list (HTTP 403): the GitHub Apps item is Not checked and names the apps configured in the portal', async () => {
  await run({ listStatus: 403 }, (item, calls) => {
    assert.equal(item.state, 'not-checked', item.detail);
    assert.match(item.detail, /^No per-agent GitHub App is configured in the portal\. Not checked: /);
    assert.match(item.detail, /could not read the factory agent list \(HTTP 403\)/);
    assert.equal(calls.filter((c) => c.path.includes('github-app')).length, 0);
  });
});

test('a person who is not a fleet admin gets no readiness list, and the portal reads no GitHub App', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory();
    const { app, base } = await startPortal(ff.url, false);
    try {
      const cookie = await factorySignIn(base);
      ff.calls.length = 0;
      const r = await fetch(base + '/portal-api/guided-setup', { headers: { cookie } });
      const body = await r.json() as { readiness?: Item[] };
      assert.equal(body.readiness, undefined);
      assert.equal(ff.calls.filter((c) => c.path.includes('github-app')).length, 0);
    } finally { await close(app, ff.server); }
  });
});

test('with no factory configured, the GitHub Apps item lists the portal apps and no longer says nothing checks permissions', async () => {
  const { app, base } = await startPortal(undefined);
  try {
    const login = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ principal: 'pat-owner', returnTo: '/ui/setup' }), redirect: 'manual' });
    const cookie = cookieOf(login, 'portal_session');
    const r = await fetch(base + '/portal-api/guided-setup', { headers: { cookie } });
    const body = await r.json() as { readiness?: Item[] };
    const item = (body.readiness ?? []).find((i) => i.id === 'github-apps')!;
    assert.equal(item.state, 'not-configured');
    assert.doesNotMatch(item.detail, /Nothing checks yet/);
    assert.match(item.detail, /not pointed at a factory/);
  } finally { await close(app); }
});

test('GET /portal-api/fleet-settings reports the same GitHub Apps item', async () => {
  await withEnv({}, async () => {
    const ff = await fakeFactory();
    const { app, base } = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(base);
      const r = await fetch(base + '/portal-api/fleet-settings', { headers: { cookie } });
      const body = await r.json() as { readiness?: Item[] };
      const item = (body.readiness ?? []).find((i) => i.id === 'github-apps')!;
      assert.equal(item.state, 'ready', item.detail);
    } finally { await close(app, ff.server); }
  });
});
