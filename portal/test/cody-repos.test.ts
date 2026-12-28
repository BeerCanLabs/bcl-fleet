// Fleet setup says whether Cody may work in each product's repo and adds the missing ones as the signed-in admin
// (docs/guided-setup.md, "Setup shows whether Cody can work in each product's repo"). Local stand-in factory, fake tokens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';

const ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];

async function setup(o: { admin?: boolean; put?: number } = {}) {
  let policy: Record<string, unknown> = { routes: ['github'] };
  const puts: string[] = [];
  const factory = createServer(async (req, res) => {
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = '';
    for await (const c of req) raw += c;
    if (req.headers.authorization !== 'Bearer person-token') return json(401, {});
    if (req.url === '/api/v1/whoami') return json(200, { actor: 'user:pat', roles: ['admin'] });
    if (req.url === '/api/v1/registry/agents') return json(200, ROLES.map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' })));
    if (req.url === '/api/v1/systems') return json(200, { systems: [{ id: 'github-git', status: 'approved' }] });
    if (req.url?.startsWith('/api/v1/agents/acme-cody/policy')) {
      if (req.method === 'GET') return json(200, { ...policy, revision: 'p1:1' });
      if (o.put) return json(o.put, { error: 'forbidden' });
      puts.push(req.url);
      const { revision: _r, ...rest } = JSON.parse(raw) as Record<string, unknown>;
      policy = rest;
      return json(200, policy);
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => factory.listen(0, '127.0.0.1', r));
  const factoryUrl = `http://127.0.0.1:${(factory.address() as AddressInfo).port}`;
  const registry = new InMemoryProductRegistry();
  const sessions = new MemorySessionStore();
  const app = createPortal({ registry, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'unused', isAdmin: () => o.admin ?? true, factoryUrl, sessions });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const session = sessions.create('user:pat', { accessToken: 'person-token', clientId: 'c', tokenEndpoint: `${factoryUrl}/token`, resource: factoryUrl });
  const cookie = `portal_session=${session.id}`;
  const item = async () => {
    const body = await (await fetch(`${base}/portal-api/fleet-settings`, { headers: { cookie, 'cache-control': 'no-cache' } })).json() as { readiness: Array<{ id: string; state: string; detail: string; needs?: string[] }> };
    return { cody: body.readiness.find((i) => i.id === 'cody-workspace'), work: body.readiness.find((i) => i.id === 'agent-work')! };
  };
  const allow = (type = 'application/json') => fetch(`${base}/portal-api/cody-repos`, { method: 'POST', headers: { cookie, 'content-type': type }, body: '{}' });
  return { registry, item, allow, puts, policy: () => policy, close: () => { app.close(); factory.close(); } };
}

test('setup names the repos Cody may not work in, one press adds them, and then it is ready', async () => {
  const p = await setup();
  try {
    assert.equal((await p.item()).cody, undefined, 'with no product there is nothing to say');
    await p.registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: 'user:pat', pm: 'user:pat' }, 1);
    await p.registry.register({ name: 'Notes', repos: ['acme/notes'], techLead: 'user:pat', pm: 'user:pat' }, 1);
    const before = await p.item();
    assert.deepEqual([before.cody!.state, before.cody!.needs], ['not-ready', ['repos']]);
    assert.match(before.cody!.detail, /^Not ready: acme-cody may not work in acme\/shop, acme\/notes yet\./);
    assert.doesNotMatch(before.work.detail, /Cody cannot build/, 'the item above says what to do about it');
    assert.equal((await p.allow('text/plain')).status, 415, 'no form of another site');
    const done = await p.allow();
    assert.deepEqual([done.status, await done.json()], [200, { state: 'ready', message: 'acme-cody may now work in acme/shop, acme/notes.' }]);
    assert.deepEqual((p.policy().workspace as { repositories: string[] }).repositories, ['acme/shop', 'acme/notes']);
    assert.deepEqual(p.policy().routes, ['github']);
    const after = await p.item();
    assert.deepEqual([after.cody!.state, after.cody!.needs], ['ready', undefined]);
    assert.doesNotMatch(after.work.detail, /Cody cannot build/);
  } finally { p.close(); }
});

test('a person the factory refuses is told what an admin does; only a fleet admin may ask', async () => {
  const p = await setup({ put: 403 });
  try {
    await p.registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: 'user:pat', pm: 'user:pat' }, 1);
    const no = await p.allow();
    assert.equal(no.status, 409);
    assert.match((await no.json() as { message: string }).message, /in the policy of acme-cody, workspace\.repositories \["acme\/shop"\]\.$/);
  } finally { p.close(); }
  const q = await setup({ admin: false });
  try { assert.equal((await q.allow()).status, 403); assert.deepEqual(q.puts, []); } finally { q.close(); }
});
