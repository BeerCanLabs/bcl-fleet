// Regression tests: node installer/src/cli.ts fleet install, upgrade and status use a saved sign-in for that
// factory (the session an earlier fleet sign-in saved, then the key factory login saved in
// factory-cli/credentials.json, without its fk1: prefix) when no FACTORY_TOKEN is set, never print it, and still
// fail promptly with no token, no saved sign-in and no terminal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFactory } from './helpers.ts';
import { cliEnv } from '../../fleet/test/no-lookup.ts';
import type { FakeFactoryOptions } from './fake-factory.ts';

const installerCli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
// factory login saves fk1: followed by the fk_ key; the command must send the key without the prefix.
const CREDS_SECRET = 'fk_installer-saved-credentials-key-AAA';
const CREDS_KEY = 'fk1:' + CREDS_SECRET;
const SESSION_KEY = 'fk_installer-saved-session-key-BBB';
const ENV_KEY = 'fk_installer-env-token-CCC';

function runCli(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 60_000) {
  return new Promise<{ code: number | null; timedOut: boolean; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, args, { env: cliEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, timedOut, out, err }); });
  });
}

function home(): string {
  const h = mkdtempSync(join(tmpdir(), 'bcl-installer-home-'));
  mkdirSync(join(h, '.config', 'factory-cli'), { recursive: true });
  return h;
}
function saveCredentials(h: string, entries: Record<string, unknown>) {
  writeFileSync(join(h, '.config', 'factory-cli', 'credentials.json'), JSON.stringify(entries), { mode: 0o600 });
}
function sessionFile(h: string, url: string) {
  return join(h, '.config', 'bcl-fleet', 'fleet', new URL(url).host.replace(':', '_'), 'session.json');
}
function saveSession(h: string, url: string, token: string) {
  mkdirSync(join(h, '.config', 'bcl-fleet', 'fleet', new URL(url).host.replace(':', '_')), { recursive: true });
  writeFileSync(sessionFile(h, url), JSON.stringify({ factory: url, method: 'factory-cli', token }));
}
function recordFile(h: string, url: string) {
  return join(h, '.config', 'bcl-fleet', 'fleet', new URL(url).host.replace(':', '_'), 'record.json');
}

type Result = Awaited<ReturnType<typeof runCli>> & { home: string; url: string };

/** Runs install with an environment token first when the command under test needs an installed fleet. */
async function run(opts: FakeFactoryOptions, command: 'install' | 'upgrade' | 'status', setup: (h: string, url: string) => void, extraEnv: NodeJS.ProcessEnv = {}): Promise<Result> {
  let result!: Result;
  await withFactory(opts, async (factory) => {
    const h = home();
    if (command !== 'install') {
      const pre = await runCli([installerCli, 'fleet', 'install', '--url', factory.url, '--yes'], { HOME: h, FACTORY_TOKEN: 'fk_preinstall-token-DDD' });
      assert.ok(pre.code === 0 || pre.code === 4, 'preinstall exit ' + pre.code + ': ' + pre.out + pre.err);
    }
    setup(h, factory.url);
    const args = [installerCli, 'fleet', command, '--url', factory.url, ...(command === 'status' ? [] : ['--yes'])];
    const r = await runCli(args, { HOME: h, ...extraEnv });
    result = { ...r, home: h, url: factory.url };
  });
  return result;
}

function assertNoKey(r: Result) {
  const all = r.out + r.err;
  for (const k of [CREDS_KEY, CREDS_SECRET, SESSION_KEY, ENV_KEY]) assert.ok(!all.includes(k), 'a key was printed');
}

test('installer fleet install uses the key factory login saved for that factory', async () => {
  const r = await run({}, 'install', (h, url) => saveCredentials(h, { [url]: CREDS_KEY }));
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 4, r.out + r.err);
  assert.match(r.err, /Signed in as/);
  assert.doesNotMatch(r.out + r.err, /factory session is missing/);
  assert.equal(existsSync(recordFile(r.home, r.url)), true, 'the install was recorded');
  assert.equal(existsSync(sessionFile(r.home, r.url)), false, 'the saved key is not copied to session.json');
  assertNoKey(r);
});

test('installer fleet install matches the factory login key by origin, ignoring a trailing slash', async () => {
  const r = await run({}, 'install', (h, url) => saveCredentials(h, { [url + '/']: CREDS_KEY }));
  assert.equal(r.code, 4, r.out + r.err);
});

test('installer fleet install still uses the session an earlier fleet sign-in saved', async () => {
  const r = await run({}, 'install', (h, url) => saveSession(h, url, SESSION_KEY));
  assert.equal(r.code, 4, r.out + r.err);
  assertNoKey(r);
});

test('installer fleet upgrade and status use the key factory login saved for that factory', async () => {
  for (const command of ['upgrade', 'status'] as const) {
    const r = await run({}, command, (h, url) => saveCredentials(h, { [url]: CREDS_KEY }));
    assert.equal(r.timedOut, false);
    assert.doesNotMatch(r.out + r.err, /factory session is missing/, command);
    assert.match(r.err + r.out, /Signed in as|Healthy|agents/i, command + ': ' + r.out + r.err);
    assert.notEqual(r.code, 1, command + ': ' + r.out + r.err);
    assertNoKey(r);
  }
});

test('the saved session comes before the factory login key', async () => {
  // A local proxy in front of the fake records which key each request carried (compared, never printed).
  await withFactory({}, async (factory) => {
    const seen = new Set<string>();
    const proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const h = String(req.headers.authorization ?? '');
        if (h) seen.add(h === 'Bearer ' + SESSION_KEY ? 'session' : h === 'Bearer ' + CREDS_SECRET ? 'credentials' : 'other');
        const headers = { ...req.headers }; delete headers.host;
        const up = http.request(factory.url + req.url, { method: req.method, headers }, (ur) => { res.writeHead(ur.statusCode ?? 502, ur.headers); ur.pipe(res); });
        up.on('error', () => res.writeHead(502).end());
        up.end(Buffer.concat(chunks));
      });
    });
    await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok));
    const url = 'http://127.0.0.1:' + (proxy.address() as { port: number }).port;
    try {
      const h = home();
      saveSession(h, url, SESSION_KEY);
      saveCredentials(h, { [url]: CREDS_KEY });
      const r = await runCli([installerCli, 'fleet', 'install', '--url', url, '--yes'], { HOME: h });
      assert.equal(r.code, 4, r.out + r.err);
      assert.deepEqual([...seen], ['session']);
      assert.ok(!(r.out + r.err).includes(SESSION_KEY) && !(r.out + r.err).includes(CREDS_SECRET), 'a key was printed');
    } finally {
      proxy.close();
    }
  });
});

test('the saved factory login key is sent without its fk1: prefix, as the factory CLI sends it', async () => {
  await withFactory({}, async (factory) => {
    const seen = new Set<string>();
    const proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const h = String(req.headers.authorization ?? '');
        if (h) seen.add(h === 'Bearer ' + CREDS_SECRET ? 'unprefixed' : h === 'Bearer ' + CREDS_KEY ? 'prefixed' : 'other');
        const headers = { ...req.headers }; delete headers.host;
        const up = http.request(factory.url + req.url, { method: req.method, headers }, (ur) => { res.writeHead(ur.statusCode ?? 502, ur.headers); ur.pipe(res); });
        up.on('error', () => res.writeHead(502).end());
        up.end(Buffer.concat(chunks));
      });
    });
    await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok));
    const url = 'http://127.0.0.1:' + (proxy.address() as { port: number }).port;
    try {
      const h = home();
      saveCredentials(h, { [url]: CREDS_KEY });
      const r = await runCli([installerCli, 'fleet', 'install', '--url', url, '--yes'], { HOME: h });
      assert.equal(r.code, 4, r.out + r.err);
      assert.deepEqual([...seen], ['unprefixed']);
    } finally {
      proxy.close();
    }
  });
});

test('FACTORY_TOKEN comes before the saved factory login key', async () => {
  const r = await run({}, 'install', (h, url) => saveCredentials(h, { [url]: 'fk1:' }), { FACTORY_TOKEN: ENV_KEY });
  assert.equal(r.code, 4, r.out + r.err);
  assertNoKey(r);
});

test('a factory login key saved for another factory is not used', async () => {
  const r = await run({}, 'install', (h) => saveCredentials(h, { 'https://other-factory.example': CREDS_KEY }));
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /factory session is missing/);
});

test('a credentials entry without the fk1: prefix is not a factory login key and counts as no saved sign-in', async () => {
  const r = await run({}, 'install', (h, url) => saveCredentials(h, { [url]: CREDS_SECRET }));
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /factory session is missing/);
  assert.match(r.err, /no saved sign-in was found/);
  assertNoKey(r);
});

test('a credentials entry that is only the fk1: prefix counts as no saved sign-in', async () => {
  const r = await run({}, 'install', (h, url) => saveCredentials(h, { [url]: 'fk1:' }));
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /no saved sign-in was found/);
});

test('a malformed credentials file counts as no saved sign-in', async () => {
  const r = await run({}, 'install', (h) => writeFileSync(join(h, '.config', 'factory-cli', 'credentials.json'), 'not json'));
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /factory session is missing/);
});

test('a malformed saved session falls back to the factory login key', async () => {
  const r = await run({}, 'install', (h, url) => {
    saveSession(h, url, 'x');
    writeFileSync(sessionFile(h, url), 'not json');
    saveCredentials(h, { [url]: CREDS_KEY });
  });
  assert.equal(r.code, 4, r.out + r.err);
});

test('with no token and no saved sign-in, installer fleet install still fails promptly', async () => {
  const r = await run({}, 'install', () => {});
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /factory session is missing/);
});

test('a failed skill adoption never prints the saved factory login key, with or without its prefix', async () => {
  const echoed = 'failed for key ' + CREDS_KEY + ' and ' + CREDS_SECRET;
  const r = await run({ refuseSkills: ['board-ops'], refuseSkillStatus: 500, refuseSkillError: echoed }, 'install', (h, url) => saveCredentials(h, { [url]: CREDS_KEY }));
  assert.equal(r.code, 1, r.out + r.err);
  assertNoKey(r);
  assert.match(r.out + r.err, /\[redacted:token\]/);
});

/**
 * A proxy in front of the fake that, like the factory, refuses a Bearer key that does not start with fk_
 * (except the non-key session token used below, which the fake accepts), and, when asked, repeats the key the
 * request signed in with, with and without its fk1: prefix, in every agent state of the agent list.
 */
async function withEchoProxy(factoryUrl: string, echo: { on: boolean }, fn: (url: string) => Promise<void>) {
  const proxy = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const h = String(req.headers.authorization ?? '');
      const bearer = h.startsWith('Bearer ') ? h.slice(7) : '';
      if (h.startsWith('Bearer ') && !bearer.startsWith('fk_') && !bearer.startsWith('oauth-')) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const headers = { ...req.headers }; delete headers.host;
      const up = http.request(factoryUrl + req.url, { method: req.method, headers }, (ur) => {
        if (echo.on && req.method === 'GET' && req.url === '/api/v1/registry/agents') {
          const parts: Buffer[] = [];
          ur.on('data', (c) => parts.push(c));
          ur.on('end', () => {
            let body = Buffer.concat(parts).toString('utf8');
            try {
              const j = JSON.parse(body);
              const items = Array.isArray(j) ? j : (j.items ?? j.agents ?? []);
              for (const it of items) it.state = 'fk1:' + bearer + ' ' + bearer;
              body = JSON.stringify(j);
            } catch { /* not json */ }
            const outHeaders = { ...ur.headers }; delete outHeaders['content-length']; delete outHeaders['transfer-encoding'];
            res.writeHead(ur.statusCode ?? 502, outHeaders).end(body);
          });
          return;
        }
        res.writeHead(ur.statusCode ?? 502, ur.headers); ur.pipe(res);
      });
      up.on('error', () => res.writeHead(502).end());
      up.end(Buffer.concat(chunks));
    });
  });
  await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok));
  const url = 'http://127.0.0.1:' + (proxy.address() as { port: number }).port;
  try { await fn(url); } finally { proxy.close(); }
}

const OAUTH_SESSION = 'oauth-saved-session-token-not-a-factory-key';

for (const json of [false, true]) {
  for (const source of ['credentials', 'session', 'oauth-session'] as const) {
    test('status' + (json ? ' --json' : '') + ' never prints the saved sign-in (' + source + ') when the factory repeats it in agent states', async () => {
      await withFactory({}, async (factory) => {
        const echo = { on: false };
        await withEchoProxy(factory.url, echo, async (url) => {
          const h = home();
          const pre = await runCli([installerCli, 'fleet', 'install', '--url', url, '--yes'], { HOME: h, FACTORY_TOKEN: 'fk_preinstall-token-DDD' });
          assert.ok(pre.code === 0 || pre.code === 4, 'preinstall exit ' + pre.code);
          if (source === 'credentials') saveCredentials(h, { [url]: CREDS_KEY });
          else saveSession(h, url, source === 'session' ? SESSION_KEY : OAUTH_SESSION);
          echo.on = true;
          const r = await runCli([installerCli, 'fleet', 'status', '--url', url, ...(json ? ['--json'] : [])], { HOME: h });
          const all = r.out + r.err;
          assert.equal(r.timedOut, false);
          assert.notEqual(r.code, 1, all);
          assert.ok(all.includes('[redacted:token]'), 'the repeated saved sign-in is shown as [redacted:token]: ' + all);
          for (const k of [CREDS_SECRET, SESSION_KEY, OAUTH_SESSION]) assert.ok(!all.includes(k), 'a saved sign-in was printed');
        });
      });
    });
  }
}
