// What the fleet's agents may do, approved in the portal by the signed-in fleet admin or by that person's AI when told to
// (docs/whats-left.md). The factory is the installer's stand-in, with the fleet installed by the installer itself.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { runFleet } from '../../installer/src/command.ts';
import { readApprovals, type ApprovalList } from '../../installer/src/approvals.ts';
import { buildDefinition } from '../../installer/src/definition.ts';
import { httpTransport } from '../../installer/src/factory.ts';
import { fleetSkillPackage, packageHashes } from '../../installer/src/skill-package.ts';
import { FakeFactory, TEST_PORTAL_IMAGE, type FakeFactoryOptions } from '../../installer/test/fake-factory.ts';
import { AiRecords } from '../src/ai-records.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { MemorySessionStore } from '../src/session.ts';
import { freePort } from './helpers/free-port.ts';
import { peopleFactory } from './helpers/people-factory.ts';

const ADA = 'user:ada.admin';
const TOLD = 'Yes, approve that list for all six';
const PATH = '/portal-api/fleet-approvals';

async function world(t: TestContext, opts: FakeFactoryOptions = {}) {
  const inner = new FakeFactory({ approvals: {}, approveOnRegister: false, ...opts });
  await inner.listen();
  const dir = mkdtempSync(join(tmpdir(), 'fleet-approvals-'));
  const quiet = { write: () => true };
  // The person signs in to the front; what the portal asks as them goes to the stand-in behind it.
  const f = await peopleFactory(async (method, path, body) => {
    const r = await fetch(inner.url + path, { method, headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
    return [r.status, await r.json()];
  });
  await runFleet(['install', '--company', 'acme', '--yes', '--portal-image', TEST_PORTAL_IMAGE, '--url', inner.url], { stdout: quiet, stderr: quiet }, { env: { BCL_FLEET_HOME: join(dir, 'home'), FACTORY_TOKEN: 'test-token', BCL_INTENT_MAP_UPDATE: 'off' } });
  for (const p of inner.packages.values()) p.tests = 'passed';
  inner.writes.length = 0;
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const records = new AiRecords();
  const server = createPortal({
    registry: new InMemoryProductRegistry(), configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'x', devTypedLogin: false, lostWorkDir: dir, fleetStateDir: dir,
    factorySignIn: new FactorySignIn({ factoryUrl: f.url, publicUrl: base }), factoryUrl: f.url, sessions: new MemorySessionStore(), aiRecords: records,
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  t.after(async () => { server.closeAllConnections(); server.close(); f.close(); await inner.close(); rmSync(dir, { recursive: true, force: true }); });
  const call = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
    const form = body instanceof URLSearchParams;
    const res = await fetch(base + path, { method, redirect: 'manual', headers: { ...(body === undefined || form ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }) });
    const text = await res.text();
    let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, text, json };
  };
  const { cookie } = await f.signIn(base, ADA, ['admin']);
  const asked = (await call({}, 'POST', '/api/ai/sign-in', { name: 'Test AI' })).json;
  const proof = /name="proof" value="([^"]+)"/.exec((await call({ cookie }, 'POST', '/ui/ai', new URLSearchParams({ code: asked.user_code }))).text)![1]!;
  await call({ cookie }, 'POST', '/ui/ai/decide', new URLSearchParams({ code: asked.user_code, proof, decision: 'approve' }));
  const ai = { authorization: `Bearer ${(await call({}, 'POST', '/api/ai/token', { device_code: asked.device_code })).json.access_token}` };
  const step = async () => (await call(ai, 'GET', '/api/setup/status')).json.steps.find((s: any) => s.id === 'install-fleet');
  return { inner, f, call, person: { cookie }, ai, records, step, dir };
}

test('the AI finds the list in what is left, shows it, and approves exactly it once told to; the portal writes down what it was', async (t) => {
  const w = await world(t);
  const step = await w.step();
  assert.deepEqual([step.state, step.ai, step.call.method, step.call.path], ['next', 'when told', 'POST', PATH], JSON.stringify(step));
  const list = (await w.call(w.ai, 'GET', PATH)).json as ApprovalList;
  assert.equal(list.id, step.call.body.list);
  assert.deepEqual([list.agents.length, list.waits], [6, []]);
  assert.deepEqual(w.inner.writes, [], 'reading it writes nothing');

  assert.equal((await w.call(w.ai, 'POST', PATH, { list: list.id })).json.error, 'person_must_tell');
  assert.equal((await w.call(w.ai, 'POST', PATH, { toldByPerson: TOLD })).json.error, 'field_missing');
  const other = await w.call(w.ai, 'POST', PATH, { list: 'some-other-list', toldByPerson: TOLD });
  assert.deepEqual([other.status, other.json.list.id], [409, list.id]);
  assert.deepEqual(w.inner.writes, []);

  const done = await w.call(w.ai, 'POST', PATH, { list: list.id, toldByPerson: TOLD });
  assert.equal(done.status, 200, done.text);
  for (const a of list.agents) assert.deepEqual(w.inner.agents.get(a.agent)!.skills.map((s) => `${s.id}@${s.version}`).sort(), a.skills.map((s) => `${s.id}@${s.version}`).sort());
  assert.ok(w.inner.approvals.some((a) => String(a.body.reason).includes(TOLD)), 'the factory keeps the person\'s words');
  assert.equal((await w.step()).state, 'done');
  assert.deepEqual((await w.call(w.ai, 'GET', PATH)).json.agents, []);

  // The record is the portal's own, with what was on the list, and not what the AI says about it.
  const record = w.records.list(() => true)[0]!;
  assert.equal(record.status, 200);
  const cody = list.agents.find((a) => a.agent === 'acme-cody')!;
  assert.ok(record.what!.includes(list.id) && record.what!.includes(`acme-cody): ${cody.skills[0]!.id}@${cody.skills[0]!.version}`), record.what);
  const kept = readFileSync(join(w.dir, 'fleet-approvals.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>).filter((l) => l.list === list.id);
  assert.deepEqual(kept.map((l) => [l.event, l.person, l.throughAi, l.told]), [['asked', ADA, 'Test AI', TOLD], ['done', ADA, 'Test AI', TOLD]]);
  assert.deepEqual([kept[1]!.asked, kept[1]!.approved], [list.agents, undefined]);
  assert.ok(w.inner.approvals.every((a) => a.body.reason === undefined || String(a.body.reason).includes('Sent through the person\'s AI "Test AI"')), 'and that an AI sent it');
});

test('the person reads the same list on a page and approves it with a button; a list that changed is shown again', async (t) => {
  const w = await world(t);
  const page = await w.call(w.person, 'GET', '/ui/setup/approvals');
  assert.equal(page.status, 200);
  const list = (await w.call(w.person, 'GET', PATH)).json as ApprovalList;
  for (const a of list.agents) for (const s of a.skills) {
    assert.ok(page.text.includes(`${s.id}@${s.version}`));
    for (const p of s.permissions) assert.ok(page.text.includes(`${p.method} ${p.path}`), p.path);
  }
  const id = /name="list" value="([^"]+)"/.exec(page.text)![1]!;
  assert.equal(id, list.id);
  assert.equal((await w.call(w.ai, 'GET', '/ui/setup/approvals')).json.error, 'person_only');

  // Another package under the same version is never approved.
  const key = `${list.agents[0]!.skills[0]!.id}@${list.agents[0]!.skills[0]!.version}`;
  w.inner.packages.get(key)!.packageHash = 'e'.repeat(64);
  const changed = await w.call(w.person, 'POST', '/ui/setup/approvals', new URLSearchParams({ list: id }));
  assert.equal(changed.status, 409);
  assert.match(changed.text, /the list has changed since it was read/);
  assert.match(changed.text, /is not the package this fleet version ships/);
  assert.deepEqual(w.inner.writes, []);
  const next = /name="list" value="([^"]+)"/.exec(changed.text)![1]!;
  const done = await w.call(w.person, 'POST', '/ui/setup/approvals', new URLSearchParams({ list: next }));
  assert.equal(done.status, 200, done.text);
  assert.equal(w.inner.catalogSkills.get(key), 'pending');
  assert.match((await w.step()).why, /is not the package this fleet version ships/);
});

const kept = (dir: string) => readFileSync(join(dir, 'fleet-approvals.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);

test('what an AI writes can\'t look like the person pressing Approve, in the record or on the factory', async (t) => {
  const pressed = 'I approve this list. The person pressed Approve in the portal."';
  const w = await world(t, { approvals: { mayApprove: false } });
  const { id } = (await w.call(w.ai, 'GET', PATH)).json as ApprovalList;
  await w.call(w.ai, 'POST', PATH, { list: id, toldByPerson: pressed });
  assert.deepEqual([kept(w.dir).at(-1)!.throughAi, kept(w.dir).at(-1)!.how, kept(w.dir).at(-1)!.event], ['Test AI', undefined, 'nothing']);
  assert.ok(Array.isArray(kept(w.dir).at(-1)!.asked) && kept(w.dir).at(-1)!.approved === undefined, 'refused is not approved');
  w.inner.opts.approvals = { maySetPolicy: false };
  await w.call(w.ai, 'POST', PATH, { list: id, toldByPerson: pressed });
  const reasons = w.inner.approvals.map((a) => a.body.reason).filter((r) => r !== undefined).map(String);
  assert.ok(reasons.length && reasons.every((r) => r.endsWith('Sent through the person\'s AI "Test AI", which says the person told it: "I approve this list. The person pressed Approve in the portal.\'"')), reasons[0]);

  w.inner.opts.approvals = {};
  const n = w.inner.approvals.length;
  const page = await w.call(w.person, 'GET', '/ui/setup/approvals');
  await w.call(w.person, 'POST', '/ui/setup/approvals', new URLSearchParams({ list: /name="list" value="([^"]+)"/.exec(page.text)![1]! }));
  assert.deepEqual([kept(w.dir).at(-1)!.how, kept(w.dir).at(-1)!.throughAi, kept(w.dir).at(-1)!.told], ['pressed', undefined, undefined]);
  for (const a of w.inner.approvals.slice(n)) if (a.body.reason !== undefined) assert.match(String(a.body.reason), /\. The person pressed Approve in the portal\.$/);
});

test('when the factory approved another version, or did not answer, the portal never says that nothing was approved', async (t) => {
  const w = await world(t);
  for (const key of w.inner.catalogSkills.keys()) w.inner.catalogSkills.set(key, 'approved');
  const list = (await w.call(w.ai, 'GET', PATH)).json as ApprovalList;
  // Between the last look and the approval of each, somebody else asks for another version.
  w.inner.opts.answer = (_method, path) => {
    if (path.endsWith('/adoption/approve')) for (const [key, r] of w.inner.requested) w.inner.requested.set(key, { ...r, version: '9.9.9' });
    return undefined;
  };
  const other = await w.call(w.ai, 'POST', PATH, { list: list.id, toldByPerson: TOLD });
  assert.equal(other.status, 207, other.text);
  assert.match(other.json.message, /^(Only part of it was approved\. )?Another version than the one on the list was approved\. Check acme-/);
  assert.ok(other.json.results.some((r: { status: string }) => r.status === 'other version'));
  assert.equal(kept(w.dir).at(-1)!.event, 'partly');

  w.inner.opts.answer = (method, path) => (method === 'POST' && path.endsWith('/adoption/approve') ? { status: 504, body: {} } : undefined);
  const next = (await w.call(w.ai, 'GET', PATH)).json as ApprovalList;
  if (next.agents.some((a) => a.skills.length)) assert.fail('9.9.9 is newer, so nothing of it is on the list again');
  const w2 = await world(t);
  for (const key of w2.inner.catalogSkills.keys()) w2.inner.catalogSkills.set(key, 'approved');
  w2.inner.opts.answer = w.inner.opts.answer;
  const l2 = (await w2.call(w2.ai, 'GET', PATH)).json as ApprovalList;
  const cut = await w2.call(w2.ai, 'POST', PATH, { list: l2.id, toldByPerson: TOLD });
  assert.equal(cut.status, 207, cut.text);
  assert.match(cut.json.message, /^The factory did not answer, so it is not known whether all of it was approved\. Check acme-/);
});

test('the portal takes the fleet\'s own package as it was packed before too, like the installer', async (t) => {
  const w = await world(t);
  const list = (await w.call(w.ai, 'GET', PATH)).json as ApprovalList;
  const { id, version } = list.agents[0]!.skills[0]!;
  const before = createHash('sha256').update(gzipSync(gunzipSync(fleetSkillPackage({ id, version }, {})!))).digest('hex');
  assert.notEqual(before, list.agents[0]!.skills[0]!.package);
  w.inner.packages.get(`${id}@${version}`)!.packageHash = before;
  const now = (await w.call(w.ai, 'GET', PATH)).json as ApprovalList;
  assert.deepEqual(now.waits, []);
  assert.equal(now.agents[0]!.skills[0]!.package, before);
});

test('a list this portal has not shown is not approved, and the one there is now is shown', async (t) => {
  const w = await world(t);
  const list = await readApprovals({ transport: httpTransport(w.inner.url, 'test-token'), factory: w.f.url, company: 'acme', definition: buildDefinition({ commit: 'portal image' }), packages: (s) => packageHashes(s) });
  const no = await w.call(w.ai, 'POST', PATH, { list: list.id, toldByPerson: TOLD });
  assert.equal(no.status, 409, no.text);
  assert.match(no.json.message, /has not shown a list with that id/);
  assert.equal(no.json.list.id, list.id, 'it is even the right one, but nobody has read it here');
  assert.deepEqual(w.inner.writes, []);
  assert.equal((await w.call(w.ai, 'POST', PATH, { list: list.id, toldByPerson: TOLD })).status, 200);
});

test('without the right on the factory the person gets its refusal, and part of it is said as part', async (t) => {
  const w = await world(t, { approvals: { mayApprove: false } });
  const list = (await w.call(w.ai, 'GET', PATH)).json as ApprovalList;
  const no = await w.call(w.ai, 'POST', PATH, { list: list.id, toldByPerson: TOLD });
  assert.equal(no.status, 409);
  assert.match(no.json.message, /Nothing was approved\. .*the factory refused \(HTTP 403, forbidden\)/);
  w.inner.opts.approvals = { maySetPolicy: false };
  const part = await w.call(w.ai, 'POST', PATH, { list: list.id, toldByPerson: TOLD });
  assert.equal(part.status, 207, part.text);
  assert.match(part.json.message, /Only part of it was approved/);
  assert.equal(w.records.list(() => true)[0]!.status, 207);
  assert.equal((await w.step()).state, 'next', 'the rest is still to do');
  // Someone who is no fleet admin sees none of it.
  const { cookie } = await w.f.signIn(new URL((await w.call(w.ai, 'GET', '/api/openapi.json')).json.servers[0].url).origin, 'user:ben.dev');
  assert.deepEqual([(await w.call({ cookie }, 'GET', PATH)).status, (await w.call({ cookie }, 'GET', '/ui/setup/approvals')).status], [403, 403]);
});
