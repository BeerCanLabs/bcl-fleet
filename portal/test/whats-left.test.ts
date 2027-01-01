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
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { keepChoices, readEnvironment, writeEnvironment, writeInfra, type InfraRecord } from '../../thanos/src/record.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ANA = 'user:ana.po', ADA = 'user:ada.admin';
const ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];

async function world(t: TestContext) {
  const said = { models: true, agents: ROLES.map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' })) as unknown[], listStatus: 200, refuse: '' };
  const models = new Map<string, { currentModel?: string; approvedModels: string[] }>(ROLES.map((r) => [`acme-${r}`, { approvedModels: [] }]));
  const writes: Array<[string, string, unknown]> = [];
  const f = await peopleFactory((method, path, body, who) => {
    if (method !== 'GET') writes.push([who, `${method} ${path}`, body]);
    if (path.startsWith('/api/v1/registry/agents') && method === 'GET') return [said.listStatus, said.agents];
    if (path.startsWith('/api/v1/registry/subagents')) return [200, [{ id: 'acme-juror', approvedModels: [] }]];
    if (path === '/api/v1/models') return [200, { items: !said.models ? [] : [{ name: 'economy', id: 'economy', approved: true, price: { inputPerMTok: 1, outputPerMTok: 5 } }, { name: 'strong', id: 'strong', approved: true }, { name: 'closed', id: 'closed', approved: false }] }];
    const m = /^\/api\/v1\/agents\/([^/]+)\/models$/.exec(path);
    if (m && models.has(m[1]!)) {
      if (method === 'PUT') { if (said.refuse === m[1]) return [403, {}]; models.set(m[1]!, body as never); }
      return [200, models.get(m[1]!)];
    }
    if (/\/policy$/.test(path)) return [200, {}];
    return undefined;
  });
  const registry = new InMemoryProductRegistry();
  const adminSettings = new InMemoryAdminSettingsStore();
  const stateDir = mkdtempSync(join(tmpdir(), 'whats-left-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const server = createPortal({
    registry, adminSettings, fleetStateDir: stateDir, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'x', devTypedLogin: false,
    factorySignIn: new FactorySignIn({ factoryUrl: f.url, publicUrl: base }), factoryUrl: f.url,
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); f.close(); rmSync(stateDir, { recursive: true, force: true }); });
  const call = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, redirect: 'manual', headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, text, json };
  };
  const ada = { cookie: (await f.signIn(base, ADA, ['admin'])).cookie };
  const ana = { cookie: (await f.signIn(base, ANA)).cookie };
  return { f, said, models, writes, registry, adminSettings, stateDir, base, call, ada, ana };
}
const step = (r: { json: any }, id: string) => r.json.steps.find((s: any) => s.id === id);

test('fleet setup: a fleet admin gets the list, guided setup shows the same one, and nobody else gets it', async (t) => {
  const w = await world(t);
  assert.deepEqual([(await w.call({}, 'GET', '/api/setup/status')).status, (await w.call(w.ana, 'GET', '/api/setup/status')).status], [401, 403]);
  const r = await w.call(w.ada, 'GET', '/api/setup/status');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(Object.keys(r.json), ['steps']);
  assert.deepEqual(r.json.steps.map((s: any) => s.id), ['install-fleet', 'create-github-apps', 'install-github-apps', 'choose-models', 'connect-cloud', 'choose-defaults', 'approve-setup', 'let-portal-wake-flo']);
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

test('the defaults: the call shows the values that count, and sending it just as it is changes none of them', async (t) => {
  const w = await world(t);
  const own = { company_name: 'Acme', cloud: { target: 'aws', region: 'us-east-1' }, new_product: { github_org: 'acme', backlog_tool: 'github', repo_name_rule: 'app-{scope_id}' }, draft: { answer: 'already-adopted', drafting_table: 'acme/drafts' }, thanos: { deploys: 'no' } };
  assert.equal((await w.call(w.ada, 'PUT', '/portal-api/fleet-settings', own)).status, 200);
  const before = (await w.call(w.ada, 'GET', '/portal-api/fleet-settings')).json.settings;
  const stored = await w.adminSettings.get();
  const { call, state } = step(await w.call(w.ada, 'GET', '/api/setup/status'), 'choose-defaults');
  assert.notEqual(state, 'done');
  assert.deepEqual([call.body.new_product.repo_name_rule, call.body.new_product.board_title_rule, call.body.new_product.board_columns, call.body.cloud.environment], ['app-{scope_id}', '{name}', ['Backlog', 'Ready', 'In progress', 'In review', 'Done'], 'dev']);
  // Only the one value that is missing is filled in.
  assert.match(call.body.repo_creation.who, /^<.*>$/);
  const { toldByPerson: _, ...body } = { ...call.body, repo_creation: { ...call.body.repo_creation, who: 'any-product-team' } };
  const sent = await w.call(w.ada, call.method, call.path, body);
  assert.equal(sent.status, 200, sent.text);
  const plain = ({ updated: _u, repo_creation: _r, ...rest }: any) => rest;
  assert.deepEqual(plain((await w.call(w.ada, 'GET', call.path)).json.settings), plain(before));
  assert.deepEqual(plain(await w.adminSettings.get()), plain(stored), 'a default is not stored as a choice');
});

test('the list is asked afresh: what somebody did at the factory a moment ago is on it', async (t) => {
  const w = await world(t);
  const look = async () => (await w.call(w.ada, 'GET', '/api/setup/status')).text;
  const all = w.said.agents;
  w.said.agents = all.slice(1);
  const before = await look();
  w.said.agents = all;
  assert.notEqual(await look(), before);
});

test('models: when the factory offers none, the step says so and names who changes it', async (t) => {
  const w = await world(t);
  w.said.models = false;
  const s = step(await w.call(w.ada, 'GET', '/api/setup/status'), 'choose-models');
  assert.deepEqual([s.state, s.why], ['blocked', 'The factory offers no model yet. A factory admin adds one first.']);
});

test('without a sign-in, an answer and the sign-in page say how an AI starts, and nothing else', async (t) => {
  const w = await world(t);
  const guide = 'https://github.com/BeerCanLabs/bcl-fleet/blob/main/AGENTS.md';
  for (const path of ['/api/setup/status', '/portal-api/products', '/api/fleet']) {
    const r = await w.call({}, 'GET', path);
    assert.deepEqual([r.status, r.json.error, r.json.message, Object.keys(r.json)], [401, 'unauthorized', 'sign in required', ['error', 'message', 'ai']], path);
    assert.deepEqual([r.json.ai.sign_in, r.json.ai.guide], ['POST /api/ai/sign-in', guide]);
  }
  const page = await w.call({}, 'GET', '/ui/setup');
  assert.equal(page.status, 401);
  assert.ok(page.text.includes('POST /api/ai/sign-in') && page.text.includes(guide));
});

test('a product whose name is too short or too long: whoever asks puts it right, not the fleet admin', async (t) => {
  const w = await world(t);
  for (const kind of ['new', 'existing']) for (const name of ['x', '', '!!', 'n'.repeat(201)]) {
    const r = await w.call(w.ana, 'POST', '/portal-api/products', { name, kind, techLead: ANA, repos: kind === 'new' ? [] : ['acme/shop'] });
    assert.deepEqual([r.status, r.json.error, r.json.errors], [400, 'registration_invalid', [name.length > 200 ? 'The product\'s name can have at most 200 characters.' : 'The product\'s name needs at least two letters or digits.']], `${kind} "${name}"`);
  }
  // A name that is fine still says what the fleet misses.
  assert.equal((await w.call(w.ada, 'POST', '/portal-api/products', { name: 'Widget Shop', kind: 'new', techLead: ADA, repos: [] })).status, 409);
});

test('an unknown action on a product\'s repo is that, before anything about the company\'s rule or Flo', async (t) => {
  const w = await world(t);
  await w.adminSettings.put({ repo_creation: { who: 'fleet-admins' } }, ADA);
  await w.registry.register({ name: 'Widget Shop', repos: [], kind: 'new', techLead: ANA, pm: ANA, owner: ANA, productId: 'widget-shop' }, 5);
  const r = await w.call(w.ana, 'POST', '/portal-api/products/widget-shop/repo', { action: 'dance' });
  assert.deepEqual([r.status, r.json.error], [400, 'validation_failed'], r.text);
  assert.equal((await w.call(w.ana, 'POST', '/portal-api/products/widget-shop/repo', { action: 'retry' })).status, 403);
});

test('the cloud account with a keymaster: reference: what is missing, by its field; what has to happen; and done when Thanos reports it', async (t) => {
  const w = await world(t);
  const T = 'fleet-test-product', ENV = `/portal-api/thanos-environments/${T}`;
  await w.registry.register({ name: 'Fleet test product', repos: [], kind: 'new', techLead: ADA, pm: ADA, owner: ADA, productId: T, fleetTest: true }, 5);
  const now = async () => step(await w.call({ ...w.ada, 'cache-control': 'no-cache' }, 'GET', '/api/setup/status'), 'connect-cloud');
  const aws = { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'keymaster:thanos/aws-role' };
  const saved = await w.call(w.ada, 'PUT', ENV, aws);
  assert.equal(saved.status, 200, saved.text);
  assert.match(saved.json.saved.needs, /allowedFrom/);
  assert.doesNotMatch(saved.json.saved.needs, /cli\.ts|--allow-from/);
  let s = await now();
  assert.match(s.title, /allowedFrom is missing/);
  assert.match(s.click, /Send them as allowedFrom/);
  const { toldByPerson: _, ...body } = s.call.body;
  assert.deepEqual(body, { ...aws, allowedFrom: body.allowedFrom });
  // The call works as it is given, once its mark is filled in.
  assert.equal((await w.call(w.ada, s.call.method, s.call.path, { ...body, allowedFrom: ['203.0.113.7'] })).status, 200);

  s = await now();
  assert.equal(s.call.path, '/portal-api/fleet-settings', s.title);
  assert.equal((await w.call(w.ada, 'PUT', '/portal-api/fleet-settings', { thanos: { deploys: 'yes' } })).status, 200);

  s = await now();
  assert.deepEqual([s.state, s.who], ['blocked', 'fleet admin']);
  assert.match(s.why, /the portal can't try it, and no run has reported that it worked\. A fleet admin opens "Talk to an agent" on the factory, chooses Thanos and writes: "Create the environment test of fleet-test-product\.".* costs money/);
  assert.deepEqual([s.link, /^Write to Thanos there: "Create the environment test of fleet-test-product\."/.test(s.click)], [`${w.f.url}/?view=workbench&agent=acme-thanos`, true], s.click);
  assert.doesNotMatch(s.why, /did not deliver|refused|Not reachable/);

  const infra: InfraRecord = { product: T, environment: 'test', cloud: 'aws', stack: 'database-website', resources: [], appliedAt: '', status: 'applying' };
  await writeInfra(w.stateDir, infra);
  s = await now();
  assert.deepEqual([s.state, s.waitSeconds], ['working', 120], s.why);
  await writeInfra(w.stateDir, { ...infra, status: 'failed', reason: 'AWS refused the role' });
  s = await now();
  assert.equal(s.state, 'blocked');
  assert.match(s.why, /Thanos reported that he could not create the infrastructure: AWS refused the role\..* Before another account or region, Thanos has to destroy what is there\./);
  // Some of it may exist: nothing but the credential may change.
  for (const other of [{ account: '210987654321' }, { region: 'eu-west-1' }]) {
    const no = await w.call(w.ada, 'PUT', ENV, { ...aws, ...other });
    assert.deepEqual([no.status, no.json.error], [409, 'infrastructure_exists']);
    assert.match(no.json.errors[0], /did not finish, so some of it may exist\. He has to destroy it before/);
  }
  // A try that never ended is not waited for without end.
  await writeInfra(w.stateDir, { ...infra, startedAt: new Date(Date.now() - 100 * 60_000).toISOString() });
  assert.equal((await now()).state, 'working');
  await writeInfra(w.stateDir, { ...infra, startedAt: new Date(Date.now() - 121 * 60_000).toISOString() });
  s = await now();
  assert.equal(s.state, 'blocked');
  assert.match(s.why, /never reported how it ended, so he was interrupted/);
  // The cloud refused the credential before anything began: other values can be sent, and the old refusal is not about them.
  await writeInfra(w.stateDir, { ...infra, status: 'failed', reason: 'AWS refused the role', startedAt: new Date().toISOString(), refused: true, nothingMade: true });
  s = await now();
  assert.deepEqual([s.state, s.call.path], ['blocked', ENV]);
  assert.match(s.why, /he could not use the credential: AWS refused the role\. Nothing was created, so a fleet admin can send another account, region or credential/);
  assert.equal((await w.call(w.ada, 'GET', ENV)).json.infrastructureExists, false);
  assert.equal((await w.call(w.ada, 'PUT', ENV, { ...aws, account: '210987654321', region: 'eu-west-1' })).status, 200);
  assert.doesNotMatch((await now()).why, /AWS refused/);
  assert.equal((await w.call(w.ada, 'PUT', ENV, aws)).status, 200);
  await new Promise((r) => setTimeout(r, 5));
  await writeInfra(w.stateDir, { ...infra, status: 'ready', appliedAt: new Date().toISOString() });
  s = await now();
  assert.equal(s.state, 'done', s.why);
  // The region of what exists does not change under it.
  const moved = await w.call(w.ada, 'PUT', ENV, { ...aws, region: 'eu-west-1' });
  assert.deepEqual([moved.status, moved.json.error], [409, 'infrastructure_exists']);
  assert.match(moved.json.errors[0], /already created infrastructure .*us-east-1/);
  const worked = new Date().toISOString();
  // A failure from before the credential changed, for below.
  const early = new Date().toISOString();

  // Another credential: what was reported before says nothing about it.
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await w.call(w.ada, 'PUT', ENV, { ...aws, credentialRef: 'keymaster:thanos/other' })).status, 200);
  s = await now();
  assert.equal(s.state, 'blocked');
  assert.match(s.why, /no run has reported since the account, the region or the credential was changed/);
  // An update that failed before the change says nothing about the new credential. One that began after it does, with his reason.
  const failed: InfraRecord = { ...infra, status: 'failed', appliedAt: worked, reason: 'the role may not do this' };
  await writeInfra(w.stateDir, { ...failed, startedAt: early });
  s = await now();
  assert.equal(s.state, 'blocked');
  assert.doesNotMatch(s.why, /may not do this/);
  await writeInfra(w.stateDir, { ...failed, startedAt: new Date(Date.now() + 1_000).toISOString() });
  s = await now();
  assert.equal(s.state, 'blocked');
  assert.match(s.why, /he could not update the infrastructure: the role may not do this\. What he created on .* is still there/);
  // A record of an earlier Thanos has no time: his reason is shown, and not as being about the new credential.
  await writeInfra(w.stateDir, failed);
  s = await now();
  assert.match(s.why, /no run has reported since .*failed at a time he did not report: the role may not do this/);
  // Saving the same again changes nothing about that, and a new report settles it.
  const env = (await readEnvironment(w.stateDir, T))!;
  await writeEnvironment(w.stateDir, await keepChoices(w.stateDir, { ...env, credentialChangedAt: undefined, updatedAt: new Date(Date.now() + 60_000).toISOString() }));
  assert.equal((await readEnvironment(w.stateDir, T))!.credentialChangedAt, env.credentialChangedAt);
  await writeInfra(w.stateDir, { ...infra, status: 'ready', appliedAt: new Date(Date.now() + 1_000).toISOString() });
  assert.equal((await now()).state, 'done');
});

test('the fleet\'s test product that Flo did not finish: start her again, even when the cloud account is fine, and it is running meanwhile', async (t) => {
  const w = await world(t);
  const T = 'fleet-test-product';
  await w.registry.register({ name: 'Fleet test product', repos: [], kind: 'new', techLead: ADA, pm: ADA, owner: ADA, productId: T, fleetTest: true }, 5);
  await w.registry.claimRepo(T, 'acme/fleet-test-product');
  await writeEnvironment(w.stateDir, { product: T, cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'keymaster:thanos/aws-role', allowedFrom: ['203.0.113.7'] } as never);
  await writeInfra(w.stateDir, { product: T, environment: 'test', cloud: 'aws', stack: 'database-website', resources: [], appliedAt: new Date().toISOString(), status: 'ready' });
  await w.call(w.ada, 'PUT', '/portal-api/fleet-settings', { thanos: { deploys: 'yes' } });
  const now = async () => step(await w.call({ ...w.ada, 'cache-control': 'no-cache' }, 'GET', '/api/setup/status'), 'connect-cloud');
  assert.equal((await now()).state, 'done', 'nothing is known against it');
  const run = { runId: '', startedBy: ADA, progress: 'Flo stopped.' };
  await w.registry.recordFlowRun(T, { ...run, state: 'failed', failure: 'No board was created.' });
  let s = await now();
  assert.notEqual(s.state, 'done');
  assert.deepEqual([s.call.method, s.call.path], ['POST', '/portal-api/fleet-test-product']);
  assert.match(s.click, /No board was created\./);
  await w.registry.recordFlowRun(T, { ...run, state: 'running' });
  s = await now();
  assert.deepEqual([s.state, s.why, s.waitSeconds], ['working', 'Flo is setting up Fleet test product now.', 60]);
  // A start the factory never confirmed is waited for only so long.
  const unsure = (minutes: number) => w.registry.recordFlowRun(T, { ...run, state: 'unknown', progress: 'The factory did not confirm that Flo started.', watch: { since: new Date(Date.now() - minutes * 60_000).toISOString() } });
  await unsure(1);
  assert.equal((await now()).state, 'working');
  await unsure(16);
  s = await now();
  assert.deepEqual([s.call.method, s.call.path], ['POST', '/portal-api/fleet-test-product']);
  assert.match(s.click, /did not confirm that Flo started/);
  await w.registry.recordNewProductSetup(T, { board: 'acme/projects/1', boardUrl: 'https://github.com/orgs/acme/projects/1', sdlcCommit: 'a'.repeat(40) });
  await w.registry.recordFlowRun(T, { ...run, state: 'failed', failure: 'A later run about something else.' });
  assert.equal((await now()).state, 'done', 'once it is set up, a later run does not count');
});
