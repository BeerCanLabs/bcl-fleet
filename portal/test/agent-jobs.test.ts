// Tessa's and Thanos's CI jobs in the factory's policy (docs/agent-ci-jobs.md), and the repos Cody may work in: written as part of adding a product when the
// person may set policy, otherwise shown in fleet setup and written there for every product at once. The real portal, with a
// fake factory whose policy answers are like agent-factory's (whole replacement, with a revision).
import { wokenWith } from './helpers/woken-with.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { draftsWithOwnMaps } from './fixtures/own-maps.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry, type AgentJobsReport } from '../src/registry/product.ts';
import { InMemoryKnownPeopleStore } from '../src/setup/known-people.ts';
import { MemorySessionStore, SESSION_COOKIE } from '../src/session.ts';
import { agentJobsItem, writeJobEntries } from '../src/setup/agent-jobs.ts';
import { onboardingReport } from '../src/setup/factory-flow.ts';
import type { ReadinessItem } from '../src/setup/guided.ts';

const FACTORY = 'http://factory.test';
const AGENTS = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'].map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' }));
const entry = (repository: string, who: 'tessa' | 'thanos', ref = 'main') => ({ repository, workflow: `fleet-${who}.yml`, ref });
const SHOP = 'acme/widget-shop';

async function world() {
  const policies: Record<string, Record<string, unknown>> = Object.fromEntries(AGENTS.map((a) => [a.id, { revision: 'r1', routes: ['github'], ciJobs: [] }]));
  /** Whose factory sign-in may set policy. */
  const maySet = new Set(['tok-boss']);
  const puts: string[] = [];
  const wakes: Array<Record<string, any>> = [];
  const flo = { jobs: undefined as AgentJobsReport | undefined };
  const factory = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const who = String(new Headers(init?.headers).get('authorization')).replace('Bearer ', '');
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (path === '/api/v1/whoami') return reply(200, { actor: who.replace('tok-', 'user:'), roles: [] });
    if (path === '/api/v1/registry/agents') return reply(200, AGENTS);
    if (path.endsWith('/wake')) {
      wakes.push(wokenWith(JSON.parse(String(init!.body)).input));
      return reply(202, { runId: `run-${wakes.length}`, state: 'STARTING' });
    }
    if (path.startsWith('/api/v1/runs/')) {
      const repo = wakes.at(-1)!.onboarding?.repo ?? wakes.at(-1)!.fleetWorkflows.repo;
      return reply(200, { runId: path.split('/').pop(), state: 'DONE', result: JSON.stringify({ onboarding: { repo, repoExisted: false, board: 'acme/projects/7', sdlcCommit: 'a'.repeat(40), branchProtected: true, jobs: flo.jobs ?? null } }) });
    }
    const id = /^\/api\/v1\/agents\/([^/]+)\/policy$/.exec(path)?.[1];
    if (!id) return reply(404, { error: 'not_found' });
    if (init?.method !== 'PUT') return reply(200, policies[id]);
    if (!maySet.has(who)) return reply(403, { error: 'forbidden' });
    const body = JSON.parse(String(init.body));
    if (body.revision !== policies[id]!.revision) return reply(409, { error: 'policy_revision_conflict' });
    puts.push(`${who} ${id}`);
    policies[id] = { ...body, revision: `r${puts.length + 1}` };
    return reply(200, policies[id]);
  }) as typeof fetch;

  const registry = new InMemoryProductRegistry();
  const sessions = new MemorySessionStore();
  const adminSettings = new InMemoryAdminSettingsStore();
  await adminSettings.put({
    company_name: 'Acme', cloud: { target: 'aws', region: 'us-east-1', environment: '' }, repo_creation: { who: 'any-product-team' },
    new_product: { github_org: 'acme', backlog_tool: 'github' }, draft: { answer: 'already-adopted', drafting_table: 'acme/table' },
  }, 'user:boss');
  const people = Object.fromEntries(['pat', 'lee', 'boss'].map((p) =>
    [p, sessions.create(`user:${p}`, { accessToken: `tok-${p}`, clientId: 'c', tokenEndpoint: `${FACTORY}/token`, resource: `${FACTORY}/api` }).id]));
  const knownPeople = new InMemoryKnownPeopleStore();
  await knownPeople.add('user:lee');
  const server = createPortal({
    drafts: draftsWithOwnMaps('old-shop'),
    knownPeople,
    registry, configs: new InMemoryConfigStore(), adminSettings, sessions, apps: [], inspector: unconfiguredInspector, actor: () => 'tester',
    factoryUrl: FACTORY, fetch: factory, isAdmin: (req) => (req.headers.cookie ?? '').includes(people.boss!),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const call = async (as: string, method: string, path: string, body?: unknown, type = 'application/json') => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method, headers: { cookie: `${SESSION_COOKIE}=${people[as]}`, 'content-type': type, 'cache-control': 'no-cache' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const save = (as: string) => call(as, 'POST', '/portal-api/products', { name: 'Widget Shop', kind: 'new', repos: [], techLead: 'user:lee', pm: `user:${as}` });
  const look = (as: string) => call(as, 'GET', '/portal-api/products/widget-shop');
  const item = async (): Promise<ReadinessItem | undefined> => ((await call('boss', 'GET', '/portal-api/guided-setup')).body.readiness as ReadinessItem[]).find((i) => i.id === 'agent-jobs');
  return { policies, maySet, puts, wakes, flo, registry, call, save, look, item, close: () => server.close() };
}
const cases = (name: string, body: (w: Awaited<ReturnType<typeof world>>) => Promise<void>) => test(name, async () => { const w = await world(); try { await body(w); } finally { w.close(); } });

cases('whoever may set policy adds a product, and both jobs are allowed with nothing to approve', async (w) => {
  w.maySet.add('tok-pat').add('tok-lee');
  w.policies['acme-cody']!.workspace = { repositories: ['acme/other'], packageSites: ['npm.example.com'] };
  const other = entry('acme/other', 'thanos');
  w.policies['acme-thanos']!.ciJobs = [other];
  w.flo.jobs = { repo: SHOP, branch: 'trunk', state: 'ready' };
  assert.equal(await w.item(), undefined, 'no product has a repo, so there is nothing to say');
  const saved = await w.save('pat');
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(w.puts, [], 'the repo is not there yet');
  // Someone else on the team looks first: nothing is written with their rights.
  assert.equal((await w.look('lee')).body.flowRun.state, 'succeeded');
  assert.deepEqual((await w.registry.get('widget-shop'))!.agentJobs, w.flo.jobs);
  assert.deepEqual(w.puts, []);
  await w.look('pat');
  assert.deepEqual(w.policies['acme-tessa']!.ciJobs, [entry(SHOP, 'tessa', 'trunk')]);
  assert.deepEqual(w.policies['acme-thanos']!.ciJobs, [other, entry(SHOP, 'thanos', 'trunk')]);
  assert.deepEqual(w.policies['acme-thanos']!.routes, ['github'], 'the rest of the policy is kept');
  await w.look('pat');
  assert.deepEqual(w.puts.sort(), ['tok-pat acme-cody', 'tok-pat acme-tessa', 'tok-pat acme-thanos']);
  // Cody's repos too, beside what an admin set there.
  assert.deepEqual(w.policies['acme-cody']!.workspace, { repositories: ['acme/other', SHOP], packageSites: ['npm.example.com'] });
  assert.equal((await w.item())!.state, 'ready');
});

cases('someone who may not set policy adds the product all the same; setup shows the exact values, and an admin allows all at once', async (w) => {
  w.flo.jobs = { repo: SHOP, branch: 'main', state: 'pull-request', url: `https://github.com/${SHOP}/pull/3` };
  await w.save('pat');
  assert.equal((await w.look('pat')).body.flowRun.state, 'succeeded');
  assert.deepEqual(w.puts, []);
  // A product from before the fleet had these jobs: Flo has not looked at it.
  await w.registry.register({ name: 'Old Shop', kind: 'existing', repos: ['acme/old-shop'], techLead: 'user:lee', pm: 'user:lee' });
  const before = (await w.item())!;
  assert.deepEqual([before.state, before.canAllow], ['not-ready', true]);
  for (const [repo, who] of [[SHOP, 'tessa'], [SHOP, 'thanos'], ['acme/old-shop', 'tessa'], ['acme/old-shop', 'thanos']] as const) {
    assert.ok(before.detail.includes(`(acme-${who}): repository ${repo}, workflow fleet-${who}.yml, branch main`), before.detail);
  }
  assert.match(before.detail, /Widget Shop: a person merges https:\/\/github\.com\/acme\/widget-shop\/pull\/3; Old Shop: Flo has not looked yet/);

  assert.equal((await w.call('pat', 'POST', '/portal-api/agent-jobs', {})).status, 403);
  assert.equal((await w.call('boss', 'POST', '/portal-api/agent-jobs', {}, 'text/plain')).status, 415);
  assert.deepEqual(w.puts, []);
  const done = await w.call('boss', 'POST', '/portal-api/agent-jobs', {});
  assert.deepEqual([done.status, done.body.message], [200, 'Tessa and Thanos may now start their CI jobs for every product.']);
  assert.deepEqual(w.policies['acme-tessa']!.ciJobs, [entry(SHOP, 'tessa'), entry('acme/old-shop', 'tessa')]);
  assert.equal(w.puts.length, 2, 'one change for each agent');
  const after = (await w.item())!;
  assert.deepEqual([after.state, after.canAllow], ['not-ready', undefined], 'the files are still missing');
  await w.registry.recordAgentJobs('widget-shop', { repo: SHOP, branch: 'main', state: 'ready' });
  await w.registry.recordAgentJobs('old-shop', { repo: 'acme/old-shop', branch: 'master', state: 'ready' });
  // Flo found another default branch than was taken for it: the old entry is replaced, not kept beside it.
  assert.equal((await w.item())!.canAllow, true);
  await w.call('boss', 'POST', '/portal-api/agent-jobs', {});
  assert.deepEqual(w.policies['acme-tessa']!.ciJobs, [entry(SHOP, 'tessa'), entry('acme/old-shop', 'tessa', 'master')]);
  assert.equal((await w.item())!.state, 'ready');
});

cases('telling Flo to go on a map allows the jobs of a product from before, with the rights of the person who says go', async (w) => {
  w.maySet.add('tok-pat');
  w.flo.jobs = { repo: 'acme/old-shop', branch: 'master', state: 'pull-request', url: 'https://github.com/acme/old-shop/pull/4' };
  await w.registry.register({ name: 'Old Shop', kind: 'existing', repos: ['acme/old-shop'], techLead: 'user:pat', pm: 'user:pat', team: [{ id: 'user:pat', role: 'product_owner' }] });
  await w.registry.recordNewProductSetup('old-shop', { board: 'acme/projects/7', boardUrl: 'https://github.com/orgs/acme/projects/7', sdlcCommit: 'a'.repeat(40) });
  const map = '/api/products/old-shop/maps/epic-40';
  assert.equal((await w.call('pat', 'POST', `${map}/approve`, { revision: 1 })).status, 201);
  assert.deepEqual(w.puts, [], 'approving a map allows nothing');
  const go = await w.call('pat', 'POST', `${map}/go`);
  assert.equal(go.status, 200, JSON.stringify(go.body));
  assert.deepEqual(w.wakes[0]!.fleetWorkflows, { repo: 'acme/old-shop', registered: true });
  assert.match(readFileSync(new URL('../../skills/rules/sheets/flow.md', import.meta.url), 'utf8'), /phase-start[\s\S]*When it holds `fleetWorkflows`, call\n`add_fleet_workflows`/);
  assert.deepEqual(w.policies['acme-thanos']!.ciJobs, [entry('acme/old-shop', 'thanos')]);
  // Flo's answer names the real default branch, and the entries follow it.
  await w.call('pat', 'GET', '/portal-api/products/old-shop');
  await w.call('pat', 'GET', '/portal-api/products/old-shop');
  assert.deepEqual((await w.registry.get('old-shop'))!.agentJobs, w.flo.jobs);
  assert.deepEqual(w.policies['acme-thanos']!.ciJobs, [entry('acme/old-shop', 'thanos', 'master')]);
});

cases('a second repo that is registered later is allowed for Cody too', async (w) => {
  w.maySet.add('tok-pat');
  const { productId } = await w.registry.register({ name: 'Old Shop', kind: 'existing', repos: ['acme/old-shop'], techLead: 'user:pat', pm: 'user:pat' });
  await w.registry.recordFlowRun(productId, { runId: 'run-0', state: 'succeeded', progress: '', startedBy: 'user:pat' });
  const repos = async () => { await w.call('pat', 'GET', '/portal-api/products/old-shop'); return (w.policies['acme-cody']!.workspace as { repositories: string[] }).repositories; };
  assert.deepEqual(await repos(), ['acme/old-shop']);
  await w.registry.recordRepo(productId, { reposToProve: ['acme/old-api'] });
  await w.registry.claimProvenRepo(productId, 'acme/old-api', { repo: 'acme/old-api', provenBy: 'user:pat', githubLogin: 'octo-dev', issue: 1, provenAt: '2026-12-28T01:00:00.000Z', codeSha256: 'a'.repeat(64), issuedAt: '2026-12-28T00:00:00.000Z', expiresAt: '2026-12-29T00:00:00.000Z' });
  assert.deepEqual(await repos(), ['acme/old-shop', 'acme/old-api']);
});

cases('an admin whose factory sign-in may not set policy is told so', async (w) => {
  w.maySet.clear();
  await w.registry.register({ name: 'Old Shop', kind: 'existing', repos: ['acme/old-shop'], techLead: 'user:lee', pm: 'user:lee' });
  const r = await w.call('boss', 'POST', '/portal-api/agent-jobs', {});
  assert.equal(r.status, 409);
  assert.match(r.body.message, /^Not everything was allowed\. Tessa: you may not set the policy of acme-tessa \(HTTP 403\)\. Thanos: /);
});

test('more products than the factory lets one agent have, and a policy that cannot be read, are said', async () => {
  const products = Array.from({ length: 1001 }, (_, i) => ({ name: `P${i}`, repos: [`acme/p${i}`] }));
  const agents = { tessa: 'acme-tessa', thanos: 'acme-thanos' };
  let puts = 0;
  const problems = await writeJobEntries(async (method) => { if (method === 'PUT') puts++; return { status: 200, body: { revision: 'r1' } }; }, agents, products, 'main');
  assert.equal(puts, 0);
  assert.match(problems[0]!, /^Tessa: the factory lets one agent have 1000 CI jobs/);
  const item = await agentJobsItem(async () => ({ status: 403, body: {} }), agents, products, 'main');
  assert.deepEqual([item!.state, item!.detail], ['not-checked', 'Not checked: the policy of acme-tessa could not be read from the factory (HTTP 403).']);
});

test('what Flo says about the files is taken only in its exact form', () => {
  const said = (jobs: unknown) => onboardingReport({ onboarding: { repo: SHOP, jobs } }).jobs;
  const good = { repo: SHOP, branch: 'main', state: 'pull-request', url: `https://github.com/${SHOP}/pull/3` };
  assert.deepEqual(said({ ...good, reason: 'long text' }), good);
  assert.equal(said({ ...good, url: 'https://github.com/x/y/pull/3?next=<b>' })!.url, undefined);
  for (const bad of [null, 'ready', { ...good, state: 'fine' }, { ...good, branch: 'main\nx' }, { ...good, repo: 'x' }]) assert.equal(said(bad), undefined);
});
