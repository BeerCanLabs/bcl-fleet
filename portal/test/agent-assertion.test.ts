// On a factory the portal knows an agent only by the factory's signed statement (docs/portal-sign-in.md, "Agents on a
// factory"). Signatures here are real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROUTES } from '../src/access-policy.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { agentAssertionsFromEnv, ASSERTION_HEADER, installedFleetAgents } from '../src/agent-assertion.ts';
import { AGENT_HEADER, AgentCredentials } from '../src/agent-credential.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { assertion, factoryGateway, newKey, type Key } from './factory-gateway.ts';

const SHARED = 's'.repeat(40);
const ASK = '/api/agent/products/notes/environment';

async function onFactory(opts: { now?: () => number; factory?: boolean } = {}) {
  const gateway = await factoryGateway();
  const registry = new InMemoryProductRegistry();
  await registry.register({ name: 'Notes', repos: ['acme/notes'], techLead: 'user:boss', pm: 'user:boss', owner: 'user:boss', productId: 'notes' }, 5);
  const settings = new InMemoryAdminSettingsStore();
  const server = createPortal({
    registry, configs: new InMemoryConfigStore(), adminSettings: settings, apps: [], inspector: unconfiguredInspector, actor: () => 'tester', isAdmin: () => true,
    fleetStateDir: await mkdtemp(join(tmpdir(), 'assertion-')), agentCredentials: new AgentCredentials(`thanos=${SHARED}`),
    agentAssertions: opts.factory === false ? null : gateway.assertions(opts.now),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, redirect: 'manual', ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown> };
  };
  return { gateway, base, call, settings, as: (jwt: string) => call('GET', ASK, { [ASSERTION_HEADER]: jwt }), close: () => { server.close(); gateway.close(); } };
}

test('a good statement lets the agent in; each wrong one is refused with 401 and nothing else said', async () => {
  const w = await onFactory();
  const k = w.gateway.state.key;
  try {
    assert.equal((await w.as(assertion(k, 'acme-thanos'))).status, 200);
    const now = Math.floor(Date.now() / 1000);
    const cases: Record<string, string> = {
      'wrong typ': assertion(k, 'acme-thanos', { head: { typ: 'JWT' } }),
      'typ left out': assertion(k, 'acme-thanos', { head: { typ: undefined } }),
      'typ in other letters': assertion(k, 'acme-thanos', { head: { typ: 'Factory-Addon-Agent+JWT' } }),
      'alg none': assertion(k, 'acme-thanos', { head: { alg: 'none' } }),
      'alg HS256': assertion(k, 'acme-thanos', { head: { alg: 'HS256' } }),
      'a critical extension': assertion(k, 'acme-thanos', { head: { crit: ['x'] } }),
      'wrong aud': assertion(k, 'acme-thanos', { claims: { aud: 'addon:other' } }),
      'aud as a list': assertion(k, 'acme-thanos', { claims: { aud: ['addon:fleet'] } }),
      'wrong iss': assertion(k, 'acme-thanos', { claims: { iss: 'https://other.example' } }),
      'iss with a slash': assertion(k, 'acme-thanos', { claims: { iss: 'https://factory.example/' } }),
      expired: assertion(k, 'acme-thanos', { now: Date.now() - 70_000 }),
      'from the future': assertion(k, 'acme-thanos', { now: Date.now() + 20_000 }),
      'valid for longer than a minute': assertion(k, 'acme-thanos', { claims: { exp: now + 3_600 } }),
      'no sub': assertion(k, '', {}),
      'no run': assertion(k, 'acme-thanos', { claims: { run_id: undefined } }),
      'no jti': assertion(k, 'acme-thanos', { claims: { jti: undefined } }),
      'no iat': assertion(k, 'acme-thanos', { claims: { iat: undefined } }),
      'no exp': assertion(k, 'acme-thanos', { claims: { exp: undefined } }),
      'exp as text': assertion(k, 'acme-thanos', { claims: { exp: String(now + 60) } }),
      'no kid': assertion(k, 'acme-thanos', { head: { kid: undefined } }),
      'unknown kid': assertion(newKey(), 'acme-thanos'),
      'another key under a known kid': assertion(newKey(k.kid), 'acme-thanos'),
      'changed after signing': (() => { const [h, , s] = assertion(k, 'acme-cody').split('.'); const [, c] = assertion(k, 'acme-thanos').split('.'); return `${h}.${c}.${s}`; })(),
      'a run token': 'run-0c1d2e3f',
      'a shared token': SHARED,
      empty: '',
      'twice': `${assertion(k, 'acme-thanos')}, ${assertion(k, 'acme-thanos')}`,
      'very long': 'a.'.repeat(5_000),
    };
    // A person's sign-in token is signed by the same factory, for something else.
    cases['a person\'s token'] = assertion(k, 'user:boss', { head: { typ: 'at+jwt' }, claims: { aud: 'https://factory.example/api', run_id: undefined } });
    for (const [name, jwt] of Object.entries(cases)) {
      const r = await w.as(jwt);
      assert.deepEqual([r.status, r.body], [401, { error: 'agent_assertion_invalid' }], name);
    }
    for (const seconds of [-3, 3]) assert.equal((await w.as(assertion(k, 'acme-thanos', { now: Date.now() + seconds * 1000 }))).status, 200, 'clocks a few seconds apart');
  } finally { w.close(); }
});

test('only the statement counts on a factory: not a run token, a shared token, or a person\'s sign-in on the same request', async () => {
  const w = await onFactory();
  const k = w.gateway.state.key;
  try {
    const { FACTORY_RUN_TOKEN } = w.gateway.run('acme-thanos');
    for (const headers of [{ authorization: `Bearer ${FACTORY_RUN_TOKEN}` }, { authorization: `Bearer ${SHARED}` }, { [AGENT_HEADER]: SHARED }, { authorization: `Bearer ${assertion(k, 'acme-thanos')}` }] as Array<Record<string, string>>) {
      assert.equal((await w.call('GET', ASK, headers)).status, 401);
    }
    const login = await fetch(`${w.base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ principal: 'user:boss' }), redirect: 'manual' });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const save = { thanos: { deploys: 'yes' } };
    // The person may; the agent may not, with that person's sign-in on the request too.
    assert.equal((await w.call('PUT', '/portal-api/fleet-settings', { cookie, [ASSERTION_HEADER]: assertion(k, 'acme-thanos') }, save)).status, 403);
    assert.equal((await w.call('PUT', '/portal-api/fleet-settings', { cookie, [ASSERTION_HEADER]: 'made-up' }, save)).status, 401);
    assert.equal((await w.settings.get()).thanos.deploys, '');
    assert.equal((await w.call('PUT', '/portal-api/fleet-settings', { cookie }, save)).status, 200);
    // A signed-in person is not an agent either.
    assert.equal((await w.call('GET', ASK, { cookie })).status, 403);
    // The statement starts no session.
    const r = await fetch(w.base + ASK, { headers: { [ASSERTION_HEADER]: assertion(k, 'acme-thanos') } });
    assert.equal(r.headers.get('set-cookie'), null);
  } finally { w.close(); }
});

test('each agent reaches exactly its own addresses, by its full installed id', async () => {
  const w = await onFactory();
  const k = w.gateway.state.key;
  try {
    for (const rule of ROUTES.filter((r) => r.access !== 'public')) {
      const path = rule.path.replace(/\*\*$/, 'x').replace(':product', 'notes').replace(':environment', 'test').replace(/:\w+/g, 'x');
      for (const method of rule.methods === '*' ? ['PUT'] : rule.methods.split(' ')) {
        for (const agent of ['flow', 'rev', 'archie', 'tessa', 'thanos'] as const) {
          const r = await w.call(method, path, { [ASSERTION_HEADER]: assertion(k, `acme-${agent}`) }, method === 'GET' || method === 'DELETE' ? undefined : {});
          const label = `${agent} ${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`;
          if (rule.factoryOnly) assert.equal(r.status, 404, label);
          else if (rule.agents?.includes(agent)) assert.ok(![401, 403].includes(r.status), label);
          else assert.deepEqual([r.status, r.body.error], [403, 'agent_not_allowed'], label);
        }
      }
    }
    for (const id of ['thanos', 'acme-cody', 'acme-thanos-2', 'other-thanos', 'x-acme-thanos', 'ACME-THANOS', 'acme']) {
      const r = await w.as(assertion(k, id));
      assert.deepEqual([r.status, r.body.error], [403, 'agent_not_in_fleet'], id);
    }
  } finally { w.close(); }
});

test('the factory\'s keys: read once, again for a new key, not in a storm, and nothing is accepted when they cannot be read', async () => {
  let now = Date.now();
  const w = await onFactory({ now: () => now });
  const { state } = w.gateway;
  const ask = (k: Key) => w.as(assertion(k, 'acme-thanos', { now })).then((r) => r.status);
  try {
    assert.deepEqual(await Promise.all([ask(state.key), ask(state.key), ask(state.key)]), [200, 200, 200]);
    assert.equal(state.keyReads, 1);
    const next = newKey();
    state.keys.push(next.jwk);
    assert.equal(await ask(next), 401, 'read a moment ago, so not yet read again');
    now += 5_000;
    assert.equal(await ask(next), 200);
    assert.equal(state.keyReads, 2);
    for (let i = 0; i < 20; i++) assert.equal(await ask(newKey()), 401);
    assert.equal(state.keyReads, 2, 'made-up keys do not make the portal ask over and over');
    // A key the factory has taken away stops counting after five minutes at the latest.
    state.keys = [next.jwk];
    now += 5 * 60_000;
    assert.equal(await ask(state.key), 401);
    assert.equal(await ask(next), 200);
    // The keys cannot be read: what was read is used until it is five minutes old, and then nothing is.
    state.keysStatus = 503;
    now += 60_000;
    assert.equal(await ask(next), 200);
    now += 5 * 60_000;
    assert.equal(await ask(next), 401);
    state.keysStatus = 200;
    now += 5_000;
    assert.equal(await ask(next), 200);
  } finally { w.close(); }
});

test('a portal that is not on a factory does not look at the header, and keeps its configured tokens', async () => {
  const w = await onFactory({ factory: false });
  try {
    assert.equal((await w.call('GET', '/api/small-work', { [ASSERTION_HEADER]: assertion(w.gateway.state.key, 'acme-flow') })).status, 401);
    assert.equal((await w.call('GET', '/api/small-work', { [AGENT_HEADER]: SHARED })).status, 200);
    assert.equal((await w.call('GET', ASK, { [AGENT_HEADER]: SHARED })).status, 404, 'the addresses for a factory are not there');
  } finally { w.close(); }
});

test('settings: the ids come from the company or are given one by one; without ADDON_NAME there is nothing to check', () => {
  assert.equal(agentAssertionsFromEnv({}), null);
  assert.ok(agentAssertionsFromEnv({ ADDON_NAME: 'fleet', FACTORY_URL: 'http://factory' }));
  assert.deepEqual([...installedFleetAgents({ PORTAL_FLEET_COMPANY: 'acme' })], [['acme-flow', 'flow'], ['acme-rev', 'rev'], ['acme-archie', 'archie'], ['acme-tessa', 'tessa'], ['acme-thanos', 'thanos']]);
  assert.equal(installedFleetAgents({ PORTAL_FLEET_COMPANY: 'acme', PORTAL_THANOS_AGENT_ID: 'ops-1' }).get('ops-1'), 'thanos');
  assert.equal(installedFleetAgents({}).size, 0);
  assert.throws(() => installedFleetAgents({ PORTAL_REV_AGENT_ID: 'one', PORTAL_FLOW_AGENT_ID: 'one' }), /same id/);
  assert.throws(() => installedFleetAgents({ PORTAL_REV_AGENT_ID: 'not an id' }), /not an agent id/);
});
