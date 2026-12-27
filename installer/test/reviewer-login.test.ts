// The installer passes a given reviewer login to Flo as FLEET_REVIEWER_LOGIN, says when there is none, and never
// makes one up.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runFleet, type CommandCtx } from '../src/command.ts';
import { installFleet } from '../../fleet/install.ts';
import { captureIo, sampleAnswers, tempHome, withFactory } from './helpers.ts';
import type { FakeFactory } from './fake-factory.ts';

const context = (): CommandCtx => ({ env: { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token' } });
async function fleet(factory: FakeFactory, ctx: CommandCtx, ...args: string[]) {
  const cap = captureIo();
  const code = await runFleet([...args, '--url', factory.url], cap.io, ctx);
  return { code, out: cap.stdout, err: cap.stderr };
}
const floLogin = (f: FakeFactory) => (f.agents.get('acme-flow')!.policy.env as Record<string, string>).FLEET_REVIEWER_LOGIN;

test('without a login, plan and status say it is missing and none is set', async () => {
  await withFactory({}, async (factory) => {
    const ctx = context();
    const installed = await fleet(factory, ctx, 'install', '--yes');
    assert.match(installed.out, /warn reviewer-login: FLEET_REVIEWER_LOGIN is not set on acme-flow/);
    assert.equal(floLogin(factory), undefined);
    assert.match((await fleet(factory, ctx, 'status')).out, /Reviewer login: FLEET_REVIEWER_LOGIN is not set on acme-flow/);
    const verified = await fleet(factory, ctx, 'status', '--verify', '--yes');
    assert.match(verified.out, /warn FLEET_REVIEWER_LOGIN is not set/);
    assert.match(verified.out, /Verification passed/);
  });
});

test('a login given with --reviewer-login is set on Flo, kept by later upgrades, and replaced by a new one', async () => {
  await withFactory({}, async (factory) => {
    const ctx = context();
    await fleet(factory, ctx, 'install', '--yes');
    await fleet(factory, ctx, 'upgrade', '--yes', '--reviewer-login', 'acme-rev[bot]');
    assert.equal(floLogin(factory), 'acme-rev[bot]');
    const again = await fleet(factory, ctx, 'upgrade', '--yes');
    assert.equal(floLogin(factory), 'acme-rev[bot]');
    assert.match(again.out, /ok {3}reviewer-login/);
    // One set by hand on the factory stands until the installer is given another.
    (factory.agents.get('acme-flow')!.policy.env as Record<string, string>).FLEET_REVIEWER_LOGIN = 'other-rev[bot]';
    await fleet(factory, ctx, 'upgrade', '--yes');
    assert.equal(floLogin(factory), 'other-rev[bot]');
    await fleet(factory, ctx, 'upgrade', '--yes', '--reviewer-login', 'acme-rev[bot]');
    assert.equal(floLogin(factory), 'acme-rev[bot]');
  });
});

test('an answers file may give the login, and a value that is not a login is refused', async () => {
  await withFactory({}, async (factory) => {
    const bad = await fleet(factory, context(), 'install', '--yes', '--reviewer-login', 'not a login');
    assert.equal(bad.code, 2);
    assert.equal(factory.writes.length, 0);
    const file = join(tempHome(), 'answers.json');
    writeFileSync(file, JSON.stringify({ ...sampleAnswers, reviewerLogin: 'acme-rev[bot]' }));
    await fleet(factory, context(), 'install', '--yes', '--answers', file);
    assert.equal(floLogin(factory), 'acme-rev[bot]');
  });
});

test('the one command takes the login from fleet.json', async () => {
  await withFactory({}, async (factory) => {
    const lines: string[] = [];
    await installFleet({
      factoryUrl: factory.url, token: 'test-token', env: { BCL_FLEET_HOME: tempHome() },
      fleet: { reviewerLogin: 'acme-rev[bot]' }, io: { say: (t) => lines.push(t), err: (t) => lines.push(t) },
    });
    assert.equal(floLogin(factory), 'acme-rev[bot]', lines.join('\n'));
    assert.match(lines.join('\n'), /Reviewer login: acme-rev\[bot\]/);
  });
});
