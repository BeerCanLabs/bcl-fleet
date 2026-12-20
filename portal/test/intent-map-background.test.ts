// The running Product Portal updates Intent Map to the latest BeerCanLabs/intent-map main on its own
// (docs/it/install-path.md, "Intent Map as a core skill, and how it updates automatically"). The portal runs as
// its own process; the factory and the intent-map source are local. No command is run while the portal runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { archieAgentIdFromEnv } from '../src/intake/factory-archie.ts';
import { intentMapFromResult } from '../src/intake/archie-result.ts';

type Call = { method: string; path: string; auth: string; body: unknown };

interface FactoryOpts { wakeStatus?: number; wakeState?: string; noRunId?: boolean }

async function fakeFactory(opts: FactoryOpts = {}) {
  const codes = new Map<string, { challenge: string; redirect: string }>();
  const tokens = new Set<string>();
  const calls: Call[] = [];
  const runs = new Map<string, Record<string, unknown>>();
  let n = 0;
  const server = createServer(async (req, res) => {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const url = new URL(req.url ?? '/', base);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = '';
    for await (const c of req) raw += c;
    if (url.pathname === '/.well-known/oauth-protected-resource') return json(200, { resource: base + '/api', authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, { issuer: base, authorization_endpoint: base + '/authorize', token_endpoint: base + '/token', registration_endpoint: base + '/api/v1/auth/register' });
    }
    if (url.pathname === '/api/v1/auth/register' && req.method === 'POST') return json(201, { client_id: 'mcpc_portal' });
    if (url.pathname === '/authorize') {
      const back = new URL(url.searchParams.get('redirect_uri')!);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      const code = 'code-' + Math.random().toString(36).slice(2);
      codes.set(code, { challenge: url.searchParams.get('code_challenge')!, redirect: url.searchParams.get('redirect_uri')! });
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(raw);
      const code = form.get('code') ?? '';
      const entry = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || entry.challenge !== challenge) return json(400, { error: 'invalid_grant' });
      n += 1;
      const t = 'tok-' + n;
      tokens.add(t);
      return json(200, { access_token: t, refresh_token: 'rt-' + n, expires_in: 600 });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (url.pathname === '/api/v1/whoami') {
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      return json(200, { actor: 'user:pat.po', roles: [] });
    }
    const wake = url.pathname.match(/^\/api\/v1\/agents\/([^/]+)\/wake$/);
    if (wake && req.method === 'POST') {
      calls.push({ method: 'POST', path: url.pathname, auth: bearer, body: raw ? JSON.parse(raw) : null });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      if (opts.wakeStatus && opts.wakeStatus !== 202) return json(opts.wakeStatus, { error: 'refused' });
      const runId = 'run-' + calls.filter((c) => c.method === 'POST').length;
      const run = { runId, agentId: wake[1], state: opts.wakeState ?? 'STARTING' };
      runs.set(runId, { ...run, state: 'WORKING' });
      return json(202, opts.noRunId ? { agentId: wake[1] } : run);
    }
    const get = url.pathname.match(/^\/api\/v1\/runs\/([^/]+)$/);
    if (get && req.method === 'GET') {
      calls.push({ method: 'GET', path: url.pathname, auth: bearer, body: null });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      const run = runs.get(get[1]!);
      return run ? json(200, run) : json(404, { error: 'not_found' });
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return { server, url, calls, runs };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

async function freePort(): Promise<number> {
  return new Promise<number>((resolve) => {
    const p = createServer();
    p.listen(0, '127.0.0.1', () => { const n = (p.address() as AddressInfo).port; p.close(() => resolve(n)); });
  });
}

async function factorySignIn(base: string): Promise<string> {
  const start = await fetch(base + '/auth/factory/start?returnTo=%2Fui%2Fproducts', { redirect: 'manual' });
  const login = cookieOf(start, 'portal_login');
  const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const cb = new URL(auth.headers.get('location')!);
  const back = await fetch(base + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: login } });
  const session = cookieOf(back, 'portal_session');
  assert.ok(session, 'factory sign-in creates a portal session');
  return session;
}

async function register(base: string, cookie: string) {
  const reg = await fetch(base + '/portal-api/products', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Pantry List', repos: ['example-org/pantry-list'], techLead: 'user:pat.po', pm: 'user:pat.po',
      team: [{ id: 'user:pat.po', role: 'product_owner' }],
    }),
  });
  assert.ok(reg.status < 300, 'product registered: ' + reg.status);
}

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const SKILL = fileURLToPath(new URL('../../skills/intent-map/', import.meta.url));
const SERVER = fileURLToPath(new URL('../src/server.ts', import.meta.url));

/** A local clone of the vendored skill, standing in for BeerCanLabs/intent-map, with a newer commit ready. */
function localSource() {
  const dir = mkdtempSync(join(tmpdir(), 'intent-map-src-'));
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  cpSync(SKILL, dir, { recursive: true });
  rmSync(join(dir, 'SOURCE.md'), { force: true });
  execFileSync('git', ['-C', dir, 'add', '-A'], { env: gitEnv });
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'first'], { env: gitEnv });
  const head = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'SKILL.md'), readFileSync(join(dir, 'SKILL.md'), 'utf8') + '\n<!-- newer intent map -->\n');
  writeFileSync(join(dir, 'references', 'breakdown-rules.md'), readFileSync(join(dir, 'references', 'breakdown-rules.md'), 'utf8') + '\n<!-- newer rules -->\n');
  execFileSync('git', ['-C', dir, 'commit', '-q', '-am', 'newer'], { env: gitEnv });
  const newer = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', dir, 'reset', '-q', '--hard', head]);
  return { dir, head, newer };
}

async function waitFor(what: string, ok: () => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('timed out waiting for ' + what);
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((r) => { child.on('exit', () => r()); setTimeout(() => { child.kill('SIGKILL'); r(); }, 3000).unref(); });
}

async function closeAll(...servers: Server[]) {
  for (const s of servers) { s.closeAllConnections?.(); await new Promise<void>((r) => s.close(() => r())); }
}

const PRD = readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8');
const submitForm = (base: string, cookie: string, prd: string) =>
  fetch(base + '/ui/products/pantry-list/prd', {
    method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ prd }), redirect: 'manual',
  });

const lastWake = (calls: Call[]) => (calls.filter((c) => c.method === 'POST').at(-1)!.body as { input: Record<string, any> }).input;

test('a newer intent-map commit that appears while the portal runs is picked up on its own and sent to Archie with the skill files', { timeout: 90_000 }, async () => {
  const src = localSource();
  const ff = await fakeFactory();
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const home = mkdtempSync(join(tmpdir(), 'intent-map-home-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-data-'));
  let log = '';
  const child = spawn(process.execPath, [SERVER], {
    cwd: dataDir,
    env: {
      ...process.env,
      PORTAL_PORT: String(port), PORTAL_DATA_DIR: dataDir, PORTAL_FACTORY_URL: ff.url, PORTAL_PUBLIC_URL: base,
      BCL_FLEET_HOME: home, BCL_INTENT_MAP_SOURCE: src.dir, BCL_INTENT_MAP_UPDATE: '',
      PORTAL_INTENT_MAP_CHECK_MINUTES: '0.05', // every 3 seconds, so the test does not wait 5 minutes
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', (d) => { log += d; });
  child.stderr!.on('data', (d) => { log += d; });
  try {
    await waitFor('the portal to start', () => log.includes('portal stub on'));
    await waitFor('the first background check', () => log.includes(`at ${src.head.slice(0, 7)}`));
    const cookie = await factorySignIn(base);
    await register(base, cookie);

    let res = await submitForm(base, cookie, PRD);
    assert.equal(res.status, 303, log);
    let input = lastWake(ff.calls);
    assert.equal(input.skill.commit, src.head);
    assert.doesNotMatch(input.skill.instructions, /newer intent map/);

    // A newer commit lands on intent-map main while the portal runs. Nothing is run by anyone.
    execFileSync('git', ['-C', src.dir, 'reset', '-q', '--hard', src.newer]);
    await waitFor('the portal to pick up the newer commit on its own', () => log.includes(`updated to ${src.newer.slice(0, 7)} (was ${src.head.slice(0, 7)})`));

    res = await submitForm(base, cookie, PRD);
    assert.equal(res.status, 303, log);
    input = lastWake(ff.calls);
    assert.equal(input.skill.commit, src.newer);
    assert.match(input.skill.instructions, /<!-- newer intent map -->/);
    assert.equal(input.skill.instructions, readFileSync(join(src.dir, 'SKILL.md'), 'utf8'));
    // The skill's references and CLI travel with SKILL.md as text, and the files the CLI runs travel compressed, all unchanged.
    const files = input.skill.files as Record<string, string>;
    for (const f of ['references/breakdown-rules.md', 'references/classification.md', 'references/data-contract.md', 'references/lanes-phases-initiatives.md', 'references/visual-spec.md', 'cli/map.py', 'cli/intent-map']) {
      assert.equal(files[f], readFileSync(join(src.dir, f), 'utf8'), f + ' is sent unchanged');
    }
    assert.match(files['references/breakdown-rules.md']!, /<!-- newer rules -->/);
    assert.equal(input.skill.filesOmitted, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify({ input })) <= 256 * 1024, 'the wake body fits the factory limit');

  } finally {
    await stop(child);
    await closeAll(ff.server);
  }
});

test('a PRD too large to send cli as well still sends SKILL.md and the references, and names the files left out', { timeout: 60_000 }, async () => {
  const src = localSource();
  const ff = await fakeFactory();
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const home = mkdtempSync(join(tmpdir(), 'intent-map-home-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-data-'));
  let log = '';
  const child = spawn(process.execPath, [SERVER], {
    cwd: dataDir,
    env: {
      ...process.env,
      PORTAL_PORT: String(port), PORTAL_DATA_DIR: dataDir, PORTAL_FACTORY_URL: ff.url, PORTAL_PUBLIC_URL: base,
      BCL_FLEET_HOME: home, BCL_INTENT_MAP_SOURCE: src.dir, BCL_INTENT_MAP_UPDATE: '', PORTAL_INTENT_MAP_CHECK_MINUTES: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', (d) => { log += d; });
  child.stderr!.on('data', (d) => { log += d; });
  try {
    await waitFor('the portal to start', () => log.includes('portal stub on'));
    const cookie = await factorySignIn(base);
    await register(base, cookie);
    const res = await submitForm(base, cookie, PRD + '\n' + 'More detail about the pantry list. '.repeat(5600));
    assert.equal(res.status, 303, log);
    const input = lastWake(ff.calls);
    const files = input.skill.files as Record<string, string>;
    assert.ok(files['references/breakdown-rules.md'], 'references are kept');
    assert.ok(Array.isArray(input.skill.filesOmitted) && input.skill.filesOmitted.includes('cli/map.py'), 'cli is left out and named');
    assert.equal(files['cli/map.py'], undefined);
    assert.ok(Buffer.byteLength(JSON.stringify({ input })) <= 256 * 1024);
  } finally {
    await stop(child);
    await closeAll(ff.server);
  }
});

test('Archie is sent the files cli/map.py runs, unchanged and compressed, and can unpack them and run the CLI', { timeout: 60_000 }, async () => {
  const src = localSource();
  const ff = await fakeFactory();
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const home = mkdtempSync(join(tmpdir(), 'intent-map-home-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-data-'));
  let log = '';
  const child = spawn(process.execPath, [SERVER], {
    cwd: dataDir,
    env: {
      ...process.env,
      PORTAL_PORT: String(port), PORTAL_DATA_DIR: dataDir, PORTAL_FACTORY_URL: ff.url, PORTAL_PUBLIC_URL: base,
      BCL_FLEET_HOME: home, BCL_INTENT_MAP_SOURCE: src.dir, BCL_INTENT_MAP_UPDATE: '', PORTAL_INTENT_MAP_CHECK_MINUTES: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', (d) => { log += d; });
  child.stderr!.on('data', (d) => { log += d; });
  try {
    await waitFor('the portal to start', () => log.includes('portal stub on'));
    const cookie = await factorySignIn(base);
    await register(base, cookie);
    const res = await submitForm(base, cookie, PRD);
    assert.equal(res.status, 303, log);
    const input = lastWake(ff.calls);
    const archive = input.skill.filesArchive as { format: string; paths: string[]; sha256: string; data: string };
    assert.equal(archive.format, 'json-map-gzip-base64');
    const raw = gunzipSync(Buffer.from(archive.data, 'base64'));
    assert.equal(createHash('sha256').update(raw).digest('hex'), archive.sha256);
    const unpacked = JSON.parse(raw.toString('utf8')) as Record<string, string>;
    const expected = execFileSync('git', ['-C', src.dir, 'ls-tree', '-r', '--name-only', src.head, 'core', 'render', 'schemas'], { encoding: 'utf8' }).trim().split('\n').sort();
    assert.deepEqual(Object.keys(unpacked).sort(), expected);
    assert.deepEqual([...archive.paths].sort(), expected);
    for (const f of expected) {
      const atCommit = execFileSync('git', ['-C', src.dir, 'show', src.head + ':' + f], { encoding: 'utf8' });
      assert.equal(unpacked[f], atCommit, f + ' is sent unchanged');
    }
    assert.match(String(input.message), /skill\.filesArchive/);
    // Unpack as the message tells Archie to, then run the skill's CLI.
    const wd = mkdtempSync(join(tmpdir(), 'archie-skill-'));
    writeFileSync(join(wd, 'SKILL.md'), input.skill.instructions);
    for (const [f, v] of Object.entries(input.skill.files as Record<string, string>)) {
      mkdirSync(join(wd, f, '..'), { recursive: true });
      writeFileSync(join(wd, f), v);
    }
    for (const [f, v] of Object.entries(unpacked)) {
      mkdirSync(join(wd, f, '..'), { recursive: true });
      writeFileSync(join(wd, f), v);
    }
    writeFileSync(join(wd, 'example.json'), execFileSync('git', ['-C', src.dir, 'show', src.head + ':examples/webhook-delivery.json']));
    assert.match(execFileSync('python3', ['cli/map.py', 'validate', 'example.json'], { cwd: wd, encoding: 'utf8' }), /^OK/);
    execFileSync('python3', ['cli/map.py', 'render', 'example.json', '--format', 'html', '--theme', 'default', '--out', 'example.html'], { cwd: wd });
    assert.ok(readFileSync(join(wd, 'example.html'), 'utf8').includes('<svg'), 'the CLI renders the map');
    assert.ok(Buffer.byteLength(JSON.stringify({ input })) <= 256 * 1024, 'the wake body fits the factory limit');
  } finally {
    await stop(child);
    await closeAll(ff.server);
  }
});

test('a PRD so large that even SKILL.md and the PRD do not fit is not sent, and the Archie run says why', { timeout: 60_000 }, async () => {
  const src = localSource();
  const ff = await fakeFactory();
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const home = mkdtempSync(join(tmpdir(), 'intent-map-home-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-data-'));
  let log = '';
  const child = spawn(process.execPath, [SERVER], {
    cwd: dataDir,
    env: {
      ...process.env,
      PORTAL_PORT: String(port), PORTAL_DATA_DIR: dataDir, PORTAL_FACTORY_URL: ff.url, PORTAL_PUBLIC_URL: base,
      BCL_FLEET_HOME: home, BCL_INTENT_MAP_SOURCE: src.dir, BCL_INTENT_MAP_UPDATE: '', PORTAL_INTENT_MAP_CHECK_MINUTES: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', (d) => { log += d; });
  child.stderr!.on('data', (d) => { log += d; });
  try {
    await waitFor('the portal to start', () => log.includes('portal stub on'));
    const cookie = await factorySignIn(base);
    await register(base, cookie);
    await submitForm(base, cookie, PRD + '\n' + 'More detail about the pantry list. '.repeat(7000));
    assert.equal(ff.calls.filter((c) => c.method === 'POST' && c.path.includes('-archie/')).length, 0, 'nothing over the factory limit is sent to Archie');
    const runs = readFileSync(join(dataDir, 'archie-runs.json'), 'utf8');
    assert.match(runs, /too large to send to Archie: the factory accepts at most 256 KiB/);
  } finally {
    await stop(child);
    await closeAll(ff.server);
  }
});

test('a slow intent-map lookup does not hold up the running portal', { timeout: 90_000 }, async () => {
  const src = localSource();
  const ff = await fakeFactory();
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const home = mkdtempSync(join(tmpdir(), 'intent-map-home-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-data-'));
  const bin = mkdtempSync(join(tmpdir(), 'slow-git-'));
  const ctl = join(bin, 'ctl.json');
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nif [ -f "' + ctl + '" ]; then sleep 6; fi\nexec /usr/bin/git "$@"\n', { mode: 0o755 });
  let log = '';
  const child = spawn(process.execPath, [SERVER], {
    cwd: dataDir,
    env: {
      ...process.env, PATH: bin + ':' + process.env.PATH,
      PORTAL_PORT: String(port), PORTAL_DATA_DIR: dataDir, PORTAL_FACTORY_URL: ff.url, PORTAL_PUBLIC_URL: base,
      BCL_FLEET_HOME: home, BCL_INTENT_MAP_SOURCE: src.dir, BCL_INTENT_MAP_UPDATE: '', PORTAL_INTENT_MAP_CHECK_MINUTES: '0.05',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', (d) => { log += d; });
  child.stderr!.on('data', (d) => { log += d; });
  try {
    await waitFor('the portal to start', () => log.includes('portal stub on'));
    await waitFor('the first background check', () => log.includes('at ' + src.head.slice(0, 7)));
    const cookie = await factorySignIn(base);
    await register(base, cookie);
    writeFileSync(ctl, '{}'); // every git call now takes 6 seconds
    await new Promise((r) => setTimeout(r, 4000)); // a background check is inside a slow git call
    const t0 = Date.now();
    const page = await fetch(base + '/ui/products', { headers: { cookie } });
    const ms = Date.now() - t0;
    assert.equal(page.status, 200);
    assert.ok(ms < 2000, 'the page is answered while the check waits on git (' + ms + ' ms)');
  } finally {
    await stop(child);
    await closeAll(ff.server);
  }
});
