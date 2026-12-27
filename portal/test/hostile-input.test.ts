// One request must not hold up the portal for everyone else: the largest bodies the portal accepts, shaped to be
// slow to scan or parse, are answered while the health check keeps answering in under a second.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findSecrets } from '../src/secrets/detect.ts';
import { submitSmallWork } from '../src/triage/triage.ts';
import { parseLimitedYaml } from '../src/limited-yaml.ts';
import { InMemorySmallWorkStore } from '../src/triage/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';

const LIMIT_MS = 1000;
const rep = (s: string, n: number) => s.repeat(Math.ceil(n / s.length)).slice(0, n);

// ---- Secret shapes: the same answers as the patterns the portal used before, in linear time.

const OLD_JWT = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/;
const OLD_URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i;
const kinds = (v: string) => findSecrets(v).map((h) => h.kind);

test('known token and credential URL samples are still detected', () => {
  // Built from parts so this file holds nothing that looks like a secret.
  const jwt = ['ey' + 'JhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'c2lnbmF0dXJlLXZhbHVl'].join('.');
  for (const s of [jwt, `token: ${jwt}`, `"${jwt}"`, `bearer-${jwt}`, `a.b.${jwt}`, `${jwt}.tail`]) {
    assert.ok(kinds(s).includes('jwt'), `not detected: ${s.slice(0, 12)}`);
  }
  const url = (scheme: string) => `${scheme}://user:${'pass' + 'word'}@host/x`;
  for (const s of [url('https'), url('postgres'), url('mongodb+srv'), `see ${url('amqp')}`, `x.${url('HTTP')}`, `9-${url('redis')}`,
    `${'s'.repeat(60)}://user:${'pass' + 'word'}@host`]) {
    assert.ok(kinds(s).includes('credential-url'), `not detected: ${s.slice(0, 12)}`);
  }
  for (const s of ['https://host:8080/path', 'eyJ short.a.b', 'http://host/a:b@c', 'plain text', 'user:pw@host']) {
    assert.deepEqual(kinds(s), [], s);
  }
});

test('the token and credential URL checks agree with the earlier patterns on random text', () => {
  let seed = 7;
  const next = (n: number) => { // mulberry32
    let t = (seed = (seed + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const bits = ['eyJ', 'abcdefghij', 'abcdefghijk', '.', '-', '_', ' ', ':', '://', '@', '/', 'http', 'a', '9', '+', '\n', '-----------', 'é'];
  // Near misses and hits: a matching shape with a few pieces swapped, dropped or added.
  const shapes = [['eyJ', 'abcdefghij', '.', 'abcdefghijk', '.', 'abcdefghij'], ['http', '://', 'a', ':', 'abcdefghij', '@']];
  let hits = 0;
  for (let i = 0; i < 40_000; i++) {
    const parts = [bits[next(bits.length)]!, ...shapes[next(2)]!, bits[next(bits.length)]!];
    for (let j = next(4); j > 0; j--) parts.splice(next(parts.length), next(2), bits[next(bits.length)]!);
    const s = parts.join('');
    const got = kinds(s);
    assert.equal(got.includes('jwt'), OLD_JWT.test(s), JSON.stringify(s));
    assert.equal(got.includes('credential-url'), OLD_URL.test(s), JSON.stringify(s));
    hits += got.length;
  }
  assert.ok(hits > 5000, `only ${hits} hits: the sample does not exercise the patterns`);
});

test('scanning the largest accepted text takes linear time', () => {
  for (const unit of ['-eyJ', '.eyJaaaaaaaaaa', 'a.', 'a-', 'a://', 'a://b:', '://a:', 'eyJ', 'sk-', 'xoxb-', '-----BEGIN ', '?sig=', 'ghp_']) {
    const started = performance.now();
    findSecrets(rep(unit, 500_000));
    const ms = performance.now() - started;
    assert.ok(ms < 500, `${JSON.stringify(unit)} took ${Math.round(ms)} ms`);
  }
});

test('a small-work request over the length limits is refused before it is scanned', async () => {
  const deps = { registry: new InMemoryProductRegistry(), store: new InMemorySmallWorkStore() };
  const secret = 'https://user:' + 'password@host/';
  await assert.rejects(() => submitSmallWork(deps, { repo: 'o/r', title: rep(secret, 100_000) }), { code: 'request_invalid' });
  await assert.rejects(() => submitSmallWork(deps, { repo: 'o/r', title: 'ok', body: rep(secret, 100_000) }), { code: 'request_invalid' });
  await assert.rejects(() => submitSmallWork(deps, { repo: 'o/r', title: secret }), { code: 'secret_rejected' });
  assert.equal((await deps.store.list()).length, 0);
});

// ---- The running portal, in its own process so a held-up event loop is seen from outside.

let child: ChildProcess;
let base = '';
let cookie = '';
let dir = '';

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); });
});

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'portal-hostile-'));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PORTAL_PORT: String(port), PORTAL_DATA_DIR: dir, PORTAL_DEV_TYPED_LOGIN: '1' };
  for (const k of ['PORTAL_FACTORY_URL', 'PORTAL_PUBLIC_URL', 'NODE_TEST_CONTEXT', 'ADDON_BASE_PATH', 'PORTAL_BASE_PATH']) delete env[k];
  child = spawn(process.execPath, [new URL('../src/server.ts', import.meta.url).pathname], { env, stdio: 'ignore' });
  for (let i = 0; ; i++) {
    try { if ((await fetch(base + '/healthz')).ok) break; } catch { /* starting */ }
    if (i > 200) throw new Error('the portal did not start');
    await new Promise((r) => setTimeout(r, 50));
  }
  const login = await fetch(base + '/auth/login', {
    method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ principal: 'pat.po' }),
  });
  cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
  const made = await post('/api/products', { name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl.lee', pm: 'pat.po' });
  assert.equal(made, 201);
});

after(() => {
  child?.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

const post = async (path: string, body: unknown, method = 'POST') => {
  const res = await fetch(base + path, {
    method, headers: { cookie, 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(8_000),
  });
  await res.arrayBuffer();
  return res.status;
};

/** Sends one request and keeps asking for the health check until it is answered. Returns the slowest health answer. */
async function slowestHealthDuring(path: string, body: unknown, method = 'POST'): Promise<{ worst: number; status: number }> {
  let done = false;
  const sent = post(path, body, method).catch(() => 0).finally(() => { done = true; });
  let worst = 0;
  do {
    const started = performance.now();
    try {
      const res = await fetch(base + '/healthz', { signal: AbortSignal.timeout(8_000) });
      await res.arrayBuffer();
      assert.equal(res.status, 200);
    } catch { /* counted by its time */ }
    worst = Math.max(worst, performance.now() - started);
    await new Promise((r) => setTimeout(r, 5));
  } while (!done);
  return { worst, status: await sent };
}

const N = 500_000;
const fm = (yaml: string) => `---\n${yaml}\n---\nbody`;
const manyKeys = Array.from({ length: 40_000 }, (_, i) => `k${i}: 1`).join('\n');
const yamlShapes: Record<string, string> = {
  'many keys': manyKeys,
  'nested maps': rep('{', N), 'nested lists': rep('[', N), 'nested keys': rep('? ', N), 'quotes': rep('"', N), 'quoted words': rep("'a' ", N),
  'anchors': rep('&a ', N), 'tags': rep('!a ', N), 'nested maps within the size limit': rep('{', 130_000),
  'a few thousand nested maps': rep('{', 5_000), 'a few thousand nested lists': rep('[', 5_000), 'nested dashes': rep('- ', 5_000),
  'nested indentation': Array.from({ length: 400 }, (_, i) => ' '.repeat(i) + 'a:').join('\n'),
  'quotes within the size limit': rep('"', 130_000), 'anchors within the size limit': rep('&a ', 130_000),
};
const nestedJson = `{"title":${'['.repeat(240_000)}${']'.repeat(240_000)},"repo":"o/r"}`;

const ready = '/api/products/widget-shop/ready';
const cases: Array<[string, string, unknown, string?]> = [
  ['small-work title of token starts', '/api/small-work', { repo: 'o/r', title: rep('-eyJ', N) }],
  ['small-work body of scheme starts', '/api/small-work', { repo: 'o/r', title: 'x', body: rep('a.', N) }],
  ['small-work with deeply nested JSON', '/api/small-work', nestedJson],
  ...Object.entries(yamlShapes).flatMap(([name, yaml]) => [
    [`ready story: ${name}`, ready, { stories: [{ markdown: fm(yaml) }] }],
    [`ready map: ${name}`, ready, { stories: [{ header: { kind: 'story' }, map: yaml }] }],
  ] as Array<[string, string, unknown]>),
  ['ready with many slow stories', ready, { stories: Array.from({ length: 8 }, () => ({ markdown: fm(rep('{', 60_000)), epic: fm(rep('{', 1_000)) })) }],
  ['ready with very many stories', ready, { stories: Array.from({ length: 120_000 }, () => ({})) }],
  ['ready criteria of open brackets', ready, { stories: [{ header: { kind: 'story', acceptance_criteria: [{ id: 'AC1', then: rep('<', N) }] } }] }],
  ['ready map with very many slices', ready, { stories: [{ header: { kind: 'story' }, map: { kind: 'epic-map', slices: Array.from({ length: 20_000 }, (_, i) => ({ id: `s${i}` })) } }] }],
  ['proposal PRD: nested maps', '/api/products/widget-shop/grooming/propose', { prd: fm(rep('{', N)) }],
  ['proposal PRD: many keys', '/api/products/widget-shop/grooming/propose', { prd: fm(manyKeys) }],
  ['submitted PRD: nested maps', '/portal-api/products/widget-shop/prd', { prd: fm(rep('{', 390_000)) }],
  ['submitted PRD of token starts', '/portal-api/products/widget-shop/prd', { prd: rep('-eyJ', 390_000) }],
  ['product config of token starts', '/api/products/widget-shop/config', { review: { note: rep('-eyJ', N) } }, 'PUT'],
  ['registration of scheme starts', '/api/products', { name: rep('a.', N), repos: ['o/r'], techLead: 'a', pm: 'pat.po' }],
];

for (const [name, path, body, method] of cases) {
  test(`the health check answers in under a second during: ${name}`, { timeout: 30_000 }, async () => {
    const { worst, status } = await slowestHealthDuring(path, body, method);
    assert.equal(child.exitCode ?? child.signalCode, null, 'the portal stopped');
    assert.ok(worst < LIMIT_MS, `the health check took ${Math.round(worst)} ms`);
    assert.ok(status >= 200 && status < 500, `answered ${status}`);
  });
}

test('nesting is refused before the parser runs, so the stack is never close to its end', () => {
  for (const text of [rep('{', 100_000), rep('[', 100_000), rep('- ', 5_000), rep('? ', 5_000), 'a: ' + rep('? ', 5_000), ' '.repeat(400) + 'a: 1']) {
    assert.throws(() => parseLimitedYaml(text), (err: Error & { cause?: unknown }) => err.message === 'the document nests too deeply' && err.cause === undefined);
  }
  assert.deepEqual(parseLimitedYaml('a:\n  - b: [1, {c: 2}]\n'), { a: [{ b: [1, { c: 2 }] }] });
});

test('several hostile requests at once still leave the health check answering', { timeout: 60_000 }, async () => {
  const all = await Promise.all([
    slowestHealthDuring('/api/small-work', { repo: 'o/r', title: rep('-eyJ', N) }),
    slowestHealthDuring(ready, { stories: [{ markdown: fm(manyKeys) }] }),
    slowestHealthDuring(ready, { stories: [{ markdown: fm(rep('{', 60_000)) }] }),
  ]);
  for (const r of all) assert.ok(r.worst < LIMIT_MS, `the health check took ${Math.round(r.worst)} ms`);
});
