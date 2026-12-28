// Regression tests: on macOS, node fleet/cli.ts and node installer/src/cli.ts fleet install, upgrade and status
// read the key factory login saved for that factory in the macOS Keychain (service com.beercanlabs.factory-cli,
// account = factory origin) when no FACTORY_TOKEN, no saved session.json and no credentials.json key apply,
// under the same fk1: rules as credentials.json, and never print, copy or write it.
// This machine is not a Mac, so a fake `security` first on PATH stands in for the macOS Keychain, and the
// commands run as if on macOS through a preload that sets process.platform to darwin. All keys are fake.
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
const KEYCHAIN_SECRET = 'fk_keychain-saved-login-key-KKK';
const KEYCHAIN_ENTRY = 'fk1:' + KEYCHAIN_SECRET;
const CREDS_SECRET = 'fk_keychain-test-credentials-key-CCC';
const SESSION_KEY = 'fk_keychain-test-session-key-SSS';
const ENV_KEY = 'fk_keychain-test-env-token-EEE';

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
  const h = mkdtempSync(join(tmpdir(), 'bcl-keychain-home-'));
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

async function run(cmd: Cmd, setup: (h: string, url: string) => void, opts: { darwin?: boolean; env?: NodeJS.ProcessEnv; echo?: boolean; json?: boolean } = {}) {
  let result!: { code: number | null; timedOut: boolean; out: string; err: string; h: string; url: string; auth: string[]; calls: string[] };
  await withFactory({}, async (factory) => {
    const auth: string[] = [];
    const proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const hd = String(req.headers.authorization ?? '');
        const bearer = hd.startsWith('Bearer ') ? hd.slice(7) : '';
        if (hd) auth.push(bearer === KEYCHAIN_SECRET ? 'keychain' : bearer === CREDS_SECRET ? 'credentials' : bearer === SESSION_KEY ? 'session' : bearer === ENV_KEY ? 'env' : hd.startsWith('Bearer fk1:') ? 'prefixed' : 'other');
        if (hd.startsWith('Bearer ') && !bearer.startsWith('fk_')) {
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
      const r = await runCli(argsFor(cmd, url, opts.json), { ...m.env, ...(opts.env ?? {}) });
      result = { ...r, h: m.h, url, auth: [...auth], calls: securityCalls(m.h) };
    } finally { proxy.close(); }
  });
  return result;
}

function assertNoKey(r: { out: string; err: string; h: string }) {
  const all = r.out + r.err;
  for (const k of [KEYCHAIN_SECRET, KEYCHAIN_ENTRY, CREDS_SECRET, SESSION_KEY, ENV_KEY]) assert.ok(!all.includes(k), 'a saved sign-in was printed');
  for (const f of filesUnder(join(r.h, '.config'))) {
    const c = readFileSync(f, 'utf8');
    assert.ok(!c.includes(KEYCHAIN_SECRET), 'the Keychain key was copied to ' + f);
  }
}

for (const cmd of ['fleet', 'install'] as const) {
  test(cmd + ': on macOS, uses the key factory login saved in the Keychain', async () => {
    const r = await run(cmd, (h, url) => saveKeychain(h, url, KEYCHAIN_ENTRY));
    assert.equal(r.timedOut, false);
    assert.equal(r.code, 4, r.out + r.err);
    assert.ok(r.auth.includes('keychain'), 'sent the Keychain key without its prefix: ' + r.auth.join(','));
    assert.ok(!r.auth.includes('prefixed'));
    assert.ok(r.calls.some((c) => c.includes('-s com.beercanlabs.factory-cli') && c.includes('-a ' + new URL(r.url).origin) && c.endsWith('-w')), 'read the Keychain the way the factory CLI does: ' + r.calls.join(' | '));
    assertNoKey(r);
  });
}

for (const cmd of ['upgrade', 'status'] as const) {
  test('installer fleet ' + cmd + ': on macOS, uses the key factory login saved in the Keychain', async () => {
    const r = await run(cmd, (h, url) => saveKeychain(h, url, KEYCHAIN_ENTRY));
    assert.equal(r.timedOut, false);
    assert.notEqual(r.code, 1, r.out + r.err);
    assert.doesNotMatch(r.out + r.err, /factory session is missing/);
    assert.ok(r.auth.includes('keychain'), r.auth.join(','));
    assertNoKey(r);
  });
}

test('not on macOS, the Keychain is not read', async () => {
  const r = await run('fleet', (h, url) => saveKeychain(h, url, KEYCHAIN_ENTRY), { darwin: false });
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /factory session is missing/);
  assert.equal(r.calls.length, 0, 'security was not run');
});

test('on macOS, a Keychain entry without the fk1: prefix is not a factory login key', async () => {
  const r = await run('install', (h, url) => saveKeychain(h, url, KEYCHAIN_SECRET));
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /factory session is missing/);
});

test('on macOS, a Keychain entry that is only fk1: counts as no saved sign-in', async () => {
  const r = await run('fleet', (h, url) => saveKeychain(h, url, 'fk1:'));
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /factory session is missing/);
});

test('on macOS, an oidc1: Keychain entry counts as no saved sign-in', async () => {
  const r = await run('fleet', (h, url) => saveKeychain(h, url, 'oidc1:eyJraW5kIjoib2lkYyJ9'));
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /factory session is missing/);
});

test('on macOS, a Keychain entry for another factory is not used', async () => {
  const r = await run('install', (h) => saveKeychain(h, '', KEYCHAIN_ENTRY, 'https://other.example.com'));
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /factory session is missing/);
});

test('on macOS, with no Keychain entry and nothing else saved, the command still fails promptly', async () => {
  const r = await run('fleet', () => {});
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /factory session is missing/);
});

test('on macOS, the credentials.json key comes before the Keychain', async () => {
  const r = await run('install', (h, url) => { saveCredentials(h, { [url]: 'fk1:' + CREDS_SECRET }); saveKeychain(h, url, KEYCHAIN_ENTRY); });
  assert.equal(r.code, 4, r.out + r.err);
  assert.ok(r.auth.includes('credentials') && !r.auth.includes('keychain'), r.auth.join(','));
});

test('on macOS, the saved session comes before the Keychain', async () => {
  const r = await run('fleet', (h, url) => { saveSession(h, url, SESSION_KEY); saveKeychain(h, url, KEYCHAIN_ENTRY); });
  assert.equal(r.code, 4, r.out + r.err);
  assert.ok(r.auth.includes('session') && !r.auth.includes('keychain'), r.auth.join(','));
});

test('on macOS, FACTORY_TOKEN comes before the Keychain', async () => {
  const r = await run('install', (h, url) => saveKeychain(h, url, KEYCHAIN_ENTRY), { env: { FACTORY_TOKEN: ENV_KEY } });
  assert.equal(r.code, 4, r.out + r.err);
  assert.ok(r.auth.includes('env') && !r.auth.includes('keychain'), r.auth.join(','));
});

for (const json of [false, true]) {
  test('status' + (json ? ' --json' : '') + ': on macOS, never prints the Keychain key when the factory repeats it in agent states', async () => {
    const r = await run('status', (h, url) => saveKeychain(h, url, KEYCHAIN_ENTRY), { echo: true, json });
    const all = r.out + r.err;
    assert.notEqual(r.code, 1, all);
    assert.ok(r.auth.includes('keychain'), r.auth.join(','));
    assert.ok(all.includes('[redacted:token]'), 'shown as [redacted:token]: ' + all);
    assertNoKey(r);
  });
}

test('node fleet/cli.ts: on macOS, never prints the Keychain key when the factory repeats it in agent states', async () => {
  const r = await run('fleet', (h, url) => saveKeychain(h, url, KEYCHAIN_ENTRY), { echo: true });
  assert.ok(r.auth.includes('keychain'), r.auth.join(','));
  assertNoKey(r);
});

// Review of #144: one run reads the Keychain for a factory at most once, and a read that does not answer within
// 10 seconds is stopped for certain, even if `security` ignores SIGTERM.
function slowSecurity(h: string, mode: 'hang' | 'hangterm') {
  const f = join(h, 'fakebin', 'security');
  const s = readFileSync(f, 'utf8').split('\n');
  s.splice(2, 0, mode === 'hang' ? 'exec sleep 60' : "trap '' TERM; exec sleep 60");
  writeFileSync(f, s.join('\n'));
}

async function runSlow(cmd: Cmd, mode: 'hang' | 'hangterm', env: NodeJS.ProcessEnv = {}, setup: (h: string, url: string) => void = () => {}) {
  let result!: { code: number | null; timedOut: boolean; out: string; err: string; h: string; auth: string[]; calls: string[]; ms: number };
  await withFactory({}, async (factory) => {
    const auth: string[] = [];
    const proxy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const hd = String(req.headers.authorization ?? '');
        const bearer = hd.startsWith('Bearer ') ? hd.slice(7) : '';
        if (hd) auth.push(bearer === ENV_KEY ? 'env' : bearer === KEYCHAIN_SECRET ? 'keychain' : 'other');
        const headers = { ...req.headers }; delete headers.host;
        const up = http.request(factory.url + req.url, { method: req.method, headers }, (ur) => {
          res.writeHead(ur.statusCode ?? 502, ur.headers); ur.pipe(res);
        });
        up.on('error', () => res.writeHead(502).end());
        up.end(Buffer.concat(chunks));
      });
    });
    await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', ok));
    const url = 'http://127.0.0.1:' + (proxy.address() as { port: number }).port;
    try {
      const m = macHome();
      setup(m.h, url);
      slowSecurity(m.h, mode);
      const t0 = Date.now();
      const r = await runCli(argsFor(cmd, url), { ...m.env, BCL_FLEET_KEYCHAIN_TIMEOUT_MS: '1000', ...env }, 45000);
      result = { ...r, h: m.h, auth: [...auth], calls: securityCalls(m.h), ms: Date.now() - t0 };
    } finally { proxy.close(); }
  });
  return result;
}

for (const cmd of ['fleet', 'install'] as const) {
  test(cmd + ': on macOS, with FACTORY_TOKEN set, a security that does not answer delays the run by one timeout and the install still finishes', async () => {
    const r = await runSlow(cmd, 'hang', { FACTORY_TOKEN: ENV_KEY }, (h, url) => saveKeychain(h, url, KEYCHAIN_ENTRY));
    assert.equal(r.timedOut, false);
    assert.equal(r.code, 4, r.out + r.err);
    assert.ok(r.auth.includes('env') && !r.auth.includes('keychain'), r.auth.join(','));
    assert.equal(r.calls.length, 1, 'the Keychain is read at most once: ' + r.calls.length);
    assert.ok(r.ms < 25000, 'took ' + r.ms + ' ms');
    assertNoKey(r);
  });

  test(cmd + ': on macOS, a security that ignores SIGTERM is stopped at the timeout and counts as no saved sign-in', async () => {
    const r = await runSlow(cmd, 'hangterm');
    assert.equal(r.timedOut, false, 'the command did not hang');
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /factory session is missing/);
    assert.ok(r.ms < 25000, 'took ' + r.ms + ' ms');
  });
}
