// One page makes a product, its PRD waits for the repo and is sent once, one button approves a map and starts Flo, and the
// product's page says what happens now (docs/guided-setup.md, "One page makes a product").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../../fleet/test/no-lookup.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { sessionCookieFor } from './helpers/signed-in.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { runLimits } from '../src/fleet/run-watch.ts';
import { factorySignIn, fakeFactory } from './helpers/fake-factory.ts';
import { freePort } from './helpers/free-port.ts';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { nextBox, type NextFacts } from '../src/ui/next-box.ts';
import { stopOf, type MapWatchView } from '../src/maps/go-panel.ts';
import type { Step } from '../src/setup/steps.ts';

const ME = 'user:pat.po';
const PRD = 'A shop where our customers order widgets and see where each order is.';

type World = { factory: Awaited<ReturnType<typeof fakeFactory>>; registry: InMemoryProductRegistry; sessions: MemorySessionStore; dir: string };

/** GitHub shows no repo here: no test asks the real one. */
const noGitHub = (async (input: string | URL | Request, init?: RequestInit) => (String(input).startsWith('https://api.github.com/') ? new Response('{}', { status: 404 }) : fetch(input, init))) as typeof fetch;

/** A portal on the stand-in factory. Its timer runs only when the test says so. */
async function start(w: World, more: Partial<Parameters<typeof createPortal>[0]> = {}) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const jobs: Array<() => void> = [];
  const app = createPortal({
    registry: w.registry, sessions: w.sessions, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector,
    actor: () => 'unused', isAdmin: () => false, factoryUrl: w.factory.url, factorySignIn: new FactorySignIn({ factoryUrl: w.factory.url, publicUrl: base }),
    lostWorkDir: w.dir, fetch: noGitHub,
    runChecks: { intervalMs: 1000, limits: runLimits(undefined), serviceToken: () => undefined, clock: { now: Date.now, after: (_ms, job) => { jobs.push(job); return () => {}; } } },
    ...more,
  });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  /** One round of the timer, and the time it takes. */
  const tick = async (): Promise<void> => {
    jobs.shift()?.();
    for (let i = 0; i < 200 && !jobs.length; i++) await new Promise((r) => setTimeout(r, 10));
  };
  return { app, base, tick };
}

const archieWakes = (w: World) => w.factory.calls.filter((c) => /-archie\/wake$/.test(c.path)).length;

test('a PRD given with a new product waits for the repo, survives a restart, and is sent once; no look at a page sends it', async () => {
  const w: World = { factory: await fakeFactory(), registry: new InMemoryProductRegistry(), sessions: new MemorySessionStore(), dir: mkdtempSync(join(tmpdir(), 'portal-prd-')) };
  let portal = await start(w);
  try {
    const cookie = await factorySignIn(portal.base);
    const made = await fetch(portal.base + '/portal-api/products', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Widget Shop', kind: 'existing', repos: ['example-org/widget-shop'], techLead: ME, pm: ME, file: { name: 'prd.md', contentBase64: Buffer.from(PRD).toString('base64') } }),
    });
    assert.equal(made.status, 201);
    assert.equal((await made.json() as { prd: string }).prd, 'kept');
    await portal.tick();
    const page = async () => (await fetch(portal.base + '/ui/products/widget-shop', { headers: { cookie } })).text();
    assert.match(await page(), /id="next-box"/);
    assert.match(await page(), /prd\.md\) is kept.*while you are signed in/);
    assert.doesNotMatch(await page(), /Paste a PRD or choose a file to open/);
    const sendPrd = async () => ((await (await fetch(portal.base + '/api/products/widget-shop/enablement', { headers: { cookie } })).json()) as { steps: Step[] }).steps.find((x) => x.id === 'send-prd')!;
    const waits = await sendPrd();
    assert.deepEqual([waits.state, waits.call], ['working', undefined]);
    assert.match(waits.why!, /kept\. It goes to Archie by itself when the repo is ready/);
    assert.equal(archieWakes(w), 0, 'the repo is not ready');

    portal.app.close();
    portal = await start(w);
    await w.registry.claimRepo('widget-shop', 'example-org/widget-shop');
    await w.registry.recordRepo('widget-shop', { reposToProve: [] });
    const again = await factorySignIn(portal.base);
    assert.equal((await fetch(portal.base + '/ui/products/widget-shop', { headers: { cookie: again } })).status, 200);
    assert.equal(archieWakes(w), 0, 'a look starts nothing');
    await portal.tick();
    assert.equal(archieWakes(w), 1);
    await portal.tick();
    assert.equal(archieWakes(w), 1, 'once');
  } finally {
    portal.app.close();
    w.factory.server.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('a PRD that cannot be taken makes no product', async () => {
  const w: World = { factory: await fakeFactory(), registry: new InMemoryProductRegistry(), sessions: new MemorySessionStore(), dir: mkdtempSync(join(tmpdir(), 'portal-prd-')) };
  const portal = await start(w);
  try {
    const cookie = await factorySignIn(portal.base);
    const made = await fetch(portal.base + '/portal-api/products', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Widget Shop', kind: 'existing', repos: ['example-org/widget-shop'], techLead: ME, pm: ME, file: { name: 'prd.exe', contentBase64: 'aGk=' } }),
    });
    assert.ok(made.status >= 400 && made.status < 500);
    assert.match((await made.json() as { error: string }).error, /^prd_/);
    assert.equal((await w.registry.list()).length, 0);
  } finally {
    portal.app.close();
    w.factory.server.close();
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test('only a fleet admin is offered a new repo when the company says so', async () => {
  const settings = new InMemoryAdminSettingsStore();
  await settings.put({ repo_creation: { who: 'fleet-admins' } } as never, 'user:admin');
  const app = createPortal({ registry: new InMemoryProductRegistry(), configs: new InMemoryConfigStore(), adminSettings: settings, fetch: noGitHub, apps: [], inspector: unconfiguredInspector, actor: () => 'unused', isAdmin: () => false });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  try {
    const html = await (await fetch(base + '/ui/setup/product', { headers: { cookie: await sessionCookieFor(base, ME) } })).text();
    assert.match(html, /value="new" disabled/);
    assert.match(html, /value="existing" checked/);
    assert.match(html, /only fleet admins create product repos/);
  } finally { app.close(); }
});

const newWorld = async (o: Parameters<typeof fakeFactory>[0] = {}): Promise<World> =>
  ({ factory: await fakeFactory(o), registry: new InMemoryProductRegistry(), sessions: new MemorySessionStore(), dir: mkdtempSync(join(tmpdir(), 'portal-prd-')) });
const makeShop = (base: string, cookie: string, more: object = {}) => fetch(base + '/portal-api/products', {
  method: 'POST', headers: { cookie, 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'Widget Shop', kind: 'existing', repos: ['example-org/widget-shop'], techLead: ME, pm: ME, prd: PRD, ...more }),
});
const ready = async (w: World) => { await w.registry.claimRepo('widget-shop', 'example-org/widget-shop'); await w.registry.recordRepo('widget-shop', { reposToProve: [] }); };
const done = (w: World, app: { close: () => void }) => { app.close(); w.factory.server.close(); rmSync(w.dir, { recursive: true, force: true }); };

test('a kept PRD that did not reach Archie makes send-prd open again, with why', async () => {
  const w = await newWorld({ wakeStatus: 403 });
  const portal = await start(w);
  try {
    const cookie = await factorySignIn(portal.base);
    await makeShop(portal.base, cookie);
    await ready(w);
    await portal.tick();
    const { steps } = await (await fetch(portal.base + '/api/products/widget-shop/enablement', { headers: { cookie } })).json() as { steps: Step[] };
    const step = steps.find((x) => x.id === 'send-prd')!;
    assert.match(step.title, /^Send the PRD again: ./);
    assert.ok(step.state !== 'working' && step.state !== 'done' && step.call);
  } finally { done(w, portal.app); }
});

test('while the timer sends the kept PRD, sending it by hand is refused and Archie starts once', async () => {
  const w = await newWorld();
  let release = () => {}, held = false;
  const gate = new Promise<void>((r) => { release = r; });
  const portal = await start(w, { fetch: (async (input: string | URL | Request, init?: RequestInit) => {
    if (/-archie\/wake$/.test(String(input))) { held = true; await gate; }
    return noGitHub(input, init);
  }) as typeof fetch });
  try {
    const cookie = await factorySignIn(portal.base);
    await makeShop(portal.base, cookie);
    await ready(w);
    const ticked = portal.tick();
    for (let i = 0; i < 200 && !held; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(held, 'the timer is sending');
    const call = await fetch(portal.base + '/portal-api/products/widget-shop/prd', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ prd: PRD }) });
    assert.equal(call.status, 409);
    assert.match(((await call.json()) as { errors: string[] }).errors[0]!, /being sent/);
    const press = await fetch(portal.base + '/ui/products/widget-shop/prd', { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'prd=' });
    assert.equal(press.status, 409);
    assert.match(await press.text(), /being sent/);
    release();
    await ticked;
    await portal.tick();
    assert.equal(archieWakes(w), 1);
  } finally { release(); done(w, portal.app); }
});

test('the PRD is kept also when making the product fails halfway, and is not sent before the repo is ready', async () => {
  const w = await newWorld();
  const settings = new InMemoryAdminSettingsStore();
  await settings.put({ company_name: 'Acme', cloud: { target: 'aws', region: 'us-east-1', environment: '' }, new_product: { github_org: 'acme', backlog_tool: 'github' }, draft: { answer: 'already-adopted', drafting_table: 'acme/table' }, repo_creation: { who: 'any-product-team' } } as never, 'user:admin');
  const portal = await start(w, { adminSettings: settings, newProductDefaults: () => { throw new Error('the factory is gone'); } });
  try {
    const cookie = await factorySignIn(portal.base);
    const made = await makeShop(portal.base, cookie, { kind: 'new', repos: [], productId: 'widget-shop' });
    assert.equal(made.status, 500);
    assert.match(readFileSync(join(w.dir, 'waiting-prds.json'), 'utf8'), /order widgets/);
    await portal.tick();
    assert.equal(archieWakes(w), 0);
  } finally { done(w, portal.app); }
});

test('a question about the repo that no sign-in answers goes to the chat, not to a page without a next step', async () => {
  const goesTo = async (answer: object): Promise<string> => {
    const elements = new Map<string, any>();
    const el = (id: string): any => {
      if (!elements.has(id)) elements.set(id, { value: '', files: [], checked: false, listeners: {} as Record<string, Function>, setAttribute() {}, removeAttribute() {}, focus() {}, appendChild() {}, querySelector: () => null, querySelectorAll: () => [], getAttribute: () => 'x', addEventListener(name: string, fn: Function) { this.listeners[name] = fn; } });
      return elements.get(id);
    };
    el('name').value = 'Widget Shop';
    const location = { href: '' };
    const form = el('new-product');
    form.querySelector = (q: string) => (q.includes(':checked') ? { value: 'new' } : null);
    form.querySelectorAll = () => [];
    runInNewContext(readFileSync(new URL('../src/ui/new-product.js', import.meta.url), 'utf8'), {
      location, URLSearchParams, setTimeout: () => 0, clearTimeout: () => {}, window: { addEventListener() {} },
      document: { getElementById: el, querySelectorAll: () => [], createElement: () => el('made'), body: el('body') },
      fetch: async () => ({ status: 201, ok: true, json: async () => answer }),
    });
    form.listeners.submit({ preventDefault() {} });
    for (let i = 0; i < 100 && !location.href; i++) await new Promise((r) => setTimeout(r, 5));
    return location.href;
  };
  const product = { productId: 'widget-shop' }, repoQuestion = { kind: 'prove', repo: 'acme/widget-shop' };
  assert.equal(await goesTo({ product, repoQuestion, githubStepUrl: '/ui/products/widget-shop/github' }), '/ui/setup/product?repo=widget-shop');
  assert.equal(await goesTo({ product, repoQuestion, githubStepUrl: '/ui/products/widget-shop/github', connectUrl: '/ui/products/widget-shop/github' }), '/ui/products/widget-shop/github');
});

const agentsMissing: Step[] = [{ id: 'add-agents', title: 'Add the agents', state: 'blocked', who: 'repo admin', ai: 'person only', why: 'Rev is not installed.' }];
const facts = (more: Partial<NextFacts>): NextFacts => ({ productId: 'widget-shop', steps: agentsMissing, waiting: null, repoReady: true, archie: 'none', viewer: ME, open: [], notStarted: [], building: [], ...more });
const building = [{ map: 'epic-1', done: 0, total: 2, demos: [{ name: 'Order a widget', state: 'in-progress' }] }] as never;

test('a missing agent does not hide a PRD that failed, a ready map or a demo to try', () => {
  assert.match(nextBox(facts({ waiting: { productId: 'widget-shop', prd: PRD, by: ME, at: '', problem: 'No.' } })), /did not reach Archie/);
  assert.match(nextBox(facts({ open: ['epic-1'] })), /Your map is ready/);
  assert.match(nextBox(facts({ building: [{ map: 'epic-1', done: 0, total: 1, demos: [{ name: 'Order', state: 'waiting', try_it: 'x' }] }] as never })), /Try demo 1/);
  for (const more of [{}, { building }, { notStarted: ['epic-1'] }]) assert.match(nextBox(facts(more)), /Add the agents.*Rev is not installed/);
  assert.match(nextBox(facts({ archie: 'failed', archieWhy: 'The factory had no answer.' })), /could not draw the map.*no answer.*Send the PRD again/);
});

test('the box says when a map cannot be approved or is being changed, and whose sign-in the kept PRD needs', () => {
  assert.match(nextBox(facts({ steps: [], changing: ['epic-1'] })), /Archie is changing the map/);
  const wrong = nextBox(facts({ steps: [], wrong: [{ mapId: 'epic-1', repo: 'x/y' }] }));
  assert.match(wrong, /needs a correction.*x\/y/);
  assert.doesNotMatch(wrong, /Your map is ready/);
  assert.match(nextBox(facts({ steps: [], waiting: { productId: 'widget-shop', prd: PRD, by: 'user:lee', at: '' } })), /while user:lee is signed in/);
});

test('work that is stopped says why and who acts, with the map to open', () => {
  const view = (standing: object) => ({ wakes: true, standing: { since: '2027-01-01T00:00:00Z', wakes: 0, ...standing } }) as unknown as MapWatchView;
  assert.equal(stopOf(view({ state: 'moving', active: true })), '');
  assert.match(stopOf(view({ state: 'stopped', stopped: { who: 'flow', at: '2027-01-01T00:00:00Z', by: 'user:lee' } })), /user:lee stopped Flo's run.*writes to Flo/);
  assert.match(stopOf(view({ state: 'person' })), /waits for a person/);
  assert.equal(stopOf({ blocked: 'The repo is not connected.' }), 'The repo is not connected.');
  const noBudget = { state: 'running', progress: 'x', watch: { factoryState: 'BLOCKED_BUDGET_EXCEEDED' } } as never;
  assert.match(stopOf(view({ state: 'moving', active: true, flo: true }), noBudget), /no budget left.*factory admin can raise it/);
  const box = nextBox(facts({ steps: [], building, stopped: { mapId: 'epic-1', why: 'This waits for a person.' } }));
  assert.match(box, /The work waits.*This waits for a person\..*Open the map/);
  assert.doesNotMatch(box, /You do nothing now/);
});
