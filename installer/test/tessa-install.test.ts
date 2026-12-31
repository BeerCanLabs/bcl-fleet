import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startFactoryDouble } from '../src/double.ts';
import { httpTransport } from '../src/tessa-factory.ts';
import { applyTessaInstall, planTessaInstall, wakeTessa } from '../src/tessa.ts';
import { assertInstallTarget } from '../src/url.ts';
import { TESSA_DEFINITION } from '../src/tessa-definition.ts';

test('refuses a non-loopback factory URL', () => {
  assert.throws(() => assertInstallTarget('https://factory.example', false), /non-loopback/);
  assert.equal(assertInstallTarget('http://127.0.0.1:8787', false).hostname, '127.0.0.1');
});

test('installs Tessa on the factory double and leaves her model unset', async () => {
  const factory = await startFactoryDouble();
  try {
    const t = httpTransport(factory.url, factory.token);
    const plan = await planTessaInstall(t);
    assert.equal(plan.create, true);
    assert.equal(plan.modelTier, null);
    const installed = await applyTessaInstall(t);
    assert.equal(installed.agent.id, 'tessa');
    assert.deepEqual(installed.skills.map((s) => s.id), ['qa', 'qa-browser', 'qa-load']);
    assert.equal(installed.models.tier, null);
    assert.equal(installed.models.model, null);
    // What a product added to her policy stays when she is installed again.
    const jobs = [{ repository: 'acme/web', workflow: 'fleet-tessa.yml', ref: 'main' }];
    factory.agents.get('tessa')!.policy = { ...factory.agents.get('tessa')!.policy, ciJobs: jobs };
    const again = await applyTessaInstall(t);
    assert.equal(again.plan.create, false);
    assert.deepEqual(factory.agents.get('tessa')!.policy.ciJobs, jobs);
    const wake = await wakeTessa(t, { event: 'fleet-verify' }) as { state: string };
    assert.equal(wake.state, 'DONE');
    assert.equal(TESSA_DEFINITION.modelTier, null);
  } finally {
    await factory.close();
  }
});

test('refuses to assign a model while qa.model_tier is unset', async () => {
  const factory = await startFactoryDouble();
  try {
    const t = httpTransport(factory.url, factory.token);
    await applyTessaInstall(t);
    const refused = await t.request('PUT', '/api/v1/agents/tessa/models', { tier: 'standard' });
    assert.equal(refused.status, 409);
  } finally {
    await factory.close();
  }
});
