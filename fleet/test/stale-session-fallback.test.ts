// Regression tests: a saved session.json that the factory refuses with HTTP 401 is followed by the next saved
// sign-in for that factory (the credentials.json key, then on macOS the Keychain key), and a session token saved
// with its fk1: prefix is sent without it, the same way the factory CLI treats a saved key. Saved sign-ins are
// never printed, copied or written. A fake `security` stands in for the macOS Keychain. All keys are fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFactory } from '../../installer/test/helpers.ts';
import { cliEnv } from './no-lookup.ts';

const fleetCli = fileURLToPath(new URL('../cli.ts', import.meta.url));
const installerCli = fileURLToPath(new URL('../../installer/src/cli.ts', import.meta.url));
const KEYCHAIN_SECRET = 'fk_stale-test-keychain-key-KKK';
const KEYCHAIN_ENTRY = 'fk1:' + KEYCHAIN_SECRET;
const CREDS_SECRET = 'fk_stale-test-credentials-key-CCC';
const SESSION_KEY = 'fk_stale-test-session-key-SSS';
const ENV_KEY = 'fk_stale-test-env-token-EEE';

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

/** A home with a fake `security` that behaves like the macOS Keychain lookup the factory CLI uses. */
function macHome(opts: { darwin?: boolean } = {}) {
  const h = mkdtempSync(join(tmpdir(), 'bcl-stale-home-'));
  const bin = join(h, 'fakebin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(h, 'keychain'), { recursive: true });
  const script = [
    '#!/bin/sh',
    'echo "$@" >> "$HOME/security-calls.log"',
    '[ "$1" = find-generic-password ] || exit 2',
    'shift',
    's=; a=; w=',
    'while [ $# -gt 0 ]; do',
    '  case "$1" in',
    '    -s) s=$2; shift 2 ;;',
    '    -a) a=$2; shift 2 ;;',
    '    -w) w=1; shift ;;',
    '    *) shift ;;',
    '  esac',
    'done',
    '[ "$s" = com.beercanlabs.factory-cli ] && [ -n "$w" ] || exit 2',
    'f="$HOME/keychain/$(printf \'%s\' "$a" | tr -c \'A-Za-z0-9\' \'_\')"',
    '[ -f "$f" ] || { echo "security: The specified item could not be found in the keychain." >&2; exit 44; }',
    'cat "$f"',
    '',
  ].join('\n');
  writeFileSync(join(bin, 'security'), script);
  chmodSync(join(bin, 'security'), 0o755);
  const preload = join(h, 'darwin-preload.mjs');
  writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'darwin' });\n");
  const darwin = opts.darwin ?? true;
  const env: NodeJS.ProcessEnv = { HOME: h, PATH: bin + ':' + process.env.PATH, ...(darwin ? { NODE_OPTIONS: '--import=' + preload } : {}) };
  return { h, env };
}

function saveKeychain(h: string, url: string, entry: string, account?: string) {
  const a = account ?? new URL(url).origin;
  writeFileSync(join(h, 'keychain', a.replace(/[^A-Za-z0-9]/g, '_')), entry + '\n');
}
function saveCredentials(h: string, entries: Record<string, unknown>) {
  mkdirSync(join(h, '.config', 'factory-cli'), { recursive: true });
  writeFileSync(join(h, '.config', 'factory-cli', 'credentials.json'), JSON.stringify(entries), { mode: 0o600 });
}
function fleetDir(h: string, url: string) {
  return join(h, '.config', 'bcl-fleet', 'fleet', new URL(url).host.replace(':', '_'));
}
function saveSession(h: string, url: string, token: string) {
  mkdirSync(fleetDir(h, url), { recursive: true });
  writeFileSync(join(fleetDir(h, url), 'session.json'), JSON.stringify({ factory: url, method: 'factory-cli', token }));
}
function securityCalls(h: string): string[] {
  const f = join(h, 'security-calls.log');
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean) : [];
}
function filesUnder(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) filesUnder(p, acc); else acc.push(p);
  }
  return acc;
}

type Cmd = 'fleet' | 'install' | 'upgrade' | 'status';
function argsFor(cmd: Cmd, url: string, json = false): string[] {
  if (cmd === 'fleet') return [fleetCli, url];
  return [installerCli, 'fleet', cmd, '--url', url, ...(cmd === 'status' ? (json ? ['--json'] : []) : ['--yes'])];
}

async function run(cmd: Cmd, setup: (h: string, url: string) => void, opts: { darwin?: boolean; env?: NodeJS.ProcessEnv; echo?: boolean; json?: boolean; revoked?: string[] } = {}) {
  let result!: { code: number | null; timedOut: boolean; out: string; err: string; h: string; url: string; auth: string[]; calls: string[]; sessionUnchanged: boolean };
  await withFactory({}, async (factory) => {
    const auth: string[] = [];
    const proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const hd = String(req.headers.authorization ?? '');
        const bearer = hd.startsWith('Bearer ') ? hd.slice(7) : '';
        if (hd) auth.push(bearer === KEYCHAIN_SECRET ? 'keychain' : bearer === CREDS_SECRET ? 'credentials' : bearer === SESSION_KEY ? 'session' : bearer === ENV_KEY ? 'env' : bearer === STALE_SESSION ? 'stale' : hd.startsWith('Bearer fk1:') ? 'prefixed' : 'other');
        if ((hd.startsWith('Bearer ') && !bearer.startsWith('fk_')) || (opts.revoked ?? []).includes(bearer)) {
          res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const headers = { ...req.headers }; delete headers.host;
        const up = http.request(factory.url + req.url, { method: req.method, headers }, (ur) => {
          if (opts.echo && req.method === 'GET' && req.url === '/api/v1/registry/agents') {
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
              const oh = { ...ur.headers }; delete oh['content-length'];
              res.writeHead(ur.statusCode ?? 502, oh).end(body);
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
    try {
      const m = macHome({ darwin: opts.darwin });
      if (cmd === 'upgrade' || cmd === 'status') {
        const pre = await runCli([installerCli, 'fleet', 'install', '--url', url, '--yes'], { HOME: m.h, FACTORY_TOKEN: 'fk_preinstall-token-DDD' });
        assert.ok(pre.code === 0 || pre.code === 4, 'preinstall exit ' + pre.code + ': ' + pre.out + pre.err);
      }
      setup(m.h, url);
      auth.length = 0;
      const sessBefore = sessionText(m.h, url);
      const r = await runCli(argsFor(cmd, url, opts.json), { ...m.env, ...(opts.env ?? {}) });
      sessionUnchanged = sessBefore === sessionText(m.h, url);
      result = { ...r, h: m.h, url, auth: [...auth], calls: securityCalls(m.h), sessionUnchanged };
    } finally { proxy.close(); }
  });
  return result;
}

function assertNoKey(r: { out: string; err: string; h: string }) {
  const all = r.out + r.err;
  for (const k of [KEYCHAIN_SECRET, KEYCHAIN_ENTRY, CREDS_SECRET, SESSION_KEY, ENV_KEY, STALE_SESSION, 'fk1:' + SESSION_KEY]) assert.ok(!all.includes(k), 'a saved sign-in was printed');
  for (const f of filesUnder(join(r.h, '.config'))) {
    const c = readFileSync(f, 'utf8');
    assert.ok(f.endsWith('session.json') || f.endsWith('credentials.json') || (!c.includes(KEYCHAIN_SECRET) && !c.includes(CREDS_SECRET)), 'a saved key was copied to ' + f);
  }
}

const STALE_SESSION = 'expired-session-token-TTT';
let sessionUnchanged = true;
function sessionText(h: string, url: string): string {
  const f = join(fleetDir(h, url), 'session.json');
  return existsSync(f) ? readFileSync(f, 'utf8') : '';
}

const ALL: Cmd[] = ['fleet', 'install', 'upgrade', 'status'];

for (const cmd of ALL) {
  test(cmd + ': a stale saved session refused with 401 falls back to the valid credentials.json key', async () => {
    const r = await run(cmd, (h, url) => { saveSession(h, url, STALE_SESSION); saveCredentials(h, { [url]: 'fk1:' + CREDS_SECRET }); });
    assert.equal(r.timedOut, false);
    assert.notEqual(r.code, 1, r.out + r.err);
    assert.equal(r.auth[0], 'stale', r.auth.join(','));
    assert.ok(r.auth.includes('credentials'), r.auth.join(','));
    assert.ok(r.sessionUnchanged, 'session.json is not rewritten');
    assertNoKey(r);
  });

  test(cmd + ': a session saved with its fk1: prefix is sent without it', async () => {
    const r = await run(cmd, (h, url) => saveSession(h, url, 'fk1:' + SESSION_KEY));
    assert.notEqual(r.code, 1, r.out + r.err);
    assert.ok(r.auth.length > 0 && r.auth.every((a) => a === 'session'), r.auth.join(','));
    assert.ok(r.sessionUnchanged, 'session.json is not rewritten');
    assertNoKey(r);
  });

  test(cmd + ': a stale saved session with no other saved sign-in still fails with the 401', async () => {
    const r = await run(cmd, (h, url) => saveSession(h, url, STALE_SESSION));
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /whoami failed \(HTTP 401\)/);
    assert.ok(r.auth.every((a) => a === 'stale'), r.auth.join(','));
    assertNoKey(r);
  });

  test(cmd + ': a valid saved session is still used ahead of the credentials.json key', async () => {
    const r = await run(cmd, (h, url) => { saveSession(h, url, SESSION_KEY); saveCredentials(h, { [url]: 'fk1:' + CREDS_SECRET }); });
    assert.notEqual(r.code, 1, r.out + r.err);
    assert.ok(r.auth.length > 0 && r.auth.every((a) => a === 'session'), r.auth.join(','));
  });

  test(cmd + ': a FACTORY_TOKEN refused with 401 does not fall back to a saved sign-in', async () => {
    const r = await run(cmd, (h, url) => saveCredentials(h, { [url]: 'fk1:' + CREDS_SECRET }), { env: { FACTORY_TOKEN: 'fk_revoked-env-token-RRR' }, revoked: ['fk_revoked-env-token-RRR'] });
    assert.equal(r.code, 1, r.out + r.err);
    assert.ok(!r.auth.includes('credentials'), r.auth.join(','));
  });
}

for (const cmd of ['fleet', 'status'] as const) {
  for (const json of [false, true]) {
    if (cmd === 'fleet' && json) continue;
    test(cmd + (json ? ' --json' : '') + ': never prints a stale session or a prefixed session token the factory repeats', async () => {
      const a = await run(cmd, (h, url) => { saveSession(h, url, STALE_SESSION); saveCredentials(h, { [url]: 'fk1:' + CREDS_SECRET }); }, { echo: true, json });
      assert.notEqual(a.code, 1, a.out + a.err);
      assertNoKey(a);
      const b = await run(cmd, (h, url) => saveSession(h, url, 'fk1:' + SESSION_KEY), { echo: true, json });
      assert.notEqual(b.code, 1, b.out + b.err);
      assertNoKey(b);
    });
  }
}

test('on macOS, a stale saved session falls back past a revoked credentials.json key to the Keychain key', async () => {
  const r = await run('fleet', (h, url) => {
    saveSession(h, url, STALE_SESSION);
    saveCredentials(h, { [url]: 'fk1:' + CREDS_SECRET });
    saveKeychain(h, url, KEYCHAIN_ENTRY);
  }, { revoked: [CREDS_SECRET] });
  assert.notEqual(r.code, 1, r.out + r.err);
  assert.deepEqual(r.auth.slice(0, 3), ['stale', 'credentials', 'keychain'], r.auth.join(','));
  assertNoKey(r);
});

test('on macOS, a stale saved session with no credentials.json key falls back to the Keychain key', async () => {
  const r = await run('install', (h, url) => { saveSession(h, url, STALE_SESSION); saveKeychain(h, url, KEYCHAIN_ENTRY); });
  assert.notEqual(r.code, 1, r.out + r.err);
  assert.equal(r.auth[0], 'stale', r.auth.join(','));
  assert.ok(r.auth.includes('keychain'), r.auth.join(','));
  assertNoKey(r);
});

test('a session that is only fk1: counts as no saved session, and the credentials.json key is used', async () => {
  const r = await run('fleet', (h, url) => { saveSession(h, url, 'fk1:'); saveCredentials(h, { [url]: 'fk1:' + CREDS_SECRET }); });
  assert.notEqual(r.code, 1, r.out + r.err);
  assert.ok(r.auth.length > 0 && r.auth.every((a) => a === 'credentials'), r.auth.join(','));
});

test('when every saved sign-in is refused with 401, the command fails with the 401', async () => {
  const r = await run('fleet', (h, url) => { saveSession(h, url, STALE_SESSION); saveCredentials(h, { [url]: 'fk1:' + CREDS_SECRET }); }, { revoked: [CREDS_SECRET] });
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /whoami failed \(HTTP 401\)/);
  assert.deepEqual(r.auth, ['stale', 'credentials']);
  assertNoKey(r);
});
