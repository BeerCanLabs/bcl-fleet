// A product's repo is created, and the fleet's GitHub Apps are added to it, with the GitHub authorization of the person who
// asks (docs/github-repo-setup.md). The factory is a fake that keeps to the contract in that document. All values are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { REQUIRED_PERMISSIONS, SETUP_PERMISSIONS } from '../src/github/identities.ts';
import { githubAuthorizeUrl, githubSsoUrl } from '../src/setup/github-urls.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { MemorySessionStore, SESSION_COOKIE } from '../src/session.ts';
import { FairUse } from '../src/fair-use.ts';
import { FactoryReadiness } from '../src/setup/factory-readiness.ts';
import { PENDING_TTL_MS } from '../src/setup/github-app-create.ts';
import { GitHubRepoSetup, RESULT_TTL_MS } from '../src/setup/github-repo-setup.ts';
import { wokenWith } from './helpers/woken-with.ts';

const ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];
const NAMES = ['Flo', 'Archie', 'Cody', 'Rev', 'Tessa', 'Thanos'];
const CHALLENGE = createHash('sha256').update('verifier').digest('base64url');
const PERMISSIONS = { ...REQUIRED_PERMISSIONS.flow, ...SETUP_PERMISSIONS.flow };

interface Opts {
  offers?: boolean | 'not-ready';
  /** What the factory answers when GitHub's code comes back. */
  finish?: { status: number; body: Record<string, unknown> } | null;
  /** Changes the address the factory sends the person to. */
  authorize?: (u: URL) => void;
  who?: string;
  fairUse?: FairUse;
  /** How long a page may wait for the factory. */
  setupLimitMs?: number;
}

async function world(o: Opts = {}) {
  const installed = Object.fromEntries(ROLES.map((r) => [r, [] as string[]])) as Record<string, string[]>;
  const notOnOrg = new Set<string>();
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const wakes: Array<Record<string, any>> = [];
  /** Runs before the factory answers a call, so that a test can hold it or change something meanwhile. */
  const hook: { before?: (path: string) => unknown } = {};
  const factory = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://factory.test');
    const reply = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : undefined;
    calls.push({ method: req.method!, path: u.pathname, body });
    await hook.before?.(u.pathname);
    if (u.pathname === '/api/v1/whoami') return reply(200, { actor: String(req.headers.authorization).replace('Bearer tok-', 'user:') });
    if (u.pathname === '/api/v1/registry/agents') return reply(200, ROLES.map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' })));
    if (u.pathname.endsWith('/wake')) { wakes.push(wokenWith(body.input)); return reply(202, { runId: `run-${wakes.length}`, state: 'STARTING' }); }
    if (u.pathname.startsWith('/api/v1/runs/')) return reply(200, { state: 'WORKING' });
    const inst = /agents\/acme-([a-z]+)\/github-app\/installations$/.exec(u.pathname);
    if (inst) {
      const app = `acme-${inst[1]}-app`;
      const row = { org: 'acme', app, installUrl: `https://github.com/apps/${app}/installations/new`, permissions: PERMISSIONS };
      return reply(200, { configured: true, owners: [notOnOrg.has(inst[1]!) ? { ...row, installed: false, error: 'not_installed' } : { ...row, installed: true, repositorySelection: 'selected', repositories: installed[inst[1]!] }] });
    }
    if (o.offers && u.pathname === '/api/v1/keymaster/agents/acme-flow/github-app/repo-setup') return reply(200, { ready: o.offers === true });
    if (o.offers && u.pathname.endsWith('/github-app/repo-setup/start')) {
      const state = `signed-${calls.length}`;
      const to = new URL('https://github.com/login/oauth/authorize');
      for (const [k, v] of Object.entries({ client_id: 'Iv1.made-up', redirect_uri: body.redirectUri, state, code_challenge: CHALLENGE, code_challenge_method: 'S256' })) to.searchParams.set(k, v);
      o.authorize?.(to);
      return reply(200, { authorizeUrl: to.toString(), state });
    }
    if (o.offers && u.pathname === '/api/v1/keymaster/github-app/repo-setup/finish') {
      if (o.finish === null) return void req.socket.destroy();
      if (o.finish) return reply(o.finish.status, o.finish.body);
      const start = calls.findLast((c) => c.path.endsWith('/repo-setup/start'))!.body;
      for (const r of ROLES) installed[r]!.push(start.repo);
      return reply(200, { repo: start.repo, login: 'pat-example', createdNow: Boolean(start.create), madeEarlier: false, admin: true, apps: start.apps.map((agentId: string) => ({ agentId, result: 'added' })) });
    }
    return reply(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => factory.listen(0, '127.0.0.1', r));
  const factoryUrl = `http://127.0.0.1:${(factory.address() as AddressInfo).port}`;

  const registry = new InMemoryProductRegistry();
  const sessions = new MemorySessionStore();
  const settings = new InMemoryAdminSettingsStore();
  await settings.put({
    company_name: 'Acme', cloud: { target: 'aws', region: 'us-east-1', environment: '' }, new_product: { github_org: 'acme', backlog_tool: 'github' },
    draft: { answer: 'already-adopted', drafting_table: 'acme/table' }, repo_creation: { who: o.who ?? 'any-product-team' },
  }, 'user:boss');
  const people = Object.fromEntries((['pat', 'lee', 'outsider'] as const).map((p) =>
    [p, sessions.create(`user:${p}`, { accessToken: `tok-${p}`, clientId: 'c', tokenEndpoint: `${factoryUrl}/token`, resource: `${factoryUrl}/api` }).id]));
  const server = createPortal({
    registry, configs: new InMemoryConfigStore(), adminSettings: settings, sessions, apps: [], inspector: unconfiguredInspector, actor: () => 'tester',
    factoryUrl, publicUrl: 'https://portal.test', isAdmin: () => false,
    ...(o.fairUse ? { fairUse: o.fairUse } : {}), ...(o.setupLimitMs ? { setupLimitMs: o.setupLimitMs } : {}),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  type Who = 'pat' | 'lee' | 'outsider';
  const send = async (as: Who | null, method: string, path: string, body?: string, type = 'application/json') => {
    const res = await fetch(base + path, {
      method, redirect: 'manual', headers: { ...(as ? { cookie: `${SESSION_COOKIE}=${people[as]}` } : {}), origin: 'https://portal.test', 'content-type': type }, ...(body === undefined ? {} : { body }),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* a page */ }
    return { status: res.status, text, json, to: res.headers.get('location') ?? '', cache: res.headers.get('cache-control'), referrer: res.headers.get('referrer-policy') };
  };
  const save = (more: object = {}) => send('pat', 'POST', '/portal-api/products', JSON.stringify({ name: 'Widget Shop', kind: 'new', repos: [], techLead: 'user:pat', pm: 'user:pat', ...more }));
  const page = (as: Who = 'pat') => send(as, 'GET', '/ui/products/widget-shop/github');
  const press = (action: string, as: Who = 'pat') => send(as, 'POST', '/ui/products/widget-shop/github', new URLSearchParams({ action }).toString(), 'application/x-www-form-urlencoded');
  const callback = (state: string, as: Who | null = 'pat', code = 'one-time-code') => send(as, 'GET', `/ui/setup/github-repo/callback?${code ? `code=${code}` : 'error=access_denied'}&state=${encodeURIComponent(state)}`);
  /** Back from GitHub, and on to the page the portal then sends the person to. */
  const back = async (state: string, as: Who | null = 'pat', code = 'one-time-code') => {
    const first = await callback(state, as, code);
    assert.equal(first.referrer, 'no-referrer');
    if (first.status !== 303) return first;
    assert.equal(first.to, '/ui/products/widget-shop/github');
    assert.equal(first.cache, 'no-store');
    return send(as, 'GET', first.to);
  };
  const go = async () => { const r = await press('github'); assert.equal(r.status, 303, r.text); return new URL(r.to).searchParams.get('state')!; };
  const asked = (end: string) => calls.filter((c) => c.path.endsWith(end));
  return { installed, notOnOrg, calls, wakes, hook, settings, registry, save, page, press, callback, back, go, asked, send, close: () => { server.close(); factory.close(); factory.closeAllConnections(); } };
}
type World = Awaited<ReturnType<typeof world>>;
const withWorld = (name: string, o: Opts, body: (w: World) => Promise<void>) =>
  test(name, async () => { const w = await world(o); try { await body(w); } finally { w.close(); } });

withWorld('a new product: the person creates the repo with one authorization, the apps are added, and then Flo starts', { offers: true }, async (w) => {
  const saved = await w.save();
  assert.deepEqual([saved.status, saved.json.flowRun, saved.json.githubStepUrl], [201, null, '/ui/products/widget-shop/github'], saved.text);
  assert.equal(w.wakes.length, 0, 'Flo waits for the repo');
  assert.match((await w.send('pat', 'GET', '/ui/products/widget-shop')).text, /has no repo yet\. <a href="\/ui\/products\/widget-shop\/github">/);
  const page = await w.page();
  assert.match(page.text, /acme\/widget-shop is created \(private\)/);
  for (const n of NAMES) assert.ok(page.text.includes(n));

  const state = await w.go();
  const start = w.asked('/repo-setup/start')[0]!.body;
  assert.deepEqual([start.repo, start.apps, start.redirectUri], ['acme/widget-shop', ROLES.map((r) => `acme-${r}`), 'https://portal.test/ui/setup/github-repo/callback']);
  const done = await w.back(state);
  assert.equal(done.status, 200, done.text);
  assert.match(done.text, /acme\/widget-shop is created\. You are its admin\. GitHub account: pat-example\. Flo now sets up the rest/);
  assert.equal(done.cache, 'no-store');
  assert.deepEqual(w.asked('/repo-setup/finish')[0]!.body, { code: 'one-time-code', state });
  assert.equal(w.wakes.length, 1);
  // The mark on the repo is the one Flo is given, so she knows the repo as this product's.
  assert.deepEqual(start.create.topics, ['fleet-created', `fleet-made-${w.wakes[0]!.onboarding.mark}`]);
  for (const secret of ['one-time-code', state]) {
    assert.ok(!JSON.stringify([w.wakes, await w.registry.list()]).includes(secret), 'neither an agent nor the product gets it');
    assert.ok(!done.text.includes(secret));
  }
  const mark = w.wakes[0]!.onboarding.mark;
  assert.ok(![saved.text, page.text, done.text].some((t) => t.includes(mark)));
  // Once only.
  assert.equal((await w.back(state)).status, 400);
  assert.equal(w.asked('/repo-setup/finish').length, 1);
});

withWorld('an existing repo: only the apps are added, nothing is created and Flo is not started', { offers: true }, async (w) => {
  const saved = await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  assert.equal(saved.json.repoQuestion.kind, 'prove');
  assert.equal(saved.json.githubStepUrl, '/ui/products/widget-shop/github');
  w.installed.flow!.push('acme/old-shop');
  assert.match((await w.page()).text, /Flo: on the repo.*Cody: <a href="https:\/\/github\.com\/apps\/acme-cody-app\/installations\/new">add the repo on GitHub/s);
  const done = await w.back(await w.go());
  assert.equal(done.status, 200, done.text);
  assert.equal(w.asked('/repo-setup/start')[0]!.body.create, undefined);
  assert.equal(w.wakes.length, 0);
  assert.match((await w.page()).text, /All six GitHub Apps are on acme\/old-shop/);
});

for (const offers of [undefined, 'not-ready'] as const) {
  withWorld(`a factory that ${offers ? 'is not ready for it' : 'does not offer it'}: Flo creates the repo as before, and each missing app has a link`, { offers }, async (w) => {
    const saved = await w.save();
    assert.equal(saved.json.githubStepUrl, undefined);
    assert.equal(w.wakes.length, 1);
    await w.registry.claimRepo('widget-shop', 'acme/widget-shop');
    w.notOnOrg.add('rev');
    w.installed.tessa!.push('acme/widget-shop');
    const page = (await w.page()).text;
    assert.doesNotMatch(page, /name="action"/);
    assert.match(page, /Tessa: on the repo/);
    assert.match(page, /Rev: not installed on the organization yet; an organization owner/);
    assert.match(page, /your organization has turned off adding repos for repo admins/);
    // Read again each time: a finished one has no link any more.
    w.installed.cody!.push('acme/widget-shop');
    assert.match((await w.page()).text, /Cody: on the repo/);
    assert.equal(w.asked('/repo-setup/start').length, 0);
  });
}

for (const [error, said] of [
  ['may_not_create', /GitHub does not let you create a repo in acme/],
  ['not_repo_admin', /You are not an admin of acme\/widget-shop/],
  ['sso_required', /acme asks for single sign-on.*href="https:\/\/github\.com\/orgs\/acme\/sso\?authorization_request=x"/s],
  ['app_lacks_permission', /does not have the permissions for this step/],
  ['<b>new</b>', /The factory could not finish this step/],
] as const) {
  withWorld(`GitHub refuses (${error}): it is said plainly, Flo is not started, and the person can try again`,
    { offers: true, finish: { status: 409, body: { error, message: 'detail-from-factory', ssoUrl: 'https://github.com/orgs/acme/sso?authorization_request=x' } } }, async (w) => {
      await w.save();
      const r = await w.back(await w.go());
      assert.equal(r.status, 200);
      assert.match(r.text, said);
      assert.doesNotMatch(r.text, /is created\.|You are its admin/);
      assert.doesNotMatch(r.text, /detail-from-factory|<b>new/);
      assert.equal(w.wakes.length, 0);
      await w.go();
      // Someone who may not create repos lets Flo do it.
      assert.equal((await w.press('flo')).status, 303);
      assert.equal(w.wakes.length, 1);
    });
}

withWorld('the organization turned off adding repos for repo admins: the repo is there, and what is left is shown', { offers: true,
  finish: { status: 200, body: { repo: 'acme/widget-shop', createdNow: true, apps: ROLES.map((r) => ({ agentId: `acme-${r}`, result: r === 'flow' ? 'added' : 'refused' })) } } }, async (w) => {
  await w.save();
  const r = await w.back(await w.go());
  assert.match(r.text, /Flo: added.*Cody: GitHub refused.*What is left.*Cody: <a href="https:\/\/github\.com\/apps\/acme-cody-app\/installations\/new">/s);
  assert.equal(w.wakes.length, 1, 'an app that is missing does not hold up the setup');
});

withWorld('Flo is not started before her own app is on the new repo, and the step can be done again', { offers: true,
  finish: { status: 200, body: { repo: 'acme/widget-shop', createdNow: true, apps: [{ agentId: 'acme-flow', result: 'refused' }, { agentId: 'someone-else', result: 'added' }] } } }, async (w) => {
  await w.save();
  const r = await w.back(await w.go());
  assert.match(r.text, /Flo: GitHub refused.*Cody: not known.*Flo starts once her app is on the repo/s);
  assert.doesNotMatch(r.text, /someone-else/);
  assert.equal(w.wakes.length, 0);
  await w.go();
});

withWorld('the repo is there already and is not this product\'s: Flo meets it and the team is asked, as before', { offers: true, finish: { status: 409, body: { error: 'repo_exists' } } }, async (w) => {
  await w.save();
  const r = await w.back(await w.go());
  assert.match(r.text, /already exists and was not made for this product.*\/ui\/setup\/product\?repo=widget-shop/s);
  assert.equal(w.wakes.length, 1);
});

withWorld('after another name is chosen, the person creates the repo under that name', { offers: true }, async (w) => {
  await w.save();
  const r = await w.send('pat', 'POST', '/portal-api/products/widget-shop/repo', JSON.stringify({ action: 'rename', repoName: 'widget-app' }));
  assert.deepEqual([r.status, r.json.githubStepUrl, w.wakes.length], [200, '/ui/products/widget-shop/github', 0], r.text);
  assert.match((await w.send('pat', 'GET', '/ui/products/widget-shop')).text, /Create its repo on GitHub/);
  assert.equal((await w.back(await w.go())).status, 200);
  assert.equal(w.asked('/repo-setup/start')[0]!.body.repo, 'acme/widget-app');
  assert.equal(w.wakes[0]!.onboarding.repo, 'acme/widget-app');
});

withWorld('a factory that does not answer, or answers about another repo or app, is not taken for a success', { offers: true, finish: null }, async (w) => {
  await w.save();
  const r = await w.back(await w.go());
  assert.equal(r.status, 200);
  assert.match(r.text, /it is not known what was done/);
  assert.equal(w.wakes.length, 0);
});
withWorld('an answer about another repo is refused', { offers: true, finish: { status: 200, body: { repo: 'acme/other', createdNow: true, apps: [] } } }, async (w) => {
  await w.save();
  assert.match((await w.back(await w.go())).text, /answered about another repo, so nothing was recorded/);
  assert.equal((await w.registry.get('widget-shop'))!.repoSetups, undefined);
  assert.equal(w.wakes.length, 0);
});

withWorld('only the person who started it finishes it, and only the team starts it', { offers: true }, async (w) => {
  await w.save();
  assert.equal((await w.page('outsider')).status, 404);
  assert.equal((await w.press('github', 'outsider')).status, 404);
  const state = await w.go();
  for (const as of ['lee', 'outsider'] as const) assert.equal((await w.back(state, as)).status, 400);
  const anon = await w.back(state, null);
  assert.equal(anon.status, 401);
  assert.doesNotMatch(anon.text, /one-time-code/);
  assert.equal((await w.back('made-up')).status, 400);
  assert.equal(w.asked('/repo-setup/finish').length, 0);
  // Saying no on GitHub changes nothing.
  assert.match((await w.back(state, 'pat', '')).text, /not given your authorization, so nothing was changed/);
  assert.equal(w.asked('/repo-setup/finish').length, 0);
  assert.equal((await w.send('pat', 'POST', '/ui/products/widget-shop/github', '{"action":"github"}')).status, 409, 'only the page\'s own form');
});

withWorld('the company\'s rule about who may create repos holds here too', { offers: true, who: 'fleet-admins' }, async (w) => {
  await w.registry.register({ name: 'Widget Shop', kind: 'new', repos: [], techLead: 'user:pat', pm: 'user:pat' });
  assert.equal((await w.page()).status, 403);
  for (const a of ['github', 'flo']) assert.equal((await w.press(a)).status, 403);
  assert.deepEqual([w.wakes.length, w.asked('/repo-setup/start').length], [0, 0]);
});

for (const [name, change] of [
  ['another site', (u: URL) => { u.hostname = 'github.example'; }], ['another page', (u: URL) => { u.pathname = '/login'; }],
  ['another return address', (u: URL) => { u.searchParams.set('redirect_uri', 'https://else.test/'); }], ['a scope', (u: URL) => { u.searchParams.set('scope', 'repo'); }],
  ['no PKCE', (u: URL) => { u.searchParams.delete('code_challenge'); }], ['another state', (u: URL) => { u.searchParams.set('state', 'x'); }],
] as const) {
  withWorld(`the person is not sent to GitHub with ${name}`, { offers: true, authorize: change }, async (w) => {
    await w.save();
    const r = await w.press('github');
    assert.deepEqual([r.status, r.to], [502, '']);
  });
}

test('the GitHub addresses are pinned', () => {
  assert.equal(githubAuthorizeUrl('nonsense', 'https://github.com', { state: 's', redirectUri: 'https://p.test/' }), '');
  assert.equal(githubSsoUrl('https://github.com/orgs/other/sso', 'https://github.com', 'acme'), '');
  assert.equal(githubSsoUrl('https://evil.test/orgs/acme/sso', 'https://github.com', 'acme'), '');
});

const FINISH = '/repo-setup/finish';
const CREATE_ANSWER = (more: object = {}) => ({ status: 200, body: { repo: 'acme/widget-shop', login: 'pat-example', createdNow: true, admin: true, apps: ROLES.map((r) => ({ agentId: `acme-${r}`, result: 'added' })), ...more } });

// Everything is looked at again before GitHub's code is used.
for (const [name, change, said] of [
  ['the person left the team', async (w: World) => { await w.registry.repairTeam('widget-shop', { pm: 'user:lee', techLead: 'user:lee', team: [{ id: 'user:lee', role: 'product_owner' }] }); }, null],
  ['the repo became another product\'s', async (w: World) => {
    await w.registry.register({ name: 'Other', kind: 'new', repos: [], techLead: 'user:lee', pm: 'user:lee' });
    await w.registry.claimRepo('other', 'acme/widget-shop');
  }, /acme\/widget-shop/],
  ['Flo was started', async (w: World) => { assert.equal((await w.press('flo')).status, 303); }, /Flo is working on this product now, so nothing was changed/],
] as const) {
  withWorld(`the code is not used when, meanwhile, ${name}`, { offers: true }, async (w) => {
    await w.save();
    const state = await w.go();
    await change(w);
    const wakes = w.wakes.length;
    const r = await w.back(state);
    if (said) assert.match(r.text, said); else assert.equal(r.status, 404);
    assert.equal(w.asked(FINISH).length, 0, 'the factory never gets the code');
    assert.equal(w.wakes.length, wakes);
    assert.equal((await w.callback(state)).status, 400, 'and it cannot be used later');
  });
}

withWorld('the code is not used when the company no longer lets the person create repos', { offers: true }, async (w) => {
  await w.save();
  const state = await w.go();
  const { updated: _, ...now } = (await w.settings.get())!;
  await w.settings.put({ ...now, repo_creation: { who: 'fleet-admins' } }, 'user:boss');
  assert.equal((await w.back(state)).status, 403);
  assert.equal(w.asked(FINISH).length, 0);
});

withWorld('a rename while the person is at GitHub: the old repo is not created', { offers: true }, async (w) => {
  await w.save();
  const state = await w.go();
  const r = await w.send('pat', 'POST', '/portal-api/products/widget-shop/repo', JSON.stringify({ action: 'rename', repoName: 'widget-app' }));
  assert.equal(r.status, 200, r.text);
  assert.equal((await w.callback(state)).status, 400, 'the started step is gone');
  assert.deepEqual([w.asked(FINISH).length, w.wakes.length], [0, 0]);
});

withWorld('a repo name that changed in any other way: the old repo is not created', { offers: true }, async (w) => {
  await w.save();
  const state = await w.go();
  await w.registry.recordRepo('widget-shop', { repoName: 'widget-app' });
  assert.match((await w.back(state)).text, /repo was changed while you were at GitHub, so nothing was done there/);
  assert.deepEqual([w.asked(FINISH).length, w.wakes.length], [0, 0]);
});

withWorld('while the repo is being created, Flo is not started, the name stays, and she starts once afterwards', { offers: true }, async (w) => {
  await w.save();
  const state = await w.go();
  let during: Array<{ status: number }> = [];
  w.hook.before = async (path) => {
    if (!path.endsWith(FINISH)) return;
    during = [await w.press('flo'), await w.press('github'), await w.send('pat', 'POST', '/portal-api/products/widget-shop/repo', JSON.stringify({ action: 'rename', repoName: 'widget-app' }))];
    assert.equal(w.wakes.length, 0);
  };
  const r = await w.back(state);
  assert.deepEqual(during.map((d) => d.status), [409, 409, 409]);
  assert.match(r.text, /Flo now sets up the rest/);
  assert.equal(w.wakes.length, 1);
  assert.equal(w.wakes[0]!.onboarding.repo, 'acme/widget-shop');
});

withWorld('Flo is not started a second time on an old answer', { offers: true }, async (w) => {
  await w.save();
  // The first press has read the product and is still being checked. The second one starts Flo meanwhile.
  const look = w.registry.productForRepo.bind(w.registry);
  let second: Promise<{ status: number }> | undefined;
  w.registry.productForRepo = async (repo) => {
    if (!second) await (second = w.press('flo'));
    return look(repo);
  };
  assert.equal((await w.press('flo')).status, 303);
  assert.equal((await second!).status, 303);
  assert.equal(w.wakes.length, 1);
});

withWorld('someone started Flo while the code was used: she is not started again', { offers: true }, async (w) => {
  await w.save();
  const state = await w.go();
  w.hook.before = async (path) => {
    if (path.endsWith(FINISH)) await w.registry.recordFlowRun('widget-shop', { runId: 'run-other', state: 'running', progress: 'Working', startedBy: 'user:pat' });
  };
  await w.back(state);
  assert.equal(w.wakes.length, 0);
});

withWorld('Flo is started before the apps are read, and a slow finish leaves the links their full time', { offers: true, setupLimitMs: 600,
  finish: CREATE_ANSWER({ apps: ROLES.map((r) => ({ agentId: `acme-${r}`, result: r === 'cody' ? 'refused' : 'added' })) }) }, async (w) => {
  await w.save();
  const state = await w.go();
  w.hook.before = (path) => (path.endsWith(FINISH) ? new Promise((r) => setTimeout(r, 900)) : undefined);
  assert.equal((await w.callback(state)).status, 303);
  assert.equal(w.wakes.length, 1, 'she is started in the same request, before the page with the links is asked for');
  assert.match((await w.page()).text, /What is left on acme\/widget-shop:.*Cody: <a href="https:\/\/github\.com\/apps\/acme-cody-app\/installations\/new">/s);
});

/** The setup alone, against a factory that takes `slowMs` to finish. */
async function alone(slowMs: number, finishTimeoutMs?: number) {
  let clock = 0;
  const sessions = new MemorySessionStore();
  const factoryUrl = 'http://factory.test';
  const made = sessions.create('user:pat', { accessToken: 'tok-pat', clientId: 'c', tokenEndpoint: `${factoryUrl}/token`, resource: `${factoryUrl}/api` });
  const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const factory = new FactoryReadiness({ factoryUrl, sessions, timeoutMs: 40, fetch: (async (input: string | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/v1/registry/agents') return answer(ROLES.map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' })));
    if (path.endsWith('/start')) {
      const to = new URL('https://github.com/login/oauth/authorize');
      for (const [k, v] of Object.entries({ client_id: 'x', redirect_uri: JSON.parse(String(init!.body)).redirectUri, state: 'signed', code_challenge: CHALLENGE, code_challenge_method: 'S256' })) to.searchParams.set(k, v);
      return answer({ authorizeUrl: to.toString(), state: 'signed' });
    }
    await new Promise<void>((done, fail) => {
      const t = setTimeout(done, slowMs);
      init?.signal?.addEventListener('abort', () => { clearTimeout(t); fail(init.signal!.reason); });
    });
    return answer(CREATE_ANSWER().body);
  }) as typeof fetch });
  const setup = new GitHubRepoSetup({ factory, publicBase: 'https://portal.test', now: () => clock, ...(finishTimeoutMs ? { finishTimeoutMs } : {}) });
  const started = await setup.start(made, { productId: 'widget-shop', repo: 'acme/widget-shop', create: { visibility: 'private', description: '', topics: [] } as never });
  assert.equal(started.kind, 'go', JSON.stringify(started));
  return { setup, session: made, other: sessions.create('user:pat'), wait: (ms: number) => { clock += ms; } };
}

test('finish has its own, longer time limit than the other calls to the factory', async () => {
  const a = await alone(150);
  assert.equal((await a.setup.finish(a.session, a.setup.take(a.session, 'signed')!, { code: 'c', state: 'signed' })).kind, 'done');
  const b = await alone(150, 50);
  assert.equal((await b.setup.finish(b.session, b.setup.take(b.session, 'signed')!, { code: 'c', state: 'signed' })).kind, 'problem');
});

test('a started step and its result belong to one session and end by themselves', async () => {
  const a = await alone(1);
  assert.equal(a.setup.waiting(a.other, 'signed'), null);
  a.wait(PENDING_TTL_MS + 1);
  assert.equal(a.setup.waiting(a.session, 'signed'), null);
  a.setup.keep(a.session, 'widget-shop', { finish: { kind: 'problem', message: 'x' } });
  assert.ok(a.setup.outcome(a.session, 'widget-shop'));
  assert.equal(a.setup.outcome(a.other, 'widget-shop'), undefined);
  assert.equal(a.setup.outcome(a.session, 'other'), undefined);
  a.wait(RESULT_TTL_MS + 1);
  assert.equal(a.setup.outcome(a.session, 'widget-shop'), undefined);
});

for (const [name, more, yes, no] of [
  ['made in an earlier try', { createdNow: false, madeEarlier: true }, /was created for this product in an earlier try\. You are its admin\./, /is created\./],
  ['not known to be the person\'s to manage', { admin: undefined }, /acme\/widget-shop is created\. GitHub account/, /You are its admin/],
  ['neither made now nor earlier', { createdNow: false, admin: false }, /This is what happened on acme\/widget-shop\./, /is created\.|earlier try|You are its admin/],
] as const) {
  withWorld(`the page says what is known about a repo that is ${name}`, { offers: true, finish: CREATE_ANSWER(more) }, async (w) => {
    await w.save();
    const r = await w.back(await w.go());
    assert.match(r.text, yes);
    assert.doesNotMatch(r.text, no);
  });
}

withWorld('the GitHub account that was used is shown and kept on the product', { offers: true }, async (w) => {
  await w.save();
  assert.match((await w.back(await w.go())).text, /GitHub account: pat-example\./);
  const [kept, ...more] = (await w.registry.get('widget-shop'))!.repoSetups!;
  assert.equal(more.length, 0);
  assert.deepEqual({ ...kept, at: '' }, { repo: 'acme/widget-shop', by: 'user:pat', githubLogin: 'pat-example', at: '', createdNow: true, apps: NAMES.map((name) => ({ name, result: 'added' })) });
  assert.ok(Date.parse(kept!.at));
});
withWorld('an account name that is not one is neither shown nor kept', { offers: true, finish: CREATE_ANSWER({ login: '<b>pat</b>' }) }, async (w) => {
  await w.save();
  assert.match((await w.back(await w.go())).text, /did not say which GitHub account was used/);
  assert.equal((await w.registry.get('widget-shop'))!.repoSetups![0]!.githubLogin, undefined);
});

withWorld('the address with GitHub\'s code is left at once, and the result is shown only to the session that did it', { offers: true }, async (w) => {
  await w.save();
  await w.registry.repairTeam('widget-shop', { pm: 'user:pat', techLead: 'user:lee', team: [{ id: 'user:pat', role: 'product_owner' }, { id: 'user:lee', role: 'tech_lead' }] });
  const r = await w.callback(await w.go());
  assert.deepEqual([r.status, r.to, r.referrer, r.cache], [303, '/ui/products/widget-shop/github', 'no-referrer', 'no-store']);
  assert.match((await w.page()).text, /GitHub account: pat-example/);
  assert.match((await w.page()).text, /GitHub account: pat-example/, 'also when the page is loaded again');
  assert.doesNotMatch((await w.page('lee')).text, /GitHub account/);
});

test('no answer to the address with GitHub\'s code passes it on', async () => {
  const w = await world({ offers: true, fairUse: new FairUse({ person: { requests: { size: 1, perSecond: 0.001 }, changes: { size: 9, perSecond: 1 }, bytes: { size: 1_000_000, perSecond: 1 } } }, () => 0) });
  try {
    const seen = [await w.callback('x', null), await w.callback('x'), await w.callback('x'), await w.send('pat', 'POST', '/ui/setup/github-repo/callback?code=c&state=s', '{}')];
    assert.deepEqual(seen.map((r) => r.status), [401, 400, 429, 404]);
    assert.deepEqual(seen.map((r) => r.referrer), Array(4).fill('no-referrer'));
  } finally { w.close(); }
});
