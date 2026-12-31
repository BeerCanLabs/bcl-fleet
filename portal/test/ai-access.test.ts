// A person's own AI signs in as that person (docs/portal-sign-in.md, "Your AI signs in as you"): one approval in a browser,
// a token of the portal's own, the person's rights and no more, seen and ended by the person.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal, unconfiguredInspector, type PortalDeps } from '../src/server.ts';
import { AI_ACCESS_MS, AiAccessDesk, CODE_MS, cleanCode, cleanName } from '../src/ai-access.ts';
import { AiRecords } from '../src/ai-records.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { MemorySessionStore } from '../src/session.ts';
import { freePort } from './helpers/free-port.ts';
import { peopleFactory } from './helpers/people-factory.ts';

const HOUR = 3_600_000, MIN = 60_000;
const ANA = 'user:ana.po', BEN = 'user:ben.dev', ADA = 'user:ada.admin';

async function world(t: TestContext, extra: Partial<PortalDeps> = {}) {
  const f = await peopleFactory();
  const clock = { now: Date.now() };
  const sessions = new MemorySessionStore({ now: () => clock.now });
  const desk = new AiAccessDesk({ now: () => clock.now });
  const registry = new InMemoryProductRegistry();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const records = new AiRecords();
  const server = createPortal({
    registry, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'x', devTypedLogin: false,
    factorySignIn: new FactorySignIn({ factoryUrl: f.url, publicUrl: base }), factoryUrl: f.url, sessions, aiAccess: desk, aiRecords: records, ...extra,
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); f.close(); });
  await registry.register({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: ANA, pm: ANA });
  const call = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
    const form = body instanceof URLSearchParams;
    const res = await fetch(base + path, { method, redirect: 'manual', headers: { ...(body === undefined || form ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }) });
    const text = await res.text();
    let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, text, json, headers: res.headers };
  };
  const ask = async (name = 'Test AI') => (await call({}, 'POST', '/api/ai/sign-in', { name })).json as { device_code: string; user_code: string; verification_uri: string; verification_uri_complete: string; expires_in: number; interval: number };
  const poll = (device_code: string) => call({}, 'POST', '/api/ai/token', { device_code });
  const page = async (cookie: string, code: string) => {
    const r = await call({ cookie }, 'GET', `/ui/ai?code=${code}`);
    return { ...r, proof: /name="proof" value="([^"]+)"/.exec(r.text)?.[1] ?? '' };
  };
  const decide = (cookie: string, code: string, proof: string, decision = 'approve', headers: Record<string, string> = {}) =>
    call({ cookie, ...headers }, 'POST', '/ui/ai/decide', new URLSearchParams({ code, proof, decision }));
  /** The whole way: the AI's own headers, for a person who is signed in. */
  const signedInAi = async (cookie: string, name?: string) => {
    const asked = await ask(name);
    const shown = await page(cookie, asked.user_code);
    assert.equal((await decide(cookie, asked.user_code, shown.proof)).status, 200);
    const got = await poll(asked.device_code);
    assert.equal(got.status, 200, got.text);
    return { token: got.json.access_token as string, ai: { authorization: `Bearer ${got.json.access_token}` }, got: got.json, asked };
  };
  return { f, clock, sessions, desk, registry, base, records, call, ask, poll, page, decide, signedInAi, signIn: (who: string, roles: string[] = []) => f.signIn(base, who, roles).then((s) => s.cookie) };
}

const APPROVAL = '/api/products/widget-shop/items/epic-1/approvals';

test('one approval in a browser: the AI gets a token of the portal, acts as the person, and never sees the factory\'s', async (t) => {
  const w = await world(t);
  const asked = await w.ask('Acme AI');
  assert.match(asked.user_code, /^[B-DF-HJ-NP-TV-Z2-9]{4}-[B-DF-HJ-NP-TV-Z2-9]{4}$/);
  assert.equal(asked.verification_uri_complete, `${w.base}/ui/ai?code=${asked.user_code}`);
  assert.deepEqual([asked.expires_in, asked.interval], [600, 5]);
  assert.deepEqual([(await w.poll(asked.device_code)).json.error, (await w.poll(asked.device_code)).json.error], ['authorization_pending', 'slow_down']);

  // Not signed in: the sign-in page, which comes back to the same code.
  const out = await w.call({}, 'GET', `/ui/ai?code=${asked.user_code}`);
  assert.equal(out.status, 401);
  assert.match(out.text, new RegExp(encodeURIComponent(`/ui/ai?code=${asked.user_code}`)));
  assert.doesNotMatch(out.text, /Acme AI/);
  const { cookie, to } = await w.f.signIn(w.base, ANA, [], `/ui/ai?code=${asked.user_code}`);
  assert.equal(to, `/ui/ai?code=${asked.user_code}`);

  const shown = await w.page(cookie, asked.user_code);
  assert.match(shown.text, new RegExp(`data-code>${asked.user_code}<`));
  assert.match(shown.text, /“?&ldquo;Acme AI&rdquo;/);
  assert.match(shown.text, /press Refuse/);
  const done = await w.decide(cookie, asked.user_code, shown.proof);
  assert.match(done.text, /Approved\. Go back to your AI/);
  assert.match(done.text, /An AI agent acts for you until <time data-local datetime="[^"]+">\d\d:\d\d UTC<\/time><\/span><form method="post" action="\/ui\/ai\/end"/);

  const got = await w.poll(asked.device_code);
  assert.equal(got.status, 200);
  assert.deepEqual([got.json.token_type, got.json.person, got.json.name], ['Bearer', ANA, 'Acme AI']);
  assert.ok(got.json.expires_in > 8 * 3600 - 60 && got.json.expires_in <= 8 * 3600);
  assert.doesNotMatch(got.text, /factory-|portal_session/);
  const headers = { authorization: `Bearer ${got.json.access_token}` };
  assert.deepEqual((await w.call(headers, 'GET', '/portal-api/products')).json.products.map((p: { productId: string }) => p.productId), ['widget-shop']);
  // The factory's front door removes Authorization.
  assert.equal((await w.call({ 'x-portal-agent-token': got.json.access_token }, 'GET', '/api/products/widget-shop')).status, 200);
  assert.equal((await w.call(headers, 'GET', '/api/ai/access')).json.you.person, ANA);

  // The code is spent, for the AI and for the person.
  assert.equal((await w.poll(asked.device_code)).json.error, 'expired_token');
  assert.equal((await w.page(cookie, asked.user_code)).status, 404);
  const kept = JSON.stringify([...(w.desk as unknown as { asked: Map<string, unknown>; access: Map<string, unknown>; byToken: Map<string, unknown> }).access, ...(w.desk as unknown as { byToken: Map<string, unknown> }).byToken]);
  assert.ok(!kept.includes(got.json.access_token), 'only a hash of the token is kept');
});

test('refused, run out, unknown: the AI is told which, and gets nothing', async (t) => {
  const w = await world(t);
  const cookie = await w.signIn(ANA);
  const no = await w.ask();
  await w.decide(cookie, no.user_code, (await w.page(cookie, no.user_code)).proof, 'refuse');
  assert.deepEqual([(await w.poll(no.device_code)).json.error, (await w.poll(no.device_code)).json.error], ['access_denied', 'expired_token']);
  const late = await w.ask();
  const shown = await w.page(cookie, late.user_code);
  w.clock.now += CODE_MS;
  assert.equal((await w.decide(cookie, late.user_code, shown.proof)).status, 404);
  assert.equal((await w.poll(late.device_code)).json.error, 'expired_token');
  assert.equal((await w.poll('made-up')).json.error, 'expired_token');
  assert.equal((await w.call({}, 'POST', '/api/ai/token', { device_code: { a: 1 } })).json.error, 'expired_token');
  // Approved, but the AI never came: it does not act for anyone.
  const gone = await w.ask();
  await w.decide(cookie, gone.user_code, (await w.page(cookie, gone.user_code)).proof);
  assert.equal(w.desk.list(ANA).length, 1);
  w.clock.now += CODE_MS;
  assert.equal((await w.poll(gone.device_code)).json.error, 'expired_token');
  assert.equal(w.desk.list(ANA).length, 0);
});

test('nobody approves for another: not another person, not another site, not another AI', async (t) => {
  const w = await world(t);
  const ana = await w.signIn(ANA), ben = await w.signIn(BEN);
  const asked = await w.ask();
  const shown = await w.page(ana, asked.user_code);
  // Ana has it open: Ben can neither see nor decide it, not even with the form Ana got.
  assert.equal((await w.page(ben, asked.user_code)).status, 404);
  assert.equal((await w.decide(ben, asked.user_code, shown.proof)).status, 404);
  // A form made elsewhere, or for another session of Ana's.
  assert.equal((await w.decide(ana, asked.user_code, 'guess')).status, 404);
  assert.equal((await w.decide(await w.signIn(ANA), asked.user_code, shown.proof)).status, 404);
  assert.equal((await w.decide(ana, asked.user_code, shown.proof, 'approve', { origin: 'https://evil.example' })).status, 403);
  assert.equal((await w.decide(ana, asked.user_code, shown.proof, 'approve', { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await w.poll(asked.device_code)).json.error, 'authorization_pending');
  // An AI cannot let another in, whatever cookie it sends along.
  const { ai } = await w.signedInAi(ana);
  for (const [method, path] of [['GET', `/ui/ai?code=${asked.user_code}`], ['POST', '/ui/ai/decide'], ['POST', '/ui/ai/end']] as const) {
    const r = await w.call({ ...ai, cookie: ana }, method, path, method === 'POST' ? new URLSearchParams({ code: asked.user_code, proof: shown.proof, decision: 'approve' }) : undefined);
    assert.deepEqual([r.status, r.json.error], [403, 'person_only'], path);
    assert.ok(r.json.url.startsWith(`${w.base}/ui/ai`));
  }
  assert.equal((await w.decide(ana, asked.user_code, shown.proof)).status, 200);
});

test('wrong codes and new codes are limited', async (t) => {
  const w = await world(t);
  const cookie = await w.signIn(ANA);
  for (let i = 0; i < 20; i++) assert.equal((await w.page(cookie, `BBBB-BB${String(i).padStart(2, '2')}`)).status, 404);
  const asked = await w.ask();
  assert.equal((await w.page(cookie, asked.user_code)).status, 429);
  w.clock.now += CODE_MS;
  let refused = 0;
  for (let i = 0; i < 70; i++) if ((await w.call({}, 'POST', '/api/ai/sign-in', { name: 'x' })).status === 429) refused += 1;
  assert.equal(refused, 10);
  const all = w.desk as unknown as { asked: Map<string, unknown> };
  assert.equal(all.asked.size, 60);
});

test('the AI can do what the person can and nothing more', async (t) => {
  const w = await world(t);
  const ana = await w.signedInAi(await w.signIn(ANA));
  const ben = await w.signedInAi(await w.signIn(BEN));
  assert.equal((await w.call(ben.ai, 'GET', '/api/products/widget-shop')).status, 404);
  assert.equal((await w.call(ana.ai, 'GET', '/api/admin/settings')).status, 403);
  assert.equal((await w.call(ana.ai, 'PUT', '/api/admin/settings', { company_name: 'X', toldByPerson: 'Name the company X' })).status, 403);
  const ada = await w.signIn(ADA, ['admin']);
  const admin = await w.signedInAi(ada);
  assert.equal((await w.call(admin.ai, 'GET', '/api/admin/settings')).status, 200);
  // The token wins over a cookie: an admin's cookie next to Ana's AI does not help it.
  assert.equal((await w.call({ ...ana.ai, cookie: ada }, 'GET', '/api/admin/settings')).status, 403);
  // Pages, and what only a person may do, are for the person.
  const start = await w.call(admin.ai, 'POST', '/ui/setup/github-app/start', { agent: 'flow' });
  assert.deepEqual([start.status, start.json.error, start.json.url], [403, 'person_only', `${w.base}/ui/setup?apps=1`]);
});

test('an approval needs the word that the person told it to, and the record names the person, the AI, what and when', async (t) => {
  const w = await world(t);
  const cookie = await w.signIn(ANA);
  const { ai } = await w.signedInAi(cookie, 'Acme AI');
  assert.equal((await w.call(ai, 'POST', '/api/products/widget-shop/items', { id: 'epic-1', version: 1 })).status, 201);
  for (const body of [{ version: 1 }, { version: 1, toldByPerson: true }, { version: 1, toldByPerson: 'yes' }, { version: 1, toldByPerson: 'x'.repeat(501) }, undefined]) {
    const r = await w.call(ai, 'POST', APPROVAL, body);
    assert.deepEqual([r.status, r.json.error], [403, 'person_must_tell']);
  }
  assert.equal(w.records.list(() => true).length, 0);
  assert.equal((await w.call(ai, 'POST', APPROVAL, { version: 1, toldByPerson: 'Approve version 1 of epic 1' })).status, 201);
  const [e] = (await w.call(ai, 'GET', '/api/ai/approvals')).json.approvals;
  assert.deepEqual([e.person, e.ai, e.told, e.call, e.product, e.status], [ANA, 'Acme AI', 'Approve version 1 of epic 1', `POST ${APPROVAL}`, 'widget-shop', 201]);
  assert.ok(Date.now() - Date.parse(e.at) < MIN);
  const list = (await w.call({ cookie }, 'GET', APPROVAL)).json.approvals;
  assert.equal(list.length, 1);
  assert.ok(JSON.stringify(list).includes(ANA));
  assert.match((await w.call({ cookie }, 'GET', '/ui/ai')).text, /Approve version 1 of epic 1<\/b><br><span class="who">You told &ldquo;Acme AI&rdquo; to\. Done\./);
  // Ben sees nothing of it, and the person's own approval in the browser is not asked for the word.
  assert.deepEqual((await w.call({ cookie: await w.signIn(BEN) }, 'GET', '/api/ai/approvals')).json.approvals, []);
  assert.notEqual((await w.call({ cookie }, 'POST', APPROVAL, { version: 1 })).json?.error, 'person_must_tell');
});

test('nothing is approved when the record cannot be written', async (t) => {
  const records = new AiRecords();
  records.begin = () => { throw new Error('disk full'); };
  const w = await world(t, { aiRecords: records });
  const cookie = await w.signIn(ANA);
  const { ai } = await w.signedInAi(cookie);
  await w.call(ai, 'POST', '/api/products/widget-shop/items', { id: 'epic-1', version: 1 });
  assert.equal((await w.call(ai, 'POST', APPROVAL, { version: 1, toldByPerson: 'Approve version 1 of epic 1' })).status, 500);
  assert.deepEqual((await w.call({ cookie }, 'GET', APPROVAL)).json.approvals, []);
});

test('it ends: by End now, from any browser of the person, by itself, and never comes back', async (t) => {
  const w = await world(t);
  const cookie = await w.signIn(ANA), other = await w.signIn(ANA);
  const one = await w.signedInAi(cookie, 'One'), two = await w.signedInAi(cookie, 'Two');
  assert.match((await w.call({ cookie: other }, 'GET', '/ui/products')).text, /2 AI agents act for you until/);
  // An AI ends only itself.
  assert.deepEqual((await w.call(one.ai, 'POST', '/api/ai/end', { id: two.got.id })).json, { ended: 1 });
  assert.deepEqual([(await w.call(one.ai, 'GET', '/api/ai/access')).status, (await w.call(two.ai, 'GET', '/api/ai/access')).status], [401, 200]);
  // Not somebody else's.
  await w.call({ cookie: await w.signIn(BEN) }, 'POST', '/ui/ai/end', new URLSearchParams({ id: two.got.id }));
  assert.equal((await w.call(two.ai, 'GET', '/api/ai/access')).status, 200);
  const end = await w.call({ cookie: other }, 'POST', '/ui/ai/end', new URLSearchParams({ back: '/ui/products' }));
  assert.deepEqual([end.status, end.headers.get('location')], [303, '/ui/products']);
  assert.equal((await w.call({ cookie }, 'POST', '/ui/ai/end', new URLSearchParams({ back: 'https://evil.example/' }))).headers.get('location'), '/ui/setup');
  const after = await w.call(two.ai, 'GET', '/api/products/widget-shop');
  assert.deepEqual([after.status, after.json.error], [401, 'ai_access_ended']);
  assert.doesNotMatch((await w.call({ cookie }, 'GET', '/ui/products')).text, /for you until/);
  // A token that ended does not fall back on a cookie.
  assert.equal((await w.call({ ...two.ai, cookie }, 'GET', '/api/products/widget-shop')).status, 401);
});

test('eight hours at the longest, while the browser is closed; the browser itself still signs out after an hour', async (t) => {
  const w = await world(t);
  const cookie = await w.signIn(ANA);
  const { ai } = await w.signedInAi(cookie);
  for (let h = 0; h < 7; h++) { w.clock.now += HOUR; assert.equal((await w.call(ai, 'GET', '/api/ai/access')).status, 200, `after ${h + 1} hours`); }
  assert.equal((await w.call({ cookie }, 'GET', '/api/ai/access')).status, 401, 'the AI does not keep the browser signed in');
  // Signed in anew, the person sees it and can end it.
  assert.match((await w.call({ cookie: await w.signIn(ANA) }, 'GET', '/ui/products')).text, /An AI agent acts for you/);
  w.clock.now += HOUR;
  assert.equal((await w.call(ai, 'GET', '/api/ai/access')).status, 401);
  await w.signIn(ANA);
  for (let i = 0; i < 50 && !w.f.state.revoked.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(w.f.state.revoked.length > 0, 'and with it the authorization of the session it held');

  // Late in a session it ends with the session, and says so.
  const late = await w.signIn(ANA);
  for (let i = 0; i < 20; i++) { w.clock.now += 30 * MIN; await w.call({ cookie: late }, 'GET', '/ui/products'); }
  const short = await w.signedInAi(late);
  assert.equal(Date.parse(short.got.ends_at), w.clock.now + 2 * HOUR);
  assert.ok(2 * HOUR < AI_ACCESS_MS);
});

test('it ends when the person signs out, and when the factory no longer knows them', async (t) => {
  const w = await world(t);
  const cookie = await w.signIn(ANA);
  const { ai } = await w.signedInAi(cookie);
  await w.call({ cookie }, 'POST', '/auth/logout');
  assert.equal((await w.call(ai, 'GET', '/api/ai/access')).status, 401);

  const again = await w.signIn(ANA);
  const second = await w.signedInAi(again);
  w.f.people.clear();
  assert.equal((await w.call(second.ai, 'GET', '/api/products/widget-shop')).status, 200, 'the factory is not asked for each read');
  w.clock.now += 5 * MIN;
  assert.deepEqual((await w.call(second.ai, 'GET', '/api/products/widget-shop')).json.error, 'ai_access_ended');
  assert.equal(w.desk.list(ANA).length, 0);

  // Taken off the team: the AI is off it too, at once.
  const third = await w.signedInAi(await w.signIn(ANA));
  await w.registry.setTeam('widget-shop', [{ id: BEN, role: 'product_owner' } as never]);
  assert.equal((await w.call(third.ai, 'GET', '/portal-api/products/widget-shop')).status, 404);
});

test('after a restart no token and no code works', async (t) => {
  const w = await world(t);
  const cookie = await w.signIn(ANA);
  const { ai } = await w.signedInAi(cookie);
  const open = await w.ask();
  const next = await world(t);
  assert.equal((await next.call(ai, 'GET', '/api/ai/access')).status, 401);
  assert.equal((await next.poll(open.device_code)).json.error, 'expired_token');
});

test('what an AI calls itself cannot change the page', () => {
  assert.equal(cleanName('  Good\n\u202EAI\u0000 <b>"x"</b> '), 'Good AI b x /b');
  assert.equal(cleanName(7), 'AI agent');
  assert.equal([...cleanName('é'.repeat(200))].length, 60);
  assert.equal(cleanCode(' bcdf 2345 '), 'BCDF-2345');
  assert.equal(cleanCode('BCDF'), '');
});

test('the record outlives a restart, and a line that was cut off does not take the next with it', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ai-records-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const one = new AiRecords({ dataDir });
  const id = one.begin({ person: ANA, ai: 'A', told: 'Approve the map', call: 'POST /x' });
  one.finish(id, 201);
  appendFileSync(join(dataDir, 'ai-approvals.jsonl'), '{"id":"half');
  const two = new AiRecords({ dataDir });
  two.begin({ person: ANA, ai: 'B', told: 'Tell Flo to go', call: 'POST /y' });
  const three = new AiRecords({ dataDir }).list(() => true);
  assert.deepEqual(three.map((e) => [e.ai, e.status]), [['B', undefined], ['A', 201]]);
  assert.match(readFileSync(join(dataDir, 'ai-approvals.jsonl'), 'utf8'), /"half/);
});
