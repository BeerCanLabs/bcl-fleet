import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFleet } from '../install.ts';
import { run } from '../cli.ts';
import { adopterVisibleHits } from '../adopter-visible.ts';
import { FakeFactory, type FakeFactoryOptions } from '../../installer/test/fake-factory.ts';
import './no-lookup.ts';

const SIX = ['acme-flow', 'acme-archie', 'acme-cody', 'acme-rev', 'acme-tessa', 'acme-thanos'];
const NAMES = [
  'Flo (Fleet Scrum Master)',
  'Archie (Fleet Architect)',
  'Cody (Fleet Software Engineer)',
  'Rev (Fleet Code Reviewer)',
  'Tessa (Fleet QA Engineer)',
  'Thanos (Fleet CloudOps)',
];

async function withFactory(opts: FakeFactoryOptions, fn: (url: string, factory: FakeFactory) => Promise<void>) {
  const factory = new FakeFactory(opts);
  await factory.listen();
  try { await fn(factory.url, factory); } finally { await factory.close(); }
}

async function install(url: string, fleet?: Parameters<typeof installFleet>[0]['fleet']) {
  const lines: string[] = [];
  const result = await installFleet({
    factoryUrl: url,
    token: 'test-admin-token',
    fleet,
    env: { BCL_FLEET_HOME: `/tmp/bcl-fleet-test-${Math.random().toString(36).slice(2)}` },
    io: { say: (t) => lines.push(t), err: (t) => lines.push(t) },
  });
  return { result, out: lines.join('\n') };
}

test('one command installs the six fleet agents with display names, chooses no model, and never registers Finley', async () => {
  await withFactory({}, async (url, factory) => {
    const { result, out } = await install(url);
    assert.equal(result.company, 'acme');
    for (const [i, id] of SIX.entries()) {
      const a = factory.agents.get(id);
      assert.ok(a, `${id} installed`);
      assert.equal(a!.name, NAMES[i]);
      // Models are chosen in guided setup in the Product Portal, not by the install (docs/ga.md).
      assert.equal(a!.models.currentModel, undefined, `${id} has no model from the install`);
      assert.match(out, new RegExp(`choose a model for ${id} \\(${NAMES[i]!.replace(/[()]/g, '\\$&')}\\) in guided setup`));
    }
    assert.equal(factory.writes.filter((w) => w.path.endsWith('/models')).length, 0, 'no model write');
    assert.equal(factory.agents.size, 6);
    assert.ok(![...factory.agents.keys()].some((id) => /finops|finley/.test(id)), 'Finley is not registered');
    assert.ok(factory.helpers.has('acme-juror'));
    assert.match(out, /Chuck Finley \(factory house staff\): available/);
    assert.equal(adopterVisibleHits(out).length, 0);
    assert.equal(result.code, 4, out); // parked on the model, GitHub App and skill steps, which are setup steps
  });
});

test('the factory default model is not set by the install either', async () => {
  await withFactory({ defaultModel: 'model-standard' }, async (url, factory) => {
    await install(url);
    for (const id of SIX) assert.equal(factory.agents.get(id)?.models.currentModel, undefined);
    assert.equal(factory.writes.filter((w) => w.path.endsWith('/models')).length, 0);
  });
});

test('a catalog with no approved model does not stop the install: the six are installed and models are open steps', async () => {
  await withFactory({ catalog: [{ id: 'model-blocked', approved: false }] }, async (url, factory) => {
    const { result, out } = await install(url);
    assert.equal(result.code, 4, out);
    assert.equal(factory.agents.size, 6);
    assert.doesNotMatch(out, /has no model: the factory catalog offers no approved model/);
    assert.match(out, /choose a model for acme-flow/);
  });
});

test('re-running is safe: no second create, and a model chosen in guided setup is kept', async () => {
  await withFactory({}, async (url, factory) => {
    await install(url);
    factory.chooseModels('model-economy');
    const { out } = await install(url);
    const creates = factory.writes.filter((w) => w.method === 'POST' && w.path === '/api/v1/agents').length;
    assert.equal(creates, 6, out);
    assert.equal(factory.agents.size, 6);
    for (const id of SIX) assert.equal(factory.agents.get(id)?.models.currentModel, 'model-economy');
    assert.doesNotMatch(out, /choose a model for/);
  });
});

test('an existing agent with an old short name gets its fixed display name', async () => {
  await withFactory({}, async (url, factory) => {
    factory.agents.set('acme-cody', { id: 'acme-cody', name: 'Cody', policy: {}, models: { models: [] }, skills: [], credentials: [] });
    await install(url);
    assert.equal(factory.agents.get('acme-cody')?.name, 'Cody (Fleet Software Engineer)');
  });
});

test('reports Finley not available when he is not registered, and still installs the six', async () => {
  await withFactory({ registryExtra: [] }, async (url, factory) => {
    const { result, out } = await install(url);
    assert.equal(result.code, 3, out);
    assert.match(out, /Chuck Finley \(factory house staff\): not-available/);
    assert.match(out, /not registered in this factory/);
    assert.match(out, /one-action Chuck Finley admission/);
    assert.equal(factory.agents.size, 6);
  });
});

test('reports Finley not available when finley is registered but is not house staff, or is in ERROR', async () => {
  await withFactory({ registryExtra: [{ id: 'finley', name: 'Finley (Fleet FinOps)' }] }, async (url) => {
    const { result, out } = await install(url);
    assert.equal(result.code, 3, out);
    assert.match(out, /not marked as factory house staff/);
  });
  await withFactory({ registryExtra: [{ id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'ERROR' }] }, async (url) => {
    const { result, out } = await install(url);
    assert.equal(result.code, 3, out);
    assert.match(out, /ERROR state/);
  });
});

test('reports Finley not available when he is retired or paused, and available without a model', async () => {
  for (const row of [
    { id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'RETIRED_PENDING_PURGE' },
    { id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'PURGED' },
    { id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'IDLE', retiredAt: '2026-12-01T00:00:00Z' },
    { id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'PAUSED' },
    { id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'ISOLATED' },
  ]) {
    await withFactory({ registryExtra: [row] }, async (url) => {
      const { result, out } = await install(url);
      assert.equal(result.code, 3, out);
      assert.match(out, /Chuck Finley \(factory house staff\): not-available/);
    });
  }
  await withFactory({ registryExtra: [{ id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'SLEEPING', model: null }] }, async (url) => {
    const { out } = await install(url);
    assert.match(out, /Chuck Finley \(factory house staff\): available/);
  });
});

test('lists agents from an earlier install, including an earlier Finley fleet agent, and leaves them alone', async () => {
  await withFactory({
    registryExtra: [
      { id: 'finley', name: 'Chuck Finley', houseStaff: true },
      { id: 'acme-conductor', name: 'Flo (Fleet Scrum Master)' },
      { id: 'acme-finops', name: 'Finley (Fleet FinOps)' },
    ],
  }, async (url, factory) => {
    const { out } = await install(url);
    assert.match(out, /Earlier install found: acme-conductor/);
    assert.match(out, /Earlier install found acme-finops/);
    assert.ok(!factory.agents.has('acme-finops'));
    assert.ok(!factory.writes.some((w) => w.path.includes('finops') || w.path.includes('conductor')));
  });
});

test('CLI rejects extra flags and needs only the factory URL', async () => {
  const err: string[] = [];
  const code = await run(['https://factory.example', '--unsigned-definition'], {
    stdout: { write: () => undefined },
    stderr: { write: (s) => err.push(s) },
  });
  assert.equal(code, 2);
  assert.match(err.join(''), /usage: fleet-install <factory-url>/);
});

test('non-admin sign-in is refused and nothing is written', async () => {
  await withFactory({ allowAdmit: false }, async (url, factory) => {
    const { result, out } = await install(url);
    assert.equal(result.code, 1, out);
    assert.match(out, /may not admit agents/);
    assert.equal(factory.writes.length, 0);
  });
});
