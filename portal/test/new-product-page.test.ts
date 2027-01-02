// One page makes a product, its PRD waits for the repo and is sent once, one button approves a map and starts Flo, and the
// product's page says what happens now (docs/guided-setup.md, "One page makes a product").
import { test } from 'node:test';
import assert from 'node:assert/strict';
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

const ME = 'user:pat.po';
const PRD = 'A shop where our customers order widgets and see where each order is.';

type World = { factory: Awaited<ReturnType<typeof fakeFactory>>; registry: InMemoryProductRegistry; sessions: MemorySessionStore; dir: string };

/** A portal on the stand-in factory. Its timer runs only when the test says so. */
async function start(w: World) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const jobs: Array<() => void> = [];
  const app = createPortal({
    registry: w.registry, sessions: w.sessions, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector,
    actor: () => 'unused', isAdmin: () => false, factoryUrl: w.factory.url, factorySignIn: new FactorySignIn({ factoryUrl: w.factory.url, publicUrl: base }),
    lostWorkDir: w.dir,
    runChecks: { intervalMs: 1000, limits: runLimits(undefined), serviceToken: () => undefined, clock: { now: Date.now, after: (_ms, job) => { jobs.push(job); return () => {}; } } },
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
    assert.match(await page(), /prd\.md\) is kept/);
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
  const app = createPortal({ registry: new InMemoryProductRegistry(), configs: new InMemoryConfigStore(), adminSettings: settings, apps: [], inspector: unconfiguredInspector, actor: () => 'unused', isAdmin: () => false });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  try {
    const html = await (await fetch(base + '/ui/setup/product', { headers: { cookie: await sessionCookieFor(base, ME) } })).text();
    assert.match(html, /value="new" disabled/);
    assert.match(html, /value="existing" checked/);
    assert.match(html, /only fleet admins create product repos/);
  } finally { app.close(); }
});
