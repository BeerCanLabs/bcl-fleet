// Fair use: one person cannot crowd out the rest, and normal use never meets a limit (docs/portal-sign-in.md, "Fair use").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_HEADER, AgentCredentials } from '../src/agent-credential.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { AGENT_LIMITS, FairUse, fairUseFromEnv, FairUseSettingsError, PERSON_LIMITS, TooManyRequestsError, type FairUseLimits } from '../src/fair-use.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector, type PortalDeps } from '../src/server.ts';
import { FileSmallWorkStore, InMemorySmallWorkStore, type SmallWorkRequest } from '../src/triage/store.ts';
import { MAX_UNSIZED_PER_PERSON, recordSizeCheck, submitSmallWork } from '../src/triage/triage.ts';
import { sessionCookieFor } from './helpers/signed-in.ts';

const TOKEN = 'flow-test-credential-0123456789abcdef';
const pat = { kind: 'person', id: 'pat' } as const;
const limits = (requests: number, changes: number, bytes = 1_000_000): FairUseLimits =>
  ({ requests: { size: requests, perSecond: requests / 60 }, changes: { size: changes, perSecond: changes / 60 }, bytes: { size: bytes, perSecond: bytes / 3_600 }, files: { size: 20_000_000, perSecond: 1 }, reading: { size: 600, perSecond: 1 } });
const refusal = (run: () => void): TooManyRequestsError => {
  try { run(); } catch (err) { assert.ok(err instanceof TooManyRequestsError); return err; }
  throw new assert.AssertionError({ message: 'it was let through' });
};

async function portal(extra: Partial<PortalDeps>) {
  const registry = new InMemoryProductRegistry();
  await registry.register({ name: 'Shop', repos: ['o/shop'], techLead: 'pat', pm: 'pat' });
  const server = createPortal({
    registry, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'x', agentCredentials: new AgentCredentials(`flow=${TOKEN}`), ...extra,
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (who: string, method: string, path: string, body?: BodyInit) => {
    const res = await fetch(base + path, { method, redirect: 'manual', headers: who === 'flow' ? { [AGENT_HEADER]: TOKEN } : who ? { cookie: who } : {}, ...(body === undefined ? {} : { body, duplex: 'half' }) } as RequestInit);
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  return { registry, base, call, signIn: (who: string) => sessionCookieFor(base, who), close: () => { server.closeAllConnections(); server.close(); } };
}

test('above the limit a person is told to try again later, and when; nobody else notices, and waiting that long is enough', async () => {
  let now = 1_000_000;
  const p = await portal({ fairUse: new FairUse({ person: limits(20, 5) }, () => now) });
  try {
    const [cookie, lee] = [await p.signIn('pat'), await p.signIn('lee')];
    for (let i = 0; i < 20; i++) assert.equal((await p.call(cookie, 'GET', '/api/products')).status, 200, `request ${i}`);
    const no = await p.call(cookie, 'GET', '/api/products');
    assert.equal(no.status, 429);
    assert.equal(no.headers.get('retry-after'), '3');
    assert.deepEqual(JSON.parse(no.text), {
      error: 'too_many_requests', retryAfterSeconds: 3,
      errors: ['You have sent the portal too much in a short time, so this request was not carried out. Try again in 3 seconds.'],
    });
    const page = await p.call(cookie, 'GET', '/ui/products');
    assert.deepEqual([page.status, page.headers.get('retry-after')], [429, '3']);
    assert.match(page.text, /<h1>Try again later<\/h1>.*Try again in 3 seconds\./s);
    // Another sign-in of the same person is the same person. Another person, an agent, the health check and signing in are not.
    assert.equal((await p.call(await p.signIn('pat'), 'GET', '/api/products')).status, 429);
    assert.equal((await p.call(lee, 'GET', '/api/products')).status, 200);
    assert.equal((await p.call('flow', 'GET', '/api/small-work')).status, 200);
    for (const path of ['/healthz', '/readyz', '/auth/login', '/ui/flow-client.js']) assert.equal((await p.call(cookie, 'GET', path)).status, 200, path);
    now += 3_000;
    assert.equal((await p.call(cookie, 'GET', '/api/products')).status, 200);
    assert.equal((await p.call(cookie, 'GET', '/api/products')).status, 429);
  } finally { p.close(); }
});

test('changes have a limit of their own, and a refused change changes nothing', async () => {
  const smallWork = new InMemorySmallWorkStore();
  const p = await portal({ smallWork, fairUse: new FairUse({ person: limits(20, 5), agent: limits(20, 5) }, () => 0) });
  try {
    const body = JSON.stringify({ repo: 'o/shop', title: 'A fix' });
    for (const who of [await p.signIn('pat'), 'flow']) {
      const before = (await smallWork.list()).length;
      const seen = await Promise.all(Array.from({ length: 40 }, () => p.call(who, 'POST', '/api/small-work', body)));
      assert.deepEqual(seen.map((r) => r.status).sort(), [...Array(5).fill(201), ...Array(35).fill(429)]);
      assert.equal((await smallWork.list()).length, before + 5);
      assert.equal((await p.call(who, 'GET', '/api/small-work')).status, 200, 'reading goes on: refused changes did not use it up');
    }
  } finally { p.close(); }
});

test('what a person sends to be stored is limited too, whether or not a request says its size', async () => {
  const p = await portal({ fairUse: new FairUse({ person: limits(100, 100, 516_000) }, () => 0) });
  try {
    const body = JSON.stringify({ repo: 'o/shop', title: 'A fix', body: 'x'.repeat(1_900) });
    const big = JSON.stringify({ prd: 'x'.repeat(505_000) }); // refused for its size after it was sent, and counted
    const stream = (text: string) => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } });
    await p.registry.setTeam('shop', [{ id: 'pat', role: 'product_owner' }, { id: 'lee', role: 'tech_lead' }]);
    for (const [who, send] of [['pat', (t: string) => t], ['lee', stream]] as const) {
      const cookie = await p.signIn(who);
      assert.equal((await p.call(cookie, 'POST', '/api/small-work', send(body))).status, 201, who);
      assert.notEqual((await p.call(cookie, 'POST', '/portal-api/products/shop/prd', send(big))).status, 429, who);
      const seen = [];
      for (let i = 0; i < 6; i++) seen.push((await p.call(cookie, 'POST', '/api/small-work', send(body))).status);
      assert.equal(seen.at(-1), 429, who);
      assert.equal((await p.call(cookie, 'GET', '/api/products')).status, 200);
    }
  } finally { p.close(); }
});

test('bodies sent in pieces at the same time cannot get around the limit, and give back what they did not use', async () => {
  const p = await portal({ fairUse: new FairUse({ person: limits(500, 500, 1_100_000) }, () => 0) });
  try {
    const cookie = await p.signIn('pat');
    const small = '{"repo":"o/shop","title":"A fix"}';
    // Twenty requests whose bodies are all still to come. Eighteen are refused at once; only then are the bodies sent.
    let answered = 0;
    const open = Array.from({ length: 20 }, () => {
      const req = httpRequest(p.base + '/api/small-work', { method: 'POST', headers: { cookie, 'transfer-encoding': 'chunked' } });
      req.flushHeaders();
      return { req, status: new Promise<number>((done, fail) => { req.on('response', (res) => { answered += 1; res.resume(); done(res.statusCode!); }); req.on('error', fail); }) };
    });
    for (let i = 0; i < 1_000 && answered < 18; i++) await new Promise((r) => { setTimeout(r, 10); });
    for (const { req } of open) req.end(small);
    const seen = await Promise.all(open.map((o) => o.status));
    assert.equal(seen.filter((s) => s === 201).length, 2, 'only as many as could be full-size');
    // What the two did not use comes back when they are done, and small ones after each other are then all let through.
    const send = () => p.call(cookie, 'POST', '/api/small-work', new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(small)); c.close(); } }));
    let status = 0;
    for (let i = 0; i < 200 && status !== 201; i++) { status = (await send()).status; if (status !== 201) await new Promise((r) => { setTimeout(r, 10); }); }
    for (let i = 0; i < 20; i++) assert.equal((await send()).status, 201, `request ${i}`);
  } finally { p.close(); }
});

test('a body in pieces that comes together with its headers is counted too', async () => {
  const p = await portal({ fairUse: new FairUse({ person: limits(500, 500, 600_000) }, () => 0) });
  try {
    const cookie = await p.signIn('pat');
    const body = JSON.stringify({ repo: 'o/shop', title: 'A fix', body: 'x'.repeat(7_900) });
    const { hostname, port } = new URL(p.base);
    const seen: string[] = [];
    for (let i = 0; i < 20; i++) {
      seen.push(await new Promise<string>((done, fail) => {
        const socket = connect(Number(port), hostname, () => {
          socket.write(`POST /api/small-work HTTP/1.1\r\nHost: x\r\nCookie: ${cookie}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`);
        });
        let text = '';
        socket.on('data', (d) => { text += d; });
        socket.on('close', () => done(text.split(' ')[1] ?? ''));
        socket.on('error', fail);
      }));
    }
    // 600,000 less eleven bodies of about 8,000 no longer holds the largest one there can be.
    assert.deepEqual([seen[0], seen.at(-1)], ['201', '429']);
    assert.ok(seen.filter((s) => s === '201').length <= 12);
  } finally { p.close(); }
});

test('normal use never reaches the limits', async () => {
  // A busy hour of one person: a page with its data every 3 seconds, a poll each second, a change every 5 seconds, a PRD
  // of 30 KB every 3 minutes, and a burst when ten tabs are opened again.
  let now = 0;
  const use = new FairUse({}, () => now);
  for (let s = 0; s < 3_600; s++) {
    now = s * 1_000;
    use.take(pat, { requests: 1 });
    if (s % 3 === 0) for (let i = 0; i < 6; i++) use.take(pat, { requests: 1 });
    if (s % 5 === 0) { use.take(pat, { requests: 1 }); use.take(pat, { changes: 1 }); use.take(pat, { bytes: 2_000 }); }
    if (s % 180 === 0) { use.take(pat, { requests: 1 }); use.take(pat, { changes: 1 }); use.take(pat, { bytes: 30_000 }); }
    if (s % 600 === 0) for (let i = 0; i < 60; i++) use.take(pat, { requests: 1 });
  }
  // One agent for fifty products at once, each run asking twice a second and recording something every five seconds.
  const flow = { kind: 'agent', id: 'flow' } as const;
  for (let s = 0; s < 600; s++) {
    now += 1_000;
    for (let i = 0; i < 100; i++) use.take(flow, { requests: 1 });
    for (let i = 0; i < 10; i++) { use.take(flow, { changes: 1 }); use.take(flow, { bytes: 4_000 }); }
  }
  // The running portal has these limits unless told otherwise. A person clicks through every page of ten products at once.
  const p = await portal({});
  try {
    const cookie = await p.signIn('pat');
    const pages = Array.from({ length: 10 }, () => ['/ui/products', '/ui/products/shop', '/ui/setup/product', '/portal-api/guided-setup', '/portal-api/products', '/api/products/shop', '/api/products/shop/config']).flat();
    assert.deepEqual(new Set((await Promise.all(pages.map((path) => p.call(cookie, 'GET', path)))).map((r) => r.status)), new Set([200]));
    // And they are there: far more than that is refused.
    let refused = 0;
    for (let i = 0; i < 60 && !refused; i++) refused = (await Promise.all(Array.from({ length: 50 }, () => p.call(cookie, 'GET', '/api/fleet')))).filter((r) => r.status === 429).length;
    assert.ok(refused > 0);
  } finally { p.close(); }
});

test('a refused use costs nothing, one use larger than the allowance needs a full one, and full allowances are forgotten', () => {
  let now = 0;
  const use = new FairUse({ person: limits(60, 60, 3_600) }, () => now);
  for (let i = 0; i < 60; i++) use.take(pat, { requests: 1 });
  for (let i = 0; i < 50; i++) assert.equal(refusal(() => use.take(pat, { requests: 1 })).retryAfter, 1);
  now = 1_000;
  use.take(pat, { requests: 1 });
  use.take(pat, { bytes: 1_000_000 });
  assert.equal(refusal(() => use.take(pat, { bytes: 10 })).retryAfter, 10);
  assert.match(refusal(() => use.take(pat, { bytes: 1_000_000 })).message, /Try again in 60 minutes\.$/);
  use.take(pat, { changes: 60 });
  use.giveBack(pat, 'changes', 10);
  use.take(pat, { changes: 10 });
  use.giveBack(pat, 'requests', 1_000);
  use.take(pat, { requests: 60 });
  assert.equal(refusal(() => use.take(pat, { changes: 1 })).retryAfter, 1);
  // A clock that is set back does not take anything away.
  now = -10_000_000;
  assert.equal(refusal(() => use.take(pat, { changes: 1 })).retryAfter, 1);
  now = 10_000_000;
  for (let i = 0; i < 5_100; i++) { use.take({ kind: 'person', id: `p${i}` }, { requests: 1 }); now += 1_000; }
  assert.ok((use as unknown as { left: Map<string, unknown> }).left.size < 5_100);
});

test('PORTAL_FAIR_USE_FACTOR raises or turns off the limits, and a wrong value is refused', () => {
  const most = (use: FairUse) => { let n = 0; try { for (;; n++) use.take(pat, { changes: 1 }); } catch { return n; } };
  assert.ok(Math.abs(most(fairUseFromEnv({})!) - PERSON_LIMITS.changes.size) <= 1);
  assert.ok(Math.abs(most(fairUseFromEnv({ PORTAL_FAIR_USE_FACTOR: '2' })!) - 2 * PERSON_LIMITS.changes.size) <= 1);
  assert.equal(fairUseFromEnv({ PORTAL_FAIR_USE_FACTOR: '0' }), null);
  for (const v of ['-1', 'many', 'Infinity']) assert.throws(() => fairUseFromEnv({ PORTAL_FAIR_USE_FACTOR: v }), FairUseSettingsError);
  assert.ok(AGENT_LIMITS.requests.size > PERSON_LIMITS.requests.size);
});

test('a person can have only so many small-work requests that nobody has sized; sized ones have no cap', async () => {
  const registry = new InMemoryProductRegistry();
  await registry.register({ name: 'Shop', repos: ['o/shop'], techLead: 'pat', pm: 'pat' });
  const store = new InMemorySmallWorkStore();
  const submit = (submittedBy?: string) => submitSmallWork({ registry, store, submittedBy }, { repo: 'o/shop', title: 'A fix' });
  const all = await Promise.allSettled(Array.from({ length: MAX_UNSIZED_PER_PERSON + 5 }, () => submit('pat')));
  assert.equal(all.filter((r) => r.status === 'rejected').length, 5);
  await assert.rejects(submit('pat'), (err: { code: string; errors: string[] }) => err.code === 'small_work_full' && /200 requests that nobody has sized yet.*Try again later/.test(err.errors[0]!));
  await submit('lee');
  const sized = { scope: 'single-change', effort: 'hours', risk: 'low', rationale: 'one change' } as const;
  for (const r of await store.list()) await recordSizeCheck(store, r.id, sized);
  for (let i = 0; i < MAX_UNSIZED_PER_PERSON; i++) await submit('pat');
  assert.equal((await store.listBacklog()).length, 2 * MAX_UNSIZED_PER_PERSON + 1);

  const p = await portal({ smallWork: store });
  try {
    const r = await p.call(await p.signIn('pat'), 'POST', '/api/small-work', JSON.stringify({ repo: 'o/shop', title: 'A fix' }));
    assert.deepEqual([r.status, JSON.parse(r.text).error], [409, 'small_work_full']);
  } finally { p.close(); }
});

test('a small-work change writes only its own request, and one that cannot be written is never seen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'small-work-'));
  const request = (id: string, title = 'A fix'): SmallWorkRequest => ({ id, repo: 'o/r', title, productId: 'p', productSource: 'registered', status: 'triaged', inBacklog: true, createdAt: `2026-12-0${id.slice(1)}` });
  try {
    // From before each request had its own file.
    writeFileSync(join(dir, 'small-work.json'), JSON.stringify({ requests: [request('r1'), request('r2')] }));
    const store = new FileSmallWorkStore(dir);
    await Promise.all(['r4', 'r3', 'r5'].map((id) => store.put(request(id))));
    const files = () => Object.fromEntries(readdirSync(join(dir, 'small-work')).map((f) => [f, statSync(join(dir, 'small-work', f)).ino]));
    const before = files();
    await store.put(request('r1', 'Changed'));
    const { 'r1.json': own, ...others } = files();
    assert.ok(own);
    assert.deepEqual(others, before);
    const again = () => new FileSmallWorkStore(dir).list();
    assert.deepEqual((await again()).map((r) => [r.id, r.title]), [['r1', 'Changed'], ['r2', 'A fix'], ['r3', 'A fix'], ['r4', 'A fix'], ['r5', 'A fix']]);
    // A folder where the file should go: the write fails for anyone, root included.
    mkdirSync(join(dir, 'small-work', 'r6.json'));
    await assert.rejects(Promise.all([store.put(request('r6')), store.put(request('r6', 'Later'))]));
    assert.equal(await store.get('r6'), null);
    rmSync(join(dir, 'small-work', 'r6.json'), { recursive: true });
    assert.equal((await again()).length, 5);
    await assert.rejects(store.put(request('../r7')), /letters, digits/);
    writeFileSync(join(dir, 'small-work', 'r8.json'), '{');
    assert.throws(() => new FileSmallWorkStore(dir), /r8\.json cannot be read as JSON.*left unchanged/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
