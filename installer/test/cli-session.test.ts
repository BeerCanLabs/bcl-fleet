// Regression tests: factory fleet status, upgrade and install never wait at a sign-in prompt when run
// non-interactively; they use FACTORY_TOKEN, and otherwise fail promptly saying the factory session is missing.
// A failed skill adoption prints the skill, the agent and the HTTP status and error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFleet } from '../src/command.ts';
import { installFleet } from '../../fleet/install.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';
import { cliEnv } from '../../fleet/test/no-lookup.ts';
import type { FakeFactoryOptions } from './fake-factory.ts';
import { requestBody } from '../src/factory.ts';

const installerCli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const fleetCli = fileURLToPath(new URL('../../fleet/cli.ts', import.meta.url));

/** Run a CLI as a separate process with no terminal on stdin, and stop it after timeoutMs. */
function runCli(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 60_000): Promise<{ code: number | null; timedOut: boolean; out: string; err: string; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, args, { env: cliEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, timedOut, out, err, ms: Date.now() - started }); });
  });
}

async function installed(opts: FakeFactoryOptions, fn: (url: string, home: string) => Promise<void>) {
  await withFactory(opts, async (factory) => {
    const home = tempHome();
    const r = await installFleet({ factoryUrl: factory.url, token: 'test-token', env: { BCL_FLEET_HOME: home }, io: { say: () => {}, err: () => {} } });
    assert.ok(r.code === 0 || r.code === 4, `install exit ${r.code}`);
    await fn(factory.url, home);
  });
}

for (const command of ['status', 'upgrade']) {
  test(`non-interactive fleet ${command} uses FACTORY_TOKEN when there is no saved session`, async () => {
    await installed({}, async (url, home) => {
      const r = await runCli([installerCli, 'fleet', command, '--url', url, '--yes'], { BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-token' });
      assert.equal(r.timedOut, false, `${command} was still running after ${r.ms} ms: ${r.err}`);
      assert.doesNotMatch(r.err, /Open http.*to sign in/);
      assert.notEqual(r.code, 1, r.err);
      assert.equal(existsSync(join(home, 'fleet')), true);
    });
  });

  test(`non-interactive fleet ${command} uses FACTORY_OPERATOR_TOKEN too`, async () => {
    await installed({}, async (url, home) => {
      const r = await runCli([installerCli, 'fleet', command, '--url', url, '--yes'], { BCL_FLEET_HOME: home, FACTORY_OPERATOR_TOKEN: 'test-token' });
      assert.equal(r.timedOut, false, r.err);
      assert.notEqual(r.code, 1, r.err);
    });
  });

  test(`non-interactive fleet ${command} with no session fails promptly and says the factory session is missing`, async () => {
    await installed({}, async (url, home) => {
      const r = await runCli([installerCli, 'fleet', command, '--url', url, '--yes'], { BCL_FLEET_HOME: home });
      assert.equal(r.timedOut, false, `${command} was still running after ${r.ms} ms: ${r.err}`);
      assert.equal(r.code, 1, r.err);
      assert.match(r.err, /factory session is missing/);
      assert.match(r.err, /Set FACTORY_TOKEN/);
      assert.doesNotMatch(r.err, /Open http.*to sign in/);
      assert.ok(r.ms < 5000, `took ${r.ms} ms`);
    });
  });
}

test('FACTORY_TOKEN is not saved, and a session saved by an earlier sign-in is still used without a token', async () => {
  await installed({}, async (url, home) => {
    const dir = join(home, 'fleet', new URL(url).host.replace(':', '_'));
    const cap = captureIo();
    const first = await runFleet(['status', '--url', url], cap.io, { env: { BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-token' } });
    assert.notEqual(first, 1, cap.stderr);
    assert.equal(existsSync(join(dir, 'session.json')), false);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.json'), JSON.stringify({ factory: url, method: 'factory-cli', token: 'test-token' }));
    const r = await runCli([installerCli, 'fleet', 'status', '--url', url], { BCL_FLEET_HOME: home });
    assert.equal(r.timedOut, false, r.err);
    assert.notEqual(r.code, 1, r.err);
    assert.doesNotMatch(r.err, /factory session is missing/);
  });
});

test('on a terminal with no session, interactive sign-in is still offered', async () => {
  await installed({}, async (url, home) => {
    const cap = captureIo();
    const code = await runFleet(['status', '--url', url], { ...cap.io, stdin: { isTTY: true } as never }, {
      env: { BCL_FLEET_HOME: home },
      openBrowser: async () => {},
      authTimeoutMs: 300,
    });
    assert.match(cap.stderr, /Factory auth:/);
    assert.doesNotMatch(cap.stderr, /factory session is missing/);
    assert.equal(code, 1);
  });
});

test('one-command install: a failed skill adoption prints the skill, the agent and the HTTP status and error', async () => {
  await withFactory({ refuseSkills: ['board-ops'], refuseSkillStatus: 500, refuseSkillError: 'internal_error' }, async (factory) => {
    const home = tempHome();
    const r = await runCli([fleetCli, factory.url], { BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-token' });
    assert.equal(r.timedOut, false);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /Apply: failed \(skill adoption board-ops on \S+-flow failed \(HTTP 500, internal_error\)\)/);
    assert.doesNotMatch(r.out + r.err, /test-token/);
  });
});

test('factory fleet install --json: a failed skill adoption prints the reason on stderr', async () => {
  await withFactory({ refuseSkills: ['board-ops'], refuseSkillStatus: 403, refuseSkillError: 'forbidden' }, async (factory) => {
    const cap = captureIo();
    const code = await runFleet(['install', '--url', factory.url, '--yes', '--json'], cap.io, {
      request: async (method, path, body) => {
        const res = await fetch(`${factory.url}${path}`, {
          method, headers: { authorization: 'Bearer test-token', accept: 'application/json', ...requestBody(body).headers },
          body: requestBody(body).body,
        });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : null };
      },
      env: { BCL_FLEET_HOME: tempHome() },
    });
    assert.equal(code, 1, cap.stderr);
    assert.match(cap.stderr, /Apply: failed \(skill adoption board-ops on \S+-flow failed \(HTTP 403, forbidden\)\)/);
  });
});

test('one-command install with no token and no terminal fails promptly and says the factory session is missing', async () => {
  await withFactory({}, async (factory) => {
    const r = await runCli([fleetCli, factory.url], { BCL_FLEET_HOME: tempHome() });
    assert.equal(r.timedOut, false);
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.err, /factory session is missing/);
    assert.equal(factory.writes.length, 0);
  });
});


test('a failed skill adoption never prints the token in use, even when the factory error repeats it', async () => {
  const echoed = 'failed for token test-token and key ghp_abcdefghijklmnopqrstuvwxyz123456';
  await withFactory({ refuseSkills: ['board-ops'], refuseSkillStatus: 500, refuseSkillError: echoed }, async (factory) => {
    // node fleet/cli.ts
    const one = await runCli([fleetCli, factory.url], { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token' });
    assert.equal(one.code, 1, one.out + one.err);
    assert.match(one.err, /Apply: failed \(skill adoption board-ops on \S+-flow failed \(HTTP 500, failed for token \[redacted:token\] and key \[redacted:github-token\]\)\)/);
    assert.doesNotMatch(one.out + one.err, /test-token/);
    // factory fleet install, text and --json
    for (const extra of [[], ['--json']]) {
      const home = tempHome();
      const r = await runCli([installerCli, 'fleet', 'install', '--url', factory.url, '--yes', ...extra], { BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-token' });
      assert.equal(r.code, 1, r.out + r.err);
      assert.match(r.out + r.err, /skill adoption board-ops on \S+-flow failed \(HTTP 500, failed for token \[redacted:token\]/);
      assert.doesNotMatch(r.out + r.err, /test-token/);
    }
    // a saved sign-in whose token the factory repeats
    const home = tempHome();
    const dir = join(home, 'fleet', new URL(factory.url).host.replace(':', '_'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.json'), JSON.stringify({ factory: factory.url, method: 'factory-cli', token: 'test-token' }));
    const saved = await runCli([installerCli, 'fleet', 'install', '--url', factory.url, '--yes'], { BCL_FLEET_HOME: home });
    assert.equal(saved.code, 1, saved.out + saved.err);
    assert.match(saved.out, /failed for token \[redacted:token\]/);
    assert.doesNotMatch(saved.out + saved.err, /test-token/);
  });
});

test('safeFactoryError removes tokens in use and keeps ordinary errors', async () => {
  const { safeFactoryError } = await import('../src/apply.ts');
  assert.equal(safeFactoryError('internal_error', ['test-token']), 'internal_error');
  assert.equal(safeFactoryError('bad abc-secret-1\nnext', ['abc-secret-1', undefined]), 'bad [redacted:token] next');
  assert.equal(safeFactoryError('x abc y', ['abc']), 'x abc y');
});
