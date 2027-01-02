// Budgets stop new work in time (process/phases.md, "Budget caps spend"). Flo is played by plain code over HTTP, with
// sample costs. No model is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { AgentCredentials } from '../src/agent-credential.ts';
import { DEFAULTS, resolveConfig } from '../src/config/schema.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { KeptFileError } from '../src/kept-file.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FileStoryBoard } from '../src/stories/board.ts';
import { phaseBudget } from '../src/stories/budget.ts';
import { FileRunCostStore } from '../src/stories/run-costs.ts';
import { FileBillingStore, FileEstimateStore } from '../../modules/cost/kept.ts';
import { startFleet, type StartedFleet } from '../../harness/fleet.ts';
import { sessionCookieFor } from './helpers/signed-in.ts';
import { freePort } from './helpers/free-port.ts';

const FLO = 'flow-test-credential-0123456789abcdef';
const PHASE = 7;
const head = (c: string) => c.repeat(40);
const story = (n: number) => ({ story: n });

type Answer = { status: number; body: any };

function flo(base: string) {
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { authorization: `Bearer ${FLO}` }): Promise<Answer> => {
    const res = await fetch(base + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() };
  };
  return {
    call,
    next: (stories: unknown[], phase = PHASE) => call('POST', '/api/products/shop/stories/next', { phase, stories }),
    sentBack: (n: number, h: string, more: object = {}) => call('POST', '/api/products/shop/stories/next-round', { story: n, head_sha: h, ...more }),
    finish: (n: number, outcome = 'done') => call('POST', '/api/products/shop/stories/finish', { story: n, outcome }),
    cost: (runId: string, costUsd: number, more: Record<string, unknown> = {}) => call('POST', '/api/runs/finish', { productId: 'shop', runId, costUsd, ...more }),
    board: () => call('GET', '/api/products/shop/stories'),
  };
}

async function portal(config: object, opts: { fleet?: StartedFleet; extra?: Record<string, unknown> } = {}) {
  const registry = new InMemoryProductRegistry();
  const configs = new InMemoryConfigStore();
  const server = createPortal({
    registry, configs, apps: [], inspector: unconfiguredInspector, actor: () => 'tester',
    agentCredentials: new AgentCredentials(`flow=${FLO}`), ...(opts.fleet ? { fleet: opts.fleet } : {}),
  });
  await registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: 'tl.lee', pm: 'pat.po' }, 1, opts.extra ?? {});
  await configs.put('shop', config, 'pat.po');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, configs, ...flo(base), close: () => server.close() };
}

test('a spent phase budget starts no story, and a story in progress stops after its current review round', async () => {
  const p = await portal({ phase: { budget_usd: 10 } });
  try {
    assert.deepEqual((await p.next([story(11), story(12), story(13)])).body.start, ['11', '12']);
    assert.equal((await p.cost('run-1', 5, { agent: 'cody', story: 11 })).body.budget.state, 'ok');
    // Below the cap a sent-back story goes on.
    assert.deepEqual({ ...(await p.sentBack(12, head('a'))).body, budget: null }, { productId: 'shop', story: '12', go: true, round: 2, budget: null });

    // 80%: a warning, and work goes on.
    const warned = (await p.cost('run-2', 3, { agent: 'cody', story: 12 })).body.budget;
    assert.deepEqual([warned.state, warned.message], ['warn', 'phase #7 has spent $8.00 of its $10.00 budget (80%). At 100% no new story starts']);
    await p.finish(12);
    assert.deepEqual((await p.next([story(13), story(14)])).body.start, ['13']);

    // 100%: nothing new starts, also with a free place.
    assert.equal((await p.cost('run-3', 2, { agent: 'rev', story: 11 })).body.budget.state, 'spent');
    await p.finish(13);
    const held = (await p.next([story(14)])).body;
    assert.deepEqual([held.start, held.running], [[], ['11']], 'the story in progress keeps its place and finishes its round');
    assert.deepEqual(held.waiting, [{ story: '14', reason: 'the phase budget is spent ($10.00 of $10.00); only the product owner can raise phase.budget_usd' }]);
    assert.match(held.budget.message, /^phase #7 has spent \$10\.00 of its \$10\.00 budget\. No new story starts/);

    // Its round ends with a send-back: it stops there, and says why. The same answer when asked again.
    for (let i = 0; i < 2; i++) {
      const stopped = (await p.sentBack(11, head('b'))).body;
      assert.deepEqual([stopped.go, stopped.round], [false, 1]);
      assert.match(stopped.reason, /^the phase budget is spent/);
    }
    assert.deepEqual((await p.next([])).body.waiting.map((w: { story: string }) => w.story), ['11']);
    assert.equal((await p.board()).body.stories.find((s: { story: string }) => s.story === '11').state, 'stopped');

    // The product owner raises the cap: the stopped story goes on first, then new work.
    await p.configs.put('shop', { phase: { budget_usd: 20 }, stories: { max_parallel: 1 } }, 'pat.po');
    const raised = (await p.next([story(14)])).body;
    assert.deepEqual([raised.start, raised.resumed], [['11'], ['11']]);
    assert.equal((await p.board()).body.stories.find((s: { story: string }) => s.story === '11').round, 2);
  } finally { p.close(); }
});

test('a story whose review round is clean still finishes after the budget is spent', async () => {
  const p = await portal({ phase: { budget_usd: 1 } });
  try {
    await p.next([story(11)]);
    await p.cost('run-1', 4, { agent: 'cody', story: 11 });
    assert.equal((await p.finish(11)).status, 200);
    assert.equal((await p.board()).body.stories[0].state, 'done');
  } finally { p.close(); }
});

test('a spent round budget stops that story only', async () => {
  const p = await portal({ review: { round_budget_usd: 2 } });
  try {
    await p.next([story(11), story(12), story(13)]);
    await p.cost('run-1', 9, { agent: 'cody', story: 11 }); // coding is not part of the review round
    await p.cost('run-2', 1, { agent: 'rev', story: 11 });
    assert.equal((await p.sentBack(11, head('a'))).body.go, true);
    // Round 2 reaches the cap with the jurors' runs; a run that names no agent counts too.
    await p.cost('run-3', 1.5, { agent: 'juror', story: 11 });
    await p.cost('run-4', 0.5, { story: 11 });
    const stopped = (await p.sentBack(11, head('b'))).body;
    assert.deepEqual([stopped.go, stopped.round, stopped.reason], [false, 2, 'review round 2 of #11 cost $2.00, and the round budget is $2.00; only the product owner can raise review.round_budget_usd']);
    assert.equal((await p.sentBack(12, head('c'))).body.go, true, 'the other story goes on');
    // Its place is free for another story, and it waits with its reason until the cap is raised.
    const next = (await p.next([story(13)])).body;
    assert.deepEqual([next.start, next.waiting], [['13'], [{ story: '11', reason: stopped.reason }]]);
    await p.finish(13);
    await p.configs.put('shop', { review: { round_budget_usd: 5 } }, 'pat.po');
    assert.deepEqual((await p.next([])).body.resumed, ['11']);
  } finally { p.close(); }
});

test('no cap is set by default, and then nothing stops', async () => {
  assert.deepEqual([DEFAULTS.phase.budget_usd, DEFAULTS.review.round_budget_usd, DEFAULTS.phase.budget_warn_pct], [null, null, 80]);
  const p = await portal({});
  try {
    await p.next([story(11)]);
    assert.equal('budget' in (await p.cost('run-1', 1_000, { agent: 'rev', story: 11 })).body, false);
    assert.equal((await p.sentBack(11, head('a'))).body.go, true);
    assert.deepEqual((await p.next([story(12)])).body.start, ['12']);
  } finally { p.close(); }
});

test('only the product owner can raise a cap; Flo cannot', async () => {
  const p = await portal({ phase: { budget_usd: 10 } });
  const raise = async (headers: Record<string, string>) => (await p.call('PUT', '/api/products/shop/config', { phase: { budget_usd: 99 } }, headers)).status;
  try {
    assert.equal(await raise({ cookie: await sessionCookieFor(p.base, 'tl.lee') }), 403);
    assert.ok([401, 403].includes(await raise({ authorization: `Bearer ${FLO}` })));
    assert.equal(await raise({ cookie: await sessionCookieFor(p.base, 'pat.po') }), 200);
  } finally { p.close(); }
});

test('the next phase starts with its own budget; a run counts once, and toward the phase it belongs to', async () => {
  const p = await portal({ phase: { budget_usd: 10 } });
  try {
    await p.next([story(11)]);
    await p.cost('run-1', 6, { agent: 'cody', story: 11 });
    await p.cost('run-1', 6, { agent: 'cody', story: 11 });
    assert.equal((await p.cost('run-2', 1, { agent: 'archie' })).body.budget.spentUsd, 7, 'a run of no story counts toward the phase in progress');
    await p.finish(11);
    assert.deepEqual((await p.next([story(21)], 8)).body.start, ['21']);
    // A late cost of the earlier phase's story stays with that phase.
    assert.deepEqual((await p.cost('run-3', 1, { agent: 'thanos', story: 11 })).body.budget, { phase: 7, spentUsd: 8, capUsd: 10, warnPct: 80, state: 'warn', message: 'phase #7 has spent $8.00 of its $10.00 budget (80%). At 100% no new story starts' });
    assert.equal((await p.board()).body.budget.spentUsd, 0);
  } finally { p.close(); }
});

test('a story that starts again counts its rounds on, so an earlier round\'s cost is not counted twice', async () => {
  const p = await portal({ review: { round_budget_usd: 2 } });
  try {
    await p.next([story(11)]);
    await p.cost('run-1', 1.5, { agent: 'rev', story: 11 });
    await p.finish(11, 'released');
    assert.equal((await p.sentBack(11, head('a'))).status, 404, 'it is not in progress');
    await p.next([story(11)]);
    await p.cost('run-2', 1.5, { agent: 'rev', story: 11 });
    assert.equal((await p.sentBack(11, head('a'))).body.go, true);
  } finally { p.close(); }
});

test('giving a place back does not get a story past a spent round budget', async () => {
  const p = await portal({ review: { round_budget_usd: 2 } });
  const waits = async (n: number) => {
    const next = (await p.next([story(n)])).body;
    assert.deepEqual(next.start, []);
    assert.match(next.waiting.find((w: { story: string }) => w.story === String(n)).reason, /only the product owner can raise review\.round_budget_usd/);
  };
  try {
    await p.next([story(11), story(12)]);
    for (const n of [11, 12]) await p.cost(`run-${n}`, 2, { agent: 'rev', story: n });
    assert.equal((await p.sentBack(11, head('a'))).body.go, false);
    assert.equal((await p.finish(11, 'released')).status, 200);
    await p.finish(12, 'released'); // released before its send-back was asked about
    await waits(11);
    await waits(12);
    await p.configs.put('shop', { review: { round_budget_usd: 3 } }, 'pat.po');
    assert.deepEqual((await p.next([story(11), story(12)])).body.start, ['11', '12']);
  } finally { p.close(); }
});

test('a stopped story that is withdrawn does not start by itself when the cap is raised', async () => {
  const p = await portal({ phase: { budget_usd: 1 } });
  try {
    await p.next([story(11), story(12)]);
    await p.cost('run-1', 1, { agent: 'cody', story: 11 });
    assert.equal((await p.sentBack(11, head('a'))).body.go, false);
    assert.equal((await p.sentBack(12, head('a'))).body.go, false);
    await p.finish(11, 'released'); // back to the backlog
    const pat = { cookie: await sessionCookieFor(p.base, 'pat.po') };
    assert.equal((await p.call('POST', '/api/products/shop/stories/release', story(12), pat)).status, 200);
    await p.configs.put('shop', { phase: { budget_usd: 9 } }, 'pat.po');
    assert.deepEqual((await p.next([])).body.start, []);
    assert.deepEqual((await p.next([story(12)])).body.start, ['12'], 'it starts once it is Ready and listed again');
  } finally { p.close(); }
});

test('a late cost counts toward the round it names', async () => {
  const p = await portal({ review: { round_budget_usd: 2 } });
  try {
    await p.next([story(11)]);
    await p.sentBack(11, head('a'));
    await p.cost('run-1', 5, { agent: 'rev', story: 11, round: 1 });
    assert.equal((await p.sentBack(11, head('b'))).body.go, true, 'round 2 cost nothing');
  } finally { p.close(); }
});

test('small work waits while the phase budget is spent, and stops at a send-back', async () => {
  const p = await portal({ phase: { budget_usd: 10 } });
  try {
    const small = async (title: string) => {
      const { id } = (await p.call('POST', '/api/small-work', { repo: 'acme/shop', title })).body;
      await p.call('POST', `/api/small-work/${id}/size-check`, { scope: 'single-change', effort: 'hours', risk: 'low', rationale: 'one label' });
      return (await p.call('POST', `/api/small-work/${id}/start`, {})).body;
    };
    assert.equal((await p.sentBack(90, head('a'), { small_work: true })).body.go, true, 'no phase has started');
    assert.equal((await p.sentBack(90, head('a'))).status, 404, 'an unknown story is not taken for small work');
    await p.next([story(11)]);
    assert.equal((await small('First')).status, 'started');
    assert.equal((await p.sentBack(90, head('c'), { small_work: true })).body.go, true);
    await p.cost('run-1', 10, { agent: 'cody', story: 90 });
    const waits = await small('Second');
    assert.deepEqual([waits.status, waits.startCheck.reason], ['waiting', 'the phase budget is spent ($10.00 of $10.00); only the product owner can raise phase.budget_usd; small work waits']);
    const stopped = (await p.sentBack(90, head('b'), { small_work: true })).body;
    assert.deepEqual([stopped.go, 'round' in stopped], [false, false]);
    assert.match(stopped.reason, /^the phase budget is spent/);
  } finally { p.close(); }
});

test('a commit that Rev and Tessa both send back wakes Cody once, also for small work and after a restart', async () => {
  const p = await portal({ phase: { budget_usd: 10 } });
  try {
    await p.next([story(11)]);
    for (const [n, more] of [[11, {}], [90, { small_work: true }]] as const) {
      const both = (await Promise.all([p.sentBack(n, head('a'), more), p.sentBack(n, head('a'), more)])).map((a) => a.body);
      assert.deepEqual(both.map((b) => [b.go, b.again]).sort(), [[false, true], [true, undefined]], `story ${n}`);
      assert.match(both.find((b) => !b.go).reason, /^this commit was sent back already/);
      assert.equal((await p.sentBack(n, head('a'), { ...more, no_live_run: true })).body.go, true, 'the first wake came to nothing');
      const third = (await p.sentBack(n, head('a'), { ...more, no_live_run: true })).body;
      assert.deepEqual([third.go, third.again, /^Cody was woken twice for this commit and left no new one$/.test(third.reason)], [false, true, true], 'no endless paying for a run that always fails');
      assert.equal((await p.sentBack(n, head('b'), more)).body.go, true, 'the next commit is a new send-back');
    }
    assert.equal((await p.board()).body.stories.find((s: { story: string }) => s.story === '11').round, 3, 'a second send-back of one commit is no round');
  } finally { p.close(); }

  const dir = mkdtempSync(join(tmpdir(), 'sent-back-'));
  const small = (h: string, noRun = false) => new FileStoryBoard(dir).smallSendBack('shop', '90', head(h), noRun);
  assert.equal(await small('a'), null);
  assert.match((await small('a'))!, /sent back already/);
  assert.equal(await small('a', true), null);
  assert.match((await small('a', true))!, /woken twice/);
  assert.equal(await small('b'), null);
  writeFileSync(join(dir, 'stories.json'), JSON.stringify({ products: {}, small_sent_back: { shop: ['x', 1] } }));
  assert.throws(() => new FileStoryBoard(dir), KeptFileError);
  rmSync(dir, { recursive: true, force: true });
});

test('a story that stopped for its budget and goes on is not sent back twice for the same commit', async () => {
  const p = await portal({ phase: { budget_usd: 10 } });
  try {
    await p.next([story(11)]);
    await p.cost('run-1', 10, { agent: 'cody', story: 11 });
    assert.equal((await p.sentBack(11, head('a'))).body.go, false, 'the budget is spent');
    await p.configs.put('shop', { phase: { budget_usd: 50 } }, 'pat.po');
    assert.deepEqual((await p.next([story(11)])).body.resumed, ['11'], 'Cody is woken for this commit now');
    const tessa = (await p.sentBack(11, head('a'))).body;
    assert.deepEqual([tessa.go, tessa.again, tessa.round], [false, true, 2]);
    assert.equal((await p.sentBack(11, head('b'))).body.go, true);
  } finally { p.close(); }
});

test('a small-work send-back held by the budget is not taken as sent back', async () => {
  const p = await portal({ phase: { budget_usd: 10 } });
  try {
    await p.next([story(11)]);
    await p.cost('run-1', 10, { agent: 'cody', story: 11 });
    assert.equal((await p.sentBack(90, head('a'), { small_work: true })).body.go, false);
    await p.configs.put('shop', { phase: { budget_usd: 50 } }, 'pat.po');
    assert.equal((await p.sentBack(90, head('a'), { small_work: true })).body.go, true, 'asked again once the cap is raised');
  } finally { p.close(); }
});

test('a closed phase holds no small work; a story in progress keeps it open, and a new story opens it again', async () => {
  const p = await portal({ phase: { budget_usd: 10 } });
  const close = (phase: unknown) => p.call('POST', '/api/products/shop/stories/close-phase', { phase });
  const smallGoes = async (h: string) => (await p.sentBack(90, head(h), { small_work: true })).body.go;
  try {
    await p.next([story(11)]);
    await p.cost('run-1', 10, { agent: 'cody', story: 11 });
    assert.equal(await smallGoes('a'), false);
    const early = await close(PHASE);
    assert.deepEqual([early.status, early.body.error, early.body.errors], [409, 'phase_in_progress', ['phase #7 still has stories in progress: #11']]);
    await p.finish(11);
    const closed = await close(PHASE);
    assert.deepEqual([closed.status, closed.body.closed, closed.body.budget.spentUsd], [200, true, 10]);
    assert.equal((await close(PHASE)).status, 200, 'closing twice changes nothing');
    assert.equal(await smallGoes('b'), true);
    assert.equal((await p.board()).body.budget, null, 'no phase is in progress');
    // What is spent between phases counts toward none.
    assert.match((await p.cost('run-2', 5, { agent: 'cody', story: 90 })).body.note, /counts toward no phase budget/);
    assert.equal((await p.next([story(12)], PHASE + 1)).body.budget.spentUsd, 0);
    assert.equal((await p.board()).body.budget.phase, PHASE + 1);
    // The owner goes on with the closed phase: it holds small work again.
    await p.finish(12);
    await p.configs.put('shop', { phase: { budget_usd: 11 } }, 'pat.po');
    assert.deepEqual((await p.next([story(13)])).body.start, ['13']);
    assert.equal((await p.board()).body.budget.phase, PHASE);
    for (const bad of [undefined, 0, '7', 1.5]) assert.equal((await close(bad)).status, 400, String(bad));
    const cookie = await sessionCookieFor(p.base, 'pat.po');
    assert.equal((await p.call('POST', '/api/products/shop/stories/close-phase', { phase: PHASE }, { cookie })).status, 403, 'only Flo closes it');
  } finally { p.close(); }
});

test('a closed phase stays closed after a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'closed-phase-'));
  try {
    const board = new FileStoryBoard(dir);
    await board.next('shop', { phase: 7, stories: [{ story: '11', dependsOn: [] }], finished: [], limit: 2, checkAfterMinutes: 60 });
    await board.finish('shop', '11', 'done');
    assert.deepEqual(await board.closePhase('shop', 7), []);
    assert.equal(new FileStoryBoard(dir).currentPhase('shop'), null);
    const kept = JSON.parse(readFileSync(join(dir, 'stories.json'), 'utf8'));
    writeFileSync(join(dir, 'stories.json'), JSON.stringify({ products: kept.products }));
    assert.equal(new FileStoryBoard(dir).currentPhase('shop'), 7, 'a file from before phases were closed');
    writeFileSync(join(dir, 'stories.json'), JSON.stringify({ ...kept, closed_phases: { shop: 'x' } }));
    assert.throws(() => new FileStoryBoard(dir), /does not hold a list of closed phases/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a story that is done is not taken for small work', async () => {
  const p = await portal({});
  try {
    await p.next([story(11)]);
    await p.finish(11);
    assert.equal((await p.sentBack(11, head('a'), { small_work: true })).status, 404);
  } finally { p.close(); }
});

test('a cost from before the first story is never left out of the budget unnoticed', async () => {
  const p = await portal({ phase: { budget_usd: 10 } });
  try {
    const early = (await p.cost('run-1', 50, { agent: 'archie' })).body;
    assert.match(early.note, /counts toward no phase budget; record the run again with its phase/);
    assert.equal((await p.cost('run-1', 50, { agent: 'archie', phase: PHASE })).body.budget.state, 'spent');
    assert.deepEqual((await p.next([story(11)])).body.start, []);
    // Recorded again without a phase, a run does not move to the phase in progress.
    await p.cost('run-2', 1, { agent: 'archie' });
    await p.next([story(21)], 8);
    await p.cost('run-2', 1, { agent: 'archie' });
    assert.equal((await p.board()).body.budget.spentUsd, 0);
  } finally { p.close(); }
  // With the cost module on it is charged as ever.
  const q = await portal({ phase: { budget_usd: 10 } }, { fleet: await startFleet({ modules: ['cost'] }), extra: { costCenter: 'CC-100' } });
  try {
    const { charged, note } = (await q.cost('run-1', 3)).body;
    assert.deepEqual([charged, typeof note], [true, 'string']);
  } finally { q.close(); }
});

test('with the cost module off, a report of a finished run that names no cost is acknowledged as before', async () => {
  const p = await portal({ phase: { budget_usd: 10 } });
  try {
    const res = await p.call('POST', '/api/runs/finish', { productId: 'shop', runId: 'run-1' });
    assert.deepEqual([res.status, res.body], [200, { run: { runId: 'run-1', productId: 'shop' }, charged: false, charge: null }]);
  } finally { p.close(); }
});

test('a cost that makes no sense is refused and not counted', async () => {
  const p = await portal({ phase: { budget_usd: 10 } });
  try {
    await p.next([story(11)]);
    for (const bad of [{ costUsd: -1 }, { costUsd: '5' }, { costUsd: null }, { runId: '' }, { agent: 'nobody' }, { story: 'other/repo#1' }, { phase: 0 }, { round: 1.5 }]) {
      const res = await p.call('POST', '/api/runs/finish', { productId: 'shop', runId: 'run-x', costUsd: 1, ...bad });
      assert.deepEqual([res.status, res.body.error], [400, 'run_invalid'], JSON.stringify(bad));
    }
    assert.equal((await p.sentBack(11, 'abc')).status, 400);
    assert.equal((await p.board()).body.budget.spentUsd, 0);
  } finally { p.close(); }
});

test('many small costs reach the cap exactly', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ runId: `r${i}`, productId: 'shop', costUsd: 0.1, chargedAt: '', phase: 7 }));
  assert.equal(phaseBudget(resolveConfig({ phase: { budget_usd: 1 } }), rows, 7).state, 'spent');
  assert.equal(phaseBudget(resolveConfig({ phase: { budget_usd: 1.000001 } }), rows, 7).state, 'warn');
});

test('with the cost module on, a run is one row: its cost, its story and its cost center', async () => {
  const p = await portal({ phase: { budget_usd: 10 } }, { fleet: await startFleet({ modules: ['cost'] }), extra: { costCenter: 'CC-100' } });
  try {
    await p.next([story(11)]);
    const done = (await p.cost('run-1', 4, { agent: 'cody', story: 11 })).body;
    assert.deepEqual([done.charged, done.charge.costCenter, done.budget.spentUsd], [true, 'CC-100', 4]);
    const cookie = await sessionCookieFor(p.base, 'pat.po');
    const { charges } = (await p.call('GET', '/api/cost-centers/CC-100/charges', undefined, { cookie })).body;
    assert.deepEqual(charges.map(({ chargedAt: _at, ...c }: Record<string, unknown>) => c), [
      { runId: 'run-1', productId: 'shop', costUsd: 4, agent: 'cody', phase: 7, story: '11', round: 1, costCenter: 'CC-100', biller: 'shop' },
    ]);
  } finally { p.close(); }
  // No cost center: the charge is refused, but the spend counts.
  const q = await portal({ phase: { budget_usd: 10 } }, { fleet: await startFleet({ modules: ['cost'] }) });
  try {
    await q.next([story(11)]);
    assert.equal((await q.cost('run-1', 4, { story: 11 })).body.error, 'cost_center_required');
    assert.equal((await q.board()).body.budget.spentUsd, 4);
  } finally { q.close(); }
});

// ---- A restart of the running portal, as its own process.

async function startProcess(dataDir: string): Promise<{ base: string; child: ChildProcess }> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env, NODE_TEST_CONTEXT: '', PORTAL_PORT: String(port), PORTAL_DATA_DIR: dataDir, PORTAL_DEV_TYPED_LOGIN: '1',
    FLEET_MODULES: 'cost', PORTAL_AGENT_TOKENS: `flow=${FLO}`,
  };
  delete env.PORTAL_FACTORY_URL;
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.ts', import.meta.url))], { cwd: dataDir, env, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i++) {
    try { if ((await fetch(`${base}/healthz`)).ok) return { base, child }; } catch { await new Promise((r) => setTimeout(r, 50)); }
  }
  child.kill('SIGKILL');
  throw new Error('the portal did not start');
}
const stop = (child: ChildProcess, signal: NodeJS.Signals) => new Promise<void>((r) => { child.on('exit', () => r()); child.kill(signal); });

test('recorded costs, the spent budget, charges and billing are the same after a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'budgets-restart-'));
  let running = await startProcess(dir);
  const look = async () => {
    const f = flo(running.base);
    const cookie = await sessionCookieFor(running.base, 'pat.po');
    const get = async (path: string) => { const r = await f.call('GET', path, undefined, { cookie }); assert.equal(r.status, 200, path); return r.body; };
    return { board: (await f.board()).body, charges: await get('/api/cost-centers/CC-100/charges'), costs: await get('/api/products/shop/costs') };
  };
  try {
    const f = flo(running.base);
    const cookie = await sessionCookieFor(running.base, 'pat.po');
    const as = (method: string, path: string, body: unknown) => f.call(method, path, body, { cookie });
    assert.equal((await as('POST', '/api/products', { name: 'Shop', repos: ['acme/shop'], techLead: 'tl.lee', pm: 'pat.po', costCenter: 'CC-100', costCenterOwner: 'pat.po' })).status, 201);
    assert.equal((await as('PUT', '/api/products/shop/config', { phase: { budget_usd: 10 }, review: { round_budget_usd: 3 } })).status, 200);
    assert.deepEqual((await f.next([story(11), story(12)])).body.start, ['11', '12']);
    await f.cost('run-1', 3, { agent: 'rev', story: 11 });
    assert.equal((await f.sentBack(11, head('a'))).body.go, false);
    assert.equal((await f.cost('run-2', 7.25, { agent: 'cody', story: 12 })).body.budget.state, 'spent');
    const before = await look();
    assert.deepEqual([before.board.budget.spentUsd, before.charges.charges.length, before.costs.billing.status, before.costs.costs.length], [10.25, 2, 'approved', 2]);

    await stop(running.child, 'SIGKILL'); // stopped without warning
    running = await startProcess(dir);
    assert.deepEqual(await look(), before);
    const again = flo(running.base);
    assert.deepEqual((await again.next([story(13)])).body.start, [], 'the budget is still spent');
    assert.equal((await again.sentBack(12, head('b'))).body.go, false);
    assert.equal((await again.cost('run-1', 3, { agent: 'rev', story: 11 })).body.budget.spentUsd, 10.25, 'a run recorded before the restart is not counted again');
  } finally {
    await stop(running.child, 'SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a file of costs, billing or estimates that cannot be read stops the start and is left as it was', () => {
  const dir = mkdtempSync(join(tmpdir(), 'budgets-bad-'));
  try {
    for (const [name, open] of [['run-costs.json', () => new FileRunCostStore(dir)], ['billing.json', () => new FileBillingStore(dir)], ['estimates.json', () => new FileEstimateStore(dir)]] as const) {
      for (const text of ['{"runs":[', '{}', '{"runs":[{"runId":"r"}],"billing":[1],"estimates":[["a"]]}']) {
        writeFileSync(join(dir, name), text);
        assert.throws(open, KeptFileError, `${name}: ${text}`);
        assert.equal(readFileSync(join(dir, name), 'utf8'), text);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a cost, a round or a billing record that cannot be saved does not count', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'budgets-full-'));
  const costs = new FileRunCostStore(dir);
  const billing = new FileBillingStore(dir);
  await costs.record({ runId: 'run-1', productId: 'shop', costUsd: 1, chargedAt: '' });
  rmSync(dir, { recursive: true });
  await assert.rejects(costs.record({ runId: 'run-2', productId: 'shop', costUsd: 1, chargedAt: '' }));
  await assert.rejects(billing.putWork({ productId: 'shop', active: true, activatedAt: null, lastRefusal: null }));
  assert.deepEqual(costs.listByProduct('shop').map((r) => r.runId), ['run-1']);
  assert.equal((await billing.getWork('shop')).active, false);
});

test('a record from before rounds were counted is in round 1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'budgets-old-'));
  writeFileSync(join(dir, 'stories.json'), JSON.stringify({ products: { shop: [{ story: '11', phase: 7, state: 'running', startedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }] } }));
  const board = new FileStoryBoard(dir);
  assert.deepEqual(await board.nextRound('shop', '11', head('a'), () => null), { go: true, round: 2 });
  assert.equal(await board.nextRound('shop', '99', head('a'), () => null), null);
  rmSync(dir, { recursive: true, force: true });
});
