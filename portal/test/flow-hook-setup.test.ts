// Fleet setup lets the portal wake Flo by itself (docs/flow-handoff.md, "Lost wakes"): what it says, who may do it, and
// that the secret is on no page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { runLimits } from '../src/fleet/run-watch.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { MemorySessionStore } from '../src/session.ts';
import type { ReadinessItem } from '../src/setup/guided.ts';
import { factorySignIn, fakeFactory } from './helpers/fake-factory.ts';
import { freePort } from './helpers/free-port.ts';
import '../../fleet/test/no-lookup.ts';

async function world(checks = true) {
  const factory = await fakeFactory({ flowHook: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const who = { admin: true };
  const server = createPortal({
    registry: new InMemoryProductRegistry(), configs: new InMemoryConfigStore(), sessions: new MemorySessionStore(), apps: [], inspector: unconfiguredInspector,
    actor: () => 'unused', isAdmin: () => who.admin, factoryUrl: factory.url, factorySignIn: new FactorySignIn({ factoryUrl: factory.url, publicUrl: base }),
    ...(checks ? { runChecks: { intervalMs: 90_000, limits: runLimits(undefined), serviceToken: () => undefined, clock: { now: Date.now, after: () => () => {} } } } : {}),
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  const cookie = await factorySignIn(base);
  const call = async (method: string, path: string, type = 'application/json') => {
    const res = await fetch(base + path, { method, headers: { cookie, 'content-type': type, 'cache-control': 'no-cache' }, ...(method === 'POST' ? { body: '{}' } : {}) });
    return { status: res.status, text: await res.text() };
  };
  const item = async () => (JSON.parse((await call('GET', '/portal-api/guided-setup')).text).readiness as ReadinessItem[]).find((i) => i.id === 'flow-hook')!;
  return { factory, who, call, item, close: () => { for (const s of [server, factory.server]) { s.closeAllConnections(); s.close(); } } };
}

test('a fleet admin lets the portal wake Flo with one press, and the secret is shown nowhere', async (t) => {
  const w = await world();
  t.after(w.close);
  const before = await w.item();
  assert.deepEqual([before.state, before.canAllow], ['not-ready', true]);
  assert.match(before.detail, /the work on a map stops when an agent's run is lost.*Once this is set, it goes on by itself/);
  assert.equal((await w.call('POST', '/portal-api/flow-hook', 'text/plain')).status, 415);
  w.who.admin = false;
  assert.equal((await w.call('POST', '/portal-api/flow-hook')).status, 403);
  assert.equal(w.factory.hook.secret, '');
  w.who.admin = true;
  w.factory.hook.store = 403;
  const no = await w.call('POST', '/portal-api/flow-hook');
  assert.equal(no.status, 409);
  assert.match(no.text, /not picked up by itself yet: you may not store the secret/);
  w.factory.hook.store = 201;
  const done = await w.call('POST', '/portal-api/flow-hook');
  assert.equal(done.status, 200, done.text);
  assert.equal((await w.item()).state, 'ready');
  const first = w.factory.hook.secret;
  assert.match(first, /^[0-9a-f]{64}$/);
  await w.call('POST', '/portal-api/flow-hook');
  assert.equal(w.factory.hook.secret, first, 'a second press changes nothing');
  assert.ok(![done.text, (await w.call('GET', '/portal-api/guided-setup')).text].some((s) => s.includes(first)));
});

test('a portal that does not check runs says that lost work is not picked up', async (t) => {
  const w = await world(false);
  t.after(w.close);
  const item = await w.item();
  assert.deepEqual([item.state, item.canAllow], ['not-ready', undefined]);
  assert.match(item.detail, /run checks are turned off/);
  assert.match((await w.call('POST', '/portal-api/flow-hook')).text, /nothing to set up/);
  assert.equal(w.factory.hook.secret, '');
});
