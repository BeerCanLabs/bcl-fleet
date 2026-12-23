// #181: node fleet/cli.ts signed in with a fixed client id, 'fleet-install', that no factory registers, so the factory
// answered 401 invalid_client. The interactive sign-in is now the installer's: browser sign-in on a loopback address
// when the factory offers it, else a device code, with a client registered with the factory first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installFleet } from '../install.ts';
import { FakeFactory, type FakeFactoryOptions } from '../../installer/test/fake-factory.ts';

async function withFactory(opts: FakeFactoryOptions, fn: (factory: FakeFactory) => Promise<void>) {
  const factory = new FakeFactory(opts);
  await factory.listen();
  try { await fn(factory); } finally { await factory.close(); }
}

function isolatedEnv(): NodeJS.ProcessEnv {
  const home = mkdtempSync(join(tmpdir(), 'fleet-signin-'));
  // No token and no saved sign-in, so the install signs in interactively.
  return { HOME: home, XDG_CONFIG_HOME: join(home, '.config'), BCL_FLEET_HOME: join(home, 'fleet'), BCL_INTENT_MAP_UPDATE: 'off', PATH: process.env.PATH };
}

test('#181: on a terminal with no session, the install signs in through the factory login in the browser and installs', async () => {
  await withFactory({}, async (factory) => {
    const lines: string[] = [];
    const opened: string[] = [];
    const result = await installFleet({
      factoryUrl: factory.url,
      interactive: true,
      env: isolatedEnv(),
      io: {
        say: (t) => lines.push(t),
        err: (t) => lines.push(t),
        // The fake's login page sends the browser back to the loopback address, as the factory does after sign-in.
        openBrowser: async (url) => { opened.push(url); await fetch(url); },
      },
    });
    const out = lines.join('\n');
    assert.notEqual(result.code, 1, out);
    assert.equal(opened.length, 1, out);
    assert.match(opened[0]!, /\/login\?/);
    assert.equal(factory.agents.size, 6, out);
    assert.ok(!factory.clientIdsSeen.includes('fleet-install'), 'no fixed client id is sent');
  });
});

test('#181: when the factory offers only a device code, the install registers a client first and signs in with it', async () => {
  await withFactory({ deviceSignInOnly: true }, async (factory) => {
    const lines: string[] = [];
    const result = await installFleet({
      factoryUrl: factory.url,
      interactive: true,
      env: isolatedEnv(),
      io: { say: (t) => lines.push(t), err: (t) => lines.push(t) },
    });
    const out = lines.join('\n');
    assert.notEqual(result.code, 1, out);
    assert.match(out, /enter code ABCD-EFGH/);
    assert.equal(factory.clients.size, 1, 'one client registered');
    assert.ok(factory.clientIdsSeen.length > 0 && factory.clientIdsSeen.every((id) => factory.clients.has(id)), factory.clientIdsSeen.join(', '));
    assert.equal(factory.agents.size, 6, out);
  });
});

test('#181: the test factory refuses a client it did not register, as the real factory does (invalid_client)', async () => {
  await withFactory({}, async (factory) => {
    const res = await fetch(`${factory.url}/device_authorization`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: 'fleet-install', scope: 'api' }).toString(),
    });
    assert.equal(res.status, 401);
    assert.equal((await res.json() as { error: string }).error, 'invalid_client');
  });
});
