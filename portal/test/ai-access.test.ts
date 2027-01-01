// A person's own AI signs in as that person (docs/portal-sign-in.md, "Your AI signs in as you"): one approval in a browser,
// a token of the portal's own, the person's rights and no more, seen and ended by the person.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal, unconfiguredInspector, type PortalDeps } from '../src/server.ts';
import { AI_ACCESS_MS, AiAccessDesk, CODE_MS, cleanCode, cleanName } from '../src/ai-access.ts';
import { AiRecords } from '../src/ai-records.ts';
import { clientAddress, trustedProxyCount } from '../src/client-address.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { MemorySessionStore, type PortalSession } from '../src/session.ts';
import { publishOwnMaps } from './fixtures/own-maps.ts';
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
  const ask = async (name = 'Test AI') => (await call({}, 'POST', '/api/ai/sign-in', { name })).json as { device_code: string; user_code: string; verification_uri: string; expires_in: number; interval: number };
  const poll = (device_code: string) => call({}, 'POST', '/api/ai/token', { device_code });
  const page = async (cookie: string, code: string) => {
    const r = await call({ cookie }, 'POST', '/ui/ai', new URLSearchParams({ code }));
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
  // The link has no code in it, and one that somebody adds is not used: the person types what their own AI shows them.
  assert.deepEqual([asked.verification_uri, Object.values(asked).filter((v) => String(v).includes(asked.user_code))], [`${w.base}/ui/ai`, [asked.user_code]]);
  assert.deepEqual([asked.expires_in, asked.interval], [600, 5]);
  assert.deepEqual([(await w.poll(asked.device_code)).json.error, (await w.poll(asked.device_code)).json.error], ['authorization_pending', 'slow_down']);

  // Not signed in: the sign-in page, which comes back here.
  assert.equal((await w.call({}, 'GET', '/ui/ai')).status, 401);
  const { cookie, to } = await w.f.signIn(w.base, ANA, [], '/ui/ai');
  assert.equal(to, '/ui/ai');
  const sent = await w.call({ cookie }, 'GET', `/ui/ai?code=${asked.user_code}`);
  assert.ok(!sent.text.includes(asked.user_code) && !sent.text.includes('Acme AI'), 'a link with a code shows nothing of it');
  assert.match(sent.text, /Type a code only when you yourself just asked your AI/);
  assert.equal((await w.page(cookie, 'BCD')).status, 400);

  const shown = await w.page(cookie, asked.user_code);
  assert.match(shown.text, new RegExp(`data-code>${asked.user_code}<`));
  assert.match(shown.text, /“?&ldquo;Acme AI&rdquo;/);
  assert.match(shown.text, /Did you just ask your AI to sign in\?.*If somebody sent you the code, press Refuse/s);
  const [yes, no] = ['approve', 'refuse'].map((v) => new RegExp(`<button type="submit" name="decision" value="${v}"([^>]*)>`).exec(shown.text)![1]!.replace(/ ?style="margin-left:[^"]*"/, ''));
  assert.equal(yes, no, 'one button is as easy to see as the other');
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
  // Loading the page of a code again that was decided is no wrong code, however often.
  for (let i = 0; i < 25; i++) {
    const again = await w.page(cookie, asked.user_code);
    assert.deepEqual([again.status, again.proof], [200, '']);
    assert.match(again.text, /You have decided about this code already/);
  }
  assert.equal((await w.page(cookie, 'BBBB-BBBB')).status, 404);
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
  for (const [method, path] of [['GET', '/ui/ai'], ['POST', '/ui/ai'], ['POST', '/ui/ai/decide'], ['POST', '/ui/ai/end']] as const) {
    const r = await w.call({ ...ai, cookie: ana }, method, path, method === 'POST' ? new URLSearchParams({ code: asked.user_code, proof: shown.proof, decision: 'approve' }) : undefined);
    assert.deepEqual([r.status, r.json.error], [403, 'person_only'], path);
    assert.ok(r.json.url.startsWith(`${w.base}/ui/ai`));
  }
  assert.equal((await w.decide(ana, asked.user_code, shown.proof)).status, 200);
});

test('wrong codes are limited for a person', async (t) => {
  const w = await world(t);
  const cookie = await w.signIn(ANA);
  for (let i = 0; i < 20; i++) assert.equal((await w.page(cookie, `BBBB-BB${String(i).padStart(2, '2')}`)).status, 404);
  const asked = await w.ask();
  assert.equal((await w.page(cookie, asked.user_code)).status, 429);
});

test('somebody who asks for codes without end does not keep the others out', async (t) => {
  const w = await world(t);
  const cookie = await w.signIn(ANA);
  // Nobody knows how many proxies are in front, so all requests look alike and none is refused.
  for (let i = 0; i < 100; i++) assert.equal((await w.call({ 'x-forwarded-for': '192.0.2.7' }, 'POST', '/api/ai/sign-in', { name: 'x' })).status, 200);
  assert.equal((await w.signedInAi(cookie)).got.person, ANA);
});

test('codes that wait are bounded: the oldest goes, but none that a person has open, and none of a quieter address', () => {
  const desk = new AiAccessDesk(), ana = { id: 's', principal: ANA };
  const opened = desk.start('mine')!, quiet = desk.start('quiet', '198.51.100.1')!;
  assert.equal(typeof desk.look(opened.userCode, ana), 'object');
  const first = desk.start('flood')!;
  for (let i = 0; i < 10_050; i++) assert.ok(desk.start('flood'));
  assert.ok((desk as unknown as { asked: Map<string, unknown> }).asked.size <= 10_000);
  assert.equal(desk.look(first.userCode, ana), 'unknown');
  for (const c of [opened, quiet]) assert.equal(typeof desk.look(c.userCode, ana), 'object');
});

test('behind a known number of proxies each address has a limit of its own, and the caller cannot make one up', async (t) => {
  process.env.PORTAL_TRUSTED_PROXY_COUNT = '2';
  t.after(() => { delete process.env.PORTAL_TRUSTED_PROXY_COUNT; });
  const w = await world(t);
  const from = (chain: string) => w.call({ 'x-forwarded-for': chain }, 'POST', '/api/ai/sign-in', { name: 'x' });
  for (let i = 0; i < 30; i++) assert.equal((await from(`203.0.113.${i}, 192.0.2.7, 10.0.0.1`)).status, 200);
  const more = await from('203.0.113.99, 192.0.2.7, 10.0.0.1');
  assert.deepEqual([more.status, more.headers.get('retry-after')], [429, '60']);
  assert.equal((await from('192.0.2.8, 10.0.0.1')).status, 200, 'the next address is not held up');
  w.clock.now += MIN;
  assert.equal((await from('192.0.2.7, 10.0.0.1')).status, 200);
});

test('which address a request came from', () => {
  const req = (chain: string | undefined, direct = '10.1.1.1') => ({ headers: chain === undefined ? {} : { 'x-forwarded-for': chain }, socket: { remoteAddress: direct } }) as never;
  assert.equal(clientAddress(req('192.0.2.7'), null), null);
  assert.equal(clientAddress(req('192.0.2.7', '::ffff:10.1.1.1'), 0), '10.1.1.1');
  assert.deepEqual([clientAddress(req('1.1.1.1, 192.0.2.7'), 1), clientAddress(req('192.0.2.7'), 2), clientAddress(req(undefined), 1), clientAddress(req('nonsense'), 1)], ['192.0.2.7', null, null, null]);
  // One caller has a whole /64.
  const [a, b, c] = ['2001:db8:0:1::5', '[2001:DB8::1:2:3:4:5]:443', '2001:db8:0:2::5'].map((x) => clientAddress(req(x), 1));
  assert.deepEqual([a, b, c], ['2001:db8:0:1', '2001:db8:0:1', '2001:db8:0:2']);
  assert.deepEqual([trustedProxyCount({}), trustedProxyCount({ PORTAL_TRUSTED_PROXY_COUNT: '0' })], [null, 0]);
  assert.throws(() => trustedProxyCount({ PORTAL_TRUSTED_PROXY_COUNT: 'one' }), /0 to 8/);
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
  assert.deepEqual([e.person, e.ai, e.what, e.told, e.call, e.product, e.status], [ANA, 'Acme AI', 'Approve epic-1 of widget-shop, version 1', 'Approve version 1 of epic 1', `POST ${APPROVAL}`, 'widget-shop', 201]);
  assert.ok(Date.now() - Date.parse(e.at) < MIN);
  const list = (await w.call({ cookie }, 'GET', APPROVAL)).json.approvals;
  assert.equal(list.length, 1);
  assert.ok(JSON.stringify(list).includes(ANA));
  assert.match((await w.call({ cookie }, 'GET', '/ui/ai')).text, /<b>Approve epic-1 of widget-shop, version 1<\/b><br>Done\.<br><span class="who">&ldquo;Acme AI&rdquo; says you told it: &ldquo;Approve version 1 of epic 1&rdquo;/);
  // Ben sees nothing of it, and the person's own approval in the browser is not asked for the word.
  assert.deepEqual((await w.call({ cookie: await w.signIn(BEN) }, 'GET', '/api/ai/approvals')).json.approvals, []);
  assert.notEqual((await w.call({ cookie }, 'POST', APPROVAL, { version: 1 })).json?.error, 'person_must_tell');
});

test('the record says what was really done, whatever the AI says about it, and what became of it', async (t) => {
  const w = await world(t, { drafts: publishOwnMaps(new DraftStore(), 'widget-shop') });
  const cookie = await w.signIn(ANA);
  const { ai } = await w.signedInAi(cookie, 'Acme AI');
  const page = async () => (await w.call({ cookie }, 'GET', '/ui/ai')).text;
  const last = async () => (await w.call(ai, 'GET', '/api/ai/approvals')).json.approvals[0];
  // A changed team, called a map.
  await w.call(ai, 'POST', '/api/products/widget-shop/team', { add: BEN, toldByPerson: 'Approve revision 1 of the map' });
  assert.equal((await last()).what, `Add ${BEN} to the team of widget-shop`);
  assert.match(await page(), new RegExp(`<b>Add ${BEN} to the team of widget-shop</b><br>[^<]+<br><span class="who">&ldquo;Acme AI&rdquo; says you told it: &ldquo;Approve revision 1 of the map&rdquo;`));
  // What was refused says so.
  await w.call(ai, 'POST', '/api/products/widget-shop/team', { toldByPerson: 'Change the team, please' });
  assert.match(await page(), /Refused: it was not carried out\./);

  // A map: its revision has to be said, by a call and by a tool alike.
  const m = (await w.call(ai, 'GET', '/api/products/widget-shop/maps')).json.maps.find((x: { revision: number | null }) => x.revision !== null);
  const path = `/api/products/widget-shop/maps/${m.id}/approve`, told = 'Yes, this map is what we want';
  const tool = (args: object) => w.call(ai, 'POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'approve_map', arguments: { product: 'widget-shop', map: m.id, ...args } } });
  const before = w.records.list(() => true).length;
  const without = await w.call(ai, 'POST', path, { toldByPerson: told });
  assert.deepEqual([without.status, without.json.error], [400, 'field_missing']);
  assert.match(without.json.errors[0], /^revision is needed/);
  assert.match((await tool({ toldByPerson: told })).text, /"isError":true/);
  assert.equal(w.records.list(() => true).length, before);
  assert.equal((await w.call(ai, 'GET', `/api/products/widget-shop/maps/${m.id}`)).json.approved, null);
  const done = await tool({ revision: m.revision, toldByPerson: told });
  assert.doesNotMatch(done.text, /isError/);
  assert.equal((await last()).what, `Approve map ${m.id} of widget-shop, revision ${m.revision}`);
  // The map says that it came through an AI, on its page and in the call.
  assert.equal((await w.call(ai, 'GET', `/api/products/widget-shop/maps/${m.id}`)).json.approved.throughAi, 'Acme AI');
  assert.equal((await w.call(ai, 'GET', `/api/products/widget-shop/map-approvals/${m.id}`)).json.throughAi, 'Acme AI');
  const shown = (await w.call({ cookie }, 'GET', `/ui/products/widget-shop/maps/${m.id}`)).text;
  assert.match(shown, new RegExp(`${ANA} approved revision ${m.revision} through their AI, &ldquo;Acme AI&rdquo;`));

  // The first go is the person's word too.
  const go = `/api/products/widget-shop/maps/${m.id}/go`;
  const untold = await w.call(ai, 'POST', go, {});
  assert.deepEqual([untold.status, untold.json.error], [403, 'person_must_tell']);
  assert.notEqual((await w.call(ai, 'POST', go, { toldByPerson: 'Tell Flo to go on this map' })).json.error, 'person_must_tell');

  // A secret is written down nowhere.
  const key = `ghp_${'a1B2'.repeat(9)}`;
  assert.equal((await w.call(ai, 'POST', '/api/products/widget-shop/team', { add: BEN, toldByPerson: `Use the key ${key}` })).json.error, 'secret_rejected');
  assert.ok(!JSON.stringify(w.records.list(() => true)).includes(key));
});

test('done in part is not done', () => {
  assert.deepEqual([undefined, 201, 207, 409, 502].map((status) => AiRecords.outcome({ ...(status ? { status } : {}) }).split(/[.:]/)[0]), ['It is not known whether it was carried out', 'Done', 'Done in part', 'Refused', 'It did not work']);
});

test('End now also stops a call that is still being sent', async (t) => {
  const w = await world(t);
  const cookie = await w.signIn(ANA);
  const a = await w.signedInAi(cookie);
  await w.call(a.ai, 'POST', '/api/products/widget-shop/items', { id: 'epic-1', version: 1 });
  const u = new URL(w.base), body = JSON.stringify({ version: 1, toldByPerson: 'Approve epic one please' });
  const sock = connect(Number(u.port), u.hostname);
  let out = '';
  sock.on('data', (d) => { out += d; });
  sock.write(`POST ${APPROVAL} HTTP/1.1\r\nHost: ${u.host}\r\nX-Portal-Agent-Token: ${a.token}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body.slice(0, 5)}`);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await w.call({ cookie }, 'POST', '/ui/ai/end', new URLSearchParams({}))).status, 303);
  sock.end(body.slice(5));
  await new Promise((r) => sock.once('close', r));
  assert.match(out, /^HTTP\/1\.1 401 .*ai_access_ended/s);
  assert.equal(w.records.list(() => true).length, 0);
  assert.deepEqual((await w.call({ cookie }, 'GET', APPROVAL)).json.approvals, []);
});

test('an AI cannot sign the person out or in', async (t) => {
  const w = await world(t);
  const cookie = await w.signIn(ANA);
  const a = await w.signedInAi(cookie), b = await w.signedInAi(cookie);
  for (const [method, path] of [['POST', '/auth/logout'], ['GET', '/auth/login'], ['POST', '/auth/login'], ['GET', '/auth/factory/start'], ['GET', '/auth/callback?code=x&state=y']] as const) {
    const r = await w.call({ ...a.ai, cookie }, method, path);
    assert.deepEqual([r.status, r.json?.error, r.headers.get('set-cookie')], [403, 'person_only', null], `${method} ${path}`);
  }
  assert.deepEqual([(await w.call({ cookie }, 'GET', '/api/ai/access')).status, (await w.call(b.ai, 'GET', '/api/ai/access')).status, w.f.state.revoked.length], [200, 200, 0]);
});

test('protecting a main branch, starting a product and starting small work are the person\'s to say', async (t) => {
  const w = await world(t);
  const { ai } = await w.signedInAi(await w.signIn(ANA));
  const two = { name: 'Two', kind: 'existing', repos: ['example-org/two'], techLead: ANA };
  assert.equal((await w.call(ai, 'POST', '/portal-api/products', { ...two, protectBranch: true })).json.error, 'person_must_tell');
  assert.equal(await w.registry.get('two'), null);
  assert.equal((await w.call(ai, 'POST', '/portal-api/products/widget-shop/repo', { action: 'check', protectBranch: true })).json.error, 'person_must_tell');
  await w.call(ai, 'POST', '/portal-api/products', { ...two, protectBranch: true, toldByPerson: 'Register it and protect the branch' });
  assert.equal(w.records.list(() => true)[0]!.what, 'Register Two, and let Flo protect the default branch of example-org/two');
  // Without it, registering is ordinary work.
  assert.notEqual((await w.call(ai, 'POST', '/portal-api/products', { ...two, name: 'Three', repos: ['example-org/three'], protectBranch: false })).json.error, 'person_must_tell');
  assert.equal((await w.call(ai, 'POST', '/api/products/widget-shop/activate', {})).json.error, 'person_must_tell');
  assert.equal((await w.call(ai, 'POST', '/api/small-work/req-1/start', {})).json.error, 'person_must_tell');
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
  // Also one that was let in from another browser.
  const elsewhere = await w.signedInAi(await w.signIn(ANA)), bens = await w.signedInAi(await w.signIn(BEN));
  await w.call({ cookie }, 'POST', '/auth/logout');
  for (const [who, status] of [[ai, 401], [elsewhere.ai, 401], [bens.ai, 200]] as const) assert.equal((await w.call(who, 'GET', '/api/ai/access')).status, status);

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

/** The portal keeps the factory's answer about an admin for a minute, and none for five seconds. This lets that pass: call it before `world`. */
function later(t: TestContext): (ms: number) => void {
  const real = Date.now;
  let by = 0;
  t.mock.method(Date, 'now', () => real() + by);
  return (ms) => { by += ms; };
}

test('the factory restarts: the AI is told to wait, never that its person is no admin, and goes on without a new approval', async (t) => {
  const pass = later(t);
  const w = await world(t);
  const { ai } = await w.signedInAi(await w.signIn(ADA, ['admin']));
  const status = () => w.call(ai, 'GET', '/api/setup/status');
  const token = () => [...w.sessions['sessions' as never] as Map<string, { session: PortalSession }>].at(-1)![1].session.factoryGrant!;
  pass(61_000);
  // The access token ran out meanwhile, and the factory cannot renew it while it starts.
  token().expiresAt = 1;
  w.f.people.clear();
  w.f.state.renews = 503;
  for (let i = 0; i < 2; i += 1) {
    const r = await status();
    assert.deepEqual([r.status, r.json.error], [503, 'identity_not_confirmed']);
    assert.match(r.json.errors[0], /could not be asked whether you are a fleet admin/);
  }
  w.clock.now += 6 * MIN; // the five-minute check does not end it either
  assert.equal((await w.call(ai, 'GET', '/api/ai/access')).status, 200);
  w.f.state.renews = 200;
  pass(6_000);
  const again = await status();
  assert.equal(again.status, 200, again.text);
  // The factory really ended the sign-in: then it says so, and what to do.
  w.f.people.clear();
  w.f.state.renews = 400;
  token().expiresAt = 1;
  pass(61_000);
  const ended = await status();
  assert.deepEqual([ended.status, ended.json.error], [401, 'ai_access_ended']);
});

test('the factory ended the sign-in: fleet setup says so at once, not that the person is no admin', async (t) => {
  const pass = later(t);
  const w = await world(t);
  const { ai } = await w.signedInAi(await w.signIn(ADA, ['admin']));
  w.f.people.clear();
  pass(61_000);
  const r = await w.call(ai, 'GET', '/api/setup/status');
  assert.deepEqual([r.status, r.json.error], [401, 'ai_access_ended'], r.text);
  const ben = await w.signedInAi(await w.signIn(BEN));
  const no = await w.call(ben.ai, 'GET', '/api/setup/status');
  assert.equal(no.status, 403);
  assert.match(no.text, /only a fleet admin/);
});

test('with no data folder nothing outlives a restart, and a code never does', async (t) => {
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
