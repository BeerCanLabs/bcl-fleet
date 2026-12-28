// What runs cost is read from the factory's ledger (modules/cost/README.md, "Where the recorded costs come from"), so a
// budget holds although Flo reports nothing. The stand-in answers in the shapes of agent-factory's own routes: runs as
// metadata, and one ledger row for each model call. No model is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal, unconfiguredInspector, type PortalDeps } from '../src/server.ts';
import { ASSERTION_HEADER } from '../src/agent-assertion.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { costAgentsFrom, FactoryCosts, runCostsItem, SETTLE_MS, type MeasuredRun, type RunPlace } from '../src/stories/factory-costs.ts';
import { StoryBoard } from '../src/stories/board.ts';
import { recordMeasured } from '../src/stories/routes.ts';
import { RunCostStore } from '../src/stories/run-costs.ts';
import { startFleet } from '../../harness/fleet.ts';
import { assertion, factoryGateway } from './factory-gateway.ts';
import { sessionCookieFor } from './helpers/signed-in.ts';

const MIN = 60_000;
const agents = costAgentsFrom({ PORTAL_FLEET_COMPANY: 'acme' });

/** The part of a factory that knows runs and their model calls. */
function ledger(now: () => number) {
  const runs = new Map<string, Record<string, unknown>>();
  const rows: Array<Record<string, unknown>> = [];
  const iso = (t = now()) => new Date(t).toISOString();
  const state = { status: 200 as number | null, reads: [] as string[], broken: '', noRuns: false };
  return {
    state, runs, rows,
    /** `by`: the run that woke it. `of`: the run it helps. */
    start(runId: string, agentId: string, o: { by?: string; of?: string } = {}) {
      runs.set(runId, {
        runId, agentId, state: 'WORKING', createdAt: iso(), updatedAt: iso(), contentHidden: true, trigger: o.of ? 'subagent' : o.by ? 'agent' : 'webhook',
        actor: o.by ? `run:${runs.get(o.by)?.agentId ?? 'acme-flow'}:${o.by}` : o.of ? `run:${runs.get(o.of)!.agentId}` : 'system:hooks',
        ...(o.of ? { parentRunId: o.of, parentAgentId: runs.get(o.of)!.agentId } : {}),
      });
    },
    call(runId: string, costUsd: number) {
      const run = runs.get(runId)!;
      rows.push({ agentId: run.agentId, runId, type: 'llm', model: 'm', costUsd, timestamp: iso(), actor: `run:${run.agentId}`, ...(run.parentRunId ? { parentRunId: run.parentRunId, parentAgentId: run.parentAgentId } : {}) });
      rows.push({ agentId: run.agentId, runId, type: 'action', action: 'X', timestamp: iso() });
    },
    end(runId: string, ago = 0) { Object.assign(runs.get(runId)!, { state: 'DONE', updatedAt: iso(now() - ago) }); },
    read: async (path: string) => {
      const url = new URL(path, 'http://f');
      state.reads.push(path);
      if (state.status === null) return null;
      if (state.status !== 200) return { status: state.status, body: { error: 'refused' } };
      if (url.pathname === '/api/v1/runs') return state.noRuns ? { status: 403, body: {} } : { status: 200, body: [...runs.values()].slice(0, 1) };
      const one = /^\/api\/v1\/runs\/(.+)$/.exec(url.pathname);
      if (one && one[1] === state.broken) return { status: 500, body: {} };
      if (one) return runs.has(one[1]!) ? { status: 200, body: runs.get(one[1]!) } : { status: 404, body: { error: 'not_found' } };
      assert.equal(url.pathname, '/api/v1/ledger');
      const [agent, from, limit, offset] = ['agent', 'from', 'limit', 'offset'].map((k) => url.searchParams.get(k));
      const found = rows.filter((r) => (!agent || r.agentId === agent) && String(r.timestamp) >= from!);
      return { status: 200, body: limit ? found.slice(Number(offset ?? 0), Number(offset ?? 0) + Number(limit)) : found };
    },
  };
}

function costs(o: { dir?: string; known?: Record<string, RunPlace>; start?: number } = {}) {
  const clock = { t: o.start ?? Date.parse('2026-12-28T10:00:00Z') };
  const factory = ledger(() => clock.t);
  const said: string[] = [];
  const got = new Map<string, MeasuredRun>();
  const make = () => new FactoryCosts({
    read: factory.read, canRead: () => true, agents, now: () => clock.t, log: (l) => said.push(l), ...(o.dir ? { dir: o.dir } : {}),
    known: async (id) => o.known?.[id] ?? got.get(id) ?? null, record: async (r) => { got.set(r.runId, r); },
  });
  return { clock, factory, said, got, make, reader: make() };
}

test('a run\'s cost is the sum of its model calls, set again at each check, and settled once it has ended', async () => {
  const { clock, factory, got, reader } = costs();
  factory.start('flo-1', 'acme-flow');
  factory.call('flo-1', 0.25);
  await reader.seen('flo-1', 'shop');
  await reader.check();
  assert.deepEqual(got.get('flo-1'), { runId: 'flo-1', productId: 'shop', agent: 'flow', costUsd: 0.25, final: false, inherited: {} });
  factory.call('flo-1', 0.5);
  await reader.check();
  await reader.check();
  assert.equal(got.get('flo-1')!.costUsd, 0.75, 'read three times, counted once');
  factory.end('flo-1');
  await reader.check();
  assert.equal(got.get('flo-1')!.final, false, 'its last call may still be on its way');
  factory.call('flo-1', 0.1);
  clock.t += SETTLE_MS;
  await reader.check();
  assert.deepEqual([got.get('flo-1')!.costUsd, got.get('flo-1')!.final], [0.85, true]);
  got.delete('flo-1');
  await reader.check();
  assert.equal(got.has('flo-1'), false, 'a settled run is not opened again by the overlap of two reads');
});

test('a run belongs to the product of the run that woke it, or that it helps; a juror\'s cost is its own row', async () => {
  const { factory, got, reader } = costs();
  factory.start('flo-1', 'acme-flow');
  factory.start('cody-1', 'acme-cody', { by: 'flo-1' });
  factory.start('rev-1', 'acme-rev', { by: 'cody-1' });
  factory.start('juror-1', 'acme-juror.helper.0a1b', { of: 'rev-1' });
  factory.start('help-1', 'acme-tests.helper.0c1d', { of: 'cody-1' });
  factory.start('other-1', 'someone-else');
  for (const id of ['cody-1', 'rev-1', 'juror-1', 'help-1', 'other-1']) factory.call(id, 1);
  assert.equal(await reader.report('flo-1', { productId: 'shop', phase: 7 }), true);
  assert.equal(await reader.report('rev-1', { productId: 'shop', story: '11', round: 2 }), true);
  await reader.check();
  assert.deepEqual([...got.values()].map((r) => [r.runId, r.agent, r.productId, r.story ?? r.inherited.story, r.round ?? r.inherited.round, r.costUsd]).sort(), [
    ['cody-1', 'cody', 'shop', undefined, undefined, 1], ['help-1', 'cody', 'shop', undefined, undefined, 1],
    ['juror-1', 'juror', 'shop', '11', 2, 1], ['rev-1', 'rev', 'shop', '11', 2, 1],
  ]);
  assert.deepEqual([got.get('cody-1')!.phase, got.get('cody-1')!.inherited.phase], [undefined, 7], 'taken over, not said');
  assert.ok(!factory.state.reads.some((p) => p.includes('other-1')), 'other agents\' runs are left alone');
});

test('a run the portal started is known; one that nothing places is logged with its cost, never guessed', async () => {
  const { clock, factory, got, said, reader } = costs({ known: { 'archie-1': { productId: 'shop' } } });
  factory.start('archie-1', 'acme-archie');
  factory.start('rev-9', 'acme-rev');
  factory.call('archie-1', 2);
  factory.call('rev-9', 3);
  await reader.check();
  assert.deepEqual([...got.keys()], ['archie-1']);
  factory.end('rev-9');
  clock.t += 61 * MIN;
  await reader.check();
  await reader.check();
  assert.deepEqual(said, ['Run costs: run rev-9 of acme-rev cost $3.00 and nothing says which product it was for, so it counts toward no budget']);
});

test('a run seen only later is placed then; the first product stays', async () => {
  const { factory, got, reader } = costs();
  factory.start('rev-1', 'acme-rev');
  factory.call('rev-1', 1);
  await reader.check();
  assert.equal(got.size, 0);
  await reader.seen('rev-1', 'shop');
  await reader.seen('rev-1', 'other');
  assert.equal(await reader.report('rev-1', { productId: 'other', story: '4' }), false, 'another product does not get it');
  assert.equal(await reader.report('rev-1', { productId: 'shop', story: '4' }), true);
  await reader.check();
  assert.deepEqual([got.get('rev-1')!.productId, got.get('rev-1')!.story], ['shop', '4']);
});

test('a ledger that cannot be read is said once, changes nothing, and is caught up with later', async () => {
  const { clock, factory, got, said, reader } = costs();
  factory.start('flo-1', 'acme-flow');
  await reader.seen('flo-1', 'shop');
  factory.call('flo-1', 1);
  factory.state.status = 403;
  await reader.check();
  clock.t += 30 * MIN;
  await reader.check();
  assert.deepEqual([said, got.size], [['Run costs: the ledger could not be read from the factory (HTTP 403; its token needs runs.read and ledger.read), so budgets count only what Flo reports'], 0]);
  factory.state.status = null;
  await reader.check();
  assert.match(said[1]!, /it did not answer/);
  factory.state.status = 200;
  factory.start('cody-1', 'acme-cody', { by: 'flo-1' });
  clock.t += 30 * MIN;
  await reader.check();
  assert.equal(got.get('flo-1')!.costUsd, 1);
});

test('more than one page of model calls is read to the end', async () => {
  const { factory, got, reader } = costs();
  factory.start('flo-1', 'acme-flow');
  for (let i = 0; i < 600; i++) factory.call('flo-1', 0.001);
  factory.start('cody-1', 'acme-cody', { by: 'flo-1' });
  factory.call('cody-1', 1);
  await reader.seen('flo-1', 'shop');
  await reader.check();
  assert.deepEqual([got.get('flo-1')!.costUsd, got.get('cody-1')!.costUsd], [0.6, 1]);
});

test('open runs are kept over a restart, and what was spent meanwhile is read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'open-runs-'));
  try {
    const w = costs({ dir });
    w.factory.start('flo-1', 'acme-flow');
    await w.reader.seen('flo-1', 'shop');
    await w.reader.check();
    w.clock.t += 3 * 60 * MIN;
    w.factory.start('cody-1', 'acme-cody', { by: 'flo-1' });
    w.factory.call('cody-1', 4);
    w.clock.t += 60 * MIN;
    await w.make().check();
    assert.deepEqual([w.got.get('cody-1')!.productId, w.got.get('cody-1')!.costUsd], ['shop', 4]);
    assert.doesNotMatch(readFileSync(join(dir, 'open-runs.json'), 'utf8'), /token|actor/i);
    writeFileSync(join(dir, 'open-runs.json'), '{"runs":1}');
    assert.throws(() => w.make(), /does not hold a list of open runs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a model call that reaches the ledger after a run was settled is still counted', async () => {
  const { clock, factory, got, reader } = costs();
  factory.start('flo-1', 'acme-flow');
  factory.call('flo-1', 1);
  factory.end('flo-1');
  await reader.seen('flo-1', 'shop');
  clock.t += SETTLE_MS;
  await reader.check();
  assert.equal(got.get('flo-1')!.final, true);
  clock.t += MIN;
  factory.call('flo-1', 2);
  await reader.check();
  assert.equal(got.get('flo-1')!.costUsd, 3);
});

test('a run woken because a juror ended belongs to the round of the run that started the juror', async () => {
  const { factory, got, reader } = costs();
  factory.start('rev-1', 'acme-rev');
  await reader.report('rev-1', { productId: 'shop', story: '11', round: 2 });
  factory.start('rev-2', 'acme-rev');
  factory.runs.get('rev-2')!.actor = 'factory:helper-run-ended';
  factory.rows.push({ agentId: 'acme-rev', runId: 'rev-2', type: 'action', action: 'HELPER_RUN_ENDED_WAKE', actor: 'factory:helper-run-ended', parentAgentId: 'acme-rev', parentRunId: 'rev-1', timestamp: factory.runs.get('rev-2')!.createdAt });
  factory.call('rev-2', 1);
  await reader.check();
  assert.deepEqual([got.get('rev-2')!.agent, got.get('rev-2')!.productId, got.get('rev-2')!.inherited.story, got.get('rev-2')!.inherited.round], ['rev', 'shop', '11', 2]);
});

test('one run that cannot be read does not keep the others from being counted', async () => {
  const { factory, got, said, reader } = costs();
  for (const id of ['bad-1', 'flo-1']) { factory.start(id, 'acme-flow'); factory.call(id, 1); await reader.seen(id, 'shop'); }
  factory.state.broken = 'bad-1';
  await reader.check();
  await reader.check();
  assert.deepEqual([[...got.keys()], said], [['flo-1'], ['Run costs: a run could not be read from the factory (HTTP 500), so the cost of run bad-1 is not known yet']]);
  factory.state.broken = '';
  await reader.check();
  assert.equal(got.get('bad-1')!.costUsd, 1);
});

test('a run in which nothing happens costs the factory one small read, and without a token nothing is kept', async () => {
  const { clock, factory, reader } = costs();
  factory.start('flo-1', 'acme-flow');
  factory.call('flo-1', 1);
  await reader.seen('flo-1', 'shop');
  await reader.check();
  clock.t += 10 * MIN;
  await reader.check();
  factory.state.reads.length = 0;
  await reader.check();
  assert.deepEqual(factory.state.reads.map((p) => p.split('?')[0]), ['/api/v1/ledger', '/api/v1/runs/flo-1']);

  const dir = mkdtempSync(join(tmpdir(), 'no-token-'));
  try {
    const off = new FactoryCosts({ read: factory.read, canRead: () => false, agents, known: async () => null, record: async () => {}, dir });
    await off.seen('flo-1', 'shop');
    await off.check();
    assert.equal(existsSync(join(dir, 'open-runs.json')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('what an agent says while a run is being read is not lost', async () => {
  const { factory, got, reader } = costs();
  factory.start('rev-1', 'acme-rev');
  factory.call('rev-1', 1);
  await reader.seen('rev-1', 'shop');
  await Promise.all([reader.check(), reader.report('rev-1', { productId: 'shop', story: '11', round: 1 })]);
  assert.deepEqual([got.get('rev-1')!.story, got.get('rev-1')!.round], ['11', 1]);
});

test('the factory\'s amount is the one in a run\'s row; what an agent said stays, and a guess gives way', async () => {
  const store = new RunCostStore();
  const row = { runId: 'r', productId: 'shop', chargedAt: 't', agent: 'rev' as const };
  await store.record({ ...row, costUsd: 9, story: '11', round: 1, phase: 7 });
  await store.measure({ ...row, costUsd: 2, factory: 'so-far' }, { phase: 8, round: 5 });
  assert.deepEqual(store.listByProduct('shop').map((r) => [r.costUsd, r.story, r.round, r.phase]), [[2, '11', 1, 7]]);
  assert.equal((await store.record({ ...row, costUsd: 50 })).costUsd, 2, 'a later report changes no amount');
  const kept = await store.measure({ ...row, productId: 'other', costUsd: 2.5, factory: 'so-far' });
  assert.deepEqual([kept.productId, kept.costUsd], ['shop', 2.5], 'a product that was said stays, and the amount is never lost');
  await store.record({ ...row, costUsd: 2, costCenter: 'CC', biller: 'b' });
  const charged = await store.measure({ ...row, costUsd: 3, factory: 'final' });
  assert.deepEqual([charged.costUsd, charged.costCenter], [3, 'CC']);

  await store.measure({ ...row, runId: 's', costUsd: 1, factory: 'final' }, { phase: 7 });
  assert.equal((await store.measure({ ...row, runId: 's', costUsd: 1, factory: 'final' }, { phase: 8 })).phase, 7, 'one guess is not replaced by another');
  assert.equal((await store.describe('s', { phase: 8 }))!.phase, 8);
  const said = (await store.describe('s', { story: '12', phase: 9, round: 3 }))!;
  assert.deepEqual([said.story, said.phase, said.round, said.guessed], ['12', 8, 3, undefined], 'what was said first stays');
  assert.equal(await store.describe('none', { phase: 1 }), null);
  assert.equal(store.listByProduct('shop').length, 2);
});

test('fleet setup says plainly when run costs cannot be read, and why', async () => {
  const none = runCostsItem(null, false);
  assert.equal(none.state, 'not-ready');
  assert.match(none.detail, /has no factory token.*runs\.read and ledger\.read.*counts only the costs Flo reports, so a phase or round cap can be passed unnoticed; the hard stop is each agent's monthly budget on the factory/);
  assert.match(runCostsItem(null, true).detail, /the factory does not yet let a Portal that runs on it hold the token/);
  const { factory, reader } = costs();
  assert.equal(runCostsItem(reader, false).state, 'not-checked');
  factory.state.status = 403;
  await reader.check();
  const refused = runCostsItem(reader, false);
  assert.deepEqual([refused.state, refused.detail], ['not-ready', 'Not ready: the ledger could not be read from the factory (HTTP 403; its token needs runs.read and ledger.read), so budgets count only what Flo reports.']);
  factory.state.status = 200;
  await reader.check();
  assert.equal(runCostsItem(reader, false).state, 'ready');
  factory.state.noRuns = true;
  await reader.check();
  assert.match(runCostsItem(reader, false).detail, /^Not ready: the list of runs could not be read from the factory \(HTTP 403/);
});

test('a cost that cannot be stored is not Ready, does not stop the others, and is tried again', async () => {
  const factory = ledger(Date.now);
  const got: string[] = [];
  let full = true;
  const reader = new FactoryCosts({ read: factory.read, canRead: () => true, agents, log: () => {}, known: async () => null, record: async (run) => {
    if (full && run.runId === 'flo-1') throw Object.assign(new Error('/data/run-costs.json: no space'), { code: 'ENOSPC' });
    got.push(run.runId);
  } });
  for (const id of ['flo-1', 'flo-2']) { factory.start(id, 'acme-flow'); factory.call(id, 1); await reader.seen(id, 'shop'); }
  await reader.check();
  assert.deepEqual(got, ['flo-2']);
  assert.equal(runCostsItem(reader, false).detail, 'Not ready: the cost of run flo-1 could not be stored or charged (ENOSPC); it is tried again.', 'and no file path is shown');
  full = false;
  await reader.check();
  assert.ok(got.includes('flo-1'));
  assert.equal(runCostsItem(reader, false).state, 'ready');
});

/** The reader with the real stores behind it. */
async function stored() {
  const board = new StoryBoard();
  const store = new RunCostStore();
  const clock = { t: Date.parse('2026-12-28T10:00:00Z') };
  const factory = ledger(() => clock.t);
  const reader = new FactoryCosts({
    read: factory.read, canRead: () => true, agents, now: () => clock.t, known: (id) => store.getByRunId(id), record: async (run) => { await recordMeasured(board, store, run); },
  });
  await board.next('shop', { phase: 7, stories: [{ story: '11', dependsOn: [] }], finished: [], limit: 2, checkAfterMinutes: 60 });
  const settle = async (...ids: string[]) => { for (const id of ids) factory.end(id); clock.t += SETTLE_MS; await reader.check(); };
  const report = async (id: string, place: RunPlace) => { const ok = await reader.report(id, { productId: 'shop', ...place }); await store.describe(id, place); return ok; };
  return { board, store, factory, reader, settle, report };
}

test('a run that turns out to be for another product takes its whole cost there', async () => {
  const { store, factory, reader, settle } = await stored();
  factory.start('flo-1', 'acme-flow');
  await reader.seen('flo-1', 'shop');
  factory.start('tessa-1', 'acme-tessa', { by: 'flo-1' });
  factory.call('tessa-1', 1);
  await reader.check();
  assert.equal((await store.getByRunId('tessa-1'))!.productId, 'shop');
  await reader.seen('tessa-1', 'other');
  factory.call('tessa-1', 50);
  await settle('tessa-1');
  const row = (await store.getByRunId('tessa-1'))!;
  assert.deepEqual([row.productId, row.costUsd, row.phase, store.listByProduct('shop').length], ['other', 51, undefined, 0]);
});

test('a phase taken over from a settled run gives way to the one Flo names', async () => {
  const { store, factory, reader, settle, report } = await stored();
  factory.start('flo-1', 'acme-flow');
  factory.call('flo-1', 1);
  await reader.seen('flo-1', 'shop');
  await settle('flo-1');
  factory.start('archie-1', 'acme-archie', { by: 'flo-1' });
  factory.call('archie-1', 2);
  await reader.check();
  assert.equal((await store.getByRunId('archie-1'))!.phase, 7);
  assert.equal(await report('archie-1', { phase: 8 }), true);
  await settle('archie-1');
  assert.equal((await store.getByRunId('archie-1'))!.phase, 8);
});

test('jurors that ended before Flo named the story of their round count toward it all the same', async () => {
  const { store, factory, reader, settle, report } = await stored();
  factory.start('flo-1', 'acme-flow');
  await reader.seen('flo-1', 'shop');
  factory.start('rev-1', 'acme-rev', { by: 'flo-1' });
  factory.call('rev-1', 1);
  factory.start('juror-1', 'acme-juror.helper.0a1b', { of: 'rev-1' });
  factory.call('juror-1', 6);
  await settle('juror-1');
  assert.equal((await store.getByRunId('juror-1'))!.story, undefined);
  await report('rev-1', { story: '11', phase: 7, round: 1 });
  assert.deepEqual(store.listByProduct('shop').filter((r) => r.story === '11' && r.round === 1).map((r) => [r.agent, r.costUsd]).sort(), [['juror', 6], ['rev', 1]]);
});

test('jurors follow their run of Rev to another product, whether they go on or have ended', async () => {
  const { store, factory, reader, settle } = await stored();
  factory.start('flo-1', 'acme-flow');
  await reader.seen('flo-1', 'shop');
  factory.start('rev-1', 'acme-rev', { by: 'flo-1' });
  factory.call('rev-1', 1);
  for (const id of ['juror-1', 'juror-2']) { factory.start(id, `acme-juror.helper.${id}`, { of: 'rev-1' }); factory.call(id, 6); }
  await settle('juror-1');
  assert.equal(store.listByProduct('shop').length, 3);
  await reader.seen('rev-1', 'other');
  factory.call('rev-1', 1);
  factory.call('juror-2', 4);
  await settle('rev-1', 'juror-2');
  assert.deepEqual(store.listByProduct('other').map((r) => [r.runId, r.costUsd, r.phase]).sort(), [['juror-1', 6, undefined], ['juror-2', 10, undefined], ['rev-1', 2, undefined]]);
  assert.equal(store.listByProduct('shop').length, 0);
});

test('in the portal: a cap stops new stories although Flo reports no cost, and each run is charged once', async () => {
  const gateway = await factoryGateway();
  const factory = ledger(Date.now);
  const registry = new InMemoryProductRegistry();
  const configs = new InMemoryConfigStore();
  const tokens = new Set<string>();
  const server = createPortal({
    registry, configs, apps: [], inspector: unconfiguredInspector, actor: () => 'x', isAdmin: () => false, agentAssertions: gateway.assertions(), fleet: await startFleet({ modules: ['cost'] }),
    factoryUrl: 'https://factory.example', factoryCosts: { agents }, runChecks: { intervalMs: 20, limits: {}, serviceToken: () => 'reader' },
    fetch: (async (url: string | URL, init?: RequestInit) => {
      tokens.add(`${init?.method} ${new Headers(init?.headers).get('authorization')}`);
      const a = (await factory.read(String(url).replace('https://factory.example', '')))!;
      return new Response(JSON.stringify(a.body), { status: a.status });
    }) as typeof fetch,
  } as PortalDeps);
  await registry.register({ name: 'Shop', productId: 'shop', repos: ['acme/shop'], techLead: 'tl.lee', pm: 'pat.po' }, 1, { costCenter: 'CC-100', costCenterOwner: 'pat.po' });
  await configs.put('shop', { phase: { budget_usd: 10 }, review: { round_budget_usd: 5 } }, 'pat.po');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const as = async (run: string, method: string, path: string, body?: unknown) => {
    const r = await fetch(base + path, { method, headers: { [ASSERTION_HEADER]: assertion(gateway.state.key, String(factory.runs.get(run)!.agentId), { claims: { run_id: run } }), 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: await r.json() as any };
  };
  const cookie = await sessionCookieFor(base, 'pat.po');
  const spent = async () => (await as('flo-1', 'GET', '/api/products/shop/stories')).body.budget?.spentUsd as number;
  const until = async (what: string, ok: () => Promise<boolean>) => { for (let i = 0; i < 250; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 20)); } assert.fail(`never: ${what}`); };
  try {
    factory.start('flo-1', 'acme-flow');
    assert.deepEqual((await as('flo-1', 'POST', '/api/products/shop/stories/next', { phase: 7, stories: [{ story: 11 }] })).body.start, ['11']);
    factory.start('cody-1', 'acme-cody', { by: 'flo-1' });
    factory.call('cody-1', 4);
    await until('the run of Cody counts while it works', async () => await spent() === 4);

    // Flo says what a run was for, and no cost. A cost it names all the same is not used.
    factory.start('rev-1', 'acme-rev', { by: 'flo-1' });
    factory.call('rev-1', 5);
    const said = await as('flo-1', 'POST', '/api/runs/finish', { productId: 'shop', runId: 'rev-1', agent: 'rev', story: 11, costUsd: 400 });
    assert.deepEqual([said.status, said.body.note], [200, 'the portal reads what this run cost from the factory']);
    // No check is waited for: the report itself read the cost.
    const back = (await as('flo-1', 'POST', '/api/products/shop/stories/next-round', { story: 11, head_sha: 'a'.repeat(40) })).body;
    assert.equal(back.go, false);
    assert.match(back.reason, /^review round 1 of #11 cost \$5\.00/);

    factory.call('cody-1', 1);
    await until('the cap is reached', async () => await spent() === 10);
    const next = (await as('flo-1', 'POST', '/api/products/shop/stories/next', { phase: 7, stories: [{ story: 12 }] })).body;
    assert.deepEqual([next.start, next.budget.state], [[], 'spent']);

    assert.equal((await as('flo-1', 'POST', '/api/runs/finish', { productId: 'shop', runId: 'rev-1', agent: 'nobody' })).status, 400);

    // Nobody can move a run to another product: not a person, and not an agent by mistake.
    await registry.register({ name: 'Other', productId: 'other', repos: ['acme/other'], techLead: 'tl.lee', pm: 'pat.po' }, 1);
    factory.start('cody-2', 'acme-cody', { by: 'flo-1' });
    factory.call('cody-2', 1);
    const mine = await fetch(`${base}/api/runs/finish`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ productId: 'other', runId: 'cody-2', phase: 99, costUsd: 0 }) });
    assert.equal(mine.status, 403);
    const moved = await as('flo-1', 'POST', '/api/runs/finish', { productId: 'other', runId: 'cody-2', agent: 'cody', phase: 99 });
    assert.deepEqual([moved.status, moved.body.errors], [400, ['run cody-2 belongs to another product']]);
    await until('it counts where it belongs', async () => await spent() === 11);

    // Archie plans the next phase while this one goes on. The portal guessed this phase; Flo knows better.
    factory.start('archie-1', 'acme-archie', { by: 'flo-1' });
    factory.call('archie-1', 2);
    await until('it is taken for this phase', async () => await spent() === 13);
    assert.equal((await as('flo-1', 'POST', '/api/runs/finish', { productId: 'shop', runId: 'archie-1', agent: 'archie', phase: 8 })).status, 200);
    assert.equal(await spent(), 11);

    // Each run is charged when it is settled.
    const charges = async () => (await (await fetch(`${base}/api/cost-centers/CC-100/charges`, { headers: { cookie } })).json() as { charges?: Array<{ runId: string; costUsd: number }> }).charges ?? [];
    assert.deepEqual(await charges(), []);
    for (const id of ['cody-1', 'rev-1']) factory.end(id, SETTLE_MS);
    await until('both are charged', async () => (await charges()).length === 2);
    assert.deepEqual((await charges()).map((c) => [c.runId, c.costUsd]).sort(), [['cody-1', 5], ['rev-1', 5]]);
    assert.equal(await spent(), 11);
    assert.deepEqual([...tokens], ['GET Bearer reader'], 'it only reads, with the portal\'s own token');
  } finally { server.closeAllConnections(); server.close(); gateway.close(); }
});
