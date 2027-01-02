// Guided setup creates each fleet agent's GitHub App (map demo d8; docs/guided-setup.md, "Guided setup creates each
// fleet agent's GitHub App"). The factory is a local fake that answers like agent-factory's control plane
// (github-app-setup.ts, github-app-install.ts). All keys, codes and tokens are fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { settingsFromForm } from '../src/admin/schema.ts';
import { adminSettingsPage } from '../src/ui/html.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { REQUIRED_PERMISSIONS } from '../src/github/identities.ts';
import { freePort } from './helpers/free-port.ts';

const ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];
const GITHUB = 'https://github.com';
const FAKE_PEM = '-----BEGIN RSA PRIVATE KEY-----\nfake-key-for-tests\n-----END RSA PRIVATE KEY-----';
const MANIFEST_PERMS: Record<string, Record<string, string>> = {
  flow: { contents: 'write', pull_requests: 'write', issues: 'write', metadata: 'read', organization_projects: 'write', checks: 'read', statuses: 'read', workflows: 'write' },
  cody: { contents: 'write', pull_requests: 'write', issues: 'write', metadata: 'read' },
};

type Call = { method: string; path: string; auth: string; body: unknown };
interface Opts {
  /** Agents with an app already stored: start answers 409 github_app_exists. */
  existing?: string[];
  /** Installations answers per agent id; default: no app configured. */
  installs?: Record<string, { configured: boolean; owners: Array<Record<string, unknown>> }>;
  startStatus?: number;
  conversionStatus?: number;
  /** Where the factory says GitHub is, for the action and install pages; default https://github.com. */
  actionBase?: string;
  installBase?: string;
  /** What the factory leaves out of the registration app, as its conversion says it. */
  missingPermissions?: string[];
  /** The factory refuses the registration app's start, or its conversion, with this code. */
  registrationRefusal?: { at: 'start' | 'conversions'; error: string };
}

async function fakeFactory(opts: Opts = {}) {
  const codes = new Map<string, string>();
  const tokens = new Set<string>();
  const calls: Call[] = [];
  const states = new Map<string, string>();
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
      codes.set(code, url.searchParams.get('code_challenge')!);
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(raw);
      const challenge = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      if (!challenge || challenge !== createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')) return json(400, { error: 'invalid_grant' });
      n += 1;
      tokens.add(`tok-${n}`);
      return json(200, { access_token: `tok-${n}`, refresh_token: `rt-${n}`, expires_in: 600 });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    let body: unknown = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
    if (url.pathname === '/api/v1/whoami') return tokens.has(bearer) ? json(200, { actor: 'user:pat.admin', roles: ['admin'] }) : json(401, { error: 'unauthorized' });
    if (url.pathname.startsWith('/api/')) calls.push({ method: req.method ?? '', path: url.pathname, auth: bearer, body });
    if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
    if (url.pathname === '/api/v1/registry/agents' && req.method === 'GET') return json(200, ROLES.map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' })));
    if (url.pathname.startsWith('/api/v1/keymaster/github-registration-app')) {
      const step = url.pathname.split('/').pop()!;
      if (opts.registrationRefusal?.at === step) return json(409, { error: opts.registrationRefusal.error });
      const made = { configured: true, slug: 'acme-registration', org: 'acme', installUrl: `${GITHUB}/apps/acme-registration/installations/new` };
      if (req.method === 'GET') return json(200, [...states.values()].includes('made') ? made : { configured: false });
      if (step === 'start') {
        const signed = `signed.registration.${Math.random().toString(36).slice(2)}`;
        states.set(signed, 'registration');
        const b = body as { org: string; redirectUri: string };
        return json(200, { action: `${GITHUB}/organizations/${b.org}/settings/apps/new?state=${encodeURIComponent(signed)}`, manifest: { name: 'registration', redirect_url: b.redirectUri }, state: signed });
      }
      const b = body as { state: string };
      if (states.get(b.state) !== 'registration') return json(400, { error: 'setup_failed' });
      states.set(b.state, 'made');
      return json(200, { ...made, missingPermissions: opts.missingPermissions ?? [] });
    }
    const start = /^\/api\/v1\/keymaster\/agents\/([a-z0-9-]+)\/github-app\/start$/.exec(url.pathname);
    if (start && req.method === 'POST') {
      const id = start[1]!;
      if (opts.startStatus) return json(opts.startStatus, { error: 'github_app_setup_unconfigured', message: 'FACTORY_PUBLIC_BASE_URL and a factory signing key are required' });
      if (opts.existing?.includes(id)) {
        return json(409, { error: 'github_app_exists', slug: `${id}-app`, installUrl: `${opts.installBase ?? GITHUB}/apps/${id}-app/installations/new`, message: 'This agent already has the GitHub App' });
      }
      const org = (body as { org?: string }).org!;
      const signed = `signed.${id}.${Math.random().toString(36).slice(2)}`;
      states.set(signed, id);
      const role = id.replace(/^acme-/, '');
      return json(200, {
        action: `${opts.actionBase ?? GITHUB}/organizations/${org}/settings/apps/new?state=${encodeURIComponent(signed)}`,
        manifest: {
          name: `${role} (factory) ab12`, url: base, redirect_url: `${base}/api/v1/keymaster/github-app/callback`,
          hook_attributes: { url: `${base}/api/v1/hooks/${id}`, active: true },
          default_permissions: MANIFEST_PERMS[role] ?? { contents: 'write', metadata: 'read' },
          default_events: ['pull_request', 'issue_comment'],
        },
        state: signed,
      });
    }
    if (url.pathname === '/api/v1/keymaster/github-app/conversions' && req.method === 'POST') {
      if (opts.conversionStatus) return json(opts.conversionStatus, { error: 'setup_failed', message: 'this setup was started by someone else' });
      const b = body as { code?: string; state?: string };
      const id = states.get(b.state ?? '');
      if (!id || !b.code) return json(400, { error: 'setup_failed', message: 'bad state' });
      // The factory stores the key; it answers with names only. The portal must not pass anything else on.
      return json(200, { appId: 42, slug: `${id}-app`, installUrl: `${opts.installBase ?? GITHUB}/apps/${id}-app/installations/new` });
    }
    const inst = /^\/api\/v1\/keymaster\/agents\/([a-z0-9-]+)\/github-app\/installations$/.exec(url.pathname);
    if (inst && req.method === 'GET') return json(200, opts.installs?.[inst[1]!] ?? { agentId: inst[1], configured: false, owners: [] });
    if (inst && req.method === 'POST') return json(200, { agentId: inst[1], orgs: [], chosen: (body as { orgs: string[] }).orgs });
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

async function startPortal(factoryUrl: string, o: { admin?: boolean; basePath?: string; org?: string; prefix?: string; publicUrl?: (origin: string) => string } = {}) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const publicUrl = origin + (o.basePath ?? '');
  const adminSettings = new InMemoryAdminSettingsStore();
  await adminSettings.put({
    company_name: 'Acme', ...(o.prefix ? { github_app_prefix: o.prefix } : {}), cloud: { target: 'aws', region: 'us-east-1', environment: '' },
    new_product: { github_org: o.org ?? 'acme', backlog_tool: 'github' },
    draft: { answer: 'already-adopted', drafting_table: 'acme/acme-drafting-table' },
  }, 'user:pat.admin');
  const app = createPortal({
    registry: new InMemoryProductRegistry(), configs: new InMemoryConfigStore(), adminSettings,
    apps: [], inspector: unconfiguredInspector, actor: () => 'unused', devTypedLogin: false,
    isAdmin: () => o.admin ?? true,
    factorySignIn: new FactorySignIn({ factoryUrl, publicUrl }), factoryUrl,
    ...(o.basePath ? { basePath: o.basePath } : {}),
    ...(o.publicUrl ? { publicUrl: o.publicUrl(origin) } : {}),
  });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return { app, base: publicUrl, origin };
}

async function signIn(base: string, origin: string): Promise<string> {
  const start = await fetch(`${base}/auth/factory/start?returnTo=%2Fui%2Fsetup`, { redirect: 'manual' });
  const login = cookieOf(start, 'portal_login');
  const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const cb = new URL(auth.headers.get('location')!);
  const back = await fetch(origin + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: login } });
  const session = cookieOf(back, 'portal_session');
  assert.ok(session, 'factory sign-in creates a portal session');
  return session;
}

const close = (...s: Server[]) => Promise.all(s.map((x) => new Promise<void>((r) => x.close(() => r()))));
const decode = (v: string) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
function formOf(page: string) {
  const action = /<form id="manifest-form" method="post" action="([^"]*)">/.exec(page)?.[1];
  const fields = [...page.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1]!, decode(m[2]!)] as const);
  return { action: action ? decode(action) : '', fields: Object.fromEntries(fields) };
}
// The chat's form post, as a browser sends it from the portal's own page.
const create = (base: string, cookie: string, agent: string, headers: Record<string, string> = { origin: new URL(base).origin }) => fetch(`${base}/ui/setup/github-app/start`, {
  method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams({ agent }),
});

test('Create GitHub App: the factory starts it with the fleet org as the admin, and its manifest goes to GitHub with only the addresses changed that GitHub returns people to', async () => {
  const ff = await fakeFactory();
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    const res = await create(base, cookie, 'flow');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const page = await res.text();
    const starts = ff.calls.filter((c) => c.path.endsWith('/github-app/start'));
    assert.equal(starts.length, 1);
    assert.equal(starts[0]!.path, '/api/v1/keymaster/agents/acme-flow/github-app/start');
    assert.deepEqual(starts[0]!.body, { org: 'acme', permissions: REQUIRED_PERMISSIONS.flow }, 'the start carries the fleet org and Flo\'s minimum permissions');
    assert.match(starts[0]!.auth, /^tok-/, 'the start uses the signed-in admin\'s own factory authorization');

    const form = formOf(page);
    const action = new URL(form.action);
    assert.equal(action.origin + action.pathname, `${GITHUB}/organizations/acme/settings/apps/new`);
    assert.ok(action.searchParams.get('state')?.startsWith('signed.acme-flow.'), 'the signed state stays in the action URL');
    assert.deepEqual(Object.keys(form.fields), ['manifest'], 'the only form field is the manifest');
    const manifest = JSON.parse(form.fields.manifest!) as Record<string, unknown>;
    assert.equal(manifest.redirect_url, `${base}/ui/setup/github-app/callback`);
    // After installing the app GitHub sends the person back to fleet setup. People sign in through the registration app, not through an agent's.
    assert.equal(manifest.setup_url, `${base}/ui/setup?apps=1`);
    assert.equal('callback_urls' in manifest, false);
    const cody = JSON.parse(formOf(await (await create(base, cookie, 'cody')).text()).fields.manifest!) as Record<string, unknown>;
    assert.deepEqual([cody.setup_url, 'callback_urls' in cody], [`${base}/ui/setup?apps=1`, false], 'no agent app signs anyone in');
    assert.deepEqual(manifest.default_permissions, MANIFEST_PERMS.flow, 'the factory\'s minimum permissions are passed through unchanged');
    assert.deepEqual(manifest.default_events, ['pull_request', 'issue_comment']);
    assert.deepEqual(manifest.hook_attributes, { url: `${ff.url}/api/v1/hooks/acme-flow`, active: true });
    assert.equal(manifest.name, 'flow (factory) ab12');
    assert.equal(manifest.url, ff.url);
    assert.match(page, /document\.getElementById\('manifest-form'\)\.submit\(\)/, 'the page sends the form on by itself');
    assert.doesNotMatch(page, /tok-|rt-/, 'no factory authorization reaches the browser');
  } finally { await close(app, ff.server); }
});

test('an agent whose app already exists: the admin goes to the app\'s install page, and the fleet org is chosen for it', async () => {
  const ff = await fakeFactory({ existing: ['acme-cody'] });
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    const res = await create(base, cookie, 'cody');
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), `${GITHUB}/apps/acme-cody-app/installations/new`);
    const chosen = ff.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/keymaster/agents/acme-cody/github-app/installations');
    assert.deepEqual(chosen.map((c) => c.body), [{ orgs: ['acme'] }]);
  } finally { await close(app, ff.server); }
});

test('GitHub\'s return: the code and state go to the factory\'s conversions, then the admin picks repos on the install page', async () => {
  const ff = await fakeFactory();
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    const page = await (await create(base, cookie, 'cody')).text();
    const state = new URL(formOf(page).action).searchParams.get('state')!;
    const code = 'v1.one-time-code-abc123';
    const back = await fetch(`${base}/ui/setup/github-app/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { cookie } });
    assert.equal(back.status, 303);
    assert.equal(back.headers.get('location'), `${GITHUB}/apps/acme-cody-app/installations/new`);
    assert.equal(back.headers.get('cache-control'), 'no-store');
    const text = await back.text();
    assert.ok(!text.includes(code) && !back.headers.get('location')!.includes(code), 'the one-time code is not shown');
    assert.ok(!text.includes('PRIVATE KEY') && !text.includes(FAKE_PEM));
    const conv = ff.calls.filter((c) => c.path === '/api/v1/keymaster/github-app/conversions');
    assert.equal(conv.length, 1);
    assert.deepEqual(conv[0]!.body, { code, state });
    assert.match(conv[0]!.auth, /^tok-/);
    const chosen = ff.calls.filter((c) => c.method === 'POST' && c.path === '/api/v1/keymaster/agents/acme-cody/github-app/installations');
    assert.deepEqual(chosen.map((c) => c.body), [{ orgs: ['acme'] }]);

    // A reload of GitHub's return does not send the single-use code again.
    const again = await fetch(`${base}/ui/setup/github-app/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { cookie } });
    assert.equal(again.status, 400);
    assert.equal(ff.calls.filter((c) => c.path === '/api/v1/keymaster/github-app/conversions').length, 1);
    const againText = await again.text();
    assert.match(againText, /Start it again from fleet setup/);
    assert.ok(!againText.includes(code) && !againText.includes(state), 'neither the code nor the state is shown');
  } finally { await close(app, ff.server); }
});

test('a return the admin did not start in this session is refused in plain words, and nothing is sent to the factory', async () => {
  const ff = await fakeFactory();
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const first = await signIn(base, origin);
    const page = await (await create(base, first, 'flow')).text();
    const state = new URL(formOf(page).action).searchParams.get('state')!;
    const other = await signIn(base, origin);
    const res = await fetch(`${base}/ui/setup/github-app/callback?code=c-1&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { cookie: other } });
    assert.equal(res.status, 400);
    const text = await res.text();
    assert.match(text, /was not started from your fleet setup here/);
    assert.doesNotMatch(text, /HTTP|setup_failed|state_required/);
    assert.equal(ff.calls.filter((c) => c.path.endsWith('/conversions')).length, 0);
  } finally { await close(app, ff.server); }
});

test('a person who is not a fleet admin cannot start, finish or list GitHub Apps', async () => {
  const ff = await fakeFactory();
  const { app, base, origin } = await startPortal(ff.url, { admin: false });
  try {
    const cookie = await signIn(base, origin);
    const res = await create(base, cookie, 'flow');
    assert.equal(res.status, 403);
    assert.match(await res.text(), /Only a fleet admin/);
    const cb = await fetch(`${base}/ui/setup/github-app/callback?code=c&state=s`, { redirect: 'manual', headers: { cookie } });
    assert.equal(cb.status, 403);
    const list = await fetch(`${base}/portal-api/github-apps`, { headers: { cookie } });
    assert.equal(list.status, 403);
    assert.equal(ff.calls.filter((c) => c.path.includes('github-app')).length, 0, 'no GitHub App call reaches the factory');
    const anon = await fetch(`${base}/ui/setup/github-app/start`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ agent: 'flow' }) });
    assert.equal(anon.status, 401);
  } finally { await close(app, ff.server); }
});

test('the factory refusing is said in plain words, with no internal codes or HTTP text', async () => {
  const ff = await fakeFactory({ startStatus: 503 });
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    const res = await create(base, cookie, 'rev');
    assert.equal(res.status, 409, 'an admin has to set that up first');
    const text = await res.text();
    assert.match(text, /not set up to create GitHub Apps yet/);
    assert.doesNotMatch(text, /HTTP|503|github_app_setup_unconfigured|FACTORY_PUBLIC_BASE_URL/);
    const bad = await create(base, cookie, 'nobody');
    assert.equal(bad.status, 409);
    assert.match(await bad.text(), /not one of the six fleet agents/);
  } finally { await close(app, ff.server); }
});

test('the factory refusing the conversion is said in plain words', async () => {
  const ff = await fakeFactory({ conversionStatus: 403 });
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    const state = new URL(formOf(await (await create(base, cookie, 'tessa')).text()).action).searchParams.get('state')!;
    const res = await fetch(`${base}/ui/setup/github-app/callback?code=c-9&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { cookie } });
    assert.equal(res.status, 403);
    const text = await res.text();
    assert.match(text, /The person who started it finishes it/);
    assert.doesNotMatch(text, /HTTP|setup_failed|c-9/);
  } finally { await close(app, ff.server); }
});

test('the GitHub Apps step lists each fleet agent with its state and what to do next', async () => {
  const owner = (o: Record<string, unknown>) => ({ configured: true, owners: [{ org: 'acme', app: 'x', ...o }] });
  const ff = await fakeFactory({
    installs: {
      'acme-archie': owner({ installed: false, error: 'not_installed', installUrl: `${GITHUB}/apps/acme-archie-app/installations/new` }),
      'acme-cody': owner({ installed: true, repositorySelection: 'selected', repositories: ['acme/web'], permissions: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write' } }),
      'acme-rev': owner({ installed: true, repositories: ['acme/web'], permissions: { metadata: 'read', contents: 'read' } }),
      'acme-tessa': { configured: true, owners: [] },
    },
  });
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    const r = await fetch(`${base}/portal-api/github-apps`, { headers: { cookie } });
    assert.equal(r.status, 200);
    const body = await r.json() as { org: string; canCreate: boolean; agents: Array<{ role: string; id: string; state: string; detail: string; installUrl?: string }> };
    assert.equal(body.org, 'acme');
    assert.equal(body.canCreate, true);
    const by = Object.fromEntries(body.agents.map((a) => [a.role, a]));
    assert.deepEqual(body.agents.map((a) => a.role), ROLES);
    assert.equal(by.flow!.state, 'no-app');
    assert.equal(by.archie!.state, 'not-installed');
    assert.equal(by.archie!.installUrl, `${GITHUB}/apps/acme-archie-app/installations/new`);
    assert.equal(by.cody!.state, 'installed');
    assert.equal(by.rev!.state, 'missing-permissions');
    assert.match(by.rev!.detail, /lacks pull_requests:write, issues:write, checks:read, statuses:read/);
    assert.equal(by.tessa!.state, 'not-installed');
    assert.equal(by.tessa!.installUrl, undefined, 'with no install page named, the portal finds it through the factory');
    assert.ok(ff.calls.every((c) => c.method === 'GET'), 'listing makes no factory write');
    assert.doesNotMatch(JSON.stringify(body), /tok-|HTTP/);
  } finally { await close(app, ff.server); }
});

test('under the /fleet base path, the redirect_url and every link carry the base path', async () => {
  const ff = await fakeFactory();
  const { app, base, origin } = await startPortal(ff.url, { basePath: '/fleet' });
  try {
    assert.ok(base.endsWith('/fleet'));
    const cookie = await signIn(base, origin);
    const res = await create(base, cookie, 'thanos');
    assert.equal(res.status, 200);
    const manifest = JSON.parse(formOf(await res.text()).fields.manifest!) as { redirect_url: string };
    assert.equal(manifest.redirect_url, `${origin}/fleet/ui/setup/github-app/callback`);
    const bad = await fetch(`${base}/ui/setup/github-app/callback?code=c&state=unknown`, { redirect: 'manual', headers: { cookie } });
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /href="\/fleet\/ui\/setup\?apps=1"/);
    const outside = await fetch(`${origin}/ui/setup/github-app/start`, { method: 'POST', redirect: 'manual', headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ agent: 'flow' }) });
    assert.equal(outside.status, 404, 'outside the base path nothing is served');
  } finally { await close(app, ff.server); }
});

test('with no fleet GitHub organization saved, nothing is started and the admin is told to save it first', async () => {
  const ff = await fakeFactory();
  const { app, base, origin } = await startPortal(ff.url, { org: '' });
  try {
    const cookie = await signIn(base, origin);
    const res = await create(base, cookie, 'flow');
    assert.equal(res.status, 409);
    assert.match(await res.text(), /Save the fleet&#39;s GitHub organization/);
    const list = await (await fetch(`${base}/portal-api/github-apps`, { headers: { cookie } })).json() as { agents: unknown[]; message: string };
    assert.deepEqual(list.agents, []);
    assert.match(list.message, /Save the fleet's GitHub organization/);
    assert.equal(ff.calls.filter((c) => c.path.includes('github-app')).length, 0);
  } finally { await close(app, ff.server); }
});

test('each agent\'s start carries that agent\'s minimum permissions', async () => {
  const ff = await fakeFactory();
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    for (const role of ROLES) assert.equal((await create(base, cookie, role)).status, 200, role);
    const bodies = Object.fromEntries(ff.calls.filter((c) => c.path.endsWith('/github-app/start')).map((c) => [c.path.split('/')[5]!.replace(/^acme-/, ''), c.body]));
    for (const role of ROLES) assert.deepEqual(bodies[role], { org: 'acme', permissions: (REQUIRED_PERMISSIONS as Record<string, object>)[role] }, role);
  } finally { await close(app, ff.server); }
});

test('a start that does not come from the portal\'s own page is refused before anything is sent to the factory', async () => {
  const ff = await fakeFactory();
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    const none = await create(base, cookie, 'flow', {});
    assert.equal(none.status, 403);
    assert.match(await none.text(), /Start each GitHub App from fleet setup in the portal/);
    assert.equal((await create(base, cookie, 'flow', { origin: 'https://sibling.example' })).status, 403);
    assert.equal((await create(base, cookie, 'flow', { 'sec-fetch-site': 'same-site' })).status, 403);
    const json = await fetch(`${base}/ui/setup/github-app/start`, { method: 'POST', redirect: 'manual', headers: { cookie, origin, 'content-type': 'text/plain' }, body: 'agent=flow' });
    assert.equal(json.status, 403, 'only the chat\'s form post is accepted');
    assert.equal(ff.calls.filter((c) => c.path.endsWith('/github-app/start')).length, 0);
    // A browser that sends no Origin but says the request is from the same origin is accepted.
    assert.equal((await create(base, cookie, 'flow', { 'sec-fetch-site': 'same-origin' })).status, 200);
  } finally { await close(app, ff.server); }
});

test('an action or install page that is not on GitHub is refused, and the admin is not sent there', async () => {
  for (const bad of ['https://evil.example', 'https://github.com@evil.example', 'http://github.com']) {
    const ff = await fakeFactory({ actionBase: bad, installBase: bad, existing: ['acme-cody'] });
    const { app, base, origin } = await startPortal(ff.url);
    try {
      const cookie = await signIn(base, origin);
      const post = await create(base, cookie, 'flow');
      assert.equal(post.status, 409, bad);
      const text = await post.text();
      assert.match(text, /was not understood, so nothing was sent to GitHub/);
      assert.ok(!text.includes('evil.example') && !text.includes('signed.'), 'neither the address nor the state is shown');
      const exists = await create(base, cookie, 'cody');
      assert.equal(exists.status, 409, bad);
      assert.equal(exists.headers.get('location'), null);
      assert.equal(ff.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/installations')).length, 0);
    } finally { await close(app, ff.server); }
  }
});

test('an install page on another host is not listed for the browser to follow', async () => {
  const ff = await fakeFactory({ installs: { 'acme-archie': { configured: true, owners: [{ org: 'acme', installed: false, installUrl: 'https://github.com@evil.example/apps/x/installations/new' }] } } });
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    const body = await (await fetch(`${base}/portal-api/github-apps`, { headers: { cookie } })).json() as { githubOrigin: string; agents: Array<{ role: string; state: string; installUrl?: string }> };
    assert.equal(body.githubOrigin, 'https://github.com');
    const archie = body.agents.find((a) => a.role === 'archie')!;
    assert.equal(archie.state, 'not-installed');
    assert.equal(archie.installUrl, undefined);
  } finally { await close(app, ff.server); }
});

test('a public URL without the /fleet base path is refused: nothing is started', async () => {
  const ff = await fakeFactory();
  const { app, base, origin } = await startPortal(ff.url, { basePath: '/fleet', publicUrl: (o) => o });
  try {
    const cookie = await signIn(base, origin);
    const res = await create(base, cookie, 'flow', { origin });
    assert.equal(res.status, 409);
    assert.match(await res.text(), /does not know its own public address/);
    assert.equal(ff.calls.filter((c) => c.path.endsWith('/github-app/start')).length, 0);
    const list = await (await fetch(`${base}/portal-api/github-apps`, { headers: { cookie } })).json() as { canCreate: boolean; message: string };
    assert.equal(list.canCreate, false);
    assert.match(list.message, /does not know its own public address/);
  } finally { await close(app, ff.server); }
});

test('a public URL on plain http away from this machine is refused', async () => {
  const ff = await fakeFactory();
  const { app, base, origin } = await startPortal(ff.url, { publicUrl: () => 'http://portal.example' });
  try {
    const cookie = await signIn(base, origin);
    const res = await create(base, cookie, 'flow', { origin: 'http://portal.example' });
    assert.equal(res.status, 409);
    assert.equal(ff.calls.filter((c) => c.path.endsWith('/github-app/start')).length, 0);
  } finally { await close(app, ff.server); }
});

// The seventh app (docs/github-repo-setup.md): it belongs to no agent.
const register = (base: string, cookie: string, origin = new URL(base).origin) => fetch(`${base}/ui/setup/registration-app/start`, {
  method: 'POST', redirect: 'manual', headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' }, body: '',
});
const registrationRow = async (base: string, cookie: string) => (await (await fetch(`${base}/portal-api/github-apps`, { headers: { cookie } })).json() as { registration?: Record<string, any> }).registration;

test('the registration app: created with the factory\'s manifest unchanged, installed on all repositories, and what GitHub left out is said', async () => {
  const ff = await fakeFactory({ missingPermissions: ['installation_repositories'] });
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    assert.equal((await registrationRow(base, cookie))!.state, 'no-app');
    assert.equal((await register(base, cookie, 'https://evil.example')).status, 403, 'only from the portal\'s own page');
    const res = await register(base, cookie);
    assert.equal(res.status, 200);
    const form = formOf(await res.text());
    assert.equal(new URL(form.action).pathname, '/organizations/acme/settings/apps/new');
    assert.deepEqual(JSON.parse(form.fields.manifest!), { name: 'registration', redirect_url: `${base}/ui/setup/registration-app/callback` });
    const state = new URL(form.action).searchParams.get('state')!;
    const back = await fetch(`${base}/ui/setup/registration-app/callback?code=one-time&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { cookie } });
    const text = await back.text();
    assert.equal(back.status, 200, text);
    assert.match(text, /choose <strong>All repositories<\/strong>/);
    assert.match(text, /href="https:\/\/github\.com\/apps\/acme-registration\/installations\/new"/);
    assert.match(text, /created the registration app without GitHub App installation repository access[^<]*Read and write/);
    assert.match(text, /href="https:\/\/github\.com\/organizations\/acme\/settings\/apps\/acme-registration\/permissions"/);
    const row = (await registrationRow(base, cookie))!;
    assert.deepEqual([row.state, row.installUrl, row.missing.url], ['created', 'https://github.com/apps/acme-registration/installations/new', 'https://github.com/organizations/acme/settings/apps/acme-registration/permissions']);
    // The state and the code are for once.
    const again = await fetch(`${base}/ui/setup/registration-app/callback?code=one-time&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { cookie } });
    assert.equal(again.status, 400);
  } finally { await close(app, ff.server); }
});

test('the registration app: the factory\'s refusals are said in plain words, and only a fleet admin creates it', async () => {
  for (const [at, error, said] of [
    ['start', 'sign_in_system_missing', /does not allow the GitHub sign-in yet/], ['start', 'registration_app_exists', /already has a registration app/],
    ['conversions', 'owner_mismatch', /did not create the app under the fleet(?:&#39;|')s organization/], ['conversions', 'too_many_permissions', /may do more than the registration app may/],
  ] as const) {
    const ff = await fakeFactory({ registrationRefusal: { at, error } });
    const { app, base, origin } = await startPortal(ff.url);
    try {
      const cookie = await signIn(base, origin);
      let res = await register(base, cookie);
      if (at === 'conversions') {
        const state = new URL(formOf(await res.text()).action).searchParams.get('state')!;
        res = await fetch(`${base}/ui/setup/registration-app/callback?code=c&state=${encodeURIComponent(state)}`, { redirect: 'manual', headers: { cookie } });
      }
      assert.equal(res.status, 409, error);
      assert.match(await res.text(), said);
    } finally { await close(app, ff.server); }
  }
  const ff = await fakeFactory();
  const { app, base, origin } = await startPortal(ff.url, { admin: false });
  try {
    const cookie = await signIn(base, origin);
    assert.equal((await register(base, cookie)).status, 403);
    assert.ok(!ff.calls.some((c) => c.path.includes('registration-app')));
  } finally { await close(app, ff.server); }
});

test('an app that was deleted on GitHub reads as no app, so it is created again', async () => {
  const ff = await fakeFactory({ installs: { 'acme-cody': { configured: true, owners: [{ org: 'acme', installed: false, deleted: true, error: 'app_deleted' }] } } });
  const { app, base, origin } = await startPortal(ff.url);
  try {
    const cookie = await signIn(base, origin);
    const rows = (await (await fetch(`${base}/portal-api/github-apps`, { headers: { cookie } })).json() as { agents: Array<{ role: string; state: string; detail: string }> }).agents;
    const cody = rows.find((r) => r.role === 'cody')!;
    assert.deepEqual([cody.state, cody.detail], ['no-app', 'Its GitHub App was deleted on GitHub. Create it again; the new one takes its place.']);
    assert.equal((await create(base, cookie, 'cody')).status, 200, 'the factory starts a new one');
  } finally { await close(app, ff.server); }
});

test('a chosen prefix names all seven apps; without one the factory names them', async () => {
  for (const prefix of ['fl', '']) {
    const ff = await fakeFactory();
    const { app, base, origin } = await startPortal(ff.url, { prefix });
    try {
      const cookie = await signIn(base, origin);
      for (const role of ROLES) assert.equal((await create(base, cookie, role)).status, 200, role);
      assert.equal((await register(base, cookie)).status, 200);
      const names = ff.calls.filter((c) => c.path.endsWith('/start')).map((c) => (c.body as { name?: string }).name);
      assert.deepEqual(names, prefix ? ['fl-flo', 'fl-archie', 'fl-cody', 'fl-rev', 'fl-tessa', 'fl-thanos', 'fl-registration'] : Array(7).fill(undefined));
      if (!prefix) assert.ok(ff.calls.every((c) => !c.body || !('name' in (c.body as object))));
    } finally { await close(app, ff.server); }
  }
});

test('the prefix is letters, digits and hyphens, and short enough for the registration app\'s name', async () => {
  const store = new InMemoryAdminSettingsStore();
  for (const ok of ['fl', 'bcl-fleet', '7', 'a'.repeat(21), '']) {
    assert.equal((await store.put({ github_app_prefix: ok }, 'admin')).github_app_prefix, ok);
  }
  assert.ok(`${'a'.repeat(21)}-registration`.length <= 34);
  for (const bad of ['-fl', 'fl flo', 'fl_x', 'fl.x', 'a'.repeat(22)]) {
    await assert.rejects(store.put({ github_app_prefix: bad }, 'admin'), /GitHub App name prefix/, bad);
  }
  const form = settingsFromForm(new URLSearchParams({ company_name: 'Acme', github_app_prefix: 'fl' }));
  assert.equal(form.github_app_prefix, 'fl');
  assert.match(adminSettingsPage({ settings: form }), /name="github_app_prefix" value="fl"/);
});
