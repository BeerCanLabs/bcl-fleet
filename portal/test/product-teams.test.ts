// Each product has its own team on the factory, after one approval (docs/factory-teams.md): what the portal asks for, what every
// job it starts carries, and what people read when it does not work. The factory is a stand-in with the rules of its documents.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { FileProductRegistry, InMemoryProductRegistry, type Product } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { MemorySessionStore, type PortalSession } from '../src/session.ts';
import { ProductTeams, teamId } from '../src/setup/product-teams.ts';
import type { ReadinessItem } from '../src/setup/guided.ts';
import { PACKAGE_SITES } from '../../access/workspace-policy.ts';
import { FlowTurns } from '../src/stories/flow-turns.ts';
import { ChainWorld } from './helpers/chain-world.ts';
import { factorySignIn, fakeFactory, type Call } from './helpers/fake-factory.ts';
import { freePort } from './helpers/free-port.ts';
import { TeamsFactory } from './helpers/teams-factory.ts';
import '../../fleet/test/no-lookup.ts';

const ADMIN = 'user:ada.admin', PAT = 'user:pat.po', SAM = 'user:sam.dev';
const as = (who: string) => ({ principal: who, sessionId: who });
const admin = { id: ADMIN, principal: ADMIN } as PortalSession;
const AGENTS = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'].map((role) => ({ role, id: `acme-${role}` }));

function world(registry = new InMemoryProductRegistry()) {
  const factory = new TeamsFactory();
  const teams = new ProductTeams({
    registry, addon: 'fleet', agents: async () => ({ agents: AGENTS }),
    send: async (who, method, path, body) => { const [status, said] = factory.handle(method, path, structuredClone((body ?? {}) as Record<string, unknown>), who)!; return { status, body: said }; },
  });
  const add = async (name: string, who = PAT) => {
    const p = await registry.register({ name, repos: [`acme/${name.toLowerCase()}`], techLead: who, pm: who, owner: who }, 5);
    await teams.sync(as(who), p.productId);
    return (await registry.get(p.productId))!;
  };
  return { factory, registry, teams, add, get: async (id: string) => (await registry.get(id)) as Product };
}

test('one approval: a second product gets its team, agents and jobs from its own team, and only what was approved', async () => {
  const w = world();
  assert.deepEqual(await w.teams.approve(admin, 20), { status: 200, message: 'Approved. Each product has its own team, and new products get theirs without an admin.' });
  assert.deepEqual(w.factory.approval!.agents, [
    { agent: 'acme-flow', serveTeams: true, workflows: [], hookTeams: true },
    ...['archie', 'cody', 'rev'].map((r) => ({ agent: `acme-${r}`, serveTeams: true, workflows: [], ...(r === 'cody' ? { workspace: true } : {}) })),
    { agent: 'acme-tessa', serveTeams: true, workflows: ['fleet-tessa.yml'] }, { agent: 'acme-thanos', serveTeams: true, workflows: ['fleet-thanos.yml'] },
  ]);
  assert.deepEqual([...w.factory.workspaces], [['acme-cody', { repositories: [], packageSites: PACKAGE_SITES }]], 'he has a workspace before the first product');
  assert.deepEqual([w.factory.approval!.teamPrefix, w.factory.approval!.newTeamsPerDay], ['fleet-', 20]);
  w.factory.requests.length = 0;
  await w.add('Shop');
  await w.add('Billing', SAM);
  assert.ok(w.factory.requests.every((r) => !r.endsWith(ADMIN)), 'no admin did anything');
  assert.deepEqual(w.factory.teams.get('fleet-billing'), { name: 'Billing', members: [SAM], repositories: ['acme/billing'], createdBy: SAM });
  assert.deepEqual(w.factory.jobs('acme-thanos'), ['acme/shop fleet-thanos.yml', 'acme/billing fleet-thanos.yml']);
  assert.deepEqual([w.factory.worksIn('acme-cody'), w.factory.worksIn('acme-rev'), await w.teams.codyRepos()], [['acme/shop', 'acme/billing'], [], ['acme/shop', 'acme/billing']]);
  assert.deepEqual(await w.teams.forJob(as(SAM), 'billing'), { teamId: 'fleet-billing' });
  assert.deepEqual(await w.teams.forJob(as(PAT), 'shop'), { teamId: 'fleet-shop' });
});

test('a factory that does not include the repos Cody works in: the rest is approved, what is left is said, and after its update Approve does it', async () => {
  const w = world();
  w.factory.noWorkspaces = true;
  await w.add('Shop');
  assert.match((await w.teams.approve(admin, 20)).message, /^Approved\. .*an admin still allows those for each product/);
  assert.deepEqual([w.factory.teams.has('fleet-shop'), await w.teams.codyRepos()], [true, []]);
  const item = await w.teams.item(admin);
  assert.equal(item!.state, 'ready');
  assert.match(item!.detail, /does not include the repos Cody works in/);
  assert.equal((await w.teams.view(admin)).cody, false);
  w.factory.noWorkspaces = false;
  await w.teams.approve(admin, 20);
  assert.deepEqual(await w.teams.codyRepos(), ['acme/shop']);
  assert.match((await w.teams.item(admin))!.detail, /nor for the repos Cody works in\.$/);

  // The factory cannot give Cody a workspace: the admin reads why.
  const bare = world();
  bare.factory.noImage = true;
  assert.match((await bare.teams.approve(admin, 20)).message, /^Approved\. .*Cody cannot build yet: this factory has no workspace image/);
});

test('the team follows the product, and nothing is sent when nothing changed', async () => {
  const w = world();
  await w.teams.approve(admin, 20);
  await w.add('Shop');
  const sent = w.factory.requests.length;
  await w.teams.sync(as(PAT), 'shop');
  assert.equal(w.factory.requests.length, sent);
  await w.registry.setTeam('shop', [{ id: SAM, role: 'dev' }]);
  await w.registry.claimRepo('shop', 'acme/shop-two');
  await Promise.all([w.teams.sync(as(PAT), 'shop'), w.teams.sync(as(PAT), 'shop')]);
  assert.equal(w.factory.requests.length, sent + 1);
  assert.deepEqual([w.factory.teams.get('fleet-shop')!.members, w.factory.teams.get('fleet-shop')!.repositories], [[PAT, SAM], ['acme/shop-two']], 'who added it stays');
  await w.registry.register({ name: 'Led', repos: ['acme/led'], techLead: SAM, pm: SAM }, 5);
  await w.registry.setTeam('led', [{ id: PAT, role: 'product_owner' }]);
  await w.teams.sync(as(PAT), 'led');
  assert.deepEqual(w.factory.teams.get('fleet-led')!.members, [PAT], 'who led it and left is not in it');
});

test('Flo and Archie remember only once every product has its team; the others never do', async () => {
  const w = world();
  const memory = () => Object.fromEntries([...w.factory.settings].map(([id, s]) => [id.replace('acme-', ''), s.memory.archetype]));
  await w.add('Shop');
  await w.add('Billing');
  w.factory.added = 0;
  const part = await w.teams.approve(admin, 1);
  assert.match(part.message, /One product has no team yet: Billing \(New products are paused/);
  assert.equal(memory().flow, 'purpose-built', 'products without a team would share what she remembers');
  const done = await w.teams.resume(admin);
  assert.match(done.message, /^New products are switched on again\. Each product has its own team/);
  assert.deepEqual(memory(), { flow: 'team-member', archie: 'team-member', cody: 'purpose-built', rev: 'purpose-built', tessa: 'purpose-built', thanos: 'purpose-built' });
});

test('an approval that is withdrawn: products keep their team, a new one and another repo wait, and the text says who acts', async () => {
  const w = world();
  await w.teams.approve(admin, 20);
  await w.add('Shop');
  assert.match((await w.teams.withdraw(admin)).message, /keep it, with their agents and jobs/);
  assert.deepEqual(await w.teams.forJob(as(PAT), 'shop'), { teamId: 'fleet-shop' });
  await w.registry.claimRepo('shop', 'acme/other');
  assert.deepEqual(await w.teams.forJob(as(PAT), 'shop'), { teamId: 'fleet-shop' }, 'its work goes on');
  assert.match((await w.get('shop')).factoryTeam!.problem!, /fleet admin has to approve product setup again/);
  await w.add('Late');
  assert.match((await w.teams.forJob(as(PAT), 'late')).wait!, /fleet admin has to approve product setup again.*in fleet setup/);
  await w.teams.approve(admin, 20);
  assert.deepEqual([await w.teams.forJob(as(PAT), 'late'), (await w.get('shop')).factoryTeam!.problem], [{ teamId: 'fleet-late' }, undefined]);
});

test('more new products in a day than normal: new ones wait, the others go on, and an admin sees it and switches them on', async () => {
  const w = world();
  await w.teams.approve(admin, 2);
  for (const name of ['One', 'Two', 'Three']) await w.add(name);
  assert.match((await w.teams.forJob(as(PAT), 'three')).wait!, /^New products are paused.*fleet admins/);
  assert.deepEqual(await w.teams.forJob(as(PAT), 'one'), { teamId: 'fleet-one' });
  const item = await w.teams.item(admin);
  assert.deepEqual([item!.state, item!.canAllow], ['not-ready', true]);
  assert.match(item!.detail, /^Paused: more new products .*\(2\).*since 2026-12-31 12:00 UTC/);
  const view = await w.teams.view(admin);
  assert.deepEqual([view.perDay, view.addedToday, view.pausedSince], [2, 2, '2026-12-31T12:00:00.000Z']);
  await w.teams.resume(admin);
  assert.deepEqual(await w.teams.forJob(as(PAT), 'three'), { teamId: 'fleet-three' });
  assert.equal((await w.teams.item(admin))!.state, 'ready');
});

test('without an approval, on an older factory, or without an answer, products work as before', async () => {
  for (const how of ['no approval', 'old', 'down'] as const) {
    const w = world();
    if (how === 'old') w.factory.old = true;
    if (how === 'down') w.factory.down = true;
    const p = await w.add('Shop');
    assert.deepEqual([p.factoryTeam, await w.teams.forJob(as(PAT), 'shop')], [undefined, {}], how);
    if (how === 'old') assert.match((await w.teams.item(admin))!.detail, /A factory admin updates the factory first/);
    if (how === 'no approval') assert.match((await w.teams.item(admin))!.detail, /a fleet admin approves once/);
  }
  // Where products have teams, one that is under way goes on without, and a new one does not begin.
  const w = world();
  await w.teams.approve(admin, 20);
  await w.add('Shop');
  w.factory.down = true;
  await w.add('Older');
  assert.match((await w.teams.forJob(as(PAT), 'older')).wait!, /did not set up the product's team \(HTTP 503/);
  await w.registry.recordFlowRun('older', { runId: 'run-1', state: 'succeeded', progress: '', startedBy: PAT });
  assert.deepEqual(await w.teams.forJob(as(PAT), 'older'), {});
});

test('a repo the fleet\'s apps are not on keeps the product from its jobs there, not from its team', async () => {
  const w = world();
  await w.teams.approve(admin, 20);
  w.factory.unreachable.add('acme/shop');
  const shop = await w.add('Shop');
  assert.equal(shop.factoryTeam!.id, 'fleet-shop');
  assert.match(shop.factoryTeam!.problem!, /cannot reach acme\/shop yet.*Add the apps/);
  assert.deepEqual(w.factory.jobs('acme-tessa'), []);
  w.factory.unreachable.clear();
  await w.teams.forJob(as(PAT), 'shop');
  assert.deepEqual([(await w.get('shop')).factoryTeam!.problem, w.factory.jobs('acme-tessa')], [undefined, ['acme/shop fleet-tessa.yml']]);
});

test('a team that was deleted gives the product another one, and never that of another product', async () => {
  const w = world();
  await w.teams.approve(admin, 20);
  await w.add('Shop');
  await w.registry.register({ name: 'Shop 2', repos: ['acme/shop-2'], techLead: SAM, pm: SAM }, 5); // its id is shop-2, and it has no team yet
  w.factory.teams.delete('fleet-shop');
  await w.teams.sync(as(PAT), 'shop', true);
  assert.equal((await w.get('shop')).factoryTeam!.id, 'fleet-shop-3');
  assert.deepEqual(w.factory.teams.get('fleet-shop-3')!.members, [PAT]);
  assert.equal(teamId('a'.repeat(63)).length, 64);
  assert.notEqual(teamId('a'.repeat(63)), teamId('a'.repeat(62) + 'b'));
});

test('the team is kept on disk', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'teams-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const w = world(new FileProductRegistry(dir));
  await w.teams.approve(admin, 20);
  await w.add('Shop');
  assert.equal((await new FileProductRegistry(dir).get('shop'))!.factoryTeam!.id, 'fleet-shop');
});

async function portal(t: TestContext, teams: TeamsFactory, isAdmin: boolean, cody?: { policy: Record<string, unknown>; put?: number; puts?: number }) {
  const factory = await fakeFactory({ teams, ...(cody ? { cody } : {}) });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const registry = new InMemoryProductRegistry();
  const server = createPortal({
    registry, configs: new InMemoryConfigStore(), sessions: new MemorySessionStore(), apps: [], inspector: unconfiguredInspector, addonName: 'fleet',
    actor: () => 'unused', isAdmin: () => isAdmin, factoryUrl: factory.url, factorySignIn: new FactorySignIn({ factoryUrl: factory.url, publicUrl: base }),
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => { for (const s of [server, factory.server]) { s.closeAllConnections(); s.close(); } });
  const cookie = await factorySignIn(base);
  const call = async (method: string, path: string, body?: unknown, type = 'application/json') => {
    const res = await fetch(base + path, { method, headers: { cookie, 'cache-control': 'no-cache', ...(body === undefined ? {} : { 'content-type': type }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const page = async (path: string) => (await fetch(base + path, { headers: { cookie } })).text();
  return { factory, registry, call, page };
}

test('fleet setup: a fleet admin approves with one number, sees it, and nobody else can', async (t) => {
  const teams = new TeamsFactory();
  teams.admins.add(PAT);
  const p = await portal(t, teams, true);
  const item = async () => ((await p.call('GET', '/portal-api/guided-setup')).body.readiness as ReadinessItem[]).find((i) => i.id === 'setup-approval')!;
  assert.deepEqual([(await item()).state, (await item()).canAllow], ['not-ready', true]);
  assert.equal((await p.call('GET', '/portal-api/setup-approval')).body.perDay, 20);
  assert.equal((await p.call('PUT', '/portal-api/setup-approval', { perDay: 20 }, 'text/plain')).status, 415);
  assert.equal((await p.call('PUT', '/portal-api/setup-approval', { perDay: 0 })).status, 400);
  assert.equal(teams.approval, undefined);
  const done = await p.call('PUT', '/portal-api/setup-approval', { perDay: 7 });
  assert.equal(done.status, 200, done.body.message);
  assert.equal(teams.approval!.newTeamsPerDay, 7);
  assert.equal((await item()).state, 'ready');
  teams.pausedSince = '2026-12-31T12:00:00.000Z';
  assert.match((await item()).detail, /^Paused/);
  assert.equal((await p.call('POST', '/portal-api/setup-approval/resume', {})).status, 200);
  assert.equal(teams.pausedSince, undefined);
  assert.equal((await p.call('DELETE', '/portal-api/setup-approval', {})).status, 200);
  assert.equal(teams.approval, undefined);

  const other = new TeamsFactory();
  const q = await portal(t, other, false);
  for (const [method, path] of [['GET', ''], ['PUT', ''], ['DELETE', ''], ['POST', '/resume']] as const) assert.equal((await q.call(method, `/portal-api/setup-approval${path}`, method === 'GET' ? undefined : {})).status, 403, method);
  assert.deepEqual(other.requests, []);
});

test('every job the portal starts for a product is for that product\'s team, and keeps its memory by product', async (t) => {
  const teams = new TeamsFactory();
  teams.approval = { teamPrefix: 'fleet-', newTeamsPerDay: 20, agents: [] };
  const p = await portal(t, teams, false);
  for (const name of ['Shop', 'Billing']) assert.equal((await p.call('POST', '/portal-api/products', { name, repos: [], kind: 'existing', techLead: PAT, pm: PAT, team: [{ id: PAT, role: 'product_owner' }] })).status, 400, 'an existing product names a repo');
  for (const name of ['Shop', 'Billing']) {
    const id = name.toLowerCase();
    await p.call('POST', '/portal-api/products', { name, repos: [`acme/${id}`], techLead: PAT, pm: PAT, team: [{ id: PAT, role: 'product_owner' }] });
    await p.call('POST', `/portal-api/products/${id}/repo`, { action: 'code' });
    await p.call('POST', `/portal-api/products/${id}/repo`, { action: 'check' });
    await p.call('POST', `/portal-api/products/${id}/prd`, { prd: `# ${name}\n\nPeople want to see their orders.` });
  }
  const wakes = p.factory.calls.filter((c: Call) => c.path.endsWith('/wake')).map((c: Call) => { const b = c.body as { teamId?: string; input: { project_id?: string } }; return [c.path.split('/')[4], b.teamId, b.input.project_id]; });
  assert.deepEqual(wakes, ['shop', 'billing'].flatMap((id) => [['acme-flow', `fleet-${id}`, id], ['acme-archie', `fleet-${id}`, id]]));
});

test('a second product gets Cody\'s repo without a request that takes an admin; without that approval the portal asks as before', async (t) => {
  for (const covered of [true, false]) {
    const teams = new TeamsFactory();
    teams.admins.add('user:boss');
    teams.noWorkspaces = !covered;
    const cody: { policy: Record<string, unknown>; put: number; puts?: number } = { policy: { workspace: { repositories: ['acme/first'] } }, put: 403 };
    const p = await portal(t, teams, true, cody); // Pat may see the portal's setup page, and is no admin on the factory
    // The admin approved while there was one product.
    const boss = new ProductTeams({ registry: p.registry, addon: 'fleet', agents: async () => ({ agents: AGENTS }), send: async (_who, method, path, body) => { const [status, said] = teams.handle(method, path, (body ?? {}) as Record<string, unknown>, 'user:boss')!; return { status, body: said }; } });
    await p.registry.register({ name: 'First', repos: ['acme/first'], techLead: 'user:boss', pm: 'user:boss', owner: 'user:boss' }, 5);
    assert.equal((await boss.approve({ id: 'boss' } as PortalSession, 20)).status, 200);
    await p.call('POST', '/portal-api/products', { name: 'Shop', repos: ['acme/shop'], techLead: PAT, pm: PAT, team: [{ id: PAT, role: 'product_owner' }] });
    // Flo has seen that the repo is the team's, and is done.
    await p.registry.claimRepo('shop', 'acme/shop');
    await p.registry.recordFlowRun('shop', { runId: 'run-1', state: 'succeeded', progress: '', startedBy: PAT });
    await p.page('/ui/products/shop');
    assert.ok((await p.registry.get('shop'))!.factoryTeam!.told);
    const items = (await p.call('GET', '/portal-api/guided-setup')).body.readiness as ReadinessItem[];
    const work = items.find((i) => i.id === 'cody-workspace')!;
    if (covered) {
      assert.deepEqual([teams.worksIn('acme-cody'), cody.puts], [['acme/first', 'acme/shop'], undefined]);
      assert.deepEqual([work.state, work.needs], ['ready', undefined], work.detail);
    } else {
      assert.ok(cody.puts! > 0, 'it asks as the person who adds the product');
      assert.deepEqual([work.state, work.needs], ['not-ready', ['repos']]);
    }
  }
});

test('while new products are paused, a fleet admin sees it on every page with the link to switch them on, and nobody else does', async (t) => {
  const teams = new TeamsFactory();
  teams.admins.add(PAT);
  teams.approval = { teamPrefix: 'fleet-', newTeamsPerDay: 1, agents: [] };
  teams.pausedSince = '2026-12-31T12:00:00.000Z';
  const p = await portal(t, teams, true);
  // Pat is on this product, and is an admin too.
  await p.registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: PAT, pm: PAT, team: [{ id: PAT, role: 'product_owner' }] }, 5);
  const pages = ['/ui/products', '/ui/setup', '/ui/setup/product', '/ui/admin/settings', '/ui/products/shop'];
  for (const path of pages) assert.match(await p.page(path), /<\/header><div class="alert"[^>]*>New products are paused since 2026-12-31 12:00 UTC.*href="\/ui\/setup\?teams=1"/s, path);
  assert.equal(teams.requests.filter((r) => r.startsWith('GET')).length, 1, 'the factory is asked once a minute');
  assert.equal((await p.call('POST', '/portal-api/setup-approval/resume', {})).status, 200);
  for (const path of pages) assert.doesNotMatch(await p.page(path), /New products are paused/, path);

  const other = new TeamsFactory();
  other.approval = { teamPrefix: 'fleet-', newTeamsPerDay: 1, agents: [] };
  other.pausedSince = '2026-12-31T12:00:00.000Z';
  const q = await portal(t, other, false);
  const said = await q.call('POST', '/portal-api/products', { name: 'Shop', repos: ['acme/shop'], techLead: PAT, pm: PAT, team: [{ id: PAT, role: 'product_owner' }] });
  assert.equal(said.status, 201);
  assert.match((await q.registry.get('shop'))!.factoryTeam!.problem!, /The portal shows this to the fleet admins on every page/);
  assert.doesNotMatch(await q.page('/ui/products'), /New products are paused since/);
});

test('a person who is not on the team is told so; a team the factory has wrong is told again and the start goes through', async (t) => {
  const teams = new TeamsFactory();
  teams.approval = { teamPrefix: 'fleet-', newTeamsPerDay: 20, agents: [] };
  const p = await portal(t, teams, false);
  await p.registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: PAT, pm: PAT }, 5);
  const prd = () => p.call('POST', '/portal-api/products/shop/prd', { prd: '# Orders\n\nPeople want to see their orders.' });
  await prd();
  teams.teams.get('fleet-shop')!.members = [];
  const starts = () => p.factory.calls.filter((c: Call) => c.path.endsWith('/wake')).length;
  const before = starts();
  assert.equal((await p.call('POST', '/portal-api/products/shop/prd', { prd: '# Refunds\n\nPeople want their money back.' })).status < 300, true);
  assert.equal(starts(), before + 2, 'refused once, and sent again');
  assert.deepEqual(teams.teams.get('fleet-shop')!.members, [PAT]);
});

test('when the portal wakes Flo by itself, the job is for the product\'s team too', async (t) => {
  const teams = new TeamsFactory();
  teams.approval = { teamPrefix: 'fleet-', newTeamsPerDay: 20, agents: [] };
  const w = await ChainWorld.start({ watch: true, teams });
  t.after(() => w.stop());
  w.lose = (wake) => wake.agent !== 'flow';
  await w.go();
  await w.settle();
  await w.minutes(61);
  assert.equal(await w.minutes(61) || w.hook.calls.length > 0, true);
  assert.deepEqual([...new Set(w.started.map((b) => b.teamId))], ['fleet-widget-shop']);
  assert.deepEqual([...new Set(w.hook.teams)], ['fleet-widget-shop']);
});

test('one run of Flo\'s has the turn at a map; another map or product does not wait, and a run that ended without a word gives it back', () => {
  const turns = new FlowTurns();
  const minute = 60_000;
  assert.deepEqual(turns.take('shop::epic-1', 'run-1', 0), { turn: true });
  assert.deepEqual(turns.take('shop::epic-1', 'run-2', minute), { turn: false });
  assert.deepEqual([turns.take('billing::epic-1', 'run-2', minute), turns.take('shop::epic-2', 'run-3', minute), turns.take('shop::epic-1', 'run-1', minute)], Array(3).fill({ turn: true }));
  turns.end('shop::epic-1', 'run-2');
  assert.deepEqual(turns.take('shop::epic-1', 'run-2', 2 * minute), { turn: false }, 'nobody ends the turn of another run');
  turns.found('shop::epic-1', 'run-1', { step: 'epic_missing', do: 'wake' }, 2 * minute);
  assert.deepEqual(turns.take('shop::epic-1', 'run-2', 3 * minute), { turn: true, last: { step: 'epic_missing', at: new Date(2 * minute).toISOString() } });
  assert.equal(turns.take('shop::epic-1', 'run-4', 24 * minute).turn, true);
});
