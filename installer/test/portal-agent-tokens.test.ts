// The Portal lets no agent in without PORTAL_AGENT_TOKENS, and a factory add-on takes no secret, so the install says
// it is not set and never puts a token in the add-on's settings.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFleet, type CommandCtx } from '../src/command.ts';
import { installFleet } from '../../fleet/install.ts';
import { addonErrors, TEST_PORTAL_IMAGE } from './fake-factory.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';

const MISSING = /PORTAL_AGENT_TOKENS is not set/;

test('the add-on contract refuses a token in plain settings', () => {
  assert.ok(addonErrors('fleet', { image: TEST_PORTAL_IMAGE, settings: { PORTAL_AGENT_TOKENS: 'x' } }).length);
});

test('plan, install, status and verify report the missing setting and send no token', async () => {
  await withFactory({}, async (factory) => {
    const ctx: CommandCtx = { env: { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token', PORTAL_AGENT_TOKENS: `rev=${'q'.repeat(40)}` } };
    const run = async (...args: string[]) => {
      const cap = captureIo();
      await runFleet([...args, '--url', factory.url], cap.io, ctx);
      return cap.stdout + cap.stderr;
    };
    assert.match(await run('install', '--plan-only'), MISSING);
    const installed = await run('install', '--yes', '--portal-image', TEST_PORTAL_IMAGE);
    assert.match(installed, MISSING);
    assert.match(await run('status'), MISSING);
    assert.match(await run('status', '--verify', '--yes'), /warn PORTAL_AGENT_TOKENS is not set/);
    assert.equal(JSON.stringify(factory.addonPutBodies).includes('PORTAL_AGENT'), false);
    assert.equal(installed.includes('q'.repeat(40)), false);
  });
});

test('upgrade warns, before applying, that it will drop a wake entry added by hand', async () => {
  await withFactory({}, async (factory) => {
    const ctx: CommandCtx = { env: { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token' } };
    const run = async (...args: string[]) => {
      const cap = captureIo();
      await runFleet([...args, '--url', factory.url], cap.io, ctx);
      return cap.stdout + cap.stderr;
    };
    await run('install', '--yes');
    assert.doesNotMatch(await run('upgrade', '--plan-only'), /wake-list/);
    const flo = factory.agents.get('acme-flow')!;
    (flo.policy.wakeAgents as string[]).push('acme-ux-designer');
    const writes = factory.writes.length;
    assert.match(await run('upgrade', '--plan-only'), /warn wake-list: .*acme-ux-designer.*acme-flow/);
    assert.equal(factory.writes.length, writes);
    assert.match(await run('upgrade', '--yes', '--json'), /warning: .*acme-ux-designer/);

    // The one command says so too, before it applies.
    (flo.policy.wakeAgents as string[]).push('acme-ux-designer');
    const lines: string[] = [];
    await installFleet({ factoryUrl: factory.url, token: 'test-token', env: ctx.env, io: { say: (t) => lines.push(t), err: (t) => lines.push(t) } });
    const text = lines.join('\n');
    assert.match(text, /warning: .*acme-ux-designer/);
    assert.ok(text.indexOf('warning: applying') < text.indexOf('Installed the fleet'), text);
  });
});
