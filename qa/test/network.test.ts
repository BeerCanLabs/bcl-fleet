// Which addresses Tessa may connect to, from the browser and from this process (process/qa-browser.md, "Safety").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addressRefusal, guardedGet, resolveHost } from '../src/network.ts';
import { startGuardProxy } from '../src/guard.ts';
import { integrationCheck } from '../src/environment.ts';
import { runBrowserChecks } from '../src/runner.ts';
import { githubPoster } from '../src/github.ts';

const NEVER = ['169.254.169.254', '169.254.170.2', '100.100.100.200', '168.63.129.16', '0.0.0.0', 'fe80::1', 'fd00:ec2::254',
  '::', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe', '2002:a9fe:a9fe::1', '224.0.0.1'];
const PRIVATE = ['127.0.0.1', '127.9.9.9', '10.0.0.5', '172.16.1.1', '192.168.1.1', '100.64.0.1', '::1', 'fd12:3456::1', '::ffff:10.0.0.1'];

test('link-local and metadata addresses are refused even when private addresses are allowed', () => {
  for (const a of NEVER) assert.ok(addressRefusal(a, true), a);
});

test('private addresses are refused unless the run allows them; public ones are not refused', () => {
  for (const a of PRIVATE) {
    assert.ok(addressRefusal(a, false), a);
    assert.equal(addressRefusal(a, true), undefined, a);
  }
  for (const a of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', '172.32.0.1']) assert.equal(addressRefusal(a, false), undefined, a);
});

test('a listed name that resolves to a private address is refused, and so is a metadata name', async () => {
  const local = await resolveHost('localhost', { allowed_hosts: ['localhost'] });
  assert.equal(local.ok, false);
  assert.equal((await resolveHost('localhost', { allowed_hosts: ['localhost'], allow_private_network: true })).ok, true);
  const meta = await resolveHost('metadata.google.internal', { allowed_hosts: ['metadata.google.internal'], allow_private_network: true });
  assert.equal(meta.ok, false);
});

test('a browser run is blocked for a metadata or private target, even when it is on the allow-list', async () => {
  const story = readFileSync(new URL('../fixtures/story-pass.md', import.meta.url), 'utf8');
  for (const [url, host, reason] of [
    ['http://169.254.169.254/latest/', '169.254.169.254', /link-local/],
    ['http://[::ffff:169.254.169.254]/', '::ffff:a9fe:a9fe', /link-local/],
    ['http://127.0.0.1:9/', '127.0.0.1', /private or loopback/],
    ['http://localhost:9/', 'localhost', /private or loopback/],
  ] as const) {
    const result = await runBrowserChecks({
      repo: 'o/r', pr: 1, head_sha: 'a'.repeat(40), storyMarkdown: story, target_url: url, target_kind: 'preview', allowed_hosts: [host],
      artifact_dir: mkdtempSync(join(tmpdir(), 'qa-net-')), check_timeout_seconds: 5, run_timeout_seconds: 10,
    });
    assert.equal(result.verdict, 'blocked', url);
    assert.match(result.blocked_reason ?? '', reason, url);
  }
});

async function server(handler: Parameters<typeof createServer>[1], host = '127.0.0.1') {
  const s = createServer(handler);
  await new Promise<void>((r) => s.listen(0, host, r));
  return { url: `http://${host}:${(s.address() as { port: number }).port}`, close: () => { s.closeAllConnections(); s.close(); } };
}

test('a request from this process does not follow a redirect off the allow-list', async () => {
  let hits = 0;
  const outside = await server((_q, res) => { hits++; res.end('x'); }, '127.0.0.2');
  const front = await server((_q, res) => { res.writeHead(302, { location: `${outside.url}/x` }); res.end(); });
  try {
    await assert.rejects(guardedGet(front.url, { allowed_hosts: ['127.0.0.1'], allow_private_network: true }), /127\.0\.0\.2 is not on the allow-list/);
    assert.equal(hits, 0);
  } finally { front.close(); outside.close(); }
});

test('the integration check requests and writes nothing on a target the rule refuses', async () => {
  let hits = 0;
  const app = await server((_q, res) => { hits++; res.writeHead(200, { 'content-type': 'text/html' }); res.end('<form><input name="text"><button type="submit">Add</button></form>'); });
  try {
    const cases = [
      {},
      { allowed_hosts: ['127.0.0.1'] },
      { allowed_hosts: ['example.test'], allow_private_network: true },
      { allowed_hosts: ['127.0.0.1'], allow_private_network: true, production: true },
      { allowed_hosts: ['127.0.0.1'], allow_private_network: true, api_path: '//127.0.0.2/api' },
    ];
    for (const opts of cases) {
      const r = await integrationCheck(app.url, opts);
      assert.equal(r.result, 'fail');
      assert.match(r.evidence.join('; '), /refused, nothing was requested or written/, JSON.stringify(opts));
    }
    assert.equal(hits, 0);
  } finally { app.close(); }
});

test('the guard proxy records a refused origin without its path or query, and will not proxy to itself', async () => {
  const proxy = await startGuardProxy({ allowed_hosts: ['127.0.0.1'], allow_private_network: true });
  try {
    const port = Number(new URL(proxy.url).port);
    const { request } = await import('node:http');
    const via = (target: string) => new Promise<number>((done, fail) => {
      request({ host: '127.0.0.1', port, path: target, agent: false }, (res) => { res.resume(); done(res.statusCode ?? 0); }).on('error', fail).end();
    });
    assert.equal(await via('http://example.test/a?session=abc'), 403);
    assert.equal(await via(`${proxy.url}/again`), 403);
    assert.deepEqual(proxy.refused, [
      'GET http://example.test refused before sending: host example.test is not on the allow-list',
      `GET ${proxy.url} refused before sending: the guard proxy itself`,
    ]);
  } finally { await proxy.close(); }
});

test('a GitHub call that gets no answer fails after its timeout', async (t) => {
  const real = globalThis.fetch;
  const token = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'not-a-real-token';
  t.after(() => {
    globalThis.fetch = real;
    if (token === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = token;
  });
  globalThis.fetch = ((_url: unknown, init?: RequestInit) => new Promise((_done, fail) => {
    init?.signal?.addEventListener('abort', () => fail(init.signal!.reason));
  })) as typeof fetch;
  const poster = githubPoster(50);
  const calls = [() => poster.list('o/r', 1), () => poster.create('o/r', 1, 'b'), () => poster.update('o/r', 2, 'b')];
  // The abort timer does not keep the process alive on its own.
  const alive = setTimeout(() => {}, 10_000);
  t.after(() => clearTimeout(alive));
  for (const call of calls) await assert.rejects(call(), { name: 'TimeoutError' });
});

test('reading comments carries on after one temporary GitHub error; posting is never sent twice', async (t) => {
  const real = globalThis.fetch;
  const token = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'not-a-real-token';
  t.after(() => {
    globalThis.fetch = real;
    if (token === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = token;
  });
  const cut = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('[{')); c.error(new TypeError('terminated')); } }));
  for (const fault of [() => new Response('', { status: 502 }), () => { throw new TypeError('fetch failed'); }, cut]) {
    const sent: string[] = [];
    let faults = 1;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push(init?.method ?? 'GET');
      return faults-- > 0 ? fault() : Response.json([{ id: 5, body: 'b' }]);
    }) as typeof fetch;
    assert.deepEqual(await githubPoster().list('o/r', 1), [{ id: 5, body: 'b' }]);
    assert.deepEqual(sent, ['GET', 'GET']);
    for (const write of [() => githubPoster().create('o/r', 1, 'b'), () => githubPoster().update('o/r', 5, 'b')]) {
      sent.length = 0;
      faults = 1;
      await assert.rejects(write());
      assert.equal(sent.length, 1);
    }
  }
});

test('waiting for the next try ends at the time limit', async (t) => {
  const real = globalThis.fetch;
  const token = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'not-a-real-token';
  t.after(() => {
    globalThis.fetch = real;
    if (token === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = token;
  });
  globalThis.fetch = (async () => new Response('', { status: 503 })) as typeof fetch;
  const started = Date.now();
  await assert.rejects(githubPoster(300).list('o/r', 1), { name: 'TimeoutError' });
  assert.ok(Date.now() - started < 900);
});
