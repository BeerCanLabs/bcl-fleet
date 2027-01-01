// Each product has its own team on the factory, after one approval (docs/factory-teams.md): what the portal asks for, what every
// job it starts carries, and what people read when it does not work. The factory is a stand-in with the rules of its documents.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { FileProductRegistry, InMemoryProductRegistry, type Product } from '../src/registry/product.ts';
import { runLimits } from '../src/fleet/run-watch.ts';
import { createPortal, type PortalDeps, unconfiguredInspector } from '../src/server.ts';
import { MemorySessionStore, type PortalSession } from '../src/session.ts';
import { agentJobsItem } from '../src/setup/agent-jobs.ts';
import { ProductTeams, type ProductTeamsOptions, teamId } from '../src/setup/product-teams.ts';
import type { ReadinessItem } from '../src/setup/guided.ts';
import { PACKAGE_SITES } from '../../access/workspace-policy.ts';
import { FlowTurns } from '../src/stories/flow-turns.ts';
import { ChainWorld } from './helpers/chain-world.ts';
import { factorySignIn, fakeFactory, type Call } from './helpers/fake-factory.ts';
import { freePort } from './helpers/free-port.ts';
import { approvalOf, TeamsFactory } from './helpers/teams-factory.ts';
import '../../fleet/test/no-lookup.ts';

const ADMIN = 'user:ada.admin', PAT = 'user:pat.po', SAM = 'user:sam.dev';
const as = (who: string) => ({ principal: who, sessionId: who });
const admin = { id: ADMIN, principal: ADMIN } as PortalSession;
const AGENTS = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'].map((role) => ({ role, id: `acme-${role}` }));

function world(registry = new InMemoryProductRegistry(), more: Partial<ProductTeamsOptions> = {}) {
  const factory = new TeamsFactory();
  const options: ProductTeamsOptions = {
    registry, addon: 'fleet', agents: async () => ({ agents: AGENTS }), ...more,
    send: async (who, method, path, body) => { if (factory.slowMs) await new Promise((r) => setTimeout(r, factory.slowMs)); const [status, said] = factory.handle(method, path, structuredClone((body ?? {}) as Record<string, unknown>), who)!; return { status, body: said }; },
  };
  const teams = new ProductTeams(options);
  const add = async (name: string, who = PAT) => {
    const p = await registry.register({ name, repos: [`acme/${name.toLowerCase()}`], techLead: who, pm: who, owner: who }, 5);
    await teams.sync(as(who), p.productId);
    return (await registry.get(p.productId))!;
  };
  const restarted = () => new ProductTeams(options);
  return { factory, registry, teams, restarted, add, get: async (id: string) => (await registry.get(id)) as Product };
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
  assert.deepEqual(w.factory.teams.get('fleet-billing'), { name: 'Billing', members: [SAM], repositories: ['acme/billing'], createdBy: SAM, creatorJoined: true, workspaces: [{ agent: 'acme-cody', repository: 'acme/billing' }] });
  assert.deepEqual(w.factory.jobs('acme-thanos'), ['acme/shop fleet-thanos.yml', 'acme/billing fleet-thanos.yml']);
  assert.deepEqual([w.factory.worksIn('acme-cody'), w.factory.worksIn('acme-rev'), await w.teams.codyRepos()], [['acme/shop', 'acme/billing'], [], ['acme/shop', 'acme/billing']]);
  assert.deepEqual(await w.teams.forJob(as(SAM), 'billing'), { teamId: 'fleet-billing' });
  assert.deepEqual(await w.teams.forJob(as(PAT), 'shop'), { teamId: 'fleet-shop' });
});

test('the CI jobs a product\'s team is allowed count for that product and no other, and only while the factory has them', async () => {
  const w = world();
  const item = async () => (await agentJobsItem(async (path) => { const [status, body] = w.factory.handle('GET', path, {}, ADMIN)!; return { status, body }; }, { tessa: 'acme-tessa', thanos: 'acme-thanos' }, await w.registry.list(), 'main'))!;
  // A product from before the approval has no team, and nobody allowed its jobs.
  await w.registry.register({ name: 'Old', repos: ['acme/old'], techLead: SAM, pm: SAM, owner: SAM }, 5);
  w.factory.approval = approvalOf();
  w.factory.branches.set('acme/shop', 'trunk');
  await w.add('Shop');
  const one = await item();
  assert.equal(one.canAllow, true);
  assert.match(one.detail, /Tessa \(acme-tessa\): repository acme\/old, .*Thanos \(acme-thanos\): repository acme\/old, /);
  assert.doesNotMatch(one.detail, /repository acme\/shop/, 'its default branch is trunk, as the factory found');
  // With its own team the other one is allowed too, and no admin is asked.
  await w.teams.sync(as(SAM), 'old');
  assert.equal((await item()).canAllow, undefined);
  // What an admin allowed on another branch beside it takes nothing away.
  w.factory.ciJobs.get('acme-tessa')!.unshift({ repository: 'acme/shop', workflow: 'fleet-tessa.yml', ref: 'main' });
  assert.equal((await item()).canAllow, undefined);
  // The team's record alone is not enough: the factory starts only what is in the agent's own policy.
  w.factory.ciJobs.set('acme-thanos', w.factory.ciJobs.get('acme-thanos')!.filter((j) => j.repository !== 'acme/shop'));
  const gone = await item();
  assert.equal(gone.canAllow, true);
  assert.match(gone.detail, /does not let them start: Thanos \(acme-thanos\): repository acme\/shop, workflow fleet-thanos\.yml, branch trunk\. Someone/);
  // Another job in the same repo is not this one.
  w.factory.ciJobs.get('acme-thanos')!.push({ repository: 'acme/shop', workflow: 'fleet-tessa.yml', ref: 'trunk' }, { repository: 'acme/shop', workflow: 'fleet-thanos.yml', ref: 'other' });
  assert.equal((await item()).canAllow, true);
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
  assert.deepEqual([w.factory.teams.get('fleet-shop')!.members, w.factory.teams.get('fleet-shop')!.repositories], [[PAT, SAM], ['acme/shop', 'acme/shop-two']], 'who added it is on it while nobody is the product owner, as in the portal');
  await w.registry.setTeam('shop', [{ id: SAM, role: 'product_owner' }]);
  await w.teams.sync(as(PAT), 'shop');
  assert.deepEqual(w.factory.teams.get('fleet-shop')!.members, [SAM], 'whoever is off the product may start no job for it');
  w.factory.teams.get('fleet-shop')!.name = 'Changed';
  assert.match(await w.teams.sync(as(PAT), 'shop', true), /Only someone on this product's team/, 'also not because they added it');
  await w.registry.register({ name: 'Led', repos: ['acme/led'], techLead: SAM, pm: SAM }, 5);
  await w.registry.setTeam('led', [{ id: PAT, role: 'product_owner' }]);
  await w.teams.sync(as(PAT), 'led');
  assert.deepEqual(w.factory.teams.get('fleet-led')!.members, [PAT], 'who led it and left is not in it');
});

test('who left a product is off its team, and a repo that left is off it, also when a new repo cannot be added now', async () => {
  for (const [why, stop] of [
    ['withdrawn', (w: ReturnType<typeof world>) => w.teams.withdraw(admin)],
    ['no app on the new repo', async (w: ReturnType<typeof world>) => { w.factory.unreachable.add('acme/new'); }],
    ['no app on any repo', async (w: ReturnType<typeof world>) => { for (const r of ['new', 'shop', 'old']) w.factory.unreachable.add(`acme/${r}`); }],
  ] as const) {
    const w = world();
    await w.teams.approve(admin, 20);
    await w.registry.register({ name: 'Shop', repos: ['acme/shop', 'acme/old'], techLead: PAT, pm: PAT, team: [{ id: PAT, role: 'product_owner' }, { id: SAM, role: 'dev' }] }, 5);
    await w.teams.sync(as(PAT), 'shop');
    await stop(w);
    await w.registry.setTeam('shop', [{ id: PAT, role: 'product_owner' }]);
    await w.registry.claimRepo('shop', 'acme/new');
    (w.registry as unknown as { products: Map<string, Product> }).products.get('shop')!.repos = ['acme/shop', 'acme/new'];
    assert.deepEqual(await w.teams.forJob(as(PAT), 'shop'), { teamId: 'fleet-shop' }, why);
    const team = w.factory.teams.get('fleet-shop')!;
    assert.deepEqual([team.members, team.repositories], [[PAT], why === 'no app on any repo' ? ['acme/old', 'acme/shop'] : ['acme/shop']], why);
    assert.match((await w.get('shop')).factoryTeam!.problem!, why === 'withdrawn' ? /another repo or another person/ : /cannot reach acme/, why);
    assert.deepEqual(await w.teams.codyRepos(), ['acme/shop'], why);
  }
});

test('products that are there when an admin approves do not use up what is normal for a day', async () => {
  for (const [products, perDay] of [[1, 20], [3, 20], [20, 20], [7, 2]] as const) {
    const w = world();
    for (let n = 0; n < products; n++) await w.add(`Old-${n}`);
    assert.match((await w.teams.approve(admin, perDay)).message, /^Approved\. Each product has its own team/);
    const view = await w.teams.view(admin);
    assert.deepEqual([w.factory.teams.size, view.perDay, view.addedToday, view.pausedSince], [products, perDay, 0, undefined], String(products));
    assert.equal(w.factory.requests.filter((r) => r.startsWith('PUT setup-approval') || r.includes('resume')).length, 1, 'the number is only ever what the admin chose, and nothing is paused for it');
    await w.add('Fresh');
    assert.ok((await w.get('fresh')).factoryTeam!.id);
  }
});

test('with many products the request does not wait for the last one: the page shows how far it is, and a withdrawal stops it', async () => {
  const w = world(undefined, { waitMs: 20 });
  for (let n = 0; n < 12; n++) await w.registry.register({ name: `Old ${n}`, repos: [`acme/old-${n}`], techLead: PAT, pm: PAT, owner: PAT }, 5);
  w.factory.slowMs = 5;
  const said = await w.teams.approve(admin, 20);
  assert.equal(said.status, 200);
  assert.match(said.message, /giving each product its team now: \d+ of 12 are done\. It goes on when you leave/);
  const view = await w.teams.view(admin);
  assert.ok(view.going!.done < 12 && view.going!.total === 12, JSON.stringify(view.going));
  assert.match((await w.teams.item(admin))!.detail, /giving each product its team now/);
  assert.match((await w.teams.approve(admin, 5)).message, /giving each product its team now/, 'a second press starts nothing');
  while ((await w.teams.view(admin)).going) await new Promise((r) => setTimeout(r, 5));
  assert.equal(w.factory.teams.size, 12);
  assert.deepEqual([(await w.teams.item(admin))!.state, w.factory.approval!.newTeamsPerDay], ['ready', 20]);

  const other = world(undefined, { waitMs: 20 });
  for (let n = 0; n < 12; n++) await other.registry.register({ name: `Old ${n}`, repos: [`acme/old-${n}`], techLead: PAT, pm: PAT, owner: PAT }, 5);
  other.factory.slowMs = 5;
  await other.teams.approve(admin, 20);
  assert.match((await other.teams.withdraw(admin)).message, /^Withdrawn/);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(other.factory.approval, undefined, 'nothing approves again behind it');
  assert.ok(other.factory.teams.size < 12);
});

test('while work that began without a team goes on, Flo and Archie keep no memory, and the admin reads for which product', async () => {
  let old = ['shop'];
  const w = world(undefined, { underWay: async () => old });
  await w.add('Shop');
  await w.add('Billing');
  const memory = () => ['flow', 'archie'].map((r) => w.factory.settings.get(`acme-${r}`)!.memory.archetype);
  assert.match((await w.teams.approve(admin, 20)).message, /do not remember their products yet, because work began before its product had a team: Shop\. When it is finished.*press Approve again\.$/);
  assert.deepEqual([w.factory.teams.size, memory()], [2, ['purpose-built', 'purpose-built']]);
  assert.match((await w.teams.item(admin))!.detail, /Shop\. When it is finished/);
  assert.equal(await w.teams.memoryDue(), false, 'not while that work goes on');
  old = [];
  assert.equal(await w.teams.memoryDue(), true);
  await w.teams.approve(admin, 20);
  assert.equal(await w.teams.memoryDue(), false);
  assert.deepEqual([memory(), (await w.teams.item(admin))!.state], [['team-member', 'team-member'], 'ready']);
});

test('what an admin approved is finished by the portal itself, as that admin while signed in, and nobody approves twice', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'teams-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let old = ['shop'], signedIn: PortalSession | null = admin;
  const w = world(undefined, { underWay: async () => old, signedIn: (who) => (who === ADMIN ? signedIn : null), dataDir });
  const memory = () => ['flow', 'archie'].map((r) => w.factory.settings.get(`acme-${r}`)!.memory.archetype);
  await w.add('Shop');
  await w.teams.goOn();
  assert.equal(w.factory.teams.size, 0, 'nothing is approved yet');
  assert.match((await w.teams.approve(admin, 20)).message, /team: Shop\. When it is finished, .* the portal switches it on by itself\.$/);
  const step = async () => { const v = await w.teams.view(admin); return [v.missing.length, v.later]; };
  assert.deepEqual(await step(), [1, true], 'there is nothing to press while that work goes on');
  w.factory.requests.length = 0;
  await w.teams.goOn();
  assert.deepEqual([memory(), w.factory.requests], [['purpose-built', 'purpose-built'], []]);

  // The work has ended, and the portal was restarted. Without the admin nobody else's rights are used, and the page says what to press.
  old = [];
  signedIn = null;
  const next = w.restarted();
  await next.goOn();
  assert.equal(memory()[0], 'purpose-built');
  const waits = await next.view(admin);
  assert.deepEqual([waits.missing, waits.later, await next.memoryDue()], [['Flo and Archie do not remember their products yet'], undefined, true]);
  signedIn = admin;
  assert.equal((await next.view(admin)).later, true);
  assert.equal(await next.memoryDue(), false);
  await next.goOn();
  assert.deepEqual([memory(), (await next.view(admin)).missing, (await next.item(admin))!.state], [['team-member', 'team-member'], [], 'ready']);
  assert.equal(w.factory.requests.filter((r) => r.startsWith('PUT setup-approval')).length, 0, 'no approval is given for the admin');
  // Who switches it off at the factory later meant it.
  w.factory.settings.get('acme-flow')!.memory.archetype = 'purpose-built';
  await next.view(admin);
  await next.goOn();
  assert.equal(memory()[0], 'purpose-built');
});

test('what an approval does not cover is not done by the portal itself: fewer agents, or one installed again under another id', async () => {
  for (const [what, agents, approval] of [
    ['only Tessa', AGENTS, { ...approvalOf(), agents: approvalOf().agents.filter((a: { agent: string }) => a.agent === 'acme-tessa'), approvedBy: ADMIN }],
    ['another id', AGENTS.map((a) => (a.role === 'rev' ? { ...a, id: 'acme-rev-2' } : a)), { ...approvalOf(), approvedBy: ADMIN }],
  ] as const) {
    const w = world(undefined, { signedIn: () => admin, agents: async () => ({ agents: [...agents] }) });
    (w.teams as unknown as { keep(k: object): void }).keep({ memoryOn: false, memoryWaits: true });
    await w.registry.register({ name: 'Old', repos: ['acme/old'], techLead: PAT, pm: PAT, owner: PAT }, 5);
    w.factory.approval = approval;
    assert.equal((await w.teams.view(admin)).state, 'none', what);
    await w.teams.goOn();
    assert.deepEqual([w.factory.teams.size, w.factory.settings.get('acme-flow')!.memory.archetype], [0, 'purpose-built'], what);
  }
});

test('a file of an older portal does not say whether the memory was ever on: the portal switches nothing on by itself, and Approve does', async (t) => {
  for (const memoryWaits of [false, true, undefined]) {
    const dataDir = mkdtempSync(join(tmpdir(), 'teams-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const made = world(undefined, { signedIn: () => admin, dataDir });
    await made.add('Shop');
    await made.teams.approve(admin, 20);
    writeFileSync(join(dataDir, 'product-teams.json'), JSON.stringify({ given: true, memoryWaits }));
    for (const r of ['flow', 'archie']) made.factory.settings.get(`acme-${r}`)!.memory.archetype = 'purpose-built'; // switched off on purpose
    const w = made.restarted();
    await w.view(admin);
    await w.goOn();
    await w.goOn();
    const view = await w.view(admin);
    assert.deepEqual([made.factory.settings.get('acme-flow')!.memory.archetype, view.missing, view.later], ['purpose-built', ['Flo and Archie do not remember their products yet'], undefined]);
    await w.approve(admin, 20);
    assert.equal(made.factory.settings.get('acme-flow')!.memory.archetype, 'team-member');
  }
});

test('an approval that ends while the teams are made does not switch the memory on any more, nor for the second agent', async () => {
  for (const at of ['teams/', 'acme-flow/settings']) for (const end of ['withdrawn', 'another admin'] as const) {
    const w = world(undefined, { signedIn: () => admin });
    const o = (w.teams as unknown as { o: ProductTeamsOptions }).o, send = o.send;
    await w.teams.approve(admin, 20);
    for (const r of ['flow', 'archie']) w.factory.settings.get(`acme-${r}`)!.memory.archetype = 'purpose-built';
    (w.teams as unknown as { keep(k: object): void }).keep({ memoryOn: false, memoryWaits: true });
    await w.registry.register({ name: 'Old', repos: ['acme/old'], techLead: PAT, pm: PAT, owner: PAT }, 5);
    o.send = async (...a) => {
      const said = await send(...a);
      if (a[1] === 'PUT' && a[2].includes(at)) w.factory.approval = end === 'withdrawn' ? undefined : { ...approvalOf(), approvedBy: 'user:other.admin' };
      return said;
    };
    await w.teams.goOn();
    assert.deepEqual([w.factory.teams.has('fleet-old'), ...['flow', 'archie'].map((r) => w.factory.settings.get(`acme-${r}`)!.memory.archetype)], [true, at === 'teams/' ? 'purpose-built' : 'team-member', 'purpose-built'], `${at} ${end}`);
  }
});

test('the text about older work says one thing about pressing Approve', async () => {
  for (const signedIn of [undefined, () => admin]) {
    const w = world(undefined, { underWay: async () => ['shop'], ...(signedIn ? { signedIn } : {}) });
    await w.add('Shop');
    await w.teams.approve(admin, 20);
    const said = (await w.teams.item(admin))!.detail;
    assert.match(said, signedIn ? /switches it on by itself\. Nobody has to approve again for that\.$/ : /press Approve again\.$/);
    assert.equal(/Nobody has to/.test(said) && /press Approve again/.test(said), false, said);
  }
});

test('a product from before the teams gets its team under the approval that is there; a refused one, a shared repo and a withdrawn approval wait for a person', async () => {
  const w = world(undefined, { signedIn: (who) => (who === ADMIN ? admin : null) });
  await w.teams.approve(admin, 20);
  const register = (name: string, repo: string, who = PAT) => w.registry.register({ name, repos: [repo], techLead: who, pm: who, owner: who }, 5);
  for (const r of ['flow', 'archie']) w.factory.settings.get(`acme-${r}`)!.memory.archetype = 'purpose-built';
  (w.teams as unknown as { keep(k: object): void }).keep({ memoryOn: false, memoryWaits: true });
  await register('Old', 'acme/old');
  const before = await w.teams.view(admin);
  assert.deepEqual([before.missing, before.later], [['Old has no team on the factory yet'], true]);
  await w.teams.goOn();
  assert.deepEqual([(await w.get('old')).factoryTeam?.id, w.factory.settings.get('acme-flow')!.memory.archetype], ['fleet-old', 'team-member']);

  (w.teams as unknown as { keep(k: object): void }).keep({ memoryOn: false });
  // The factory takes nothing now: it is not asked every 90 seconds, and the admin can press Approve.
  await register('Slow', 'acme/slow');
  w.factory.mute = 'fleet-slow';
  await w.teams.goOn();
  w.factory.mute = '';
  const asked = w.factory.requests.length;
  await w.teams.goOn();
  assert.equal(w.factory.requests.length, asked);
  const slow = await w.teams.view(admin);
  assert.deepEqual([slow.missing.length, slow.later], [1, undefined]);
  assert.match(slow.missing[0]!, /^Slow: The factory did not set up .*[^.]$/);
  await w.teams.approve(admin, 20);
  assert.equal((await w.get('slow')).factoryTeam?.id, 'fleet-slow');

  (w.teams as unknown as { keep(k: object): void }).keep({ memoryOn: false });
  await register('Twin', 'acme/twin');
  await w.registry.register({ name: 'Other', repos: ['acme/other'], techLead: SAM, pm: SAM, owner: SAM }, 5);
  const products = (w.registry as unknown as { products: Map<string, Product> }).products;
  products.get('twin')!.repos = ['acme/old'];
  await w.teams.withdraw(admin);
  const sent = w.factory.requests.length;
  await w.teams.goOn();
  assert.equal(w.factory.requests.length, sent, 'withdrawn: nothing is asked');
  w.factory.approval = { ...approvalOf(), approvedBy: ADMIN };
  await w.teams.view(admin);
  await w.teams.goOn();
  assert.deepEqual([(await w.get('other')).factoryTeam?.id, (await w.get('twin')).factoryTeam], ['fleet-other', undefined], 'an admin may share a repo between products, so the portal does not do that by itself');
});

test('approved, and no answer for the first product: its first job waits, also after a restart of the portal', async () => {
  for (const restart of [false, true]) {
    const w = world();
    await w.teams.approve(admin, 20);
    w.factory.mute = 'fleet-shop';
    await w.registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: PAT, pm: PAT, owner: PAT }, 5);
    const teams = restart ? w.restarted() : w.teams;
    assert.match((await teams.forJob(as(PAT), 'shop')).wait!, /did not set up the product's team \(HTTP 503.*Try again/);
    w.factory.mute = '';
    assert.deepEqual(await teams.forJob(as(PAT), 'shop'), { teamId: 'fleet-shop' });
  }
});

test('nothing new may be added and everybody was replaced: the page names who still has access and until when', async () => {
  for (const stop of ['withdrawn', 'agent gone'] as const) {
    const w = world();
    await w.teams.approve(admin, 20);
    await w.registry.register({ name: 'Shop', repos: ['acme/shop', 'acme/old'], techLead: PAT, pm: PAT, team: [{ id: PAT, role: 'product_owner' }] }, 5);
    await w.teams.sync(as(PAT), 'shop');
    if (stop === 'withdrawn') await w.teams.withdraw(admin); else w.factory.agentGone = true;
    await w.registry.setTeam('shop', [{ id: SAM, role: 'product_owner' }]);
    (w.registry as unknown as { products: Map<string, Product> }).products.get('shop')!.repos = ['acme/shop'];
    for (const who of [PAT, SAM]) {
      await w.teams.sync(as(who), 'shop');
      assert.match((await w.get('shop')).factoryTeam!.problem!, /user:pat\.po still has access until a fleet admin approves again or removes the team\.$/, `${stop} ${who}`);
    }
    assert.deepEqual([w.factory.teams.get('fleet-shop')!.members, w.factory.teams.get('fleet-shop')!.repositories], [[PAT], ['acme/shop']], 'the repo that left is off');
    if (stop === 'withdrawn') await w.teams.approve(admin, 20); else { w.factory.agentGone = false; await w.teams.sync(as(ADMIN), 'shop', true); }
    assert.deepEqual([w.factory.teams.get('fleet-shop')!.members, (await w.get('shop')).factoryTeam!.problem], [[SAM], undefined], stop);
  }
  const w = world();
  await w.teams.approve(admin, 20);
  await w.add('Shop');
  await w.registry.setTeam('shop', [{ id: 'agent:helper', role: 'product_owner' }]);
  assert.match(await w.teams.sync(as(PAT), 'shop'), /^Nobody would be left on the product's team/);
});

test('a removal the factory did not take is said, and sent again', async () => {
  const w = world();
  await w.teams.approve(admin, 20);
  await w.registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: PAT, pm: PAT, team: [{ id: PAT, role: 'product_owner' }, { id: SAM, role: 'member' }] }, 5);
  await w.teams.sync(as(PAT), 'shop');
  await w.registry.setTeam('shop', [{ id: PAT, role: 'product_owner' }]);
  // An answer that is no problem of the product's people in itself: this factory does not know the address now.
  w.factory.old = true;
  assert.match(await w.teams.sync(as(PAT), 'shop'), /does not know yet who and what belongs to this product now.* user:sam\.dev still has access/);
  assert.match((await w.get('shop')).factoryTeam!.problem!, /at the next change or start\. user:sam\.dev still has access until then\.$/);
  await w.teams.sync(as(PAT), 'shop');
  assert.match((await w.get('shop')).factoryTeam!.problem!, /at the next change or start\. user:sam\.dev still has access until then\.$/, 'said once');
  w.factory.old = false;
  assert.equal(await w.teams.sync(as(PAT), 'shop'), '');
  assert.deepEqual([w.factory.teams.get('fleet-shop')!.members, (await w.get('shop')).factoryTeam!.problem], [[PAT], undefined]);
});

test('settings of Flo and Archie that cannot be read are not taken for a memory they have, and nothing is switched on', async () => {
  let unread = false;
  const w = world(new InMemoryProductRegistry(), { underWay: async () => [] });
  const send = (w.teams as unknown as { o: ProductTeamsOptions }).o.send;
  (w.teams as unknown as { o: ProductTeamsOptions }).o.send = async (...a) => (unread && a[1] === 'GET' && a[2].endsWith('/settings') ? { status: 503, body: {} } : send(...a));
  await w.add('Shop');
  unread = true;
  const said = await w.teams.approve(admin, 20);
  assert.equal(said.status, 503);
  assert.match(said.message, /did not show whether Flo and Archie remember/);
  assert.equal(w.factory.settings.get('acme-flow')!.memory.archetype, 'purpose-built');
  assert.match((await w.teams.view(admin)).missing.join(), /did not show whether Flo and Archie remember/);
  assert.equal((await w.teams.item(admin))!.state, 'not-ready');
  assert.equal((w.teams as unknown as { kept: { memoryWaits?: boolean } }).kept.memoryWaits, undefined, 'nothing is kept as known');
  unread = false;
  assert.equal((await w.teams.approve(admin, 20)).status, 200);
  assert.equal(w.factory.settings.get('acme-flow')!.memory.archetype, 'team-member');
});

test('the factory refusing the memory of an agent is 409, and not taking it just now 503', async () => {
  for (const [answer, status] of [[403, 409], [503, 503], [0, 503]] as const) {
    const w = world(new InMemoryProductRegistry(), { underWay: async () => [] });
    const o = (w.teams as unknown as { o: ProductTeamsOptions }).o, send = o.send;
    o.send = async (...a) => (a[1] === 'PUT' && a[2].endsWith('/settings') ? (answer ? { status: answer, body: {} } : { status: 0, sent: true }) : send(...a));
    await w.add('Shop');
    const said = await w.teams.approve(admin, 20);
    assert.equal(said.status, status, said.message);
    assert.match(said.message, /does not remember its products yet: the factory did not/);
  }
});

test('that an admin approved once is kept: after a withdrawal and a restart the first product waits for its team', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'teams-'));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const given of [false, true]) {
    const w = world(undefined, { dataDir: dir });
    if (given) {
      await w.teams.approve(admin, 20);
      await w.teams.withdraw(admin);
    }
    const teams = w.restarted();
    await w.registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: PAT, pm: PAT, owner: PAT }, 5);
    const job = await teams.forJob(as(PAT), 'shop');
    if (given) assert.match(job.wait!, /A fleet admin has to approve product setup again/); else assert.deepEqual(job, {});
    if (given) assert.match((await teams.item(admin))!.detail, /A new product waits/);
  }
});

test('a product whose team is gone waits for the next one, also when it is under way', async () => {
  const w = world();
  await w.teams.approve(admin, 1);
  await w.add('Shop');
  await w.registry.recordFlowRun('shop', { runId: 'run-1', state: 'succeeded', progress: '', startedBy: PAT });
  w.factory.teams.delete('fleet-shop');
  assert.match((await w.teams.tellAgain(as(PAT), 'shop')).wait!, /^New products are paused/);
  assert.match((await w.teams.forJob(as(PAT), 'shop')).wait!, /^New products are paused/);
  assert.match((await w.teams.known('shop')).wait!, /The next time someone on the product team starts Flo or Archie/);
  await w.teams.resume(admin);
  assert.deepEqual([await w.teams.known('shop'), await w.teams.forJob(as(PAT), 'shop')], [{ teamId: 'fleet-shop-2' }, { teamId: 'fleet-shop-2' }]);
});

test('the repos Cody may work in are those the factory names, also after a restart of the portal', async () => {
  const w = world();
  await w.teams.approve(admin, 20);
  const teams = w.restarted();
  await w.registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: PAT, pm: PAT, owner: PAT }, 5);
  await teams.sync(as(PAT), 'shop');
  assert.deepEqual([w.factory.worksIn('acme-cody'), await teams.codyRepos()], [['acme/shop'], ['acme/shop']]);
});

test('Flo and Archie remember only once every product has its team; the others never do', async () => {
  const w = world();
  const memory = () => Object.fromEntries([...w.factory.settings].map(([id, s]) => [id.replace('acme-', ''), s.memory.archetype]));
  await w.add('Shop');
  await w.add('Billing');
  w.factory.mute = 'fleet-billing';
  const part = await w.teams.approve(admin, 20);
  assert.match(part.message, /One product has no team yet: Billing \(The factory did not set up/);
  w.factory.mute = '';
  assert.equal(memory().flow, 'purpose-built', 'products without a team would share what she remembers');
  assert.match((await w.teams.approve(admin, 20)).message, /^Approved\. Each product has its own team/);
  assert.deepEqual(memory(), { flow: 'team-member', archie: 'team-member', cody: 'purpose-built', rev: 'purpose-built', tessa: 'purpose-built', thanos: 'purpose-built' });
});

test('the factory refuses what is new about a team: the answer to Approve names it, and does not say that all is well', async () => {
  const w = world();
  await w.teams.approve(admin, 20);
  await w.add('Shop');
  await w.add('Billing');
  w.factory.unreachable.add('acme/billing');
  const said = await w.teams.approve(admin, 20);
  assert.equal(said.status, 200);
  assert.match(said.message, /^Approved\. The factory refused the team of Billing \(The fleet's GitHub Apps cannot reach acme\/billing yet.*[^.]\)\.$/);
  w.factory.unreachable.clear();
  assert.match((await w.teams.approve(admin, 20)).message, /^Approved\. Each product has its own team/);
});

test('an approval that is withdrawn: products keep their team, a new one and another repo wait, and the text says who acts', async () => {
  const w = world();
  await w.teams.approve(admin, 20);
  await w.add('Shop');
  assert.match((await w.teams.withdraw(admin)).message, /keep it, with their agents, jobs and memory.*so does another repo or another person/);
  assert.doesNotMatch((await w.teams.item(admin))!.detail, /without its own team/, 'products have theirs');
  assert.match((await w.teams.item(admin))!.detail, /^Not ready: there is no approval now\. Products that have their team keep it/);
  assert.equal((await w.teams.view(admin)).message.startsWith('There is no approval now.'), true);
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
  assert.match((await w.teams.resume(admin)).message, /^New products are switched on again\. Each product has its own team/);
  assert.deepEqual(await w.teams.forJob(as(PAT), 'three'), { teamId: 'fleet-three' });
  assert.equal((await w.teams.item(admin))!.state, 'ready');
});

test('without an approval or on an older factory products work as before; without an answer the first job waits', async () => {
  for (const how of ['no approval', 'old', 'down'] as const) {
    const w = world();
    if (how === 'old') w.factory.old = true;
    if (how === 'down') w.factory.down = true;
    const p = await w.add('Shop');
    const job = await w.teams.forJob(as(PAT), 'shop');
    assert.equal(p.factoryTeam, undefined, how);
    // Without an answer nobody knows whether it was approved; the factory would not take the job now either.
    if (how === 'down') assert.match(job.wait!, /Try again in a moment/); else assert.deepEqual(job, {}, how);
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

async function portal(t: TestContext, teams: TeamsFactory, isAdmin: boolean, cody?: { policy: Record<string, unknown>; put?: number; puts?: number }, runChecks?: PortalDeps['runChecks']) {
  const factory = await fakeFactory({ teams, ...(cody ? { cody } : {}) });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const registry = new InMemoryProductRegistry();
  const server = createPortal({
    registry, configs: new InMemoryConfigStore(), sessions: new MemorySessionStore(), apps: [], inspector: unconfiguredInspector, addonName: 'fleet',
    actor: () => 'unused', isAdmin: () => isAdmin, factoryUrl: factory.url, factorySignIn: new FactorySignIn({ factoryUrl: factory.url, publicUrl: base }), ...(runChecks ? { runChecks } : {}),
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
  teams.approval = approvalOf();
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
  teams.approval = approvalOf(1);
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
  other.approval = approvalOf(1);
  other.pausedSince = '2026-12-31T12:00:00.000Z';
  const q = await portal(t, other, false);
  const said = await q.call('POST', '/portal-api/products', { name: 'Shop', repos: ['acme/shop'], techLead: PAT, pm: PAT, team: [{ id: PAT, role: 'product_owner' }] });
  assert.equal(said.status, 201);
  assert.match((await q.registry.get('shop'))!.factoryTeam!.problem!, /The portal shows this to the fleet admins on every page/);
  assert.doesNotMatch(await q.page('/ui/products'), /New products are paused since/);
});

test('when the work without a team has ended, a fleet admin sees on every page that Flo and Archie can remember now', async (t) => {
  const teams = new TeamsFactory();
  teams.admins.add(PAT);
  teams.approval = approvalOf();
  const p = await portal(t, teams, true);
  await p.registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: PAT, pm: PAT, team: [{ id: PAT, role: 'product_owner' }] }, 5);
  await p.registry.recordFactoryTeam('shop', { id: 'fleet-shop' });
  assert.doesNotMatch(await p.page('/ui/products'), /can remember each product/);
  await p.call('GET', '/portal-api/setup-approval'); // the portal learns that they do not remember
  for (const path of ['/ui/products', '/ui/setup', '/ui/products/shop']) assert.match(await p.page(path), /<div class="alert"[^>]*>Flo and Archie can remember each product from now on.*href="\/ui\/setup\?teams=1"/s, path);
  assert.equal((await p.call('PUT', '/portal-api/setup-approval', { perDay: 20 })).status, 200);
  assert.doesNotMatch(await p.page('/ui/products'), /can remember each product/);
});

test('with the regular round, a product from before gets its team without anybody pressing anything', async (t) => {
  const teams = new TeamsFactory();
  teams.admins.add(PAT);
  teams.approval = { ...approvalOf(), approvedBy: PAT };
  let round: (() => void) | undefined;
  const p = await portal(t, teams, true, undefined, { intervalMs: 90_000, limits: runLimits(undefined), serviceToken: () => undefined, clock: { now: () => Date.now(), after: (_ms, fn) => { round = fn; return () => {}; } } });
  await p.registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: PAT, pm: PAT, team: [{ id: PAT, role: 'product_owner' }] }, 5); // it began before products had teams
  const step = async () => ((await p.call('GET', '/api/setup/status')).body.steps as Array<{ id: string; state: string }>).find((s) => s.id === 'approve-setup')!.state;
  assert.equal(await step(), 'done', 'it is approved already');
  assert.doesNotMatch(await p.page('/ui/products'), /can remember each product/);
  assert.equal(teams.teams.size, 0, 'looking changes nothing');
  round!();
  for (let n = 0; n < 200 && !teams.teams.size; n++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([[...teams.teams.keys()], ...['flow', 'archie'].map((r) => teams.settings.get(`acme-${r}`)!.memory.archetype)], [['fleet-shop'], 'purpose-built', 'purpose-built'], 'this portal does not know whether the memory was ever on, so an admin decides');
  assert.ok(!teams.requests.some((r) => r.startsWith('PUT setup-approval')));
});

test('a team that was deleted on the factory: the start goes through with the new one; who is not on it is told so', async (t) => {
  const teams = new TeamsFactory();
  teams.approval = approvalOf();
  const p = await portal(t, teams, false);
  await p.registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: PAT, pm: PAT }, 5);
  const prd = () => p.call('POST', '/portal-api/products/shop/prd', { prd: '# Orders\n\nPeople want to see their orders.' });
  await prd();
  teams.teams.delete('fleet-shop');
  const starts = () => p.factory.calls.filter((c: Call) => c.path.endsWith('/wake')).map((c: Call) => (c.body as { teamId?: string }).teamId);
  const before = starts().length;
  assert.equal((await p.call('POST', '/portal-api/products/shop/prd', { prd: '# Refunds\n\nPeople want their money back.' })).status < 300, true);
  assert.deepEqual(starts().slice(before), ['fleet-shop', 'fleet-shop-2'], 'refused once, and sent again for the new team');
  assert.deepEqual(teams.teams.get('fleet-shop-2')!.members, [PAT]);

  // An admin took her off on the factory: she cannot put herself back.
  teams.teams.get('fleet-shop-2')!.members = [SAM];
  const refused = JSON.stringify((await p.call('POST', '/portal-api/products/shop/prd', { prd: '# Returns\n\nPeople want to send things back.' })).body);
  assert.match(refused, /You are not on this product's team/);

  // The team is gone and no new one may be made now: that is what the page says.
  teams.teams.delete('fleet-shop-2');
  teams.approval = undefined;
  const waits = JSON.stringify((await p.call('POST', '/portal-api/products/shop/prd', { prd: '# Sizes\n\nPeople want to see sizes.' })).body);
  assert.match(waits, /A fleet admin has to approve product setup again/);
  assert.doesNotMatch(waits, /You are not on this product/);
});

test('when the portal wakes Flo by itself, the job is for the product\'s team too', async (t) => {
  const teams = new TeamsFactory();
  teams.approval = approvalOf();
  const w = await ChainWorld.start({ watch: true, teams });
  t.after(() => w.stop());
  w.lose = (wake) => wake.agent !== 'flow';
  await w.go();
  await w.settle();
  await w.minutes(61);
  assert.equal(await w.minutes(61) || w.hook.calls.length > 0, true);
  assert.deepEqual([...new Set(w.started.map((b) => b.teamId))], ['fleet-widget-shop']);
  assert.deepEqual([[...new Set(w.hook.teams)], [...new Set(w.hook.projects)]], [['fleet-widget-shop'], ['widget-shop']], 'and names the product, so that the agents she wakes keep to its notebook');
});

test('the portal wakes Flo for a product with a team after a withdrawal too; for a team the factory does not accept nothing starts, and the map\'s page says why', async (t) => {
  const teams = new TeamsFactory();
  teams.approval = approvalOf();
  const w = await ChainWorld.start({ watch: true, teams });
  t.after(() => w.stop());
  w.lose = (wake) => wake.agent !== 'flow';
  await w.go();
  await w.settle();
  const withdraw = () => teams.handle('DELETE', '/api/v1/addons/fleet/setup-approval', {}, ADMIN);
  withdraw();
  await w.minutes(61);
  assert.equal(await w.minutes(61) || w.hook.calls.some((c) => c.status === 202), true, 'the team was there when it was withdrawn');
  await w.settle();
  delete teams.teams.get('fleet-widget-shop')!.hook;
  const started = w.hook.runs.size;
  for (let n = 0; n < 7 && w.hook.calls.at(-1)!.status !== 403; n++) await w.minutes(61);
  assert.equal(w.hook.calls.at(-1)!.status, 403);
  assert.equal(w.hook.runs.size, started, 'it is not started without the team either');
  assert.match(await w.page(), /The portal could not start Flo<\/strong> at <time[^>]*>[^<]*<\/time>: the factory does not let the portal wake Flo for this product&#39;s team\. A fleet admin lets the portal do it by itself again in fleet setup/);
});

test('work that began before the product had a team keeps the memory off until the portal starts Flo there again', async (t) => {
  const teams = new TeamsFactory();
  teams.admins.add(PAT);
  const w = await ChainWorld.start({ watch: true, teams, admin: true });
  t.after(() => w.stop());
  await w.go();
  assert.ok(w.started.length && w.started.every((b) => b.teamId === undefined));
  const approve = async () => (await (await fetch(`${w.base}/portal-api/setup-approval`, { method: 'PUT', headers: { cookie: w.cookie, 'content-type': 'application/json' }, body: '{"perDay":20}' })).json() as { message: string }).message;
  assert.match(await approve(), /work began before its product had a team: Widget Shop/);
  assert.equal(teams.settings.get('acme-flow')!.memory.archetype, 'purpose-built');
  w.lose = () => true;
  await w.settle();
  await w.minutes(61);
  await w.minutes(61);
  assert.equal(w.hook.teams.at(-1), 'fleet-widget-shop');
  assert.match(await approve(), /^Approved\. Each product has its own team, and new products get theirs without an admin\.$/);
  assert.equal(teams.settings.get('acme-flow')!.memory.archetype, 'team-member');
});

test('one run of Flo\'s has the turn at a map; another map or product does not wait, and a run that ended without a word gives it back', () => {
  const turns = new FlowTurns();
  const minute = 60_000;
  assert.deepEqual(turns.take('shop::epic-1', 'run-1', 0), { turn: true });
  assert.deepEqual(turns.take('shop::epic-1', 'run-2', minute), { turn: false });
  assert.deepEqual([turns.take('billing::epic-1', 'run-2', minute), turns.take('shop::epic-2', 'run-3', minute), turns.take('shop::epic-1', 'run-1', minute)], Array(3).fill({ turn: true }));
  turns.end('shop::epic-1', 'run-2', minute);
  assert.deepEqual(turns.take('shop::epic-1', 'run-2', 2 * minute), { turn: false }, 'nobody ends the turn of another run');
  turns.found('shop::epic-1', 'run-1', { step: 'epic_missing', do: 'wake' }, 2 * minute);
  assert.deepEqual(turns.take('shop::epic-1', 'run-2', 3 * minute), { turn: true, last: { step: 'epic_missing', at: new Date(2 * minute).toISOString() } });
  assert.equal(turns.take('shop::epic-1', 'run-4', 24 * minute).turn, true);
});

test('whom Flo waits for is over when that run ended, until she wakes it again; something else she finds passes it by; a go starts the count anew', () => {
  const turns = new FlowTurns(), map = 'shop::epic-1', minute = 60_000, iso = (m: number) => new Date(m * minute).toISOString();
  const found = (m: number, woken: boolean, ref = 'epic_missing:0:', go?: string) => turns.found(map, `run-${m}`, { step: ref.split(':')[0]!, do: woken ? 'wake' : 'wait', waits: [{ agent: 'archie', ref, woken }] }, m * minute, go);
  found(0, true);
  const first = turns.awaited(map, 0)[0]!;
  turns.ended(map, first, 1 * minute, 2 * minute);
  assert.deepEqual([turns.take(map, 'x', 3 * minute).ended, turns.endedAt(map, 3 * minute)], [{ 'epic_missing:0:': iso(1) }, iso(1)]);
  found(4, false, 'map_review:7:ab');
  assert.deepEqual([turns.take(map, 'x', 4 * minute).ended, turns.endedAt(map, 4 * minute)], [{ 'epic_missing:0:': iso(1) }, undefined]);
  found(5, false);
  assert.equal(turns.endedAt(map, 5 * minute), iso(1), 'she still waits for it');
  found(6, true);
  turns.ended(map, first, 6 * minute, 6 * minute);
  assert.deepEqual(turns.take(map, 'x', 6 * minute), { turn: true, last: { step: 'epic_missing', at: iso(6), times: 2 } }, 'that was the run before');
  assert.equal(turns.take(map, 'x', 7 * minute, iso(7)).last?.times, undefined);
  found(8, true, 'epic_missing:0:', iso(7));
  assert.equal(turns.take(map, 'x', 8 * minute).last?.times, undefined);
});

test('a run that works keeps its turn past 20 minutes, and a restart of the portal does not give it away', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'turns-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const minute = 60_000;
  const turns = new FlowTurns({ dataDir: dir });
  for (const at of [0, 5, 10, 15, 20, 25]) assert.equal(turns.take('shop::epic-1', 'run-1', at * minute).turn, true);
  turns.found('shop::epic-2', 'run-3', { step: 'epic_missing', do: 'wake' }, 25 * minute);
  const again = new FlowTurns({ dataDir: dir });
  assert.deepEqual(again.take('shop::epic-1', 'run-2', 30 * minute), { turn: false });
  assert.equal(again.take('shop::epic-2', 'run-2', 30 * minute).last?.step, 'epic_missing');
  assert.equal(again.take('shop::epic-1', 'run-2', 46 * minute).turn, true, 'nothing was heard of it for 20 minutes');
  writeFileSync(join(dir, 'flow-turns.json'), '{');
  assert.equal(new FlowTurns({ dataDir: dir }).take('shop::epic-1', 'run-4', 47 * minute).turn, true, 'a file that cannot be read stops nobody');
});

test('a repo of another product keeps this one from its jobs there, not from its team, and the reason says who can allow it', async () => {
  const w = world();
  await w.teams.approve(admin, 20);
  w.factory.teams.set('fleet-other', { name: 'Other', members: ['somebody@acme.test'], repositories: ['Acme/Shop'], createdBy: 'somebody@acme.test', workspaces: [] });
  const shop = await w.add('Shop');
  assert.equal(shop.factoryTeam!.id, 'fleet-shop');
  assert.match(shop.factoryTeam!.problem!, /already belongs to another product.*can allow both \(acme\/shop\)/);
  assert.ok(!w.factory.teams.get('fleet-shop')!.repositories.length);
  w.factory.teams.delete('fleet-other');
  await w.teams.forJob(as(PAT), 'shop');
  assert.equal((await w.get('shop')).factoryTeam!.problem, undefined);
});
