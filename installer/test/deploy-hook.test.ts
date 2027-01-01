// The install gives Thanos the webhook that a failed CI/CD deploy calls, and Flo the one that the Product Portal calls
// (docs/it/install-path.md, "Thanos's deploy hook" and "Flo's hook").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFleet, type CommandCtx } from '../src/command.ts';
import { buildDefinition, validateDefinition } from '../src/definition.ts';
import { DEPLOY_HOOK_SECRET, FLOW_HOOK_SECRET } from '../../thanos/src/deploy-hook.ts';
import { FlowHook } from '../../portal/src/setup/flow-hook.ts';
import { deployHookItem } from '../../portal/src/setup/deploy-hook-item.ts';
import { TEST_PORTAL_IMAGE, type FakeFactory, type FakeFactoryOptions } from './fake-factory.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';

const HOOK = [{ type: 'webhook', secretRef: DEPLOY_HOOK_SECRET }];
const FLOW_HOOK = [{ type: 'webhook', secretRef: FLOW_HOOK_SECRET }];
const SETTINGS = '/api/v1/agents/acme-thanos/settings';
const INSTALL = ['install', '--yes', '--portal-image', TEST_PORTAL_IMAGE];
type Run = (...args: string[]) => Promise<{ code: number; text: string }>;

async function withFleet(opts: FakeFactoryOptions, work: (f: FakeFactory, run: Run) => Promise<void>) {
  await withFactory({ realSkillShapes: true, realKeymasterShapes: true, ...opts }, async (f) => {
    const ctx: CommandCtx = { env: { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token' } };
    await work(f, async (...args) => {
      const cap = captureIo();
      const code = await runFleet([...args, '--url', f.url], cap.io, ctx);
      return { code, text: cap.stdout + cap.stderr };
    });
  });
}
const settingsWrites = (f: FakeFactory) => f.writes.filter((w) => w.method === 'PUT' && w.path === SETTINGS).length;

test('only Flo and Thanos have a webhook in the definition, and a trigger that is not a named webhook is refused', () => {
  const def = buildDefinition({ commit: 'abcdef1' });
  assert.deepEqual(def.roles.filter((r) => r.triggers).map((r) => [r.role, r.triggers]), [['flow', FLOW_HOOK], ['thanos', HOOK]]);
  for (const bad of [{ type: 'cron', secretRef: 'X' }, { type: 'webhook', secretRef: 'the value itself' }, { type: 'webhook' }]) {
    const roles = def.roles.map((r) => (r.role === 'thanos' ? { ...r, triggers: [bad] } : r));
    assert.match(validateDefinition({ ...def, roles }).join(), /a trigger is a webhook/, JSON.stringify(bad));
  }
});

test('an install sets the webhook once and says in plain steps where its secret goes; with the secret it is ready', async () => {
  await withFleet({}, async (f, run) => {
    const plan = await run('install', '--plan-only');
    assert.match(plan.text, /not on the factory yet/);
    const first = await run(...INSTALL);
    assert.deepEqual(f.agents.get('acme-thanos')!.triggers, HOOK);
    assert.ok([...f.agents.values()].every((a) => ['acme-thanos', 'acme-flow'].includes(a.id) || !a.triggers), 'nobody else gets one');
    assert.deepEqual(f.agents.get('acme-flow')!.triggers, FLOW_HOOK);
    assert.match(first.text, /open step {2}acme-flow: the webhook is set and waits for its secret\. Until then the work on a map stops[^\n]*\n\s+1\. In the Product Portal, open fleet setup/);
    assert.match(first.text, /open step {2}acme-thanos: the webhook is set and waits for its secret/);
    assert.match(first.text, /1\. Make a secret[^\n]*\n\s+2\. In the Agent Factory, open the credentials page of acme-thanos[^\n]*\n\s+3\. Store the same value[^\n]*\n\s+4\. Have the product's CI\/CD job created again/);
    const writes = settingsWrites(f);

    // Again on the Thanos that is there: nothing is written, with and without the secret.
    const again = await run('upgrade', '--yes', '--portal-image', TEST_PORTAL_IMAGE);
    assert.equal(again.code, first.code);
    f.agents.get('acme-thanos')!.hookSecret = true;
    const ready = await run('upgrade', '--yes', '--portal-image', TEST_PORTAL_IMAGE);
    assert.match(ready.text, /ready {2}acme-thanos: a signed call/);
    assert.match((await run('status')).text, /ready {2}acme-thanos: a signed call/);
    assert.equal(settingsWrites(f), writes);
  });
});

test('a Thanos that an earlier install made gets the webhook on the next upgrade; status alone sets nothing', async () => {
  await withFleet({}, async (f, run) => {
    await run(...INSTALL);
    delete f.agents.get('acme-thanos')!.triggers;
    assert.match((await run('status')).text, /not set {2}acme-thanos/);
    assert.equal(f.agents.get('acme-thanos')!.triggers, undefined);
    await run('upgrade', '--yes', '--portal-image', TEST_PORTAL_IMAGE);
    assert.deepEqual(f.agents.get('acme-thanos')!.triggers, HOOK);
  });
});

test('a factory that is too old, or a person who may not set it: said clearly, and the install ends as it does otherwise', async () => {
  let usual = -1;
  await withFleet({}, async (_f, run) => { usual = (await run(...INSTALL)).code; });
  for (const [agentTriggers, says] of [[false, /not possible yet {2}acme-thanos: this factory cannot give an agent a webhook yet\. Update the factory, then run factory fleet upgrade/], ['refused', /open step {2}acme-thanos: you may not let another system start an agent \(HTTP 403\)\. A factory admin, who holds policy\.set/]] as const) {
    await withFleet({ agentTriggers }, async (f, run) => {
      const r = await run(...INSTALL);
      assert.match(r.text, says);
      assert.match(r.text, /a failed deploy is recorded and posted on the pull request, and starts nobody/);
      assert.equal(r.code, usual, 'the same result as with a webhook');
      assert.equal(f.agents.get('acme-thanos')!.triggers, undefined);
      assert.ok(f.agents.has('acme-tessa') && f.agents.get('acme-thanos')!.soul, 'the rest is installed');
    });
  }
});

test('a webhook that somebody else set on Thanos is left as it is', async () => {
  await withFleet({}, async (f, run) => {
    await run(...INSTALL);
    const own = [{ type: 'webhook', secretRef: 'OWN_HOOK' }];
    f.agents.get('acme-thanos')!.triggers = own;
    const r = await run('upgrade', '--yes', '--portal-image', TEST_PORTAL_IMAGE);
    assert.match(r.text, /left as it is {2}acme-thanos: it has a webhook of its own, signed with OWN_HOOK/);
    assert.deepEqual(f.agents.get('acme-thanos')!.triggers, own);
  });
});

test('fleet setup in the portal says when the secret is missing, where it goes, and when it is there', async () => {
  await withFleet({}, async (f, run) => {
    const read = async (path: string) => {
      const r = await fetch(f.url + path, { headers: { authorization: 'Bearer test-token' } });
      return { status: r.status, body: await r.json() as unknown };
    };
    await run(...INSTALL);
    const missing = await deployHookItem('acme-thanos', read);
    assert.equal(missing.state, 'not-ready');
    assert.match(missing.detail, /secret of acme-thanos's webhook is still missing\. 1\. Make a secret.* 2\. In the Agent Factory, open the credentials page of acme-thanos/);
    f.agents.get('acme-thanos')!.hookSecret = true;
    assert.equal((await deployHookItem('acme-thanos', read)).state, 'ready');
    delete f.agents.get('acme-thanos')!.triggers;
    assert.match((await deployHookItem('acme-thanos', read)).detail, /has no webhook on the factory yet\. A factory admin runs factory fleet upgrade/);
    assert.equal((await deployHookItem('acme-thanos', async () => null)).state, 'not-checked');
    assert.equal((await deployHookItem('acme-thanos', async (p) => (/credentials/.test(p) ? { status: 403, body: {} } : { status: 200, body: { settings: { triggers: HOOK } } }))).state, 'not-checked');
  });
});

test('the portal makes the secret of Flo\'s webhook on the factory the install set up, and both then say ready', async () => {
  await withFleet({}, async (f, run) => {
    const ask = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(f.url + path, { method, headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json() as unknown };
    };
    await run(...INSTALL);
    const hook = new FlowHook({ factoryUrl: f.url });
    const before = await hook.item('acme-flow', (p) => ask('GET', p), true);
    assert.equal(before.canAllow, true, before.detail);
    assert.equal(await hook.setUp('acme-flow', ask), null);
    assert.equal((await hook.item('acme-flow', (p) => ask('GET', p), true)).state, 'ready');
    assert.match((await run('status')).text, /ready {2}acme-flow: the Product Portal wakes it by itself/);
  });
});
