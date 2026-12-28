// Estimates match what was spent (process/cost.md, "Estimate and recorded cost"): the estimate for a sample phase is
// compared with its recorded costs, agent by agent. Sample prices and sample costs; no model is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { AgentCredentials } from '../src/agent-credential.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { pickJurors } from '../src/setup/juror-models.ts';
import { compareEstimate, type CostComparison } from '../../modules/cost/compare.ts';
import { askFinleyEstimate, InMemoryEstimateStore, renderEstimateMarkdown, type CostEstimate } from '../../modules/cost/estimates.ts';
import { InMemoryFactorySource, parseRoleAgents, type RoleAgents } from '../../modules/cost/factory.ts';
import { costOf, expectedTokens } from '../../modules/cost/usage.ts';
import { startFleet } from '../../harness/fleet.ts';
import { sessionCookieFor } from './helpers/signed-in.ts';

const FLO = 'flow-test-credential-0123456789abcdef';
const PHASE = 7;
const roleAgents: RoleAgents = {
  chiefArchitect: 'acme-archie', finops: 'finley', conductor: 'acme-flow', coder: 'acme-cody', reviewer: 'acme-rev', qa: 'acme-tessa', opsLeader: 'acme-thanos',
};

function factory(cached = true): InMemoryFactorySource {
  const f = new InMemoryFactorySource();
  for (const agentId of Object.values(roleAgents) as string[]) f.setAgent({ agentId, currentModel: 'model-standard', approvedModels: ['model-standard'] });
  f.setCatalogPrice({ name: 'model-standard', inputPerMTok: 2, outputPerMTok: 10, subscription: false, ...(cached ? { cachedInputPerMTok: 0.2 } : {}) });
  f.setCatalogPrice({ name: 'model-economy', inputPerMTok: 0.5, outputPerMTok: 2, subscription: false, ...(cached ? { cachedInputPerMTok: 0.05 } : {}) });
  f.setJurorGrantModels(['model-economy']);
  return f;
}

const ask = (input: { stories: number; deployPoints?: number; jurorCount?: number; phase?: number }, opts: { cached?: boolean; roles?: RoleAgents; source?: InMemoryFactorySource } = {}) =>
  askFinleyEstimate({ productId: 'shop', ...input }, {
    registry: { get: async () => ({ productId: 'shop', pm: 'pat.po', techLead: 'tl.lee' }) }, factory: opts.source ?? factory(opts.cached), roleAgents: opts.roles ?? roleAgents,
    store: new InMemoryEstimateStore(), modules: ['cost'],
  });

test('the estimate counts every agent, all twelve juror runs of a story, and prompt caching', async () => {
  const estimate = await ask({ stories: 1, deployPoints: 1 });
  assert.deepEqual(Object.fromEntries(estimate.roles.map((r) => [r.role, r.runs])), {
    chiefArchitect: 1, finops: 1, conductor: 2.5, coder: 2.5, reviewer: 2.5, qa: 2.5, opsLeader: 1, 'juror-1': 4, 'juror-2': 4, 'juror-3': 4,
  });
  // Cody by hand: 950,000 input tokens, 80% of them from the cache, and 40,000 output tokens.
  const cody = estimate.roles.find((r) => r.role === 'coder')!;
  assert.deepEqual([cody.input_tokens, cody.cached_input_tokens, cody.output_tokens], [950_000, 760_000, 40_000]);
  assert.equal(cody.cost_usd, 0.932); // 0.19 x $2 + 0.76 x $0.20 + 0.04 x $10
  assert.ok(estimate.roles.find((r) => r.role === 'qa')!.cost_usd > 0);
  assert.match(renderEstimateMarkdown(estimate), /\| QA Engineer \| `acme-tessa` \| `model-standard` \| 2\.5 \|.*\$2 \/ \$0\.2 cached \/ \$10 per MTok/);

  // A factory that names no price for cached input: it costs as much as other input, and the estimate says so.
  const plain = await ask({ stories: 1, deployPoints: 1 }, { cached: false });
  const nulls = factory(false);
  nulls.setCatalogPrice({ name: 'model-standard', inputPerMTok: 2, outputPerMTok: 10, cachedInputPerMTok: null, subscription: false });
  assert.equal((await ask({ stories: 1, deployPoints: 1 }, { source: nulls })).totalExpectedUsd, plain.totalExpectedUsd);
  assert.equal(plain.roles.find((r) => r.role === 'coder')!.cost_usd, 2.3);
  assert.ok(plain.sources.every((s) => /names no price for cached input/.test(s.priceSource)));
  assert.ok(plain.totalExpectedUsd > estimate.totalExpectedUsd);
});

test('an estimate is refused, not made too low, when it cannot price Tessa', async () => {
  const { qa: _qa, ...without } = roleAgents;
  await assert.rejects(ask({ stories: 1 }, { roles: without }), /qa agent id is required, so Tessa's runs are priced too/);
  assert.equal(parseRoleAgents(roleAgents)?.qa, 'acme-tessa');
});

test('a juror\'s runs are its reviews and its votes, and a story that passes the first time has no vote', () => {
  assert.equal(expectedTokens('juror-1', { stories: 2, passes: 1, deployPoints: 0 }).runs, 2);
  assert.equal(expectedTokens('juror-1', { stories: 2, passes: 3, deployPoints: 0 }).runs, 10);
  assert.equal(costOf({ runs: 1, input: 1_000_000, cachedInput: 400_000, output: 0 }, { inputPerMTok: 1, outputPerMTok: 9 }), 1);
});

test('the sample phase: its estimate is compared with its recorded cost for every agent', async () => {
  const registry = new InMemoryProductRegistry();
  const configs = new InMemoryConfigStore();
  const server = createPortal({
    registry, configs, apps: [], inspector: unconfiguredInspector, actor: () => 'tester', fleet: await startFleet({ modules: ['cost'] }),
    agentCredentials: new AgentCredentials(`flow=${FLO}`), factory: factory(), roleAgents,
  });
  await registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: 'tl.lee', pm: 'pat.po' }, 1, { costCenter: 'CC-100' });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { authorization: `Bearer ${FLO}` }) => {
    const res = await fetch(base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() as any };
  };
  try {
    const pat = { cookie: await sessionCookieFor(base, 'pat.po') };
    const compare = (phase: number | string) => call('GET', `/api/products/shop/estimates/compare?phase=${phase}`, undefined, pat);
    assert.equal((await compare(PHASE)).status, 404, 'no estimate yet');
    const estimate = (await call('POST', '/api/products/shop/estimates', { stories: 2, deployPoints: 1, phase: PHASE }, pat)).body as CostEstimate;
    assert.equal(estimate.phase, PHASE);
    // A later estimate for another phase does not take its place.
    await call('POST', '/api/products/shop/estimates', { stories: 9, phase: PHASE + 1 }, pat);

    await call('POST', '/api/products/shop/stories/next', { phase: PHASE, stories: [{ story: 11 }, { story: 12 }] });
    const spent: Array<[string, number, number?]> = [['archie', 3], ['flow', 0.05], ['cody', 1.5, 11], ['cody', 1, 12], ['rev', 0.5, 11], ['juror', 0.75, 11], ['tessa', 0.4, 12], ['thanos', 2]];
    for (const [i, [agent, costUsd, story]] of spent.entries()) {
      assert.equal((await call('POST', '/api/runs/finish', { productId: 'shop', runId: `run-${i}`, costUsd, agent, ...(story ? { story } : {}) })).status, 200);
    }

    const { status, body } = await compare(PHASE) as { status: number; body: CostComparison };
    assert.equal(status, 200);
    assert.deepEqual([body.estimateId, body.estimatedForPhase, body.stories], [estimate.estimateId, true, { estimated: 2, recorded: 2 }]);
    assert.deepEqual(body.agents.map((a) => a.agent).sort(), ['archie', 'cody', 'finley', 'flow', 'juror', 'rev', 'tessa', 'thanos']);
    const estimated = (roles: string[]) => estimate.roles.filter((r) => roles.includes(r.role)).reduce((n, r) => n + r.cost_usd, 0);
    const cody = body.agents.find((a) => a.agent === 'cody')!;
    assert.equal(cody.estimatedUsd, 1.864);
    assert.deepEqual([cody.recordedUsd, cody.runs, cody.estimatedRuns, cody.gapUsd, cody.gapPct], [2.5, 2, 5, 0.636, 34.1]);
    const juror = body.agents.find((a) => a.agent === 'juror')!;
    assert.ok(Math.abs(juror.estimatedUsd - estimated(['juror-1', 'juror-2', 'juror-3'])) < 1e-6, 'all jurors together');
    assert.equal(body.total.recordedUsd, 9.2);
    assert.ok(Math.abs(body.total.gapUsd - (9.2 - body.total.estimatedUsd)) < 1e-3);
    assert.deepEqual(body.notRecorded, ['finley']);
    assert.match(body.summary, /^Phase #7: \$\d+\.\d\d estimated for agent runs, \$9\.20 recorded, \$\d+\.\d\d \(\d+(\.\d)?%\) (more|less)\. No cost is recorded for finley\.$/);

    assert.equal((await compare('x')).status, 400);
    assert.equal((await compare(99)).body.estimatedForPhase, false);
    assert.equal((await call('GET', `/api/products/shop/estimates/compare?phase=${PHASE}`, undefined, { cookie: await sessionCookieFor(base, 'out.sider') })).status, 404);
    // The product's own juror count is what gets estimated.
    await configs.put('shop', { review: { juror_count: 1 } }, 'pat.po');
    assert.equal((await call('POST', '/api/products/shop/estimates', { stories: 1 }, pat)).body.jurorCount, 1);
  } finally { server.close(); }
});

test('a run that does not say whose it is stays in the total, under unknown', async () => {
  const compared = compareEstimate(await ask({ stories: 1 }), PHASE, [{ costUsd: 1, phase: PHASE }, { costUsd: 5, phase: 8 }]);
  assert.deepEqual(compared.agents.find((a) => a.agent === 'unknown'), { agent: 'unknown', estimatedUsd: 0, recordedUsd: 1, runs: 1, estimatedRuns: 0, gapUsd: 1, gapPct: null });
  assert.equal(compared.total.recordedUsd, 1);
});

test('the comparison says when the estimate, the stories or the recorded runs do not match', async () => {
  const estimate = await ask({ stories: 9, phase: 8 });
  assert.match(compareEstimate(estimate, 99, []).summary, /^Phase #99: \$\d+\.\d\d estimated for agent runs, nothing recorded yet\. The estimate was not made for this phase: it is the product's latest one, for phase #8\.$/);
  const other = compareEstimate(estimate, 99, [{ costUsd: 3, agent: 'cody', phase: 99, story: '1' }]).summary;
  assert.match(other, /The estimate was not made for this phase: it is the product's latest one, for phase #8, so the gap says little\. The estimate counts 9 stories; costs are recorded for 1\./);
  // Archie's planning, recorded before any story started and with no phase.
  const early = compareEstimate(estimate, 8, [{ costUsd: 3, agent: 'archie' }]);
  assert.deepEqual(early.withoutPhase, { runs: 1, recordedUsd: 3 });
  assert.match(early.summary, /1 run \(\$3\.00\) of the product was recorded for no phase and is left out\.$/);
});

test('each juror has the model Rev\'s juror tool gives it, with its price; what is wrong or missing is said', () => {
  const catalog = [
    { name: 'eco-a', tier: 'economy', price: { inputPerMTok: 0.1, outputPerMTok: 0.5 } }, { name: 'eco-b', tier: 'economy', price: { outputPerMTok: 1 } },
    { name: 'eco-blocked', tier: 'economy', blocked: true }, { name: 'eco-old', tier: 'economy', approved: false }, { name: 'std', tier: 'standard', price: { inputPerMTok: 1, outputPerMTok: 2 } },
  ];
  const none = { inputPerMTok: null, outputPerMTok: null };
  assert.deepEqual(pickJurors(['eco-a', 'eco-b'], catalog, 3, 'economy'), [
    { juror: 'juror-1', model: 'eco-a', tier: 'economy', inputPerMTok: 0.1, outputPerMTok: 0.5 },
    { juror: 'juror-2', model: 'eco-b', tier: 'economy', inputPerMTok: null, outputPerMTok: 1, problem: 'the factory\'s model list names no full price for it' },
    { juror: 'juror-3', model: null, tier: null, ...none, problem: 'the juror helper has no other approved model for it' },
  ]);
  assert.deepEqual(pickJurors(['std', 'eco-blocked', 'eco-old', 'gone', 'eco-a'], catalog, 4, 'economy'), [
    { juror: 'juror-1', model: 'std', tier: 'standard', inputPerMTok: 1, outputPerMTok: 2, problem: 'the factory\'s model list does not name it as economy' },
    { juror: 'juror-2', model: 'eco-blocked', tier: 'economy', ...none, problem: 'the factory does not approve it' },
    { juror: 'juror-3', model: 'eco-old', tier: 'economy', ...none, problem: 'the factory does not approve it' },
    { juror: 'juror-4', model: 'gone', tier: null, ...none, problem: 'it is not in the factory\'s model list' },
    { juror: 'spare', model: 'eco-a', tier: 'economy', inputPerMTok: 0.1, outputPerMTok: 0.5 },
  ]);
  // The tool takes the list as it is, so a model listed twice runs two jurors; past the count are votes and replacements.
  assert.deepEqual(pickJurors(['eco-a', 'eco-a', 'std', 'std'], catalog, 2, 'economy').map((j) => [j.juror, j.model, j.problem]), [
    ['juror-1', 'eco-a', undefined], ['juror-2', 'eco-a', 'the juror helper has it twice'], ['spare', 'std', 'the factory\'s model list does not name it as economy'],
    ['spare', 'std', 'the juror helper has it twice'],
  ]);
  assert.equal(pickJurors([], catalog, 1, 'economy')[0]!.problem, 'the juror helper has no approved model for it');
});
