import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { applyCaps } from '../src/qa-load/caps.ts';
import { checkAllowList } from '../src/qa-load/allowlist.ts';
import { LOAD_DEFAULTS } from '../src/qa-load/defaults.ts';
import { evaluateThresholds } from '../src/qa-load/evaluate.ts';
import { errorRate, percentile } from '../src/qa-load/metrics.ts';
import { runMode, runSuite } from '../src/qa-load/index.ts';
import { postSummary } from '../src/qa-load/post.ts';
import { COMMENT_MARKER, renderComment, toQaResultFragment } from '../src/qa-load/summary.ts';

async function withServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (url: string, hits: () => number) => Promise<void>,
): Promise<void> {
  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}/health`, () => hits);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

const fastDefaults = {
  ...LOAD_DEFAULTS,
  smoke: { vus: 1, duration_seconds: 1, requests: 5 },
  load: { vus: 2, duration_seconds: 0.4, requests: null },
  performance: { vus: 2, duration_seconds: 0.4, requests: null },
  request_timeout_ms: 1_000,
};

test('percentile and error rate are computed from samples', () => {
  assert.equal(percentile([10, 20, 30, 40, 50], 95), 50);
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  assert.equal(errorRate([
    { latency_ms: 1, ok: true, status: 200 },
    { latency_ms: 1, ok: false, status: 500 },
  ]), 0.5);
});

test('thresholds fail with the missed name and measured value', () => {
  const ev = evaluateThresholds(
    { latency_ms: { p50: 10, p95: 620, p99: 700 }, error_rate: 0.05 },
    { p95_ms: 500, error_rate: 0.01 },
  );
  assert.equal(ev.verdict, 'fail');
  assert.deepEqual(ev.missed.map((m) => m.name), ['p95_ms', 'error_rate']);
  assert.equal(ev.missed[0]?.measured, 620);
});

test('caps lower VUs, duration and rate and never exceed the hard limits', () => {
  const applied = applyCaps({ vus: 99, duration_seconds: 120, rps: 500 }, LOAD_DEFAULTS.caps);
  assert.equal(applied.vus, LOAD_DEFAULTS.caps.max_vus);
  assert.equal(applied.duration_seconds, LOAD_DEFAULTS.caps.max_duration_seconds);
  assert.equal(applied.rps, LOAD_DEFAULTS.caps.max_rps);
  assert.equal(applied.adjustments.length, 3);
});

test('allow-list refuses production and unknown hosts', () => {
  assert.equal(checkAllowList('https://preview.example.test/health', ['preview.example.test']).ok, true);
  assert.equal(checkAllowList('https://app.preview.example.test/', ['*.preview.example.test']).ok, true);
  const prod = checkAllowList('https://production.example.test/health', ['preview.example.test']);
  assert.equal(prod.ok, false);
  assert.match(prod.reason ?? '', /production|allow-list/);
  assert.equal(checkAllowList('https://production.example.test/health', ['production.example.test']).ok, true, 'accepted when it is on the list, as for the recorded environment');
  const unknown = checkAllowList('https://other.example.test/', ['preview.example.test']);
  assert.equal(unknown.ok, false);
});

test('smoke, load and performance against a preview endpoint report p95 and error rate', async () => {
  await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  }, async (url) => {
    const suite = await runSuite({
      target_url: url,
      allowed_hosts: ['127.0.0.1'],
      defaults: fastDefaults,
      head_sha: 'a'.repeat(40),
      repo: 'BeerCanLabs/bcl-fleet',
      pr: 47,
    });
    assert.equal(suite.verdict, 'pass');
    assert.deepEqual(suite.runs.map((r) => r.mode), ['smoke', 'load', 'performance']);
    for (const run of suite.runs) {
      assert.ok(run.request_count > 0);
      assert.equal(typeof run.latency_ms.p95, 'number');
      assert.equal(typeof run.error_rate, 'number');
      assert.equal(run.thresholds.p95_ms, LOAD_DEFAULTS.thresholds.p95_ms);
      assert.equal(run.verdict, 'pass');
    }
    const comment = renderComment(suite);
    assert.match(comment, /p95/);
    assert.match(comment, /Error rate/);
    assert.match(comment, /p95 threshold/);
    assert.match(comment, new RegExp(COMMENT_MARKER));
    const fragment = toQaResultFragment(suite);
    assert.deepEqual(fragment.checks, ['qa-load']);
    assert.equal(fragment.verdict, 'pass');
    assert.ok(fragment.criteria.some((c) => c.id === 'smoke-p95_ms' && c.result === 'pass'));
  });
});

test('p95 above threshold fails and names the measured value', async () => {
  await withServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200);
      res.end('slow');
    }, 40);
  }, async (url) => {
    const run = await runMode({
      target_url: url,
      mode: 'smoke',
      allowed_hosts: ['127.0.0.1'],
      defaults: fastDefaults,
      thresholds: { p95_ms: 10, error_rate: 0.01 },
    });
    assert.equal(run.verdict, 'fail');
    assert.equal(run.evaluation.missed[0]?.name, 'p95_ms');
    assert.ok((run.evaluation.missed[0]?.measured ?? 0) > 10);
    const comment = renderComment({
      target_url: url,
      runs: [run],
      verdict: 'fail',
    });
    assert.match(comment, /p95 latency/);
    assert.match(comment, /exceeded 10ms/);
  });
});

test('error rate above threshold fails', async () => {
  await withServer((_req, res) => {
    res.writeHead(500);
    res.end('nope');
  }, async (url) => {
    const run = await runMode({
      target_url: url,
      mode: 'smoke',
      allowed_hosts: ['127.0.0.1'],
      defaults: fastDefaults,
    });
    assert.equal(run.verdict, 'fail');
    assert.ok(run.evaluation.missed.some((m) => m.name === 'error_rate'));
    assert.equal(run.error_rate, 1);
  });
});

test('a host off the allow-list is blocked and sends no requests', async () => {
  let called = 0;
  const run = await runMode({
    target_url: 'https://production.example.test/health',
    mode: 'load',
    allowed_hosts: ['preview.example.test'],
    fetchImpl: (async () => {
      called += 1;
      return new Response('no');
    }) as typeof fetch,
  });
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.request_count, 0);
  assert.equal(called, 0);
});

test('requested load above the caps is lowered in the summary', async () => {
  await withServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  }, async (url) => {
    const run = await runMode({
      target_url: url,
      mode: 'load',
      allowed_hosts: ['127.0.0.1'],
      defaults: { ...fastDefaults, load: { vus: 2, duration_seconds: 0.3, requests: null } },
      vus: 99,
      duration_seconds: 0.3,
      rps: 500,
    });
    assert.equal(run.vus, LOAD_DEFAULTS.caps.max_vus);
    assert.ok(run.adjustments.some((a) => a.field === 'vus' && a.applied === LOAD_DEFAULTS.caps.max_vus));
    assert.ok(run.adjustments.some((a) => a.field === 'rps'));
  });
});

test('postSummary creates then updates the marked pull request comment', async () => {
  const calls: Array<{ url: string; method: string }> = [];
  let stored: { id: number; body: string; html_url: string } | null = null;
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (method === 'GET') {
      return new Response(JSON.stringify(stored ? [stored] : []), { status: 200 });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as { body: string };
    stored = { id: 9, body: body.body, html_url: 'https://github.com/BeerCanLabs/bcl-fleet/pull/47#issuecomment-9' };
    return new Response(JSON.stringify(stored), { status: method === 'POST' ? 201 : 200 });
  }) as typeof fetch;

  const first = await postSummary({
    repo: 'BeerCanLabs/bcl-fleet',
    pr: 47,
    body: `<!-- ${COMMENT_MARKER}: {} -->\n## Tessa load checks\n`,
    token: 'memory-only',
    fetchImpl,
    apiBase: 'https://api.github.test',
  });
  assert.equal(first.updated, false);
  const second = await postSummary({
    repo: 'BeerCanLabs/bcl-fleet',
    pr: 47,
    body: `<!-- ${COMMENT_MARKER}: {} -->\n## Tessa load checks\nupdated\n`,
    token: 'memory-only',
    fetchImpl,
    apiBase: 'https://api.github.test',
  });
  assert.equal(second.updated, true);
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1);
  assert.equal(calls.filter((c) => c.method === 'PATCH').length, 1);
});
