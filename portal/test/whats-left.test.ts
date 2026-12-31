// What is left, asked by call (docs/whats-left.md): fleet setup for a fleet admin, the same list as in guided setup, and the
// models that had no place in the portal. The factory is a stand-in; the rules of the list itself are in steps.test.ts.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { freePort } from './helpers/free-port.ts';
import { peopleFactory } from './helpers/people-factory.ts';

const ANA = 'user:ana.po', ADA = 'user:ada.admin';
const ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];

async function world(t: TestContext) {
  const said = { agents: ROLES.map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' })) as unknown[], listStatus: 200, refuse: '' };
  const models = new Map<string, { currentModel?: string; approvedModels: string[] }>(ROLES.map((r) => [`acme-${r}`, { approvedModels: [] }]));
  const writes: Array<[string, string, unknown]> = [];
  const f = await peopleFactory((method, path, body, who) => {
    if (method !== 'GET') writes.push([who, `${method} ${path}`, body]);
    if (path.startsWith('/api/v1/registry/agents') && method === 'GET') return [said.listStatus, said.agents];
    if (path.startsWith('/api/v1/registry/subagents')) return [200, [{ id: 'acme-juror', approvedModels: [] }]];
    if (path === '/api/v1/models') return [200, { items: [{ name: 'economy', id: 'economy', approved: true, price: { inputPerMTok: 1, outputPerMTok: 5 } }, { name: 'strong', id: 'strong', approved: true }, { name: 'closed', id: 'closed', approved: false }] }];
    const m = /^\/api\/v1\/agents\/([^/]+)\/models$/.exec(path);
    if (m && models.has(m[1]!)) {
      if (method === 'PUT') { if (said.refuse === m[1]) return [403, {}]; models.set(m[1]!, body as never); }
      return [200, models.get(m[1]!)];
    }
    if (/\/policy$/.test(path)) return [200, {}];
    return undefined;
  });
  const registry = new InMemoryProductRegistry();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = createPortal({
    registry, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'x', devTypedLogin: false,
    factorySignIn: new FactorySignIn({ factoryUrl: f.url, publicUrl: base }), factoryUrl: f.url,
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); f.close(); });
  const call = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, redirect: 'manual', headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, text, json };
  };
  const ada = { cookie: (await f.signIn(base, ADA, ['admin'])).cookie };
  const ana = { cookie: (await f.signIn(base, ANA)).cookie };
  return { f, said, models, writes, registry, base, call, ada, ana };
}
const step = (r: { json: any }, id: string) => r.json.steps.find((s: any) => s.id === id);

test('fleet setup: a fleet admin gets the list, guided setup shows the same one, and nobody else gets it', async (t) => {
  const w = await world(t);
  assert.deepEqual([(await w.call({}, 'GET', '/api/setup/status')).status, (await w.call(w.ana, 'GET', '/api/setup/status')).status], [401, 403]);
  const r = await w.call(w.ada, 'GET', '/api/setup/status');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(Object.keys(r.json), ['steps']);
  assert.deepEqual(r.json.steps.map((s: any) => s.id), ['install-fleet', 'create-github-apps', 'install-github-apps', 'choose-models', 'connect-cloud', 'choose-defaults', 'approve-setup']);
  for (const s of r.json.steps) {
    assert.ok(s.call || (s.link && s.click), s.id);
    assert.equal(Boolean(s.why), s.state === 'blocked', `${s.id} ${s.state}`);
  }
  assert.equal(r.json.steps.filter((s: any) => s.state === 'next').length, 1);
  assert.deepEqual((await w.call(w.ada, 'GET', '/portal-api/guided-setup')).json.steps, r.json.steps);
  assert.equal((await w.call(w.ana, 'GET', '/portal-api/guided-setup')).json.steps, undefined);
});

test('no agents yet: installing the fleet is next. No list from the factory: it says so instead', async (t) => {
  const w = await world(t);
  // An answer the factory did give is kept for a moment, so the refusal comes first.
  w.said.listStatus = 503;
  const unread = step(await w.call(w.ada, 'GET', '/api/setup/status'), 'install-fleet');
  assert.deepEqual([unread.state, unread.why], ['blocked', 'The factory could not list the fleet agents just now. Try again in a moment.']);
  Object.assign(w.said, { listStatus: 200, agents: [] });
  const none = step(await w.call(w.ada, 'GET', '/api/setup/status'), 'install-fleet');
  assert.equal(none.state, 'next');
  assert.ok(none.link && none.click);
});

test('models: the list names the call, the call sets them as the admin, and then the step is done', async (t) => {
  const w = await world(t);
  const before = step(await w.call(w.ada, 'GET', '/api/setup/status'), 'choose-models');
  assert.deepEqual([before.ai, before.call.method, before.call.path], ['when told', 'POST', '/portal-api/fleet-models']);
  assert.equal((await w.call(w.ana, 'GET', '/portal-api/fleet-models')).status, 403);
  assert.equal((await w.call(w.ana, 'POST', '/portal-api/fleet-models', { models: { all: 'economy' } })).status, 403);
  const shown = await w.call(w.ada, 'GET', '/portal-api/fleet-models');
  assert.deepEqual(shown.json.choices, [{ name: 'economy', inputPerMTok: 1, outputPerMTok: 5 }, { name: 'strong', inputPerMTok: null, outputPerMTok: null }], shown.text);
  for (const models of [{}, { all: 'closed' }, { bob: 'economy' }]) assert.equal((await w.call(w.ada, 'POST', '/portal-api/fleet-models', { models })).status, 400, JSON.stringify(models));
  assert.deepEqual(w.writes, []);
  const set = await w.call(w.ada, 'POST', '/portal-api/fleet-models', { models: { all: 'economy', cody: 'strong' } });
  assert.equal(set.status, 200, set.text);
  assert.deepEqual(w.writes[0], [ADA, 'PUT /api/v1/agents/acme-flow/models', { approvedModels: ['economy'], currentModel: 'economy', primaryModel: 'economy' }]);
  assert.deepEqual([w.writes.length, w.models.get('acme-cody')!.currentModel], [6, 'strong']);
  assert.equal(step(await w.call(w.ada, 'GET', '/api/setup/status'), 'choose-models').state, 'done');
  w.said.refuse = 'acme-rev';
  const part = await w.call(w.ada, 'POST', '/portal-api/fleet-models', { models: { all: 'strong' } });
  assert.equal(part.status, 207);
  assert.match(part.text, /Rev: the factory did not let you set it/);
});

test('an AI that sends the list\'s own marks back, without filling them in, changes nothing', async (t) => {
  const w = await world(t);
  const asked = (await w.call({}, 'POST', '/api/ai/sign-in', { name: 'Test AI' })).json;
  const page = { text: await (await fetch(`${w.base}/ui/ai`, { method: 'POST', headers: w.ada, body: new URLSearchParams({ code: asked.user_code }) })).text() };
  const proof = /name="proof" value="([^"]+)"/.exec(page.text)![1]!;
  await fetch(`${w.base}/ui/ai/decide`, { method: 'POST', headers: w.ada, body: new URLSearchParams({ code: asked.user_code, proof, decision: 'approve' }) });
  const ai = { authorization: `Bearer ${(await w.call({}, 'POST', '/api/ai/token', { device_code: asked.device_code })).json.access_token}` };
  const call = step(await w.call(ai, 'GET', '/api/setup/status'), 'choose-models').call;
  const raw = await w.call(ai, call.method, call.path, call.body);
  assert.deepEqual([raw.status, raw.json.error], [400, 'placeholder_left'], raw.text);
  assert.equal((await w.call(ai, call.method, call.path, { models: { all: 'economy' } })).json.error, 'person_must_tell');
  assert.deepEqual(w.writes, []);
  assert.equal((await w.call(ai, call.method, call.path, { models: { all: 'economy' }, toldByPerson: 'Use economy for all six agents' })).status, 200);
  assert.equal(w.writes[0]![0], ADA);
});

test('the call of a step works as it is given, once its marks are filled in', async (t) => {
  const w = await world(t);
  const { call } = step(await w.call(w.ada, 'GET', '/api/setup/status'), 'choose-defaults');
  const answers: Record<string, string> = { company: 'Acme', org: 'acme', region: 'us-east-1', backlog_tool: 'github', target: 'aws', drafting_table: 'acme/drafts', answer: 'already-adopted', who: 'any-product-team', deploys: 'yes' };
  const fill = (v: any, key = ''): any => (typeof v === 'string' && /^<.+>$/.test(v) ? Object.entries(answers).find(([k]) => key.includes(k))?.[1] ?? assert.fail(`no answer for ${key}: ${v}`)
    : v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, k)])) : v);
  const { toldByPerson: _, ...body } = call.body;
  const saved = await w.call(w.ada, call.method, call.path, fill(body));
  assert.equal(saved.status, 200, saved.text);
  assert.equal(step(await w.call(w.ada, 'GET', '/api/setup/status'), 'choose-defaults').state, 'done');
  // What was read can be sent back.
  assert.equal((await w.call(w.ada, 'PUT', call.path, (await w.call(w.ada, 'GET', call.path)).json.settings)).status, 200);
});
