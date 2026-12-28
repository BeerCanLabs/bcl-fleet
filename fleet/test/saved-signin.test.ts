
// Regression tests: node fleet/cli.ts uses a saved sign-in for that factory (the session an earlier fleet
// sign-in saved, or the key factory login saved in factory-cli/credentials.json) when no FACTORY_TOKEN is set,
// never prints it, and still fails promptly with no token, no saved sign-in and no terminal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFactory } from '../../installer/test/helpers.ts';
import { cliEnv } from './no-lookup.ts';
import type { FakeFactoryOptions } from '../../installer/test/fake-factory.ts';

const fleetCli = fileURLToPath(new URL('../cli.ts', import.meta.url));
// factory login saves fk1: followed by the fk_ key; the command must send the key without the prefix.
const CREDS_SECRET = 'fk_saved-credentials-key-AAA';
const CREDS_KEY = 'fk1:' + CREDS_SECRET;
const SESSION_KEY = 'fk1-saved-session-key-BBB';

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
  const h = mkdtempSync(join(tmpdir(), 'bcl-fleet-home-'));
  mkdirSync(join(h, '.config', 'factory-cli'), { recursive: true });
  return h;
}
function saveCredentials(h: string, entries: Record<string, unknown>) {
  writeFileSync(join(h, '.config', 'factory-cli', 'credentials.json'), JSON.stringify(entries), { mode: 0o600 });
}
function saveSession(h: string, url: string, token: string) {
  const dir = join(h, '.config', 'bcl-fleet', 'fleet', new URL(url).host.replace(':', '_'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.json'), JSON.stringify({ factory: url, method: 'factory-cli', token }));
}
function sessionFile(h: string, url: string) {
  return join(h, '.config', 'bcl-fleet', 'fleet', new URL(url).host.replace(':', '_'), 'session.json');
}

async function run(opts: FakeFactoryOptions, setup: (h: string, url: string) => void, extraEnv: NodeJS.ProcessEnv = {}) {
  let result!: Awaited<ReturnType<typeof runCli>> & { home: string; url: string };
  await withFactory(opts, async (factory) => {
    const h = home();
    setup(h, factory.url);
    const r = await runCli([fleetCli, factory.url], { HOME: h, ...extraEnv });
    result = { ...r, home: h, url: factory.url };
  });
  return result;
}

test('one-command install uses the key factory login saved for that factory', async () => {
  const r = await run({}, (h, url) => saveCredentials(h, { [url]: CREDS_KEY }));
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 4, r.out + r.err);
  assert.match(r.out, /Installed the fleet on/);
  assert.doesNotMatch(r.out + r.err, /factory session is missing/);
  assert.ok(!(r.out + r.err).includes(CREDS_KEY), 'the saved key is not printed');
  assert.equal(existsSync(sessionFile(r.home, r.url)), false, 'the saved key is not copied to session.json');
  assert.ok(!(r.out + r.err).includes(CREDS_SECRET), 'the saved key is not printed');
});

test('one-command install matches the factory login key by origin, ignoring a trailing slash', async () => {
  const r = await run({}, (h, url) => saveCredentials(h, { [`${url}/`]: CREDS_KEY }));
  assert.equal(r.code, 4, r.out + r.err);
});

test('one-command install uses the session an earlier fleet sign-in saved', async () => {
  const r = await run({}, (h, url) => saveSession(h, url, SESSION_KEY));
  assert.equal(r.code, 4, r.out + r.err);
  assert.ok(!(r.out + r.err).includes(SESSION_KEY));
});

test('a factory login key saved for another factory is not used', async () => {
  const r = await run({}, (h) => saveCredentials(h, { 'https://other-factory.example': CREDS_KEY }));
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /factory session is missing/);
});

test('a malformed credentials file counts as no saved sign-in', async () => {
  const r = await run({}, (h) => writeFileSync(join(h, '.config', 'factory-cli', 'credentials.json'), 'not json'));
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /factory session is missing/);
  assert.match(r.err, /no saved sign-in was found/);
});

test('an empty FACTORY_TOKEN counts as not set, and the saved sign-in is used', async () => {
  const r = await run({}, (h, url) => saveCredentials(h, { [url]: CREDS_KEY }), { FACTORY_TOKEN: '' });
  assert.equal(r.code, 4, r.out + r.err);
});

test('a failed skill adoption never prints the saved key the command signed in with', async () => {
  const echoed = ('failed for key ' + CREDS_KEY + ' and session ' + SESSION_KEY);
  for (const which of ['credentials', 'session'] as const) {
    const r = await run({ refuseSkills: ['board-ops'], refuseSkillStatus: 500, refuseSkillError: echoed }, (h, url) => {
      if (which === 'credentials') saveCredentials(h, { [url]: CREDS_KEY }); else saveSession(h, url, SESSION_KEY);
    });
    assert.equal(r.code, 1, r.out + r.err);
    const used = which === 'credentials' ? CREDS_KEY : SESSION_KEY;
    assert.ok(!(r.out + r.err).includes(used), which + ' key printed');
    assert.match(r.err, /skill adoption board-ops on \S+-flow failed \(HTTP 500, failed for key .*\)/);
  }
});

test('a saved factory login key is sent without its fk1: prefix, as the factory CLI sends it', async () => {
  const { factoryCliSavedKey } = await import('../auth.ts');
  const h = home();
  const url = 'https://factory.example';
  saveCredentials(h, { [url]: CREDS_KEY });
  assert.equal(factoryCliSavedKey(url, { HOME: h }), CREDS_SECRET);
});

test('a credentials entry without the fk1: prefix is not a factory login key and counts as no saved sign-in', async () => {
  const r = await run({}, (h, url) => saveCredentials(h, { [url]: CREDS_SECRET }));
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /factory session is missing/);
  assert.match(r.err, /no saved sign-in was found/);
});

test('a credentials entry that is only the fk1: prefix counts as no saved sign-in', async () => {
  const r = await run({}, (h, url) => saveCredentials(h, { [url]: 'fk1:' }));
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.err, /no saved sign-in was found/);
});
