// Tessa tests the test environment Thanos deployed (#111). Uses the local cloud fake and a real Chromium.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateEnvironment, writeEnvironment } from '../../thanos/src/record.ts';
import { apply } from '../../thanos/src/provision.ts';
import { deploy } from '../../thanos/src/deploy.ts';
import { destroy as destroyLocal } from '../../thanos/src/provision.ts';
import { localStopHosting } from '../../thanos/src/local.ts';
import { localDir } from '../../thanos/src/record.ts';
import { runTessaOnEnvironment } from '../src/environment.ts';
import { setupTessa } from '../src/setup.ts';

const SHA = 'c'.repeat(40);
const sample = join(import.meta.dirname, '..', '..', 'thanos', 'sample-product');
const story = readFileSync(join(import.meta.dirname, '..', 'fixtures', 'story-notes.md'), 'utf8');

async function product(dir: string) {
  const { record } = validateEnvironment({ product: 'notes', cloud: 'local', environment: 'test' });
  await writeEnvironment(dir, record!);
  return record!;
}

function run(dir: string, head = SHA) {
  return runTessaOnEnvironment({ stateDir: dir, product: 'notes', storyMarkdown: story, story: 1, repo: 'BeerCanLabs/bcl-fleet', pr: 1, head_sha: head, artifact_dir: join(dir, 'artifacts') });
}

test('Tessa setup installs (or finds) the Playwright browser, checks it launches, and records it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tessa-setup-'));
  const r = await setupTessa(dir, { install: false });
  assert.equal(r.launches, true, r.reason);
  const saved = JSON.parse(readFileSync(join(dir, 'tessa', 'setup.json'), 'utf8'));
  assert.equal(saved.launches, true);
});

test('no environment, no deployment, or a failed deploy: Tessa fails and says why', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tessa-env-'));
  let out = await run(dir);
  assert.equal(out.result.overall, 'fail');
  assert.match(out.environment.reason!, /no test environment is recorded for product notes/);
  await product(dir);
  out = await run(dir);
  assert.match(out.environment.reason!, /no deployment by Thanos is recorded/);
  mkdirSync(join(dir, 'environments', 'notes', 'deployments'), { recursive: true });
  writeFileSync(join(dir, 'environments', 'notes', 'deployments', 'test.json'), JSON.stringify({ product: 'notes', environment: 'test', cloud: 'local', url: null, sha: SHA, status: 'failed', reason: 'health check failed' }));
  out = await run(dir);
  assert.match(out.environment.reason!, /last deploy .* failed: health check failed/);
  assert.ok(out.result.criteria.every((c) => c.result === 'fail'));
  assert.match(out.comment, /Not tested: the last deploy/);
});

test('Tessa runs browser checks and the database integration check against the environment Thanos deployed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tessa-env-'));
  const env = await product(dir);
  await apply(dir, env);
  try {
    const d = await deploy({ stateDir: dir, env, sha: SHA, buildDir: sample });
    assert.equal(d.status, 'deployed', d.reason);
    const stale = await run(dir, 'd'.repeat(40));
    assert.equal(stale.result.overall, 'fail');
    assert.match(stale.environment.reason!, /runs c{40}, not the pull request head d{40}/);

    const out = await run(dir);
    assert.equal(out.environment.status, 'tested');
    assert.equal(out.environment.url, d.url);
    assert.equal(out.result.overall, 'pass', JSON.stringify(out.result.criteria, null, 1));
    assert.deepEqual(out.result.criteria.map((c) => c.id), ['AC1', 'AC2', 'INT-DB']);
    assert.match(out.comment, /Thanos-deployed test environment: \*\*pass\*\*/);

    // Data written in one deploy is still there after the next deploy: it lives in the environment database.
    const d2 = await deploy({ stateDir: dir, env, sha: 'e'.repeat(40), buildDir: sample });
    assert.equal(d2.status, 'deployed');
    const notes = await (await fetch(new URL('/api/notes', d2.url!))).json() as { notes: Array<{ text: string }> };
    assert.ok(notes.notes.some((n) => n.text.startsWith('tessa-integration-')), 'notes persist across deploys');
  } finally {
    await destroyLocal(dir, env);
  }
});

test('a build whose database is unreachable is recorded as a failed deploy, and Tessa does not pass it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tessa-env-'));
  const env = await product(dir);
  await apply(dir, env);
  const broken = mkdtempSync(join(tmpdir(), 'broken-build-'));
  // Same website, but it ignores its database: health says unreachable and nothing is stored.
  writeFileSync(join(broken, 'server.ts'), [
    "import { createServer } from 'node:http';",
    "createServer((req, res) => {",
    "  if (req.url === '/health') { res.writeHead(503, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ status: 'unhealthy', database: 'unreachable' })); }",
    "  if (req.url === '/api/notes') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ notes: [] })); }",
    "  res.writeHead(200, { 'content-type': 'text/html' });",
    "  res.end('<h1>Notes board</h1><form method=\"post\" action=\"/notes\"><input name=\"text\" id=\"note-text\"><button type=\"submit\" id=\"add-note\">Add note</button></form>');",
    "}).listen(Number(process.env.PORT), '127.0.0.1');",
  ].join('\n'));
  try {
    const d = await deploy({ stateDir: dir, env, sha: SHA, buildDir: broken });
    assert.equal(d.status, 'failed');
    assert.equal(d.database?.reachable, false);
    const out = await run(dir);
    assert.equal(out.result.overall, 'fail');
    assert.match(out.environment.reason!, /failed: the deployed build answers, but its database is not reachable/);
  } finally {
    await destroyLocal(dir, env);
    rmSync(broken, { recursive: true, force: true });
  }
});

test('integration check fails when the app answers but does not keep what the UI writes', async () => {
  const { integrationCheck } = await import('../src/environment.ts');
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ database: 'reachable' })); }
    if (req.url === '/api/notes') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ notes: [] })); }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<form method="post" action="/notes"><input name="text"><button type="submit">Add note</button></form><h1>Notes board</h1>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  try {
    const r = await integrationCheck('http://127.0.0.1:' + port + '/', { allowed_hosts: ['127.0.0.1'], allow_private_network: true });
    assert.equal(r.result, 'fail');
    assert.ok(r.evidence.some((e) => /not read back from the API/.test(e)), r.evidence.join('; '));
  } finally {
    server.close();
  }
});

test('review #116: Tessa fails when the running build reports a different commit than the pull request head, even if the record names the head', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tessa-stale-'));
  const env = await product(dir);
  await apply(dir, env);
  const { spawn } = await import('node:child_process');
  let other: ReturnType<typeof spawn> | undefined;
  try {
    const d = await deploy({ stateDir: dir, env, sha: SHA, buildDir: sample });
    assert.equal(d.status, 'deployed', d.reason);
    // Stop only the deployed build. The environment, its PostgreSQL database and the stored build (with its
    // installed dependencies) stay, so another build can run on the same URL while the record still names the head.
    await localStopHosting(dir, env);
    const port = new URL(d.url!).port;
    const local = localDir(dir, env.product, env.environment);
    const pg = JSON.parse(readFileSync(join(local, 'pg.json'), 'utf8')) as { port: number; password: string };
    other = spawn(process.execPath, ['server.ts'], { cwd: join(local, 'current'), stdio: 'ignore', env: { ...process.env, PORT: port, HOST: '127.0.0.1', DB_HOST: '127.0.0.1', DB_PORT: String(pg.port), DB_NAME: 'app', DB_USER: 'app', DB_PASSWORD: pg.password, BUILD_SHA: 'f'.repeat(40) } });
    let health: { sha?: string } | undefined;
    for (let i = 0; i < 40 && !health; i++) {
      try { const r = await fetch(new URL('/health', d.url!)); if (r.ok) health = await r.json() as { sha?: string }; } catch { /* not up yet */ }
      if (!health) await new Promise((r) => setTimeout(r, 250));
    }
    assert.equal(health?.sha, 'f'.repeat(40), 'the other build is running on the environment URL and reports its own commit');
    const out = await run(dir);
    assert.equal(out.result.overall, 'fail');
    assert.match(out.environment.reason!, /running build reports commit f{40}, not the pull request head c{40}/);
  } finally {
    other?.kill('SIGTERM');
    await destroyLocal(dir, env);
  }
});

test('the recorded environment is tested whatever its name: a production name or address is not a reason to refuse it', async () => {
  for (const name of ['prod', 'production']) {
    const dir = mkdtempSync(join(tmpdir(), 'tessa-prod-'));
    const { record: env } = validateEnvironment({ product: 'notes', cloud: 'local', environment: name });
    await writeEnvironment(dir, env!);
    await apply(dir, env!);
    try {
      assert.equal((await deploy({ stateDir: dir, env: env!, sha: SHA, buildDir: sample })).status, 'deployed');
      if (name === 'prod') {
        // Browser checks and the integration check really run.
        const out = await run(dir);
        assert.equal(out.environment.status, 'tested', out.environment.reason);
        assert.equal(out.result.overall, 'pass', JSON.stringify(out.result.criteria, null, 1));
      }
      // Stating production: true still refuses it.
      const stated = await runTessaOnEnvironment({ stateDir: dir, product: 'notes', storyMarkdown: story, story: 1, repo: 'BeerCanLabs/bcl-fleet', pr: 1, head_sha: SHA, artifact_dir: join(dir, 'artifacts'), production: true });
      assert.equal(stated.environment.status, 'not-tested');
      assert.match(stated.environment.reason!, /declared production/);
    } finally {
      await destroyLocal(dir, env!);
    }
  }
});

test('a production-looking address is accepted from the recorded environment only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tessa-prod-'));
  const { record: env } = validateEnvironment({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'live', credentialRef: 'env:NOT_SET', allowedFrom: ['203.0.113.7'] });
  await writeEnvironment(dir, env!);
  mkdirSync(join(dir, 'environments', 'notes', 'deployments'), { recursive: true });
  for (const [name, url] of [['live', 'http://app.prod.example.invalid/'], ['pr-7', 'http://pr-7.prod.example.invalid/'], ['prod', 'http://other.example.invalid/']] as const) {
    writeFileSync(join(dir, 'environments', 'notes', 'deployments', `${name}.json`), JSON.stringify({ product: 'notes', environment: name, cloud: 'aws', url, sha: SHA, status: 'deployed' }));
  }
  const on = (environment?: string) => runTessaOnEnvironment({ stateDir: dir, product: 'notes', environment, storyMarkdown: story, story: 1, repo: 'BeerCanLabs/bcl-fleet', pr: 1, head_sha: SHA, artifact_dir: join(dir, 'artifacts') });
  for (const recorded of [undefined, 'live']) assert.match((await on(recorded)).environment.reason!, /does not answer$/, 'it was asked, not refused');
  assert.match((await on('pr-7')).environment.reason!, /address is refused: .*looks like production/);
  assert.match((await on('prod')).environment.reason!, /address is refused: .*declared production/);
});
