// A product's repo is created, and the fleet's GitHub Apps are added to it, with the GitHub authorization of the person who
// asks (docs/github-repo-setup.md). The factory is a fake that keeps to the contract in that document. All values are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { REQUIRED_PERMISSIONS } from '../src/github/identities.ts';
import { githubAuthorizeUrl, githubSsoUrl } from '../src/setup/github-urls.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { MemorySessionStore, SESSION_COOKIE } from '../src/session.ts';
import { FairUse } from '../src/fair-use.ts';
import { InMemoryKnownPeopleStore } from '../src/setup/known-people.ts';
import { boardConsent } from '../src/setup/board-looks.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { KnownFleetStore } from '../src/setup/known-fleet.ts';
import { FactoryReadiness } from '../src/setup/factory-readiness.ts';
import { PENDING_TTL_MS } from '../src/setup/github-app-create.ts';
import { FLO_WATCH_SCRIPT } from '../src/ui/intake.ts';
import { BUSY_TRIES, connectable, GitHubRepoSetup, HOLD_MS, RESULT_TTL_MS } from '../src/setup/github-repo-setup.ts';
import { draftsWithOwnMaps } from './fixtures/own-maps.ts';
import { wokenWith } from './helpers/woken-with.ts';

const ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];
const NAMES = ['Flo', 'Archie', 'Cody', 'Rev', 'Tessa', 'Thanos'];
const CHALLENGE = createHash('sha256').update('verifier').digest('base64url');
const PERMISSIONS = REQUIRED_PERMISSIONS.flow;

interface Opts {
  offers?: boolean | 'not-ready';
  /** What the factory answers when GitHub's code comes back. */
  finish?: { status: number; body: Record<string, unknown> | string } | null;
  isAdmin?: boolean;
  /** Changes the address the factory sends the person to. */
  authorize?: (u: URL) => void;
  who?: string;
  fairUse?: FairUse;
  /** How long a page may wait for the factory. */
  setupLimitMs?: number;
  /** The repos that the person is not an admin of. */
  notAdminOf?: string[];
  /** The factory cannot start the step for this repo. */
  noStartFor?: string;
  /** The factory shows this person neither its agents nor their GitHub Apps, as a plain member of a product's team. */
  plain?: string;
  knownFleet?: KnownFleetStore;
  /** The portal is an add-on of the factory, which has a team for each product. */
  addon?: true;
  /** How often a finish is answered busy first. */
  busy?: number;
  /** The portal's own read identity. */
  serviceToken?: string;
  /** The factory says which apps are on one repo. An older factory has no such call. */
  appsCall?: true | { status: number; body: unknown };
  /** With `appsCall: true`, the name Flo's app has on GitHub now. */
  renamed?: string;
  /** The apps answer names the installation page for an app that is not on the repo, as a factory from 2027-01 does. */
  installationPages?: true;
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
    if (req.headers.authorization === `Bearer tok-${o.plain}` && /\/registry\/agents$|\/installations$/.test(u.pathname)) return reply(403, { error: 'forbidden', required: 'agents.read' });
    if (u.pathname === '/api/v1/registry/agents') return reply(200, ROLES.map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' })));
    if (u.pathname.endsWith('/wake')) { wakes.push(wokenWith(body.input)); return reply(202, { runId: `run-${wakes.length}`, state: 'STARTING' }); }
    if (u.pathname.startsWith('/api/v1/runs/')) return reply(200, { state: 'WORKING' });
    if (o.appsCall && u.pathname === '/api/v1/keymaster/agents/acme-flow/github-app/repo-setup/apps') {
      if (o.appsCall !== true) return reply(o.appsCall.status, o.appsCall.body);
      const repo = u.searchParams.get('repo')!;
      return reply(200, { repo, apps: ROLES.map((r) => ({ agentId: `acme-${r}`, app: `acme-${r}-app`, installed: installed[r]!.includes(repo), ...(o.renamed && r === 'flow' ? { installUrl: `https://github.com/apps/${o.renamed}/installations/new` } : {}), ...(o.installationPages && !installed[r]!.includes(repo) ? { installUrl: `https://github.com/organizations/acme/settings/installations/${ROLES.indexOf(r) + 1}` } : {}) })) });
    }
    const inst = /agents\/acme-([a-z]+)\/github-app\/installations$/.exec(u.pathname);
    if (inst) {
      const app = `acme-${inst[1]}-app`;
      const row = { org: 'acme', app, installUrl: `https://github.com/apps/${app}/installations/new`, permissions: PERMISSIONS };
      return reply(200, { configured: true, owners: [notOnOrg.has(inst[1]!) ? { ...row, installed: false, error: 'not_installed' } : { ...row, installed: true, repositorySelection: 'selected', repositories: installed[inst[1]!] }] });
    }
    if (o.offers && u.pathname === '/api/v1/keymaster/agents/acme-flow/github-app/repo-setup') return reply(200, { ready: o.offers === true });
    if (o.offers && u.pathname.endsWith('/github-app/repo-setup/start')) {
      if (o.noStartFor === body.repo) return reply(503, { error: 'not_ready' });
      const state = `signed-${calls.length}`;
      const to = new URL('https://github.com/login/oauth/authorize');
      for (const [k, v] of Object.entries({ client_id: 'Iv1.made-up', redirect_uri: body.redirectUri, state, code_challenge: CHALLENGE, code_challenge_method: 'S256' })) to.searchParams.set(k, v);
      o.authorize?.(to);
      return reply(200, { authorizeUrl: to.toString(), state });
    }
    if (o.offers && u.pathname === '/api/v1/keymaster/github-app/repo-setup/finish') {
      if (o.busy) { o.busy -= 1; return reply(409, { error: 'busy' }); }
      if (o.finish === null) return void req.socket.destroy();
      if (o.finish) return reply(o.finish.status, o.finish.body);
      const start = calls.findLast((c) => c.path.endsWith('/repo-setup/start'))!.body;
      if (o.notAdminOf?.includes(start.repo)) return reply(200, { repo: start.repo, login: 'pat-example', createdNow: false, madeEarlier: false, admin: false, apps: [], code: 'not_repo_admin' });
      for (const r of ROLES) if (!notOnOrg.has(r)) installed[r]!.push(start.repo);
      return reply(200, { repo: start.repo, login: 'pat-example', createdNow: Boolean(start.create), madeEarlier: false, admin: true, apps: start.apps.map((agentId: string) => ({ agentId, result: notOnOrg.has(agentId.slice(5)) ? 'not-installed' : 'added' })) });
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
  const known = new InMemoryKnownPeopleStore();
  const drafts = draftsWithOwnMaps('widget-shop');
  const locks = new MapLockStore();
  const server = createPortal({
    locks, knownPeople: known, registry, configs: new InMemoryConfigStore(), adminSettings: settings, sessions, apps: [], inspector: unconfiguredInspector, actor: () => 'tester',
    factoryUrl, publicUrl: 'https://portal.test', isAdmin: () => o.isAdmin === true, drafts,
    // The repo check looks at GitHub's public page of the repo. Here GitHub shows none.
    fetch: (async (input: string | URL | Request, init?: RequestInit) => (String(input).startsWith('https://api.github.com/') ? new Response('{}', { status: 404 }) : fetch(input, init))) as typeof fetch,
    busyPauseMs: 1, ...(o.serviceToken ? { runChecks: { intervalMs: 0, limits: {}, serviceToken: () => o.serviceToken } } : {}), ...(o.addon ? { addonName: 'fleet' } : {}), ...(o.knownFleet ? { knownFleet: o.knownFleet } : {}), ...(o.fairUse ? { fairUse: o.fairUse } : {}), ...(o.setupLimitMs ? { setupLimitMs: o.setupLimitMs } : {}),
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
    return { status: res.status, text, json, to: res.headers.get('location') ?? '', cache: res.headers.get('cache-control'), referrer: res.headers.get('referrer-policy'), csp: res.headers.get('content-security-policy') ?? '' };
  };
  const save = (more: object = {}) => send('pat', 'POST', '/portal-api/products', JSON.stringify({ name: 'Widget Shop', kind: 'new', repos: [], techLead: 'user:pat', pm: 'user:pat', ...more }));
  const page = (as: Who = 'pat') => send(as, 'GET', '/ui/products/widget-shop/github');
  const state = async (as: Who = 'pat') => (await send(as, 'GET', '/portal-api/products/widget-shop/github')).json;
  const press = (action: string, as: Who = 'pat', more: Record<string, string> = {}) => send(as, 'POST', '/ui/products/widget-shop/github', new URLSearchParams({ action, ...more }).toString(), 'application/x-www-form-urlencoded');
  const callback = (state: string, as: Who | null = 'pat', code = 'one-time-code') => send(as, 'GET', `/ui/setup/github-repo/callback?${code ? `code=${code}` : 'error=access_denied'}&state=${encodeURIComponent(state)}`);
  /** Back from GitHub, and on to the page the portal then sends the person to. */
  const back = async (state: string, as: Who | null = 'pat', code = 'one-time-code') => {
    const first = await callback(state, as, code);
    assert.equal(first.referrer, 'no-referrer');
    if (first.status !== 303) return first;
    // With nothing left to connect the person lands on the product's page. The step's page still says what was done.
    assert.ok(['/ui/products/widget-shop/github', '/ui/products/widget-shop'].includes(first.to), first.to);
    assert.equal(first.cache, 'no-store');
    return send(as, 'GET', '/ui/products/widget-shop/github');
  };
  /** Back from GitHub for each repo in turn, as GitHub sends a person who is signed in there. */
  const through = async (state: string) => {
    for (let n = 0; n < 12; n++) {
      const first = await callback(state);
      assert.deepEqual([first.status, first.referrer, first.cache], [303, 'no-referrer', 'no-store'], first.text);
      if (!first.to.startsWith('https://github.com/login/oauth/authorize?')) return send('pat', 'GET', '/ui/products/widget-shop/github');
      state = new URL(first.to).searchParams.get('state')!;
    }
    throw new Error('it does not end');
  };
  const go = async () => { const r = await press('github'); assert.equal(r.status, 303, r.text); return new URL(r.to).searchParams.get('state')!; };
  const asked = (end: string) => calls.filter((c) => c.path.endsWith(end));
  return { opts: o, factoryUrl, people: known, installed, notOnOrg, calls, wakes, hook, settings, registry, locks, drafts, save, page, state, press, callback, back, through, go, asked, send, close: () => { server.close(); factory.close(); factory.closeAllConnections(); } };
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

withWorld('an existing repo: Flo by hand, then one sign-in adds the others, registers the repo without a code and starts Flo', { offers: true }, async (w) => {
  const saved = await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  assert.deepEqual(saved.json.repoQuestion, { kind: 'prove', repo: 'acme/old-shop', signIn: 'https://portal.test/ui/products/widget-shop/github', board: boardConsent('acme/old-shop') }, 'the sign-in is enough, so no code is suggested');
  assert.match((await w.send('pat', 'POST', '/portal-api/products/widget-shop/repo', JSON.stringify({ action: 'retry' }))).json.errors[0], /An admin of the repo signs in with GitHub once: https:/);
  assert.equal(saved.json.connectUrl, '/ui/products/widget-shop/github');
  const first = (await w.page()).text;
  assert.match(first, /href="https:\/\/github\.com\/apps\/acme-flow-app\/installations\/new"[^>]*>Add Flo to acme\/old-shop on GitHub<\/a>/);
  assert.doesNotMatch(first, /Sign in with GitHub<\/button>/, 'one step at a time');
  assert.doesNotMatch(first, /acme-cody-app/, 'only Flo is added by hand');
  const early = await w.press('github');
  assert.deepEqual([early.status, /Flo is not on acme\/old-shop yet/.test(early.text)], [409, true], early.text);
  assert.equal(w.asked('/repo-setup/start').length, 0);
  w.installed.flow!.push('acme/old-shop');
  assert.match((await w.page()).text, /acme\/old-shop<\/strong>: Missing: Archie, Cody, Rev, Tessa, Thanos\. It is not connected.*Sign in with GitHub/s);
  assert.deepEqual((await w.registry.get('widget-shop'))!.repos, []);
  const done = await w.back(await w.go());
  assert.equal(done.status, 200, done.text);
  assert.match(done.text, /This is what happened on acme\/old-shop\. You are its admin\. GitHub account: pat-example\. Flo now sets up the rest/);
  assert.equal(w.asked('/repo-setup/start')[0]!.body.create, undefined);
  const p = (await w.registry.get('widget-shop'))!;
  assert.deepEqual([p.repos, p.reposToProve ?? []], [['acme/old-shop'], []]);
  assert.equal(w.wakes.length, 1);
  assert.deepEqual([p.repoSetups![0]!.toldBoard, w.wakes[0]!.boardSetup.admin_connected], [true, true], 'the page said what Flo adds to the repo');
  assert.match((await w.page()).text, /acme\/old-shop<\/strong>: All six agents are on it\./);
});

const TWO = { kind: 'existing', repos: ['acme/club-web', 'acme/club-api'] };
const withFlo = (w: World) => w.installed.flow!.push(...TWO.repos);

withWorld('two existing repos: one sign-in connects both, and each is shown with its six agents, on the page and as JSON', { offers: true }, async (w) => {
  const saved = await w.save(TWO);
  assert.equal(saved.status, 201, saved.text);
  assert.deepEqual((await w.state()).addFlo, [{ repos: TWO.repos, link: 'https://github.com/apps/acme-flow-app/installations/new', click: 'Choose the organization if GitHub asks. Choose "Only select repositories", add acme/club-web and acme/club-api, keep those already chosen, and press Save. If GitHub shows "Request" instead of "Save", an organization owner has to approve it.' }]);
  withFlo(w);
  const before = await w.state();
  assert.deepEqual([before.signIn, before.addFlo, before.repos.map((r: any) => r.registered)], [{ repos: TWO.repos }, undefined, [false, false]]);
  await w.through(await w.go());
  assert.deepEqual(w.asked('/repo-setup/start').map((c) => c.body.repo), TWO.repos, 'these repos and no other');
  assert.deepEqual((await w.registry.get('widget-shop'))!.repos, TWO.repos);
  assert.equal(w.wakes.length, 1, 'Flo starts once for the product');
  const after = await w.state();
  for (const r of after.repos) assert.deepEqual([r.registered, r.agents.map((a: any) => `${a.name} ${a.state}`)], [true, NAMES.map((n) => `${n} on`)]);
  assert.deepEqual([after.result.finish.repos.map((r: any) => r.repo), after.floWorking], [TWO.repos, true]);
  const { text } = await w.page();
  assert.match(text, /acme\/club-web<\/strong> \(main repo\): All six agents are on it\.<.*acme\/club-api<\/strong>: All six agents are on it\.</s);
});

withWorld('a repo that is connected goes to the product\'s team at once, before the next repo and before Flo starts', { offers: true, addon: true }, async (w) => {
  await w.save(TWO);
  withFlo(w);
  const teams = () => w.calls.filter((c) => c.method === 'PUT' && c.path === '/api/v1/addons/fleet/teams/fleet-widget-shop').map((c) => c.body.repositories);
  const state = await w.go();
  const before = teams().length;
  assert.equal((await w.callback(state)).status, 303);
  assert.deepEqual(teams().slice(before), [['acme/club-web']]);
  assert.equal(w.wakes.length, 0);
});

withWorld('an admin of only one of two repos: the other is named and left out, and the product goes on with the first', { offers: true, notAdminOf: ['acme/club-api'] }, async (w) => {
  await w.save(TWO);
  withFlo(w);
  const done = await w.through(await w.go());
  assert.match(done.text, /You are not an admin of acme\/club-api on GitHub, so it was not added\. One of its admins does this step: add them to the product&#39;s team first, then they open this page\. <a href="\/ui\/products\/widget-shop#team">/);
  const p = (await w.registry.get('widget-shop'))!;
  assert.deepEqual([p.repos, p.reposToProve], [['acme/club-web'], ['acme/club-api']]);
  assert.ok(!w.installed.cody!.includes('acme/club-api'));
  assert.equal(w.wakes.length, 1);
  await w.registry.recordFlowRun('widget-shop', { runId: '', state: 'succeeded', progress: 'Done.', startedBy: 'user:pat' });
  assert.deepEqual((await w.state()).signIn, { repos: ['acme/club-api'] }, 'one of its admins can finish it here');
  assert.equal((await w.press('leave-out', 'pat', { repo: 'acme/club-api' })).status, 303);
  const left = (await w.registry.get('widget-shop'))!;
  assert.deepEqual([left.repos, left.reposToProve ?? []], [['acme/club-web'], []]);
  assert.equal((await w.press('leave-out', 'pat', { repo: 'acme/club-web' })).status, 303);
  assert.deepEqual((await w.registry.get('widget-shop'))!.repos, ['acme/club-web'], 'a connected repo is not dropped here');
});

withWorld('a sign-in that stops halfway: what is done stays, and signing in again does the rest', { offers: true }, async (w) => {
  await w.save(TWO);
  withFlo(w);
  assert.match((await w.callback(await w.go())).to, /^https:\/\/github\.com\/login/);
  assert.deepEqual([(await w.registry.get('widget-shop'))!.repos, w.wakes.length], [['acme/club-web'], 0]);
  const s = await w.state();
  assert.deepEqual([s.signIn, s.floCanStart, s.repos.map((r: any) => r.registered)], [{ repos: ['acme/club-api'] }, true, [true, false]]);
  await w.through(await w.go());
  assert.deepEqual([(await w.registry.get('widget-shop'))!.repos, w.wakes.length], [TWO.repos, 1]);
});

withWorld('after a sign-in that stopped halfway, Flo can start with the repo that is connected', { offers: true }, async (w) => {
  await w.save(TWO);
  withFlo(w);
  await w.callback(await w.go());
  assert.match((await w.page()).text, /Flo has not started on acme\/club-web yet\./);
  assert.equal((await w.press('flo')).status, 303);
  assert.equal(w.wakes.length, 1);
  assert.equal((await w.state()).floCanStart, undefined);
});

const stopsNow: Opts = { offers: true };
const mainNotMine: Opts = { offers: true, notAdminOf: ['acme/club-web'] };
withWorld('the main repo cannot be connected yet: Flo waits for it, the page says so, and connecting it later puts it first', mainNotMine, async (w) => {
  await w.save(TWO);
  withFlo(w);
  const { text } = await w.through(await w.go());
  assert.match(text, /Flo starts when the main repo, acme\/club-web, is connected or left out\./);
  assert.match(text, /acme\/club-web<\/strong> \(main repo\)/);
  const s = await w.state();
  assert.deepEqual([s.floWaitsFor, s.floCanStart, s.repos.map((r: any) => [r.repo, r.registered])], ['acme/club-web', undefined, [['acme/club-web', false], ['acme/club-api', true]]]);
  assert.equal((await w.press('flo')).status, 409);
  assert.equal(w.wakes.length, 0);
  mainNotMine.notAdminOf = [];
  await w.through(await w.go());
  assert.deepEqual([(await w.registry.get('widget-shop'))!.repos, w.wakes.length, w.wakes[0]!.product.repos], [TWO.repos, 1, TWO.repos]);
});

withWorld('the main repo without Flo\'s app: the other one is connected, and Flo starts there only after the main one is left out', { offers: true }, async (w) => {
  await w.save(TWO);
  w.installed.flow!.push('acme/club-api');
  await w.through(await w.go());
  assert.deepEqual([(await w.registry.get('widget-shop'))!.repos, w.wakes.length, (await w.state()).floWaitsFor], [['acme/club-api'], 0, 'acme/club-web']);
  assert.equal((await w.press('leave-out', 'pat', { repo: 'acme/club-web' })).status, 303);
  const s = await w.state();
  assert.deepEqual([s.floWaitsFor, s.floCanStart], [undefined, true]);
  assert.match((await w.send('pat', 'GET', '/ui/products/widget-shop')).text, /Flo has not started on acme\/club-api yet\./);
  assert.equal((await w.press('flo')).status, 303);
  assert.deepEqual([w.wakes.length, w.wakes[0]!.product.repos], [1, ['acme/club-api']]);
});

/** A brand-new product that Flo has set up, with another repo asked for since. */
const withAnother = async (w: World) => {
  await w.save();
  await w.back(await w.go());
  await w.registry.claimRepo('widget-shop', 'acme/widget-shop');
  await w.registry.recordNewProductSetup('widget-shop', { board: 'acme/projects/1', boardUrl: 'https://github.com/orgs/acme/projects/1', sdlcCommit: 'abcdef1', branchProtected: true });
  await w.registry.recordFlowRun('widget-shop', { runId: 'run-1', state: 'succeeded', progress: 'Done.', startedBy: 'user:pat', purpose: 'onboarding' });
};

withWorld('a repo added to a brand-new product: Flo is told of it alone, whatever the naming rule is now', { offers: true }, async (w) => {
  await withAnother(w);
  const { updated: _, ...now } = (await w.settings.get())!;
  await w.settings.put({ ...now, new_product: { ...now.new_product, repo_name_rule: 'app-{scope_id}' } }, 'user:boss');
  assert.equal((await w.press('add-repo', 'pat', { repo: 'acme/club-api' })).status, 303);
  w.installed.flow!.push('acme/club-api');
  await w.through(await w.go());
  assert.equal(w.wakes.length, 2);
  const told = w.wakes[1]!;
  assert.deepEqual([told.onboarding, told.branchCheck, told.product.repos], [undefined, { repos: ['acme/club-api'] }, ['acme/widget-shop', 'acme/club-api']]);
  assert.match((await w.page()).text, /Nobody has confirmed that the default branch of acme\/club-api is protected/);
});

withWorld('a sign-in that stops halfway on a product Flo knows: she can still be told of the repo that was connected', { offers: true }, async (w) => {
  await withAnother(w);
  for (const repo of TWO.repos) await w.press('add-repo', 'pat', { repo });
  withFlo(w);
  await w.callback(await w.go());
  assert.equal(w.wakes.length, 1);
  assert.equal((await w.state()).floCanStart, true);
  assert.match((await w.send('pat', 'GET', '/ui/products/widget-shop')).text, /Flo has not started on acme\/club-web yet\./);
  assert.equal((await w.press('flo')).status, 303);
  assert.deepEqual([w.wakes.length, w.wakes[1]!.branchCheck], [2, { repos: ['acme/club-web'] }]);
});

withWorld('the factory stops offering the sign-in: a repo added to a brand-new product gets the one-time code', stopsNow, async (w) => {
  await withAnother(w);
  assert.equal((await w.press('add-repo', 'pat', { repo: 'acme/club-api' })).status, 303);
  stopsNow.offers = false;
  // Someone else on the team: what this session read a moment ago is kept for a while.
  await w.registry.setTeam('widget-shop', [{ id: 'user:pat', role: 'product_owner' }, { id: 'user:lee', role: 'member' }]);
  const shown = await w.send('lee', 'GET', '/portal-api/products/widget-shop');
  assert.deepEqual([shown.json.repoQuestion, shown.json.connectUrl], [{ kind: 'prove', repo: 'acme/club-api' }, undefined]);
  const code = await w.send('lee', 'POST', '/portal-api/products/widget-shop/repo', '{"action":"code"}');
  assert.deepEqual([code.status, code.json.proof?.repo], [200, 'acme/club-api'], code.text);
});

withWorld('no at the second repo: what was connected is shown, and the other is named', { offers: true }, async (w) => {
  await w.save(TWO);
  withFlo(w);
  const next = (await w.callback(await w.go())).to;
  const { text } = await w.back(new URL(next).searchParams.get('state')!, 'pat', '');
  assert.match(text, /Done on GitHub: acme\/club-web\..*not given your authorization for acme\/club-api, so nothing was changed there\./s);
  assert.deepEqual((await w.state()).result.finish.repos.map((r: any) => [r.repo, Boolean(r.problem)]), [['acme/club-web', false], ['acme/club-api', true]]);
  assert.equal((await w.press('flo')).status, 303);
  assert.equal(w.wakes.length, 1);
});

withWorld('the next repo cannot be started: it is named, and so is each one after it', { offers: true, noStartFor: 'acme/two' }, async (w) => {
  const repos = ['acme/one', 'acme/two', 'acme/three', 'acme/four'];
  await w.save({ kind: 'existing', repos });
  w.installed.flow!.push(...repos);
  await w.through(await w.go());
  const rows = (await w.state()).result.finish.repos;
  assert.deepEqual(rows.map((r: any) => r.repo), repos);
  assert.deepEqual(rows.map((r: any) => r.problem), [undefined, 'The factory is not ready for this step, so nothing was done. A fleet admin looks at the factory.', 'Nothing was done for acme/three yet.', 'Nothing was done for acme/four yet.']);
});

withWorld('ten repos: after five the person presses a button, because a browser gives up after many redirects', { offers: true }, async (w) => {
  const repos = Array.from({ length: 10 }, (_, i) => `acme/r${i}`);
  await w.save({ kind: 'existing', repos });
  w.installed.flow!.push(...repos);
  const { text } = await w.through(await w.go());
  assert.match(text, /5 repos are done.*5 are left\. Flo starts after the last one\..*Go on<\/button>/s);
  assert.deepEqual([(await w.registry.get('widget-shop'))!.repos, w.wakes.length, (await w.state()).floCanStart], [repos.slice(0, 5), 0, undefined]);
  await w.through(await w.go());
  assert.deepEqual([(await w.registry.get('widget-shop'))!.repos, w.wakes.length], [repos, 1]);
});

withWorld('each repo is one line: no agent yet, those that are missing, or all six', { offers: true }, async (w) => {
  await w.save(TWO);
  assert.match((await w.page()).text, /acme\/club-web<\/strong> \(main repo\): No agent is on it yet\.<.*acme\/club-api<\/strong>: No agent is on it yet\.</s);
  for (const r of ROLES) if (r !== 'cody' && r !== 'rev') w.installed[r]!.push('acme/club-web');
  const { text } = await w.page();
  assert.match(text, /acme\/club-web<\/strong> \(main repo\): Missing: Cody, Rev\./);
  assert.doesNotMatch(text, /<li>(Flo|Cody)/);
});

test('repos in two organizations: Flo is added with one link and one sentence for each', () => {
  const agents = (org: string) => NAMES.map((name) => ({ name, state: 'missing' as const, url: `https://github.com/apps/${org}-${name}/installations/new` }));
  const { addFlo } = connectable(['acme/one', 'other/two', 'acme/three'].map((repo) => ({ repo, registered: false, agents: agents(repo.split('/')[0]!) })), true);
  assert.deepEqual(addFlo, [
    { repos: ['acme/one', 'acme/three'], link: 'https://github.com/apps/acme-Flo/installations/new', click: 'Choose the organization if GitHub asks. Choose "Only select repositories", add acme/one and acme/three, keep those already chosen, and press Save. If GitHub shows "Request" instead of "Save", an organization owner has to approve it.' },
    { repos: ['other/two'], link: 'https://github.com/apps/other-Flo/installations/new', click: 'Choose the organization if GitHub asks. Choose "Only select repositories", add other/two, keep those already chosen, and press Save. If GitHub shows "Request" instead of "Save", an organization owner has to approve it.' },
  ]);
});

withWorld('people on the team add and remove others on the product page; nobody else does, and the product owner stays', { offers: true }, async (w) => {
  await w.save();
  const ids = async () => (await w.registry.get('widget-shop'))!.team.map((m) => m.id);
  const send = (as: 'pat' | 'lee' | 'outsider', form: Record<string, string>) => w.send(as, 'POST', '/ui/products/widget-shop/team', new URLSearchParams(form).toString(), 'application/x-www-form-urlencoded');
  assert.match((await w.send('pat', 'GET', '/ui/products/widget-shop')).text, /id="team">.*Add to the team/s);
  assert.equal((await send('pat', { member: 'user:lee' })).status, 400);
  assert.equal((await ids()).length, 1, 'lee never signed in here');
  await w.people.add('user:lee');
  assert.equal((await send('outsider', { member: 'user:outsider' })).status, 404);
  assert.deepEqual([(await send('pat', { member: 'user:lee' })).to, (await w.registry.get('widget-shop'))!.team.at(-1)], ['/ui/products/widget-shop#team', { id: 'user:lee', role: 'member' }]);
  assert.equal((await w.page('lee')).status, 200, 'an admin of the repo can now do the step');
  // A member changes the team as well, but not who the product owner is.
  await w.people.add('user:outsider');
  await send('lee', { member: 'user:outsider' });
  assert.equal((await ids()).at(-1), 'user:outsider');
  const [owner] = await ids();
  assert.equal((await send('lee', { remove: owner! })).status, 409);
  assert.equal((await send('lee', { member: 'user:lee', remove: 'user:outsider' })).status, 400, 'one change at a time');
  await send('lee', { remove: 'user:outsider' });
  assert.deepEqual(await ids(), [owner, 'user:lee']);
  assert.equal((await send('outsider', { remove: 'user:lee' })).status, 404, 'who was taken off changes nothing any more');
  assert.equal((await send('lee', { remove: 'user:lee' })).to, '/ui/products', 'who leaves cannot open the product');
  assert.deepEqual(await ids(), [owner]);
  // The same by API, for the person's own AI.
  const api = (as: 'pat' | 'outsider', ask: object) => w.send(as, 'POST', '/api/products/widget-shop/team', JSON.stringify(ask), 'application/json');
  assert.equal((await api('pat', { add: 'user:lee' })).status, 200);
  assert.deepEqual(await ids(), [owner, 'user:lee']);
  assert.ok([403, 404].includes((await api('outsider', { add: 'user:outsider' })).status));
  assert.equal((await api('pat', { remove: 'user:lee' })).status, 200);
  assert.equal((await api('pat', { remove: owner })).status, 409);
  assert.deepEqual(await ids(), [owner]);
});

test('who may take whom off a product\'s team: the page shows Remove only where the page and the API do it', async () => {
  const w = await world();
  try {
    await w.save();
    const set = async (team: Array<[string, string]>) => { await w.registry.setTeam('widget-shop', team.map(([id, role]) => ({ id: `user:${id}`, role }))); };
    const form = async (as: 'pat' | 'lee' | 'outsider', remove: string) => (await w.send(as, 'POST', '/ui/products/widget-shop/team', new URLSearchParams({ remove: `user:${remove}` }).toString(), 'application/x-www-form-urlencoded')).status;
    const api = async (as: 'pat' | 'lee' | 'outsider', remove: string) => (await w.send(as, 'POST', '/api/products/widget-shop/team', JSON.stringify({ remove: `user:${remove}` }), 'application/json')).status;
    for (const [team, as, can, not] of [
      [[['pat', 'product_owner'], ['lee', 'member'], ['kim', 'tech_lead'], ['ann', 'member']], 'lee', ['lee', 'ann'], ['pat', 'kim']],
      [[['pat', 'product_owner'], ['lee', 'designer'], ['kim', 'product_owner'], ['ann', 'member']], 'pat', ['pat', 'lee', 'kim', 'ann'], []],
      [[['pat', 'product_owner'], ['lee', 'tech_lead']], 'pat', ['lee'], ['pat']],
      // While nobody is the product owner, pat, who registered the product, stands in for one, on the team or not.
      [[['lee', 'tech_lead'], ['ann', 'designer']], 'pat', ['lee', 'ann'], []],
      [[['lee', 'member']], 'lee', [], ['lee']],
    ] as Array<[Array<[string, string]>, 'pat' | 'lee', string[], string[]]>) {
      await set(team);
      const shown = [...(await w.send(as, 'GET', '/ui/products/widget-shop')).text.matchAll(/aria-label="Remove user:(\w+)"/g)].map((m) => m[1]!);
      assert.deepEqual(shown.sort(), [...can].sort(), JSON.stringify(team));
      for (const id of not) for (const ask of [form, api]) assert.ok([403, 409].includes(await ask(as, id)), `${as} takes off ${id}`);
      for (const id of can) for (const ask of [form, api]) {
        await set(team);
        assert.ok([200, 303].includes(await ask(as, id)), `${as} takes off ${id}`);
        assert.ok(!(await w.registry.get('widget-shop'))!.team.some((m) => m.id === `user:${id}`));
      }
    }
    // The whole team at once keeps to it too.
    await set([['pat', 'product_owner'], ['lee', 'tech_lead']]);
    const put = (team: unknown) => w.send('pat', 'PUT', '/api/products/widget-shop/team', JSON.stringify({ team }), 'application/json');
    assert.ok((await put([])).status >= 400);
    assert.equal((await put([{ id: 'user:pat', role: 'tech_lead' }])).status, 409);
    assert.equal((await w.registry.get('widget-shop'))!.team.length, 2);
  } finally { w.close(); }
});

const breaks: Opts = { offers: true };
withWorld('no answer at the second repo: the first one is connected, and it is said what is not known', breaks, async (w) => {
  await w.save(TWO);
  withFlo(w);
  const next = (await w.callback(await w.go())).to;
  breaks.finish = null;
  const { text } = await w.through(new URL(next).searchParams.get('state')!);
  assert.match(text, /Done on GitHub: acme\/club-web\. GitHub account: pat-example\./);
  assert.match(text, /not known what was done for acme\/club-api/);
  assert.equal(w.wakes.length, 0, 'the factory may still be working, so Flo waits');
  assert.equal((await w.press('flo')).status, 409);
  assert.deepEqual((await w.registry.get('widget-shop'))!.repos, ['acme/club-web']);
});

withWorld('an app that is not installed on the organization is named, and the others are added', { offers: true }, async (w) => {
  await w.save(TWO);
  withFlo(w);
  w.notOnOrg.add('rev');
  const { text } = await w.through(await w.go());
  assert.match(text, /Fleet setup is not finished: Rev is not installed on acme\./);
  assert.deepEqual((await w.state()).repos.map((r: any) => r.agents.filter((a: any) => a.state === 'on').length), [5, 5]);
});

withWorld('another repo is added later on the same page, with the same sign-in', { offers: true }, async (w) => {
  await w.registry.register({ name: 'Widget Shop', kind: 'existing', repos: ['acme/club-web'], techLead: 'user:pat', pm: 'user:pat', team: [{ id: 'user:pat', role: 'product_owner' }] });
  await w.registry.register({ name: 'Other', kind: 'existing', repos: ['acme/other'], techLead: 'user:lee', pm: 'user:lee', team: [{ id: 'user:lee', role: 'product_owner' }] });
  for (const r of ROLES) w.installed[r]!.push('acme/club-web');
  assert.equal((await w.press('add-repo', 'pat', { repo: 'nonsense' })).status, 400);
  const theirs = await w.press('add-repo', 'pat', { repo: 'acme/other' });
  assert.deepEqual([theirs.status, /already/.test(theirs.text)], [409, true]);
  assert.equal((await w.press('add-repo', 'lee', { repo: 'acme/club-api' })).status, 404, 'only the team');
  assert.equal((await w.press('add-repo', 'pat', { repo: 'acme/club-api' })).status, 303);
  assert.deepEqual((await w.registry.get('widget-shop'))!.repos, ['acme/club-web'], 'not connected before GitHub says who may');
  w.installed.flow!.push('acme/club-api');
  await w.through(await w.go());
  assert.equal(w.asked('/repo-setup/start')[0]!.body.repo, 'acme/club-api');
  assert.deepEqual((await w.registry.get('widget-shop'))!.repos, TWO.repos);
});

withWorld('a repo that became another product\'s is named, and the rest goes on', { offers: true }, async (w) => {
  await w.save(TWO);
  withFlo(w);
  await w.registry.register({ name: 'Other', kind: 'existing', repos: ['acme/club-api'], techLead: 'user:lee', pm: 'user:lee', team: [{ id: 'user:lee', role: 'product_owner' }] });
  const s = await w.state();
  assert.deepEqual([s.signIn.repos, s.repos[1].repo, typeof s.repos[1].problem, s.repos[1].agents], [['acme/club-web'], 'acme/club-api', 'string', []]);
  await w.through(await w.go());
  assert.deepEqual((await w.registry.get('widget-shop'))!.repos, ['acme/club-web']);
});

withWorld('an answer that does not say the person is an admin connects nothing', { offers: true, finish: { status: 200, body: { repo: 'acme/old-shop', login: 'pat-example', createdNow: false, apps: [] } } }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  w.installed.flow!.push('acme/old-shop');
  await w.through(await w.go());
  assert.deepEqual((await w.registry.get('widget-shop'))!.repos, []);
  assert.equal(w.wakes.length, 0);
});

withWorld('the state as JSON is for the team only', { offers: true }, async (w) => {
  await w.save();
  const path = '/portal-api/products/widget-shop/github';
  const mine = await w.send('pat', 'GET', path);
  assert.deepEqual([mine.status, mine.cache, mine.json.create, mine.json.signIn], [200, 'no-store', { repo: 'acme/widget-shop', visibility: 'private' }, { repos: ['acme/widget-shop'] }]);
  assert.equal((await w.send(null, 'GET', path)).status, 401);
  assert.equal((await w.send('outsider', 'GET', path)).status, 404);
});

withWorld('an older factory: existing repos are shown with their links, and the one-time code stays the way', {}, async (w) => {
  const saved = await w.save(TWO);
  assert.deepEqual([saved.json.connectUrl, saved.json.repoQuestion.kind], [undefined, 'prove']);
  const s = await w.state();
  assert.deepEqual([s.signIn, s.addFlo, s.mayAddRepo], [undefined, undefined, false]);
  const { text } = await w.page();
  assert.match(text, /Missing: .*<a href="https:\/\/github\.com\/apps\/acme-cody-app\/installations\/new">Cody<\/a>/);
  assert.doesNotMatch(text, /value="(github|add-repo)"/);
  assert.equal((await w.press('add-repo', 'pat', { repo: 'acme/more' })).status, 409);
  const code = await w.send('pat', 'POST', '/portal-api/products/widget-shop/repo', '{"action":"code"}');
  assert.deepEqual([code.status, code.json.proof.repo], [200, 'acme/club-web'], code.text);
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
    assert.match(page, /Missing: <a [^>]*>Flo<\/a>, <a [^>]*>Archie<\/a>, <a [^>]*>Cody<\/a>, <a [^>]*>Thanos<\/a>\./, 'Tessa is on it');
    assert.match(page, /Rev is not installed on acme\. An organization owner installs it once: <a [^>]*acme-rev-app[^>]*>Rev/);
    assert.match(page, /your organization has turned off adding repos for repo admins/);
    // Read again each time: a finished one has no link any more.
    w.installed.cody!.push('acme/widget-shop');
    assert.match((await w.page()).text, /Missing: <a [^>]*>Flo<\/a>, <a [^>]*>Archie<\/a>, <a [^>]*>Thanos<\/a>\./);
    assert.equal(w.asked('/repo-setup/start').length, 0);
  });
}

for (const [error, said] of [
  ['may_not_create', /GitHub does not let you create a repo in acme/],
  ['not_repo_admin', /You are not an admin of acme\/widget-shop/],
  ['sso_required', /acme asks for single sign-on.*href="https:\/\/github\.com\/orgs\/acme\/sso\?authorization_request=x"/s],
  ['template_failed', /could not be made from the company/],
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
  assert.match(r.text, /Flo: added.*Cody: GitHub refused.*acme\/widget-shop<\/strong>: Missing: .*<a href="https:\/\/github\.com\/apps\/acme-cody-app\/installations\/new">Cody/s);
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
  assert.match((await w.back(await w.go())).text, /answered about another repo, so it is not known what was done/);
  const [{ at: _, ...kept }, ...more] = (await w.registry.get('widget-shop'))!.repoSetups! as [any];
  assert.deepEqual([kept, more], [{ repo: 'acme/widget-shop', by: 'user:pat', refused: 'answer_unclear', apps: [] }, []], 'it is not kept as something that was done');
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

withWorld('a fleet admin on the product\'s team may create the repo by call as well as on the page', { offers: true, who: 'fleet-admins', isAdmin: true }, async (w) => {
  await w.save();
  assert.equal((await w.page()).status, 200);
  const step = await w.send('pat', 'GET', '/portal-api/products/widget-shop/github');
  assert.equal(step.status, 200, step.text);
  const left = await w.send('pat', 'GET', '/api/products/widget-shop/enablement');
  assert.equal(left.status, 200, left.text);
  assert.doesNotMatch(left.text, /only fleet admins create product repos/);
  const flo = await w.send('pat', 'POST', '/portal-api/products/widget-shop/github', JSON.stringify({ action: 'flo' }));
  assert.ok(flo.status < 300, `${flo.status} ${flo.text}`);
  assert.equal(w.wakes.length, 1);
});

for (const [name, change] of [
  ['another site', (u: URL) => { u.hostname = 'github.example'; }], ['another page', (u: URL) => { u.pathname = '/login'; }],
  ['another return address', (u: URL) => { u.searchParams.set('redirect_uri', 'https://else.test/'); }], ['a scope', (u: URL) => { u.searchParams.set('scope', 'repo'); }],
  ['no PKCE', (u: URL) => { u.searchParams.delete('code_challenge'); }], ['another state', (u: URL) => { u.searchParams.set('state', 'x'); }],
] as const) {
  withWorld(`the person is not sent to GitHub with ${name}`, { offers: true, authorize: change }, async (w) => {
    await w.save();
    const r = await w.press('github');
    assert.deepEqual([r.status, r.to], [409, '']);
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
  assert.match((await w.page()).text, /acme\/widget-shop<\/strong>: Missing: .*<a href="https:\/\/github\.com\/apps\/acme-cody-app\/installations\/new">Cody/s);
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
  const started = await setup.start(made, { productId: 'widget-shop', repos: ['acme/widget-shop'], create: { visibility: 'private', description: '', topics: [] } as never });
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
  a.setup.keep(a.session, 'widget-shop', { repos: ['acme/widget-shop'], finish: { kind: 'problem', message: 'x' } });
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
  const w = await world({ offers: true, fairUse: new FairUse({ person: { requests: { size: 1, perSecond: 0.001 }, changes: { size: 9, perSecond: 1 }, bytes: { size: 1_000_000, perSecond: 1 }, files: { size: 1, perSecond: 1 }, reading: { size: 1, perSecond: 1 } } }, () => 0) });
  try {
    const seen = [await w.callback('x', null), await w.callback('x'), await w.callback('x'), await w.send('pat', 'POST', '/ui/setup/github-repo/callback?code=c&state=s', '{}')];
    assert.deepEqual(seen.map((r) => r.status), [401, 400, 429, 404]);
    assert.deepEqual(seen.map((r) => r.referrer), Array(4).fill('no-referrer'));
  } finally { w.close(); }
});

const rename = (w: World, repoName = 'widget-app') => w.send('pat', 'POST', '/portal-api/products/widget-shop/repo', JSON.stringify({ action: 'rename', repoName }));
const decide = (w: World, body: object) => w.send('pat', 'POST', '/portal-api/products/widget-shop/repo', JSON.stringify(body));
const stopFlo = (w: World) => w.registry.recordFlowRun('widget-shop', { runId: '', state: 'failed', progress: 'Flo stopped.', startedBy: 'user:pat' });
/** Runs `during` once, while the factory works on a finish. */
const whileFinishing = (w: World, during: () => Promise<unknown>) => {
  let ran = false;
  w.hook.before = async (path) => { if (path.endsWith(FINISH) && !ran) { ran = true; await during(); } };
};
const refusal = (code: string, more: object = {}) => ({ status: 200, body: { repo: 'acme/widget-shop', login: 'pat-example', createdNow: false, madeEarlier: false, admin: false, apps: [], code, ...more } });

for (const [name, finish] of [['a repo of that name exists', refusal('repo_exists')], ['the repo was created and Flo stopped', undefined]] as const) {
  withWorld(`after ${name}, a rename shows the new repo and its buttons at once`, { offers: true, finish }, async (w) => {
    await w.save();
    assert.match((await w.back(await w.go())).text, finish ? /already exists/ : /is created\./);
    await stopFlo(w);
    assert.equal((await rename(w)).status, 200);
    const { text } = await w.page();
    assert.match(text, /acme\/widget-app is created \(private\).*Continue to GitHub.*Let Flo create it/s);
    assert.doesNotMatch(text, /acme\/widget-shop|already exists|GitHub account/);
  });
}

withWorld('what came of another repo is not shown, however the repo was changed', { offers: true, finish: refusal('repo_exists') }, async (w) => {
  await w.save();
  await w.back(await w.go());
  await stopFlo(w);
  await w.registry.recordRepo('widget-shop', { repoName: 'widget-app' });
  const { text } = await w.page();
  assert.match(text, /Continue to GitHub/);
  assert.doesNotMatch(text, /already exists/);
});

test('a changed repo ends the results of every session', async () => {
  const a = await alone(1);
  for (const s of [a.session, a.other]) a.setup.keep(s, 'widget-shop', { repos: ['acme/widget-shop'], finish: { kind: 'problem', message: 'x' } });
  a.setup.forget('widget-shop', 'renamed');
  assert.deepEqual([a.setup.outcome(a.session, 'widget-shop'), a.setup.outcome(a.other, 'widget-shop')], [undefined, undefined]);
});

for (const offers of ['not-ready', true] as const) {
  withWorld(`a rename that is refused changes nothing (factory ${offers === true ? 'ready' : 'not ready'})`, { offers }, async (w) => {
    await w.save();
    await stopFlo(w);
    // Someone else starts Flo after this request looked at the product and before it decides.
    const look = w.registry.get.bind(w.registry);
    // The first read decides whether the person may ask at all.
    let reads = 0;
    w.registry.get = async (id) => {
      const p = await look(id);
      if (id === 'widget-shop' && ++reads === 2) await w.registry.recordFlowRun('widget-shop', { runId: 'run-9', state: 'running', progress: 'Working', startedBy: 'user:lee' });
      return p;
    };
    const before = w.wakes.length;
    const r = await rename(w);
    w.registry.get = look;
    assert.equal(r.status, 409, r.text);
    const p = (await look('widget-shop'))!;
    assert.deepEqual([p.repoName, p.flowRun!.runId, w.wakes.length], [undefined, 'run-9', before]);
  });
}

withWorld('two repo decisions at once are taken one after the other, each on what the one before left', { offers: true }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  const write = w.registry.recordRepo.bind(w.registry);
  w.registry.recordRepo = async (...a) => { await new Promise((r) => setTimeout(r, 30)); return write(...a); };
  await Promise.all([decide(w, { action: 'other-repo', repo: 'acme/one' }), decide(w, { action: 'other-repo', repo: 'acme/two' })]);
  // Dropping needs a second repo. Of two drops at once only what is left counts.
  await write('widget-shop', { reposToProve: ['acme/one', 'acme/two'] });
  const drops = await Promise.all([decide(w, { action: 'drop-repo' }), decide(w, { action: 'drop-repo' })]);
  assert.deepEqual(drops.map((d) => d.status).sort(), [200, 409]);
  assert.deepEqual((await w.registry.get('widget-shop'))!.reposToProve, ['acme/two']);
});

withWorld('Flo is not told to go on a map while the repo is being set up', { offers: true }, async (w) => {
  await w.registry.register({ name: 'Widget Shop', kind: 'existing', repos: ['acme/old-shop'], techLead: 'user:pat', pm: 'user:pat', team: [{ id: 'user:pat', role: 'product_owner' }] });
  const map = '/api/products/widget-shop/maps/epic-40';
  const approved = await w.send('pat', 'POST', `${map}/approve`, '{"revision":1}');
  assert.equal(approved.status, 201, approved.text);
  w.installed.flow!.push('acme/old-shop');
  const state = await w.go();
  let go = { status: 0, text: '' };
  whileFinishing(w, async () => { go = await w.send('pat', 'POST', `${map}/go`, '{}'); });
  await w.back(state);
  assert.equal(go.status, 409, go.text);
  assert.match(go.text, /being set up on GitHub/);
  assert.equal(w.wakes.length, 0);
  // It was never looked at, so nobody knows its board.
  const noBoard = await w.send('pat', 'POST', `${map}/go`, '{}');
  assert.deepEqual([noBoard.status, noBoard.json.error, w.wakes.length], [409, 'product_not_set_up', 0]);
  await w.registry.recordNewProductSetup('widget-shop', { board: 'acme/projects/7', boardUrl: 'https://github.com/orgs/acme/projects/7', sdlcCommit: 'a'.repeat(40) });
  assert.equal((await w.send('pat', 'POST', `${map}/go`, '{}')).status, 200);
  assert.equal(w.wakes.length, 1);
});

withWorld('the test product: Flo creates its repo, the page offers nothing else, and a restart waits its turn', { offers: true, isAdmin: true }, async (w) => {
  const restart = () => w.send('pat', 'POST', '/portal-api/fleet-test-product', '{}');
  const made = await restart();
  assert.equal(made.status, 201, made.text);
  assert.equal(w.wakes.length, 1);
  const stop = () => w.registry.recordFlowRun('fleet-test-product', { runId: '', state: 'failed', progress: 'Flo stopped.', startedBy: 'user:pat' });
  await stop();
  const path = '/ui/products/fleet-test-product/github';
  const page = await w.send('pat', 'GET', path);
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /Continue to GitHub|value="github"/);
  assert.equal((await w.send('pat', 'POST', path, 'action=github', 'application/x-www-form-urlencoded')).status, 409);
  assert.equal(w.asked('/repo-setup/start').length, 0);
  // A start from the page and the restart at once: one Flo. The restart has seen the stopped run when the page starts her.
  const look = w.registry.get.bind(w.registry);
  let pressed = false;
  w.registry.get = async (id) => {
    const p = await look(id);
    if (!pressed && p?.flowRun?.state === 'failed') { pressed = true; await w.send('pat', 'POST', path, 'action=flo', 'application/x-www-form-urlencoded'); }
    return p;
  };
  assert.equal((await restart()).status, 200);
  assert.equal(w.wakes.length, 2);
  w.registry.get = look;
  // A new name also leaves it with Flo.
  await stop();
  const renamed = await w.send('pat', 'POST', '/portal-api/products/fleet-test-product/repo', JSON.stringify({ action: 'rename', repoName: 'try-out' }));
  assert.deepEqual([renamed.status, renamed.json.githubStepUrl, w.wakes.length], [200, undefined, 3], renamed.text);
});

withWorld('the test product is not started again while its repo is being set up', { offers: true, isAdmin: true }, async (w) => {
  await w.send('pat', 'POST', '/portal-api/fleet-test-product', '{}');
  await w.registry.claimRepo('fleet-test-product', 'acme/tried');
  w.installed.flow!.push('acme/tried');
  await w.registry.recordFlowRun('fleet-test-product', { runId: '', state: 'failed', progress: 'Flo stopped.', startedBy: 'user:pat' });
  const pressed = await w.send('pat', 'POST', '/ui/products/fleet-test-product/github', 'action=github', 'application/x-www-form-urlencoded');
  let again = { status: 0 };
  whileFinishing(w, async () => { again = await w.send('pat', 'POST', '/portal-api/fleet-test-product', '{}'); });
  await w.callback(new URL(pressed.to).searchParams.get('state')!);
  assert.equal(again.status, 409);
  assert.equal(w.wakes.length, 1);
});

for (const [code, said] of [
  ['not_repo_admin', /not an admin/], ['may_not_create', /does not let you create/], ['repo_exists', /already exists/], ['repo_not_marked', /could not be marked/],
  ['repo_missing', /Flo is not on acme\/widget-shop yet, so nothing was done\./], ['template_failed', /template repo/], ['github_unavailable', /GitHub is not answering or asks to wait/],
] as const) {
  // As the contract says it, and with the code in `error` under another status.
  for (const finish of [refusal(code), { status: 409, body: { error: code, login: 'pat-example' } }]) {
    withWorld(`${code} (HTTP ${finish.status}): the account is shown, and the used authorization is kept`, { offers: true, finish }, async (w) => {
      await w.save();
      const r = await w.back(await w.go());
      assert.match(r.text, said);
      assert.match(r.text, /GitHub account: pat-example\./);
      assert.doesNotMatch(r.text, /is created\./);
      const kept = (await w.registry.get('widget-shop'))!.repoSetups!;
      assert.deepEqual(kept.map((k) => ({ ...k, at: '' })), [{ repo: 'acme/widget-shop', by: 'user:pat', githubLogin: 'pat-example', at: '', createdNow: false, refused: code, apps: [] }]);
      assert.equal(w.wakes.length, code === 'repo_exists' ? 1 : 0);
    });
  }
}

for (const [status, error, said] of [
  [400, 'state_invalid', /took too long or was used already/], [400, 'bad_input', /did not accept this step/], [403, 'forbidden', /does not let you do this step/],
  [409, 'busy', /Someone else is doing this step/], [401, 'unauthorized', /sign-in has ended, so nothing was done\. Sign in to this portal again, then start this step again/],
] as const) {
  for (const body of [{ error }, ...(error === 'state_invalid' ? [] : ['no JSON'])]) {
    withWorld(`HTTP ${status} ${error}${typeof body === 'string' ? ' without a code' : ''}: nothing was done, nothing is kept, and the person can start again`, { offers: true, finish: { status, body } }, async (w) => {
      await w.save();
      const r = await w.back(await w.go());
      assert.match(r.text, said);
      assert.match(r.text, /Continue to GitHub/);
      assert.equal((await w.registry.get('widget-shop'))!.repoSetups, undefined);
    });
  }
}

// The factory is restarting, or its client secret for Flo's app is not the current one. Neither is about the person.
for (const [finish, said] of [
  [{ status: 503, body: { error: 'not_ready' } }, /The factory is not ready for this step, so nothing was done/],
  [{ status: 503, body: { error: 'state_file_damaged' } }, /can(?:&#39;|')t read its own notes about this step, so nothing was done/],
  [{ status: 503, body: { error: 'repo_record_not_written' } }, /could not write down that this repo is being set up, so nothing was done/],
  [refusal('client_secret_refused'), /does not accept the client secret of Flo&#39;s app that the factory has, so nothing was done\. A fleet admin sets/],
] as const) {
  withWorld(`HTTP ${finish.status} ${/not_ready|state_file_damaged|repo_record_not_written/.exec(JSON.stringify(finish.body))?.[0] ?? 'client_secret_refused'}: nothing is kept, and the person can start again`, { offers: true, finish }, async (w) => {
    await w.save();
    const r = await w.back(await w.go());
    assert.match(r.text, said);
    assert.match(r.text, /Continue to GitHub/);
    assert.equal((await w.registry.get('widget-shop'))!.repoSetups, undefined);
  });
}

withWorld('a record that cannot be written does not hide what was done, and Flo is started', { offers: true }, async (w) => {
  await w.save();
  const state = await w.go();
  w.registry.recordRepo = async () => { throw new Error('disk-full-detail'); };
  const r = await w.back(state);
  assert.equal(r.status, 200);
  assert.match(r.text, /acme\/widget-shop is created\..*could not write it down/s);
  assert.doesNotMatch(r.text, /disk-full-detail/);
  assert.equal(w.wakes.length, 1);
});

withWorld('something fails while Flo is started: the result stays, and the product is free again', { offers: true }, async (w) => {
  await w.save();
  const state = await w.go();
  const look = w.registry.productForRepo.bind(w.registry);
  let fail = false;
  w.registry.productForRepo = async (repo) => { if (fail) throw new Error('read-detail'); return look(repo); };
  whileFinishing(w, async () => { fail = true; });
  const first = await w.callback(state);
  fail = false;
  assert.deepEqual([first.status, first.to], [303, '/ui/products/widget-shop/github']);
  const { text } = await w.page();
  assert.match(text, /acme\/widget-shop is created\..*it is not known whether she did/s);
  assert.doesNotMatch(text, /read-detail|being set up on GitHub now/);
});

withWorld('loading the page again during the wait says that it is working', { offers: true }, async (w) => {
  await w.save();
  const state = await w.go();
  let again = { status: 0, text: '' }, page = { status: 0, text: '' };
  whileFinishing(w, async () => { again = await w.callback(state); page = await w.page(); });
  const r = await w.back(state);
  assert.equal(again.status, 409);
  assert.match(again.text, /being set up on GitHub now.*href="\/ui\/products\/widget-shop"/s);
  assert.match(page.text, /being set up on GitHub now/);
  for (const t of [again.text, page.text]) assert.doesNotMatch(t, /name="action"|not started from your portal/);
  assert.match(r.text, /acme\/widget-shop is created\./);
  assert.equal(w.asked(FINISH).length, 1);
});

withWorld('back from GitHub after a rename: it is said that the name changed', { offers: true }, async (w) => {
  await w.save();
  const state = await w.go();
  await rename(w);
  const r = await w.callback(state);
  assert.equal(r.status, 400);
  assert.match(r.text, /name was changed while you were at GitHub, so nothing was done there/);
});

for (const [name, finish] of [['no answer', null], ['a gateway that gave up', { status: 504, body: '<html>' }], ['a gateway that is overloaded', { status: 503, body: '<html>' }]] as const) {
  withWorld(`${name}: the product is held, and the page says when to try again`, { offers: true, finish }, async (w) => {
    await w.save();
    const r = await w.back(await w.go());
    assert.match(r.text, /answer did not arrive.*may still be working on it.*Try again in 5 minutes/s);
    assert.doesNotMatch(r.text, /name="action"/);
    assert.deepEqual([(await w.press('flo')).status, (await w.press('github')).status, (await rename(w)).status, w.wakes.length], [409, 409, 409, 0]);
    assert.equal((await w.registry.get('widget-shop'))!.repoSetups![0]!.refused, 'no_answer');
    assert.equal((await w.registry.get('widget-shop'))!.repoSetups![0]!.createdNow, undefined);
  });
}

test('a held product frees itself after five minutes', async () => {
  const a = await alone(1);
  assert.ok(a.setup.take(a.session, 'signed'));
  a.wait(60_000);
  a.setup.leaveHeld('widget-shop');
  assert.deepEqual(a.setup.holds('widget-shop'), { unanswered: true, msLeft: HOLD_MS - 60_000 });
  a.wait(HOLD_MS - 60_001);
  assert.equal(a.setup.busy('widget-shop'), true);
  a.wait(1);
  assert.equal(a.setup.busy('widget-shop'), false);
  assert.ok(HOLD_MS <= 5 * 60_000);
});

withWorld('a repo decision that fails gets an answer, and the portal goes on', { offers: true }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  // Shaped like a GitHub token, so the registry refuses it. Put together here so that no scanner takes it for one.
  const secret = await decide(w, { action: 'other-repo', repo: `acme/${'gh' + 'p_'}${'a1B2'.repeat(9)}` });
  assert.deepEqual([secret.status, secret.json?.error], [400, 'secret_rejected'], secret.text);
  w.registry.recordRepo = async () => { throw new Error('disk-full-detail'); };
  const failed = await decide(w, { action: 'other-repo', repo: 'acme/new-shop' });
  assert.equal(failed.status, 500);
  assert.equal((await w.send('pat', 'GET', '/ui/products')).status, 200);
});

test('finish without a factory sign-in sends nothing, so it does not say that the factory may be working', async () => {
  const a = await alone(1);
  const p = a.setup.take(a.session, 'signed')!;
  const r = await a.setup.finish(a.other, p, { code: 'c', state: 'signed' });
  assert.equal(r.kind, 'problem');
  assert.ok(r.kind === 'problem' && !r.unanswered && !r.used);
  assert.match((r as { message: string }).message, /sign-in has ended, so nothing was done/);
});

for (const [offers, connect, signIn] of [[true, true, true], [true, undefined, undefined], [undefined, true, undefined]] as const) {
  withWorld(`the repo check ${signIn ? 'leaves it to the page' : 'checks the repo'} (offered: ${offers === true}, asked by the chat: ${connect === true})`, { offers }, async (w) => {
    const r = await w.send('pat', 'POST', '/portal-api/repo-check', JSON.stringify({ repo: 'acme/old-shop', connect }));
    assert.deepEqual([r.status, r.json.signIn, typeof r.json.verdict], [200, signIn, signIn ? 'undefined' : 'string'], r.text);
  });
}

// The factory's real answers (its github-repo-setup.ts), and people it shows little to.

const KNOWN = { agents: Object.fromEntries(ROLES.map((r) => [r, `acme-${r}`])), links: { acme: Object.fromEntries(ROLES.map((r) => [r, `https://github.com/apps/acme-${r}-app/installations/new`])) } };
const knownFleet = () => { const k = new KnownFleetStore(); void k.note(structuredClone(KNOWN)); return k; };

withWorld('someone who may not read the factory\'s agents creates the repo, by the names a fleet admin read before', { offers: true, plain: 'pat', knownFleet: knownFleet() }, async (w) => {
  await w.save();
  assert.match((await w.page()).text, /Continue to GitHub/);
  const done = await w.back(await w.go());
  assert.match(done.text, /acme\/widget-shop is created\..*Flo now sets up the rest/s);
  assert.deepEqual(w.asked('/start')[0]!.body.apps, ROLES.map((r) => `acme-${r}`));
  assert.equal(w.asked('/acme-flow/wake').length, 1, 'and it is the fleet\'s Flo that is started');
  // The factory does not show the apps, so what the sign-in did counts.
  assert.match((await w.page()).text, /All six agents were added\. This is from the last sign-in; it could not be checked/);
});

withWorld('without kept names the usual ones are tried, and the factory says whether they are right', { offers: true, plain: 'pat' }, async (w) => {
  await w.save();
  assert.doesNotMatch((await w.page()).text, /Continue to GitHub/, 'no agent of that name');
  assert.ok(w.calls.some((c) => /agents\/127-flow\/github-app\/repo-setup$|agents\/fleet-flow\/github-app\/repo-setup$/.test(c.path)));
});

withWorld('someone who may not see the apps connects an existing repo: Flo\'s link first, then the sign-in', { offers: true, plain: 'pat', knownFleet: knownFleet() }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  const { text } = await w.page();
  assert.match(text, /href="https:\/\/github\.com\/apps\/acme-flow-app\/installations\/new"[^>]*>Add Flo to acme\/old-shop on GitHub<\/a>.*\?added=1">I have added Flo/s);
  assert.doesNotMatch(text, /Sign in with GitHub<\/button>/);
  const done = await w.back(await w.go());
  assert.match(done.text, /All six agents were added\. This is from the last sign-in; it could not be checked/);
  assert.deepEqual((await w.registry.get('widget-shop'))!.repos, ['acme/old-shop']);
  assert.equal(w.wakes.length, 1);
});

withWorld('an existing repo without Flo\'s app: her link is shown first, and the sign-in can be done again', { offers: true, plain: 'pat', knownFleet: knownFleet(), finish: refusal('repo_missing') }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/widget-shop'] });
  const { text } = await w.back(await w.go());
  assert.match(text, /Flo is not on acme\/widget-shop yet, so nothing was done\..*acme-flow-app\/installations\/new/s);
  assert.equal(text.split('Flo is not on acme/widget-shop yet').length, 2, 'said once');
  assert.doesNotMatch(text, /Sign in with GitHub<\/button>/);
  const added = (await w.send('pat', 'GET', '/ui/products/widget-shop/github?added=1')).text;
  assert.match(added, /Sign in with GitHub<\/button>/);
  assert.doesNotMatch(added, /Flo is not on|Add Flo to/);
  assert.match((await stepsOf(w))['connect-github'].click, /^Flo is not on acme\/widget-shop yet, so nothing was done\. Choose the organization/);
  assert.deepEqual((await w.state()).addFlo[0].refused, ['acme/widget-shop']);
  assert.equal((await w.press('github')).status, 303, 'the sign-in can be done again');
  assert.equal(w.wakes.length, 0);
});

withWorld('an app the last sign-in could not add is named, and the sign-in is offered again', { offers: true, plain: 'pat', knownFleet: knownFleet() }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  w.notOnOrg.add('rev');
  await w.back(await w.go());
  await w.registry.recordFlowRun('widget-shop', { runId: 'run-1', state: 'finished', progress: 'Done', startedBy: 'user:pat' } as never);
  const s = await w.state('pat');
  assert.deepEqual(s.repos[0].agents.filter((a: any) => a.state !== 'on').map((a: any) => [a.name, a.state]), [['Rev', 'missing']]);
  assert.deepEqual(s.signIn, { repos: ['acme/old-shop'] });
});

withWorld('a fleet admin\'s look at the GitHub Apps is what a team member goes by, also after a restart', { offers: true, plain: 'pat', isAdmin: true }, async (w) => {
  const dir = mkdtempSync(join(tmpdir(), 'known-fleet-'));
  try {
    const keep = new KnownFleetStore(dir);
    const session = { id: 's', principal: 'user:lee', factoryGrant: { accessToken: 'tok-lee', clientId: 'c', tokenEndpoint: '', resource: '' } } as never;
    const ready = new FactoryReadiness({ factoryUrl: w.factoryUrl, sessions: new MemorySessionStore(), known: keep, env: {} });
    await ready.fleetAppRows(session, 'acme');
    assert.deepEqual(await new KnownFleetStore(dir).get(), KNOWN);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

withWorld('a busy factory is asked again with the same code, and the person gets the result', { offers: true, busy: 2 }, async (w) => {
  await w.save();
  const done = await w.back(await w.go());
  assert.match(done.text, /acme\/widget-shop is created\./);
  const sent = w.asked(FINISH).map((c) => c.body);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], sent[0]);
});

withWorld('a factory that stays busy is not asked for ever', { offers: true, busy: 99 }, async (w) => {
  await w.save();
  assert.match((await w.back(await w.go())).text, /Someone else is doing this step/);
  assert.equal(w.asked(FINISH).length, BUSY_TRIES);
});

withWorld('a repo that could not be marked: doing it again finishes it', { offers: true }, async (w) => {
  await w.save();
  const o = { ...refusal('repo_not_marked').body, createdNow: true };
  w.opts.finish = { status: 200, body: o };
  assert.match((await w.back(await w.go())).text, /could not be marked.*Do this step again: it goes on with the same repo and adds the agents that are missing/s);
  assert.equal(w.wakes.length, 0);
  w.opts.finish = { status: 200, body: { ...CREATE_ANSWER().body, createdNow: false, madeEarlier: true } };
  assert.match((await w.back(await w.go())).text, /created for this product in an earlier try.*Flo now sets up the rest/s);
  assert.equal(w.wakes.length, 1);
});

withWorld('the factory is not ready when the step starts: it is said, and nobody is sent to GitHub', { offers: true, noStartFor: 'acme/widget-shop' }, async (w) => {
  await w.save();
  const r = await w.press('github');
  assert.equal(r.status, 503);
  assert.match(r.text, /not ready for this step, so nothing was done/);
});

withWorld('an internal repo from a template, saved before fleet setup refused it, is left to Flo', { offers: true }, async (w) => {
  const { updated: _, ...now } = (await w.settings.get())!;
  const old = { ...now, new_product: { ...now.new_product, repo_visibility: 'internal', repo_template: 'acme/template' } };
  await assert.rejects(w.settings.put(old, 'user:boss'), /GitHub cannot copy a template repo into an internal repo/);
  w.settings.get = async () => ({ ...structuredClone(old), updated: null }) as never;
  await w.save();
  const { text } = await w.page();
  assert.doesNotMatch(text, /Continue to GitHub/);
  assert.match(text, /Flo creates acme\/widget-shop \(internal\)/);
  assert.equal((await w.press('github')).status, 409);
});

// ---- What is left (docs/whats-left.md): the same states, as steps.

const stepsOf = async (w: World) => {
  const r = await w.send('pat', 'GET', '/api/products/widget-shop/enablement');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(Object.keys(r.json), ['steps']);
  assert.deepEqual(r.json.steps.map((s: any) => s.id), ['register-product', 'connect-github', 'add-agents', 'have-a-cloud', 'send-prd', 'approve-map', 'tell-flo-to-go']);
  for (const s of r.json.steps) {
    if (s.state === 'done' || s.state === 'working') assert.deepEqual([s.call, s.link, s.click], [undefined, undefined, undefined], `${s.id} has nothing to do`);
    else assert.ok(s.call || (s.link && s.click), `${s.id} has a call, or a link with what to click`);
    assert.equal(Boolean(s.why), s.state === 'blocked' || s.state === 'working', s.id);
  }
  // The product's page shows this list and nothing else.
  const page = (await w.send('pat', 'GET', '/ui/products/widget-shop')).text;
  assert.deepEqual([...page.matchAll(/data-step="([^"]+)" data-state="([^"]+)"/g)].map((m) => [m[1], m[2]]), r.json.steps.map((s: any) => [s.id, s.state]));
  return Object.fromEntries(r.json.steps.map((s: any) => [s.id, s])) as Record<string, any>;
};

withWorld('what is left of an existing product with two repos: Flo by hand, one sign-in, then the PRD', { offers: true }, async (w) => {
  await w.save(TWO);
  let s = await stepsOf(w);
  const github = 'https://portal.test/ui/products/widget-shop/github';
  assert.deepEqual([s['connect-github'].state, s['connect-github'].link, s['connect-github'].ai, s['connect-github'].who], ['next', 'https://github.com/apps/acme-flow-app/installations/new', 'person only', 'repo admin']);
  assert.equal(s['connect-github'].click, `Choose the organization if GitHub asks. Choose "Only select repositories", add acme/club-web and acme/club-api, keep those already chosen, and press Save. If GitHub shows "Request" instead of "Save", an organization owner has to approve it. ${github} then shows "Sign in with GitHub" by itself: press it. ${boardConsent('acme/club-web')}`);
  assert.deepEqual(['add-agents', 'tell-flo-to-go'].map((id) => s[id].state), ['later', 'later']);
  withFlo(w);
  s = await stepsOf(w);
  assert.deepEqual([s['connect-github'].state, s['connect-github'].link, s['connect-github'].click], ['next', github, 'Press "Sign in with GitHub". You have to be an admin of acme/club-web and acme/club-api. The missing agents are added at the same time. ' + boardConsent('acme/club-web')]);
  await w.through(await w.go());
  s = await stepsOf(w);
  // Flo looks at the repos for the first time. What comes of it is not known before she is done.
  assert.deepEqual([s['connect-github'].state, s['add-agents'].state, s['add-agents'].why], ['done', 'working', 'Flo is setting up Widget Shop now.']);
  const run = (await w.registry.get('widget-shop'))!.flowRun!;
  await w.registry.recordFlowRun('widget-shop', { ...run, state: 'failed', failure: 'Flo may not read acme/club-api.' });
  s = await stepsOf(w);
  const again = { method: 'POST', path: '/portal-api/products/widget-shop/repo', body: { action: 'retry' } };
  assert.deepEqual([s['add-agents'].state, s['add-agents'].call], ['next', again]);
  assert.match(s['add-agents'].click, /Flo may not read acme\/club-api\./);
  const retried = await w.send('pat', again.method, again.path, JSON.stringify(again.body));
  assert.equal(retried.status, 200, retried.text);
  assert.equal((await stepsOf(w))['add-agents'].state, 'working');
  await w.registry.recordFlowRun('widget-shop', { ...(await w.registry.get('widget-shop'))!.flowRun!, state: 'succeeded', progress: 'Done.' });
  await w.registry.recordRepo('widget-shop', { floTold: TWO.repos });
  s = await stepsOf(w);
  assert.deepEqual([s['add-agents'].state, s['add-agents'].call], ['next', again], 'without a board she would stop at the first story');
  assert.match(s['add-agents'].click, /The portal knows of no board/);
  await w.registry.recordNewProductSetup('widget-shop', { board: 'acme/projects/7', boardUrl: 'https://github.com/orgs/acme/projects/7', sdlcCommit: 'a'.repeat(40) });
  s = await stepsOf(w);
  assert.deepEqual([s['add-agents'].state, s['add-agents'].title], ['done', 'Add the agents to the repos: acme/club-web and acme/club-api']);
  // Her run on a map says nothing about the repos.
  await w.registry.recordFlowRun('widget-shop', { runId: 'run-9', state: 'failed', progress: 'x', startedBy: 'user:pat', purpose: 'map-handoff' });
  assert.equal((await stepsOf(w))['add-agents'].state, 'done');
});

/** A new product with its repo and an approved map, and whoever Pat is may tell Flo to go. */
async function withApprovedMap(w: World): Promise<string> {
  await w.save({ team: [{ id: 'user:pat', role: 'product_owner' }] });
  await w.through(await w.go());
  await w.registry.claimRepo('widget-shop', 'acme/widget-shop');
  const map = 'epic-40';
  const ok = await w.send('pat', 'POST', `/api/products/widget-shop/maps/${map}/approve`, JSON.stringify({ revision: 1 }));
  assert.equal(ok.status, 201, ok.text);
  return map;
}
const RETRY = { method: 'POST', path: '/portal-api/products/widget-shop/repo', body: { action: 'retry' } };
const failed = (more: object = {}) => ({ runId: '', state: 'failed' as const, progress: 'Flo stopped.', failure: 'No board was created.', startedBy: 'user:pat', purpose: 'onboarding' as const, ...more });

withWorld('a go does not hide that Flo did not finish setting a new product up', { offers: true }, async (w) => {
  const map = await withApprovedMap(w);
  const go = () => w.send('pat', 'POST', `/api/products/widget-shop/maps/${map}/go`, '{}');
  const page = async () => (await w.send('pat', 'GET', `/ui/products/widget-shop/maps/${map}`)).text;
  const still = (await w.registry.get('widget-shop'))!.flowRun!;
  assert.deepEqual([(await go()).status, still.state], [409, 'running'], 'she is at it');
  await w.registry.recordFlowRun('widget-shop', failed());
  const wakes = w.wakes.length;
  const no = await go();
  assert.deepEqual([no.status, no.json.error, w.wakes.length], [409, 'product_not_set_up', wakes], no.text);
  assert.match(no.json.errors[0], /No board was created\. Start her again first/);
  assert.equal((await w.registry.get('widget-shop'))!.flowRun!.failure, 'No board was created.', 'the failure is still there');
  assert.match(await page(), /id="flow-go-not-yet"[\s\S]*No board was created/);
  assert.doesNotMatch(await page(), /id="flow-go"/);
  assert.deepEqual((await stepsOf(w))['add-agents'].call, RETRY);
  // Set up: the same go is taken, and the page has the button.
  await w.registry.recordNewProductSetup('widget-shop', { board: 'acme/projects/7', boardUrl: 'https://github.com/orgs/acme/projects/7', sdlcCommit: 'a'.repeat(40) });
  assert.match(await page(), /id="flow-go"/);
  const ok = await go();
  assert.equal(ok.status, 200, ok.text);
});

withWorld('an existing product without a board: Flo is asked for it, and one the agents work on already is left alone', { offers: true }, async (w) => {
  await w.registry.register({ name: 'Widget Shop', kind: 'existing', repos: ['acme/old-shop'], techLead: 'user:pat', pm: 'user:pat', team: [{ id: 'user:pat', role: 'product_owner' }] });
  for (const on of Object.values(w.installed)) on!.push('acme/old-shop');
  const map = '/api/products/widget-shop/maps/epic-40';
  assert.equal((await w.send('pat', 'POST', `${map}/approve`, '{"revision":1}')).status, 201);
  const go = () => w.send('pat', 'POST', `${map}/go`, '{}');
  await w.registry.recordFlowRun('widget-shop', failed({ failure: 'x' }));
  let s = await stepsOf(w);
  assert.deepEqual([s['add-agents'].state, s['add-agents'].call, /Press "Start Flo again"\. If acme\/old-shop has no sdlc\.yaml, Flo creates a board/.test(s['add-agents'].click)], ['next', RETRY, true], 'a start is the yes, so it says for what');
  const merge = 'A person merges it, because the rules of the branch ask for one.';
  const pull = { url: 'https://github.com/acme/old-shop/pull/10', waits: 'person' as const, why: merge, since: new Date().toISOString(), looks: 0 };
  await w.registry.recordBoardPull('widget-shop', pull);
  s = await stepsOf(w);
  assert.deepEqual([s['add-agents'].state, s['add-agents'].title, s['add-agents'].link, s['add-agents'].call, s['add-agents'].ai], ['next', 'Merge Flo\'s pull request in acme/old-shop', pull.url, RETRY, 'person only']);
  assert.match(s['add-agents'].click, /^Press "Merge pull request" there.* the portal cannot wake Flo by itself, so she looks again only when somebody presses "Look now"/);
  // A person closed it: only a person can reopen it, so an AI is not sent round in circles.
  await w.registry.recordBoardPull('widget-shop', { ...pull, closed: true, removed: true });
  s = await stepsOf(w);
  assert.deepEqual([s['add-agents'].state, s['add-agents'].title, s['add-agents'].ai], ['next', 'Add sdlc.yaml to acme/old-shop again', 'person only']);
  assert.doesNotMatch(s['add-agents'].click, /Reopen/);
  await w.registry.recordBoardPull('widget-shop', { ...pull, closed: true });
  s = await stepsOf(w);
  assert.deepEqual([s['add-agents'].state, s['add-agents'].title, s['add-agents'].link, s['add-agents'].ai], ['next', 'Reopen and merge Flo\'s pull request in acme/old-shop', pull.url, 'person only']);
  assert.match(s['add-agents'].click, /^Press "Reopen pull request" there, then "Merge pull request"/);
  assert.doesNotMatch(s['add-agents'].click, /creates a board/);
  const consent = async () => /creates a board for the product/.test((await w.send('pat', 'GET', '/ui/products/widget-shop/github')).text);
  assert.equal(await consent(), false, 'a closed pull request is not opened again');
  await w.registry.recordBoardPull('widget-shop', pull);
  assert.equal(await consent(), true);
  const no = await go();
  assert.deepEqual([no.status, no.json.error, no.json.errors[0].includes(merge)], [409, 'product_not_set_up', true], no.text);
  // From before the portal asked for a board: told to go already. Nothing is opened again and nothing is refused.
  const lock = w.locks.get('widget-shop', 'epic-40')!;
  w.locks.setFlow('widget-shop', 'epic-40', { ...lock.flow, runId: 'run-3', state: 'succeeded', progress: 'x' });
  await w.registry.recordFlowRun('widget-shop', { runId: 'run-2', state: 'succeeded', progress: 'x', startedBy: 'user:pat' });
  s = await stepsOf(w);
  assert.deepEqual([s['add-agents'].state, s['tell-flo-to-go'].state], ['done', 'done']);
  w.locks.setFlow('widget-shop', 'epic-40', { ...lock.flow, runId: 'run-3', state: 'failed', progress: 'x' });
  assert.equal((await go()).status, 200);
});

withWorld('a new product at work is not held up by a later start of Flo that came to nothing', { offers: true }, async (w) => {
  // From before the portal recorded a board: the agents are on its repo, and Flo was told to go on its first map.
  const map = w.drafts.current('widget-shop')!.maps[0]!.json as { epic: object };
  w.drafts.publishFromArchie({ productId: 'widget-shop', sessionId: 's', actor: 'x', prdTitle: 'PRD', runId: 'r', epics: [{ epicNumber: 40, json: map }, { epicNumber: 50, json: { ...map, epic: { ...map.epic, id: 'EPIC-50', title: 'The second map' } } }] } as never);
  await withApprovedMap(w);
  for (const on of Object.values(w.installed)) on!.push('acme/widget-shop');
  const go = (map: string) => w.send('pat', 'POST', `/api/products/widget-shop/maps/${map}/go`, '{}');
  const { flow } = w.locks.get('widget-shop', 'epic-40')!;
  const stalled = { ...flow, runId: 'run-3', state: 'failed' as const, progress: 'x' };
  const second = async () => {
    w.locks.setFlow('widget-shop', 'epic-50', { ...flow, runId: '' });
    return go('epic-50');
  };
  const approved = await w.send('pat', 'POST', '/api/products/widget-shop/maps/epic-50/approve', '{"revision":1}');
  assert.equal(approved.status, 201, approved.text);
  w.locks.setFlow('widget-shop', 'epic-40', stalled);
  // "Start Flo again": while she is at it, no go.
  await w.registry.recordFlowRun('widget-shop', failed());
  const again = await w.send('pat', RETRY.method, RETRY.path, JSON.stringify(RETRY.body));
  assert.equal(again.status, 200, again.text);
  for (const no of [await second()]) assert.deepEqual([no.status, no.json.error, /Tell her to go when she is done/.test(no.text)], [409, 'product_not_set_up', true], no.text);
  for (const [how, run] of Object.entries({
    failed: failed(),
    // A lost run is asked about again, and this factory says that every run is going, so that one has no id.
    lost: failed({ state: 'lost', failure: 'The factory does not know her run any more.' }),
    unconfirmed: failed({ state: 'unknown', failure: undefined, startedAt: '2026-01-01T00:00:00.000Z' }),
    'held up': failed({ state: 'stuck' }),
  })) {
    w.locks.setFlow('widget-shop', 'epic-40', stalled);
    await w.registry.recordFlowRun('widget-shop', run as never);
    const add = (await stepsOf(w))['add-agents'];
    assert.deepEqual([add.state, add.call], ['done', undefined], `${how}: ${add.why ?? add.click}`);
    const first = await go('epic-40');
    assert.equal(first.status, 200, `${how}, the map she was told to go on: ${first.text}`);
    assert.equal(first.json.alreadyStarted, true);
    await w.registry.recordFlowRun('widget-shop', run as never);
    const next = await second();
    assert.equal(next.status, 200, `${how}, the second map: ${next.text}`);
  }
});

withWorld('a new product without board and sdlc.yaml is not finished after a run on a map, and Flo can be started again', { offers: true }, async (w) => {
  await withApprovedMap(w);
  const handoff = { runId: 'run-7', progress: 'x', startedBy: 'user:pat', purpose: 'map-handoff' as const };
  for (const state of ['succeeded', 'failed', 'lost'] as const) {
    // A lost run is asked about again, and this factory says that every run is going, so that one has no id.
    await w.registry.recordFlowRun('widget-shop', { ...handoff, state, ...(state === 'lost' ? { runId: '' } : {}) });
    const add = (await stepsOf(w))['add-agents'];
    assert.deepEqual([add.state, add.call], ['next', RETRY], state);
    assert.match(add.click, /The portal knows of no board and no sdlc\.yaml for it\./);
  }
  await w.registry.recordFlowRun('widget-shop', { ...handoff, state: 'succeeded' });
  assert.match((await w.send('pat', 'GET', '/portal-api/products/widget-shop')).json.startAgain, /no board/);
  const r = await w.send('pat', RETRY.method, RETRY.path, JSON.stringify(RETRY.body));
  assert.equal(r.status, 200, r.text);
  assert.ok(w.wakes.at(-1)!.onboarding, 'she sets the product up');
});

withWorld('what is left when an app is not installed, or was taken off a repo again', { offers: true }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  w.notOnOrg.add('flow');
  let s = await stepsOf(w);
  assert.deepEqual([s['connect-github'].state, s['connect-github'].why], ['blocked', 'Flo\'s GitHub App is not installed on acme. A GitHub owner of acme installs it. That is part of fleet setup.']);
  w.notOnOrg.clear();
  w.installed.flow!.push('acme/old-shop');
  await w.back(await w.go());
  w.notOnOrg.add('rev');
  s = await stepsOf(w);
  assert.deepEqual([s['connect-github'].state, s['add-agents'].state], ['done', 'blocked']);
  assert.match(s['add-agents'].why, /^Not installed on the organization: acme\/old-shop: Rev\. A GitHub owner installs them\./);
  w.notOnOrg.clear();
  w.installed.rev!.length = 0;
  await w.registry.recordFlowRun('widget-shop', { runId: '', state: 'succeeded', progress: 'Done.', startedBy: 'user:pat' });
  s = await stepsOf(w);
  assert.deepEqual([s['add-agents'].state, s['add-agents'].title, s['add-agents'].ai], ['next', 'Add the agents to the repo (missing on acme/old-shop: Rev)', 'person only']);
});

withWorld('what is left when the person may not see the apps: it says so, and does not hold up the PRD', { offers: true, plain: 'pat', knownFleet: knownFleet() }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  assert.match((await stepsOf(w))['connect-github'].click, /You can skip adding her if Flo is on it already\. If acme\/old-shop has no sdlc\.yaml/);
  await w.registry.claimAdminRepo('widget-shop', 'acme/old-shop');
  const s = await stepsOf(w);
  assert.deepEqual([s['connect-github'].state, s['add-agents'].state], ['done', 'blocked']);
  assert.match(s['add-agents'].why, /^The portal can't see whether these are on the repo: acme\/old-shop: Flo, Archie, Cody, Rev, Tessa and Thanos\. A fleet admin can look\.$/);
});

withWorld('what is left of a new product: the person creates the repo, and someone else on the fleet sees no more than before', { offers: true }, async (w) => {
  await w.save();
  const s = await stepsOf(w);
  assert.deepEqual([s['connect-github'].state, s['connect-github'].title, s['connect-github'].who], ['next', 'Connect GitHub: create the repo acme/widget-shop', 'product team']);
  assert.equal((await w.send('outsider', 'GET', '/api/products/widget-shop/enablement')).status, 404);
  assert.equal((await w.send(null, 'GET', '/api/products/widget-shop/enablement')).status, 401);
  assert.equal((await w.send('pat', 'GET', '/api/setup/status')).status, 403);
});

withWorld('what a person presses on the GitHub page is a call too, except the sign-in', { offers: true }, async (w) => {
  await w.save(TWO);
  withFlo(w);
  const post = (body: object, as: 'pat' | 'outsider' = 'pat') => w.send(as, 'POST', '/portal-api/products/widget-shop/github', JSON.stringify(body));
  const only = await post({ action: 'github' });
  assert.deepEqual([only.status, only.json.error, only.json.url], [403, 'person_only', 'https://portal.test/ui/products/widget-shop/github']);
  assert.deepEqual([(await post({ action: 'add-repo', repo: 'nonsense' })).status, (await post({})).status, (await post({ action: 'flo' }, 'outsider')).status], [400, 400, 404]);
  const added = await post({ action: 'add-repo', repo: 'acme/third' });
  assert.deepEqual([added.status, added.json.repos.map((r: any) => r.repo), added.json.error], [200, [...TWO.repos, 'acme/third'], undefined]);
  assert.deepEqual((await post({ action: 'leave-out', repo: 'acme/third' })).json.repos.map((r: any) => r.repo), TWO.repos);
  await w.callback(await w.go());
  const flo = await post({ action: 'flo' });
  assert.deepEqual([flo.status, flo.json.floWorking, w.wakes.length], [200, true, 1], flo.text);
  const late = await post({ action: 'add-repo', repo: 'acme/third' });
  assert.deepEqual([late.status, late.json.error], [409, 'github_step_refused']);
  const strange = await post({ action: 'dance' });
  assert.deepEqual([strange.status, /action must be/.test(strange.text)], [400, true], 'an action that does not exist is that, whatever Flo is doing');
});

withWorld('Flo cannot be started on the GitHub page: the answer says why and what is possible', { offers: true }, async (w) => {
  const flo = async () => (await w.send('pat', 'POST', '/portal-api/products/widget-shop/github', JSON.stringify({ action: 'flo' }))).json.errors?.[0] ?? '';
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  assert.match(await flo(), /^acme\/old-shop is not connected to this product yet, and Flo starts after that\. An admin of the repo connects it: https:\/\/portal\.test\/ui\/products\/widget-shop\/github Nothing was changed\.$/);
});

withWorld('a new product that Flo did not finish: the list and the GitHub page name the call that starts her again', { offers: true }, async (w) => {
  await w.save();
  await w.through(await w.go());
  await w.registry.recordFlowRun('widget-shop', { runId: '', state: 'failed', progress: 'Flo stopped.', failure: 'No board was created.', startedBy: 'user:pat' });
  // The repo is there, but Flo never reported it: it is not to be created once more.
  let s = await stepsOf(w);
  assert.deepEqual([s['connect-github'].state, s['connect-github'].title, s['connect-github'].call.body], ['next', 'Start Flo again on acme/widget-shop', { action: 'retry' }]);
  await w.registry.claimRepo('widget-shop', 'acme/widget-shop');
  s = await stepsOf(w);
  assert.deepEqual([s['connect-github'].state, s['add-agents'].state, s['add-agents'].call], ['done', 'next', { method: 'POST', path: '/portal-api/products/widget-shop/repo', body: { action: 'retry' } }]);
  const no = await w.send('pat', 'POST', '/portal-api/products/widget-shop/github', JSON.stringify({ action: 'flo' }));
  assert.equal(no.status, 409);
  assert.match(no.text, /No board was created\. Start her again: POST \/portal-api\/products\/widget-shop\/repo with/);
  const { call } = s['add-agents'];
  // A start that was never confirmed is the same, once the wait for it is over.
  const unsure = (since: string) => w.registry.recordFlowRun('widget-shop', { runId: '', state: 'unknown', progress: 'Not confirmed.', startedBy: 'user:pat', watch: { since } });
  await unsure(new Date().toISOString());
  assert.equal((await stepsOf(w))['add-agents'].state, 'working');
  await unsure('2026-01-01T00:00:00Z');
  assert.deepEqual((await stepsOf(w))['add-agents'].call, call);
  const again = await w.send('pat', call.method, call.path, JSON.stringify(call.body));
  assert.equal(again.status, 200, again.text);
  assert.equal((await stepsOf(w))['add-agents'].state, 'working');
});

withWorld('the check of the repos for someone the factory does not show the apps: what the sign-in did, or that only an admin sees it', { offers: true, plain: 'pat', knownFleet: knownFleet() }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  await w.registry.claimAdminRepo('widget-shop', 'acme/old-shop');
  const look = async () => (await w.send('pat', 'GET', '/api/products/widget-shop/checks')).json[0];
  const before = await look();
  assert.deepEqual([...new Set(before.identities.map((i: any) => i.state))], ['not-visible']);
  assert.equal(before.allGreen, false);
  assert.doesNotMatch(JSON.stringify(before), /refused|lookup_error|403/);
  await w.registry.recordRepo('widget-shop', { repoSetup: { repo: 'acme/old-shop', createdNow: false, by: 'user:pat', at: '2027-01-01T00:00:00Z', apps: ['Flo', 'Archie', 'Cody', 'Rev', 'Tessa', 'Thanos'].map((name) => ({ name, result: name === 'Flo' ? 'already' : 'added' })) } } as never);
  const after = await look();
  assert.deepEqual([...new Set(after.identities.map((i: any) => i.state))], ['added']);
  assert.equal(after.allGreen, true);
});

withWorld('a repo that was created under the old name does not count for the new one', { offers: true }, async (w) => {
  await w.save();
  await w.through(await w.go());
  await w.registry.recordFlowRun('widget-shop', { runId: '', state: 'failed', progress: 'Flo stopped.', failure: 'No board was created.', startedBy: 'user:pat' });
  await w.registry.recordRepo('widget-shop', { repoName: 'widget-two' });
  const s = (await stepsOf(w))['connect-github'];
  assert.equal(s.title, 'Connect GitHub: create the repo acme/widget-two');
});

withWorld('a map that names a repo of somebody else is not approved, and the list has the call that tells Archie', { offers: true }, async (w) => {
  const map = JSON.parse(readFileSync(new URL('../../packages/map-design-system/examples/onboarding-maps/epic-40-engagement-loop.json', import.meta.url), 'utf8'));
  w.drafts.publishFromArchie({ productId: 'widget-shop', sessionId: 's', actor: 'x', prdTitle: 'PRD', runId: 'r', epics: [{ epicNumber: 40, json: { ...map, epic: { ...map.epic, repo: 'acme/elsewhere' } } }] } as never);
  await w.save({ team: [{ id: 'user:pat', role: 'product_owner' }] });
  await w.registry.claimRepo('widget-shop', 'acme/widget-shop');
  const no = await w.send('pat', 'POST', '/api/products/widget-shop/maps/epic-40/approve', JSON.stringify({ revision: 1 }));
  assert.deepEqual([no.status, no.json.error], [409, 'map_repo_not_yours'], no.text);
  assert.match(no.json.errors[0], /names the repo acme\/elsewhere/);
  const s = (await stepsOf(w))['approve-map'];
  assert.deepEqual([s.call.path, s.ai, /acme\/widget-shop/.test(s.call.body.message)], ['/api/products/widget-shop/maps/epic-40/talk', 'may', true]);
});

const OTHERS = 'acme/secret-billing';
const look = (w: World, as: 'pat' | 'outsider' = 'pat') => w.send(as, 'GET', '/portal-api/products/widget-shop/github?check=flo');

for (const allowed of [true, false]) {
  withWorld(`a member who is no admin, and the portal's own identity ${allowed ? 'may' : 'may not'} read the apps`, { offers: true, plain: 'pat', knownFleet: knownFleet(), ...(allowed ? { serviceToken: 'tok-portal' } : { serviceToken: 'tok-pat' }) }, async (w) => {
    await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
    w.installed.flow!.push(OTHERS);
    const first = (await w.page()).text;
    assert.match(first, /Add Flo to acme\/old-shop on GitHub/);
    assert.match(first, /If GitHub shows "Request" instead of "Save".*Please add the GitHub App Flo to acme\/old-shop: open https:\/\/github\.com\/apps\/acme-flow-app\/installations\/new /s);
    assert.doesNotMatch(first, /Sign in with GitHub<\/button>/);
    assert.deepEqual((await look(w)).json, { repos: [{ repo: 'acme/old-shop', flo: allowed ? 'missing' : 'unknown' }] });
    assert.equal(first.includes('data-flo-watch='), allowed, 'it waits only where it can see');
    assert.match(first, /I have added Flo, go on/);
    w.installed.flow!.push('acme/old-shop');
    const now = await look(w);
    assert.equal(now.json.repos[0].flo, allowed ? 'on' : 'unknown');
    const page = (await w.page()).text;
    assert.equal(page.includes('Sign in with GitHub</button>'), allowed, 'Flo appears');
    assert.equal(page.includes('Add Flo to acme/old-shop'), !allowed);
    // Nothing names another repo, and a look starts and changes nothing.
    for (const text of [first, page, now.text, JSON.stringify(await w.state())]) assert.ok(!text.includes('secret-billing'));
    assert.deepEqual([w.asked('/repo-setup/start').length, w.wakes.length], [0, 0]);
    // Who is not on the team gets nothing, and the portal's identity is not used for them.
    const reads = w.calls.length;
    for (const r of [await look(w, 'outsider'), await w.page('outsider')]) {
      assert.equal(r.status, 404);
      assert.ok(!r.text.includes('old-shop') || r.json === null);
    }
    assert.ok(!w.calls.slice(reads).some((c) => c.path.endsWith('/installations')));
  });
}

withWorld('the factory tells a member which apps are on the repo: no button to press, the page moves on', { offers: true, plain: 'pat', knownFleet: knownFleet(), appsCall: true }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  const first = (await w.page()).text;
  assert.match(first, /href="https:\/\/github\.com\/apps\/acme-flow-app\/installations\/new"[^>]*>Add Flo to acme\/old-shop on GitHub<\/a>.*data-flo-watch=/s);
  assert.match(first, /I have added Flo, go on/);
  assert.doesNotMatch(first, /Sign in with GitHub<\/button>/);
  assert.deepEqual((await look(w)).json.repos, [{ repo: 'acme/old-shop', flo: 'missing' }]);
  w.installed.flow!.push('acme/old-shop');
  assert.deepEqual((await look(w)).json.repos, [{ repo: 'acme/old-shop', flo: 'on' }]);
  assert.match((await w.page()).text, /Sign in with GitHub<\/button>/);
  const reads = w.calls.length;
  assert.equal((await look(w, 'outsider')).status, 404);
  assert.ok(!w.calls.slice(reads).some((c) => c.path.endsWith('/repo-setup/apps')));
});

const ON = { agentId: 'acme-flow', app: 'acme-flow-app', installed: true };
for (const [what, appsCall] of Object.entries({
  'an empty list': { status: 200, body: { repo: 'acme/old-shop', apps: [] } },
  'an empty answer': { status: 200, body: {} },
  'no answer from GitHub': { status: 200, body: { repo: 'acme/old-shop', apps: [{ ...ON, installed: null }] } },
  'an answer about another repo': { status: 200, body: { repo: 'acme/other', apps: [ON] } },
  'a refusal': { status: 429, body: { error: 'rate_limited' } },
  'a failure': { status: 500, body: { apps: [ON] } },
})) {
  withWorld(`${what} about the apps never counts as Flo being there`, { offers: true, plain: 'pat', knownFleet: knownFleet(), appsCall }, async (w) => {
    await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
    assert.deepEqual((await look(w)).json.repos, [{ repo: 'acme/old-shop', flo: 'unknown' }]);
    const page = (await w.page()).text;
    assert.match(page, /I have added Flo/);
    assert.doesNotMatch(page, /Sign in with GitHub<\/button>/);
  });
}

withWorld('the waiting page may run its script, which moves on only when Flo is on every repo it waits for', { offers: true }, async (w) => {
  await w.save(TWO);
  const page = await w.page();
  assert.ok(page.text.includes(`<script>${FLO_WATCH_SCRIPT}</script>`));
  assert.ok(page.csp.includes(`'sha256-${createHash('sha256').update(FLO_WATCH_SCRIPT).digest('base64')}'`));
  let answer: unknown = null;
  const moved: string[] = [], next: Array<() => Promise<void>> = [];
  const el = { dataset: { floWatch: '/look', repos: JSON.stringify(TWO.repos) } };
  new Function('document', 'fetch', 'setTimeout', 'location', FLO_WATCH_SCRIPT)({ querySelector: () => el },
    async () => ({ ok: true, json: async () => answer }), (f: () => Promise<void>, ms: number) => { assert.equal(ms, 5000); next.push(f); }, { pathname: '/here', replace: (to: string) => moved.push(to) });
  for (const on of [[], TWO.repos.slice(0, 1), TWO.repos]) {
    assert.deepEqual(moved, []);
    answer = { repos: TWO.repos.map((repo) => ({ repo, flo: on.includes(repo) ? 'on' : 'missing' })) };
    await next.shift()!();
  }
  assert.deepEqual(moved, ['/here']);
});

withWorld('a repo that GitHub does not show Flo on: the page asks about the name, and the person may go on to the sign-in', { offers: true, plain: 'pat', knownFleet: knownFleet(), appsCall: true }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  const first = (await w.page()).text;
  assert.match(first, /Is the name acme\/old-shop right\?/);
  assert.match(first, /\?added=1">I have added Flo, go on/);
  const on = (await w.send('pat', 'GET', '/ui/products/widget-shop/github?added=1')).text;
  assert.match(on, /name="added" value="1"><button type="submit">Sign in with GitHub<\/button>/);
  assert.equal((await w.press('github')).status, 409);
  assert.equal((await w.press('github', 'pat', { added: '1' })).status, 303);
  assert.equal(w.asked('/repo-setup/start')[0]!.body.repo, 'acme/old-shop');
});

withWorld('one repo without Flo does not hold up the one that is ready, on the page or in what is left', { offers: true }, async (w) => {
  await w.save(TWO);
  w.installed.flow!.push('acme/club-api');
  const { text } = await w.page();
  assert.match(text, /admin of acme\/club-api\..*Sign in with GitHub<\/button>.*<h2>Add Flo to acme\/club-web<\/h2>/s);
  const step = (await stepsOf(w))['connect-github'];
  assert.match(step.click, /^Press "Sign in with GitHub" for acme\/club-api;.*Then acme\/club-web, which still waits for Flo:/);
  const done = await w.back(await w.go());
  assert.deepEqual(w.asked('/repo-setup/start').map((c) => c.body.repo), ['acme/club-api']);
  assert.match(done.text, /Add Flo to acme\/club-web/);
});

withWorld('Flo not on the organization at all: an owner installs her first, and the page waits for that', { offers: true, plain: 'nobody', appsCall: true }, async (w) => {
  w.notOnOrg.add('flow');
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  const { text } = await w.page();
  assert.match(text, /An organization owner installs Flo on acme first.*href="https:\/\/github\.com\/apps\/acme-flow-app\/installations\/new"[^>]*>Install Flo on acme<\/a>/s);
  assert.match(text, /data-installs="\[&quot;acme\/old-shop&quot;\]"/);
  assert.doesNotMatch(text, /Add Flo to|Sign in with GitHub<\/button>/);
  assert.deepEqual((await look(w)).json.repos, [{ repo: 'acme/old-shop', flo: 'not-installed' }]);
  w.notOnOrg.delete('flow');
  assert.deepEqual((await look(w)).json.repos, [{ repo: 'acme/old-shop', flo: 'missing' }]);
});

withWorld('a repo seen with Flo stays so when the next answer fails, and only the repos awaited are asked about', { offers: true, plain: 'pat', knownFleet: knownFleet(), appsCall: true }, async (w) => {
  await w.save(TWO);
  w.installed.flow!.push('acme/club-web');
  const ask = () => w.send('pat', 'GET', '/portal-api/products/widget-shop/github?check=flo&repo=acme%2Fclub-web');
  assert.deepEqual((await ask()).json.repos, [{ repo: 'acme/club-web', flo: 'on' }]);
  const reads = w.asked('/repo-setup/apps').length;
  assert.equal(reads, 1, 'the repo that is not awaited is not asked about');
  w.opts.appsCall = { status: 429, body: { error: 'rate_limited' } };
  assert.deepEqual((await ask()).json.repos, [{ repo: 'acme/club-web', flo: 'on' }]);
  assert.equal(w.asked('/repo-setup/apps').length, reads, 'nor is one where Flo was seen');
  const { text } = await w.page();
  assert.doesNotMatch(text, /<h2>Add Flo to acme\/club-web/);
  assert.match(text, /<h2>Add Flo to acme\/club-api/);
});

withWorld('a renamed app is linked by the name GitHub gives now, on the page and in what is left', { offers: true, plain: 'pat', knownFleet: knownFleet(), appsCall: true, renamed: 'flo-renamed' }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  const { text } = await w.page();
  assert.match(text, /href="https:\/\/github\.com\/apps\/flo-renamed\/installations\/new"[^>]*>Add Flo to/);
  assert.doesNotMatch(text, /acme-flow-app/);
  assert.match(text, /GitHub says 'page not found'\? Then you may not manage this app: ask an organization owner.*https:\/\/github\.com\/organizations\/acme\/settings\/installations/s);
  assert.equal((await stepsOf(w))['connect-github'].link, 'https://github.com/apps/flo-renamed/installations/new');
});

withWorld('an app that is on the organization is added on its installation page, and the waiting page reads no installations', { offers: true, plain: 'pat', knownFleet: knownFleet(), appsCall: true, installationPages: true }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-shop'] });
  assert.match((await w.page()).text, /href="https:\/\/github\.com\/organizations\/acme\/settings\/installations\/1"[^>]*>Add Flo to/);
  assert.equal((await stepsOf(w))['connect-github'].link, 'https://github.com/organizations/acme/settings/installations/1');
  const reads = w.calls.filter((c) => c.path.endsWith('/installations')).length;
  assert.deepEqual((await w.send('pat', 'GET', '/portal-api/products/widget-shop/github?check=flo')).json, { repos: [{ repo: 'acme/old-shop', flo: 'missing' }] });
  assert.equal(w.calls.filter((c) => c.path.endsWith('/installations')).length, reads);
});

test('a page that stops checking says so and offers to check again', async () => {
  const el = { dataset: { floWatch: '/look', repos: '["acme/a"]', installs: '[]' }, innerHTML: 'This page checks' };
  const next: Array<() => Promise<void>> = [];
  new Function('document', 'fetch', 'setTimeout', 'location', FLO_WATCH_SCRIPT)({ querySelector: () => el },
    async () => ({ ok: false }), (f: () => Promise<void>) => next.push(f), {});
  let looks = 0;
  while (next.length) { await next.shift()!(); looks++; }
  assert.equal(looks, 720);
  assert.match(el.innerHTML, /stopped checking\. <a href="">Check again<\/a>/);
});

withWorld('back from GitHub with nothing left to connect the person is on the product\'s page; else the step\'s page leads there', { offers: true }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-shop'], prd: 'Customers order widgets and see where each order is.' });
  w.installed.flow!.push('acme/old-shop');
  const stays = await w.callback(await w.go(), 'pat', '');
  assert.equal(stays.to, '/ui/products/widget-shop/github');
  assert.match((await w.page()).text, /Go on to the product/);
  assert.equal((await w.callback(await w.go())).to, '/ui/products/widget-shop');
  const { text } = await w.page();
  assert.match(text, /Go on to the product/);
  assert.doesNotMatch(text, /Upload a PRD/, 'one is kept already');
});

withWorld('a mistyped repo name has a way out, and a team member replaces the repo that is not connected', { offers: true }, async (w) => {
  await w.save({ kind: 'existing', repos: ['acme/old-sohp'] });
  assert.match((await w.page()).text, /Is the name acme\/old-sohp right\?.*<a href="\/ui\/setup\/product\?repo=widget-shop">Use another repo<\/a>/s);
  assert.equal((await w.send('pat', 'GET', '/ui/setup/product?repo=widget-shop')).status, 200);
  const replace = (as: 'pat' | 'outsider') => w.send(as, 'POST', '/portal-api/products/widget-shop/repo', JSON.stringify({ action: 'other-repo', repo: 'acme/old-shop' }));
  assert.equal((await replace('outsider')).status, 404);
  assert.equal((await replace('pat')).status, 200);
  assert.deepEqual((await w.registry.get('widget-shop'))!.reposToProve, ['acme/old-shop']);
});
