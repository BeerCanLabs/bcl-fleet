// Flo builds and deploys with Cody, Rev, Thanos and Tessa (docs/flow-handoff.md), so the fleet definition lets her
// wake each of them and the install verification confirms she reaches each of them.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runFleet } from '../src/command.ts';
import { buildDefinition, loadPublishedDefinition } from '../src/definition.ts';
import { httpTransport } from '../src/factory.ts';
import { verifyFleet } from '../src/verify.ts';
import { parseAnswers } from '../src/prompts.ts';
import { captureIo, sampleAnswers, tempHome, withFactory } from './helpers.ts';

const SIX = ['flow', 'cody', 'rev', 'archie', 'tessa', 'thanos'];

test('Flo may wake Cody, Rev, Thanos and Tessa', () => {
  for (const def of [buildDefinition({ commit: 'abcdef1' }), loadPublishedDefinition()]) {
    const flo = def.roles.find((r) => r.role === 'flow')!;
    for (const role of ['cody', 'rev', 'thanos', 'tessa']) assert.ok(flo.wakeAgents.includes(role), `${role} missing from ${flo.wakeAgents}`);
  }
});

async function verify(unreachable: string[]) {
  return await withFactory({ unreachable }, async (factory) => {
    for (const role of SIX) factory.agents.set(`acme-${role}`, { id: `acme-${role}`, policy: {}, models: { models: [] }, skills: [], credentials: [] });
    const report = await verifyFleet({
      transport: httpTransport(factory.url, 'test-token'),
      definition: buildDefinition({ commit: 'abcdef1' }),
      answers: parseAnswers({ ...sampleAnswers, agents: SIX }),
      timeoutSeconds: 2,
    });
    return report.checks.find((c) => c.id === 'reach')!;
  });
}

test('the reach check passes when Flo reaches all four', async () => {
  const reach = await verify([]);
  assert.equal(reach.status, 'pass', reach.detail);
  assert.match(reach.detail, /Tessa/);
  assert.match(reach.detail, /Thanos/);
});

for (const role of ['tessa', 'thanos', 'rev', 'cody']) {
  test(`the reach check fails when Flo cannot reach ${role}`, async () => {
    const reach = await verify([`acme-${role}`]);
    assert.equal(reach.status, 'fail', reach.detail);
    assert.match(reach.detail, new RegExp(`${role}=false`));
  });
}

test('an upgrade of a fleet installed from an older definition gives Flo the four wake targets', async () => {
  await withFactory({}, async (factory) => {
    const home = tempHome();
    const ctx = { env: { BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-token' } };
    await runFleet(['install', '--url', factory.url, '--yes'], captureIo().io, ctx);
    // Leave behind what an install from definition 0.1.0 left: its saved definition, record and policy.
    const host = readdirSync(join(home, 'fleet'))[0]!;
    const dir = join(home, 'fleet', host);
    writeFileSync(join(dir, 'definitions', '0.1.0.json'), JSON.stringify(loadPublishedDefinition('0.1.0')));
    const record = JSON.parse(readFileSync(join(dir, 'record.json'), 'utf8'));
    writeFileSync(join(dir, 'record.json'), JSON.stringify({ ...record, definitionVersion: '0.1.0' }));
    factory.agents.get('acme-flow')!.policy.wakeAgents = ['acme-cody', 'acme-rev', 'acme-archie'];

    const cap = captureIo();
    await runFleet(['upgrade', '--url', factory.url, '--yes'], cap.io, ctx);
    const wake = factory.agents.get('acme-flow')!.policy.wakeAgents as string[];
    for (const role of ['cody', 'rev', 'thanos', 'tessa']) assert.ok(wake.includes(`acme-${role}`), `${role}: ${wake}\n${cap.stdout}${cap.stderr}`);
  });
});
