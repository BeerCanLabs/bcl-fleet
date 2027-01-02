// Flo's run that ended without looking at the map, and Cody's that did not wake her: when the portal notices, and when it
// stays quiet (docs/flow-handoff.md, "Lost wakes"). Through the whole portal: approved-map-chain.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lookForMissed, type MissedOptions } from '../src/fleet/missed-runs.ts';
import { causedBy, causesOf, lookAtAwaited } from '../src/fleet/awaited-runs.ts';
import { LostWork, type MapFacts } from '../src/fleet/lost-work.ts';
import { goPanel } from '../src/maps/go-panel.ts';
import type { MapLock } from '../src/maps/lock.ts';
import { FlowTurns } from '../src/stories/flow-turns.ts';
import '../../fleet/test/no-lookup.ts';

const START = Date.parse('2026-12-27T10:00:00Z');
const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();
type Row = Record<string, unknown>;
const run = (runId: string, role: string, from: number, to: number | null, o: Row = {}): Row =>
  ({ runId, agentId: `acme-${role}`, state: to === null ? 'WORKING' : 'DONE', createdAt: at(from), updatedAt: at(to ?? from), ...o });
const by = (role: string, id: string): Row => ({ actor: `run:acme-${role}:${id}` });

/** Flo's run f1 found a step at minute 1 and woke Cody, whose run ended at minute 30 and woke her. That run f2 said nothing. */
const LIVE = [run('f1', 'flow', 0, 2), run('c1', 'cody', 2, 30, by('flow', 'f1')), run('f2', 'flow', 30, 30.2, by('cody', 'c1'))];
const look = (rows: Row[], o: Partial<MissedOptions> = {}, status = 200) => lookForMissed({
  map: 'shop::epic-1', flowRun: 'f1', stepAt: at(1), looked: { 'shop::epic-1': ['f1'] }, agentId: (role) => `acme-${role}`,
  read: async (path) => {
    const q = new URL(path, 'https://factory.example').searchParams;
    return { status, body: rows.filter((r) => (q.get('active') ? !['DONE', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(String(r.state)) : r.agentId === q.get('agent'))) };
  }, ...o,
});
const EMPTY = { kind: 'empty', at: at(30.2) };

test('Cody woke Flo and her run ended without looking at the map', async () => {
  assert.deepEqual(await look(LIVE), EMPTY);
  // Another story of the map is still being built: that does not tell her.
  assert.deepEqual(await look([...LIVE, run('c2', 'cody', 2, null, by('flow', 'f1'))]), EMPTY);
  // Rev was woken by Cody, and then woke her.
  assert.deepEqual(await look([...LIVE.slice(0, 2), run('r1', 'rev', 30, 40, by('cody', 'c1')), run('f2', 'flow', 40, 41, by('rev', 'r1'))]), { kind: 'empty', at: at(41) });
});

test('the run the portal or a person started ended without looking: that is the latest one', async () => {
  assert.deepEqual(await look([...LIVE, run('f3', 'flow', 34, 35, { actor: 'hook' })], { flowRun: 'f3' }), { kind: 'empty', at: at(35) });
  assert.deepEqual(await look([run('f1', 'flow', 0, 1)], { looked: {}, stepAt: undefined }), { kind: 'empty', at: at(1) });
  assert.equal(await look([run('f1', 'flow', 0, 1), run('r1', 'rev', 1, null, by('flow', 'f1'))], { looked: {}, stepAt: undefined }), null, 'she woke somebody');
});

test('Cody\'s run ended and woke nobody', async () => {
  assert.deepEqual(await look(LIVE.slice(0, 2)), { kind: 'unsaid', at: at(30) });
  assert.equal(await look(LIVE.slice(0, 2), { stepAt: at(31) }), null, 'her tool has found a step since');
});

test('what was kept of her runs is lost, as after an update: the map is followed from the go through the agents', async () => {
  const chain = [
    run('f0', 'flow', 0, 1), run('t1', 'thanos', 1, 10, by('flow', 'f0')), run('f1', 'flow', 10, 12, by('thanos', 't1')),
    run('c1', 'cody', 12, 30, by('flow', 'f1')), run('f2', 'flow', 30, 30.2, by('cody', 'c1')),
  ];
  for (const stepAt of [at(11), undefined]) assert.deepEqual(await look(chain, { flowRun: 'f0', looked: {}, stepAt }), EMPTY);
  assert.equal(await look(chain, { flowRun: 'f0', looked: { 'shop::epic-2': ['f1'] }, stepAt: at(11) }), null, 'her run in between looked at another map');
});

test('Cody told Flo something while he worked, and ended later without a word', async () => {
  const mid = [...LIVE.slice(0, 2), run('f2', 'flow', 10, 11, by('cody', 'c1'))], looked = { 'shop::epic-1': ['f1', 'f2'] };
  assert.deepEqual(await look(mid, { looked, stepAt: at(11) }), { kind: 'unsaid', at: at(30) });
  const last = [...LIVE.slice(0, 2), run('f2', 'flow', 29, 29.5, by('cody', 'c1'))];
  assert.equal(await look(last, { looked, stepAt: at(29.4) }), null, 'his run ended soon after he woke her');
});

test('how her run ended is said as it was', async () => {
  const as = (o: Row, more: Partial<MissedOptions> = {}) => look([...LIVE.slice(0, 2), { ...LIVE[2]!, ...o }], more);
  for (const [missed, says] of [
    [await as({}), /Flo's last run ended at .*, before she had taken the next step\./], [await as({ state: 'FAILED' }), /Flo's last run failed at/], [await as({ state: 'TIMED_OUT' }), /Flo's last run ran out of time at/],
    [await as({}, { asked: ['f2'] }), /before her tool had found the next step\./]] as const) {
    const { w, lost } = world(facts({ missed: missed! })), page = panel(w.facts, lost);
    assert.match(page, says);
    assert.match(page, /The portal starts her again by itself (at <time|within minutes)/);
    assert.doesNotMatch(page, /<button|Tell Flo/);
  }
});

test('nothing was missed, somebody is at it, or the portal cannot tell', async () => {
  const two = LIVE.slice(0, 2);
  const cases: Array<[string, Row[], Partial<MissedOptions>?]> = [
    ['her run found a step', LIVE, { looked: { 'shop::epic-1': ['f1', 'f2'] } }],
    ['her run was about something else, for another map', LIVE, { looked: { 'shop::epic-1': ['f1'], 'shop::epic-2': ['f2'] } }],
    ['a step was found after it began', LIVE, { stepAt: at(33) }],
    ['a person asked her something', [...two.slice(0, 1), run('f2', 'flow', 30, 31, { actor: 'user:pat.po' })]],
    ['she answered Cody, who goes on', [LIVE[0]!, run('c1', 'cody', 2, null, by('flow', 'f1')), LIVE[2]!]],
    ['Flo is at work', [...LIVE, run('f3', 'flow', 31, null, { actor: 'user:pat.po' })]],
    ['Rev looks at what Cody made', [...two, run('r1', 'rev', 30, null, by('cody', 'c1'))]],
    ['a juror works for Rev', [...two, run('r1', 'rev', 30, 32, by('cody', 'c1')), run('j1', 'juror', 31, null, { parentRunId: 'r1' })]],
    ['a helper of Cody\'s works', [...two, run('h1', 'cody.helper', 29, null, { parentRunId: 'c1' })]],
    ['Cody was woken again for his helper', [...two, run('c3', 'cody', 31, null, { trigger: 'helper-run-ended' })]],
    ['Cody went on in a later run after his helper, and that one woke her', [...two, run('c3', 'cody', 31, 33, { trigger: 'helper-run-ended' })]],
    ['Flo is at work, and only her own list says so', [...LIVE, { ...run('f3', 'flow', 31, null), state: 'QUEUED' }]],
    ['a person stopped Cody', [LIVE[0]!, { ...LIVE[1]!, state: 'CANCELLED' }]],
    ['Rev ended and woke nobody, which is looked at elsewhere', [LIVE[0]!, run('r1', 'rev', 2, 30, by('flow', 'f1'))]],
    ['the run that woke Cody looked at two maps', LIVE, { looked: { 'shop::epic-1': ['f1'], 'shop::epic-2': ['f1'] } }],
  ];
  for (const [name, rows, o] of cases) assert.equal(await look(rows, o), null, name);
  assert.equal(await look(LIVE, {}, 503), null, 'the factory answers 503');
  assert.equal(await look(LIVE, { read: async () => null }), null, 'no answer');
  // Only a run for another product's team is surely not for this map.
  const other = [...LIVE, run('f3', 'flow', 31, null, { teamId: 'b' })];
  assert.deepEqual(await look(other, { teamId: 'a' }), EMPTY);
  assert.equal(await look(other, { teamId: 'b' }), null);
});

test('a person stopped a run of Flo\'s that an agent had woken: that comes before whatever else was missed, and nobody starts her until a person acts', async () => {
  const cut = { ...LIVE[2]!, state: 'CANCELLED', cancelledBy: 'user:sam.ops' }, two = LIVE.slice(0, 2), stopped = { kind: 'stopped', at: at(30.2), by: 'user:sam.ops' };
  assert.deepEqual(await look([...two, cut]), stopped);
  assert.deepEqual(await look([...two, cut], { looked: { 'shop::epic-1': ['f1', 'f2'] }, stepAt: at(30.1) }), stopped, 'her tool had found a step before');
  assert.deepEqual(await look([...two, cut, run('c2', 'cody', 2, 40, by('flow', 'f1'))]), stopped, 'another agent ended since');
  assert.deepEqual(await look([...two, cut, run('c2', 'cody', 2, null, by('flow', 'f1'))]), stopped, 'another agent works');
  assert.equal(await look([...two, cut], { stepAt: at(31) }), null, 'she found a step since');
  assert.equal((await look([...two, cut], { actedAt: at(31) }))?.kind, undefined, 'a person acted since');
  assert.equal((await look([...two, cut], { looked: { 'shop::epic-1': ['f1'], 'shop::epic-2': ['f2'] } }))?.kind, undefined, 'it was for another map');

  // The portal keeps it, and what ends after it starts nobody.
  const { w, lost, pass } = world(facts({ ended: at(31) }));
  lost.stop(w.facts, at(30), 'user:sam.ops');
  await pass(14 * 24 * 60);
  assert.deepEqual(w.woken, []);
  const page = panel(w.facts, lost);
  assert.match(page, /user:sam\.ops stopped Flo's run in the factory<\/strong>/);
  lost.write(w.facts, 'user:pat.po', 'Go on.');
  await pass(4);
  assert.equal(w.woken.length, 1);
  assert.notEqual(lost.standing(w.facts).state, 'stopped');
});

test('which of Flo\'s runs found a step is kept, and a run that only took the turn did not', () => {
  const turns = new FlowTurns(), step = { step: 'stories_start', do: 'wake' };
  turns.take('m', 'f1', START);
  assert.deepEqual(turns.looked(START), { looked: { m: [] }, asked: ['f1'] });
  turns.found('m', 'f1', step, START);
  turns.found('m', 'f1', step, START);
  turns.found('m', undefined, step, START);
  turns.take('m', 'f1', START);
  assert.deepEqual(turns.looked(START), { looked: { m: ['f1'] }, asked: [] });
  assert.deepEqual(turns.looked(START + 8 * 24 * 60 * 60_000), { looked: {}, asked: [] });
});

const facts = (o: Partial<MapFacts> = {}): MapFacts => ({
  productId: 'shop', mapId: 'epic-1', needs: new Map(), stories: [], progress: [at(0)], heard: [], checkAfterMinutes: 60, agents: new Set(['flo']),
  demos: [{ demo: 'd1', name: 'D', interactive: false, state: 'not_started', stories: [] }],
  flow: { runId: 'f1', state: 'succeeded', progress: '', startedBy: 'user:pat.po', purpose: 'map-handoff', goAt: at(0), updatedAt: at(0) } as MapFacts['flow'], ...o,
});
/** Checks every 90 seconds. `each`: what the run of a wake does. */
function world(f: MapFacts) {
  const w = { t: START + 30.5 * 60_000, facts: f, woken: [] as number[], each: (): void => {} };
  const lost = new LostWork({ now: () => w.t, ready: () => true, maps: async () => [w.facts], wake: async () => { w.woken.push((w.t - START) / 60_000); w.each(); return { kind: 'started' }; } });
  const pass = async (minutes: number) => { for (const end = w.t + minutes * 60_000; w.t < end;) { w.t += 90_000; await lost.check(); } };
  return { w, lost, pass };
}
const panel = (f: MapFacts, lost: LostWork, wakes = true, now = START) => goPanel({ productId: 'shop', mapId: 'epic-1', lock: { revision: 1, lockedAt: at(0), flow: f.flow } as MapLock, canGo: true, factoryRunner: true, told: true, watch: { standing: lost.standing(f), wakes, now } });

test('she is woken within five minutes, and once her tool finds a step nothing more is done', async () => {
  const { w, lost, pass } = world(facts({ missed: { kind: 'empty', at: at(30) } }));
  lost.note(w.facts, { step: 'stories_start', do: 'wake', why: 'Cody.' });
  w.t += 1; // her step was before; the missed run ended after it
  w.facts.missed = { kind: 'empty', at: at(31) };
  assert.match(panel(w.facts, lost), /Flo's last run ended at .*The portal starts her again by itself at <time[^>]*>2026-12-27 10:34 UTC/);
  w.each = () => lost.note(w.facts, { step: 'story_review', do: 'wake', why: 'Rev.' });
  await pass(50);
  assert.equal(w.woken.length, 1);
  assert.ok(w.woken[0]! >= 34 && w.woken[0]! <= 36, String(w.woken[0]));
  assert.doesNotMatch(panel(w.facts, lost), /flow-missed/);
});

test('her model keeps giving no answer: she is started further and further apart, never for the last time, and the page says when', async () => {
  const { w, lost, pass } = world(facts({ missed: { kind: 'empty', at: at(30) } }));
  // Each run ends at once, and other stories of the map go on meanwhile.
  w.each = () => { w.facts = { ...w.facts, missed: { kind: 'empty', at: new Date(w.t).toISOString() } }; };
  await pass(24 * 60);
  const gaps = w.woken.map((m, n) => m - (w.woken[n - 1] ?? 30));
  for (const [n, want] of [3, 6, 12, 24, 48, 96, 192, 384].entries()) assert.ok(gaps[n]! >= want && gaps[n]! <= want + 1.5, `${gaps}`);
  assert.equal(lost.standing(w.facts).state, 'moving');
  assert.match(panel(w.facts, lost), /Nobody is at work right now\..*Flo's last run ended at .*starts her again by itself at/);
  // The cause is gone: the next start goes on.
  w.each = () => lost.note(w.facts, { step: 'story_review', do: 'wake', why: 'Rev.' });
  await pass(24 * 60);
  assert.doesNotMatch(panel(w.facts, lost), /flow-missed/);
});

test('an agent that asks about another story does not put it off, and a person\'s go, a person who decides or a demo to sign off does not need it', async () => {
  const missed = { kind: 'empty', at: at(30) } as const;
  const busy = world(facts({ missed }));
  for (let n = 0; n < 4; n++) { busy.lost.hear(busy.w.facts); await busy.pass(1.5); }
  assert.equal(busy.w.woken.length, 1);
  for (const [name, o] of [
    ['a go after it', { flow: { ...facts().flow, goAt: at(30.4) } }],
    ['a demo waits for the team', { demos: [{ ...facts().demos[0]!, state: 'waiting', waiting_on: 'your team' }] }],
    ['all is done', { demos: [{ ...facts().demos[0]!, state: 'done' }] }],
    ['Flo is live', { productRun: { ...facts().flow, runId: 'x', state: 'running', watch: { since: at(30), readAt: at(36) } } }],
  ] as Array<[string, Partial<MapFacts>]>) {
    const one = world(facts({ missed, ...o }));
    await one.pass(12);
    assert.deepEqual(one.w.woken, [], name);
  }
  const told = world(facts());
  told.lost.note(told.w.facts, { step: 'epic_closed', do: 'tell_team', why: 'Closed.' });
  told.w.facts.missed = { kind: 'empty', at: at(31) };
  await told.pass(3 * 24 * 60);
  assert.deepEqual(told.w.woken, [], 'only a person gets a closed epic open again');
});

test('two portals find the same: one wakes her', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'missed-'));
  let woken = 0;
  const make = () => new LostWork({ dataDir, now: () => START + 34 * 60_000, ready: () => true, maps: async () => [facts({ missed: { kind: 'empty', at: at(30) } })], wake: async () => { woken++; return { kind: 'started' }; } });
  await Promise.all([make().check(), make().check()]);
  await make().check();
  assert.equal(woken, 1);
});

test('a portal that cannot start her says so, and where a fleet admin lets it', () => {
  const { w, lost } = world(facts({ missed: { kind: 'unsaid', at: at(30) } }));
  const page = panel(w.facts, lost, false);
  assert.match(page, /Cody's run ended at .*Flo was not told\..*The portal cannot start Flo by itself yet\..*href="\/ui\/setup"/);
  assert.doesNotMatch(page, /starts her again|<button/);
});

/** Flo's run f1 found at minute 1 that she wakes Rev (twice when `refs` has two), and said so to the portal. */
async function awaited(rows: Row[], o: { refs?: string[]; now?: number; teamId?: string } = {}) {
  const turns = new FlowTurns(), refs = o.refs ?? ['r'], now = START + (o.now ?? 5) * 60_000;
  turns.found('m', 'f1', { step: 'map_review', do: 'wake', waits: refs.map((ref) => ({ agent: 'rev', ref, woken: true })) }, START + 60_000);
  await lookAtAwaited({ turns, map: 'm', now, teamId: o.teamId, agentId: (role) => `acme-${role}`, read: async (path) => {
    const q = new URL(path, 'https://factory.example').searchParams;
    return { status: 200, body: rows.filter((r) => (q.get('active') ? !['DONE', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(String(r.state)) : r.agentId === q.get('agent'))) };
  } });
  return { turns, ended: turns.awaited('m', now).map((w) => w.ended) };
}

test('Flo found whom to wake and her run ended before she sent the wake: that wait is over within minutes, and once', async () => {
  const hers = run('f1', 'flow', 0, 2);
  const { turns, ended } = await awaited([hers]);
  assert.deepEqual(ended, [at(2)]);
  // She wakes Rev now: the new wait is open, so nothing wakes him for it again.
  turns.found('m', 'f2', { step: 'map_review', do: 'wake', waits: [{ agent: 'rev', ref: 'r', woken: true }] }, START + 6 * 60_000);
  assert.equal(turns.endedAt('m', START + 6 * 60_000), undefined);
  for (const state of ['FAILED', 'TIMED_OUT']) assert.deepEqual((await awaited([{ ...hers, state }])).ended, [at(2)], state);
  // One of two wakes was sent, and that run is over.
  assert.deepEqual((await awaited([hers, run('r1', 'rev', 2, 3, by('flow', 'f1'))], { refs: ['a', 'b'] })).ended, [at(3), at(3)]);
  // Rev is busy for another product's team: that is not this wake.
  assert.deepEqual((await awaited([hers, run('r9', 'rev', 2, null, { teamId: 'b' })], { teamId: 'a' })).ended, [at(2)]);
});

test('a wake that may have been sent, or may still be sent, is left alone', async () => {
  const hers = run('f1', 'flow', 0, 2);
  const cases: Array<[string, Row[], Parameters<typeof awaited>[1]?]> = [
    ['her run goes on', [run('f1', 'flow', 0, null)]],
    ['her run has just ended', [hers], { now: 3 }],
    ['her run is not in the list', []],
    ['a person stopped her run', [{ ...hers, state: 'CANCELLED' }]],
    ['Rev is at work, and the wake may have gone to that run', [hers, run('r9', 'rev', 0, null)]],
    ['the wake went into a run that waits for its budget', [hers, { ...run('r9', 'rev', -5, null), state: 'BLOCKED_BUDGET_EXCEEDED' }]],
    ['one of two wakes was sent, and that run goes on', [hers, run('r1', 'rev', 2, null, by('flow', 'f1'))], { refs: ['a', 'b'] }],
  ];
  for (const [name, rows, o] of cases) assert.ok((await awaited(rows, o)).ended.every((e) => e === undefined), name);
});

test('a wake that went into a run of somebody else\'s, and one of two that was not sent, wait until that run\'s end is a while old', async () => {
  const hers = run('f1', 'flow', 0, 2);
  // Flo's wake joined Rev's live run r0, which ends at minute 20 and wakes her as f2.
  const joined = [hers, run('r0', 'rev', 0, 20, { actor: 'user:pat.po' })];
  const f2 = run('f2', 'flow', 20, null, by('rev', 'r0'));
  for (const [rows, o] of [
    [[...joined, f2], { now: 20.2 }], [joined, { now: 20.2 }], [[...joined, f2], { now: 30 }],
    [[hers, run('r1', 'rev', 2, 20, by('flow', 'f1'))], { now: 20.1, refs: ['a', 'b'] }],
    [[...joined, run('j1', 'juror', 19, null, { parentRunId: 'r0' })], { now: 30 }],
  ] as Array<[Row[], Parameters<typeof awaited>[1]]>) assert.ok((await awaited(rows, o)).ended.every((e) => e === undefined), JSON.stringify([rows, o]));
  // Then the end counts from the later run, so the three minutes for its word to reach her start there.
  assert.deepEqual((await awaited(joined, { now: 22 })).ended, [at(20)]);
  assert.deepEqual((await awaited([hers, run('r1', 'rev', 2, 20, by('flow', 'f1'))], { now: 22, refs: ['a', 'b'] })).ended, [at(20), at(20)]);
  // A run of Flo's for another product's team does not hold it up.
  assert.deepEqual((await awaited([hers, { ...f2, teamId: 'b' }], { teamId: 'a' })).ended, [at(2)]);
});

test('what a run caused is indexed by the same rule as it is asked', () => {
  for (const row of [{ parentRunId: 'a' }, { actor: 'run:acme-flow:a' }, { actor: 'run:acme-flow:x:a' }, { actor: 'user:a' }, { actor: 'run:a' }, {}] as Row[]) {
    for (const id of ['a', 'x:a', 'acme-flow:a', 'x', 'undefined']) assert.equal(causesOf(row).has(id), causedBy(row, id), `${JSON.stringify(row)} ${id}`);
  }
});

test('thousands of runs are gone through without going through all of them again for each one', async () => {
  const chain: Row[] = [run('f0', 'flow', 0, 0.1)];
  for (let n = 0; n < 20_000; n++) chain.push(run(`c${n}`, 'cody', 1, 2, by('flow', `f${n}`)), run(`f${n + 1}`, 'flow', 2, 3, by('cody', `c${n}`)));
  const began = Date.now();
  assert.deepEqual(await look(chain, { flowRun: 'f0', looked: {}, stepAt: undefined }), { kind: 'empty', at: at(3) });
  assert.ok(Date.now() - began < 5_000, `${Date.now() - began}ms`);
});

test('a run that waits for its budget is there for as long as it waits, and only its own end is its end', async () => {
  const DAY = 24 * 60, turns = new FlowTurns(), ms = (m: number) => START + m * 60_000;
  const rows: Row[] = [run('f1', 'flow', 0, 2), { ...run('c1', 'cody', 2, null, by('flow', 'f1')), state: 'BLOCKED_BUDGET_EXCEEDED' }];
  const check = (m: number, list = rows) => lookAtAwaited({ turns, map: 'm', now: ms(m), agentId: (role) => `acme-${role}`, read: async (path) => {
    const q = new URL(path, 'https://factory.example').searchParams;
    return { status: 200, body: list.filter((r) => (q.get('active') ? !['DONE', 'CANCELLED'].includes(String(r.state)) : r.agentId === q.get('agent'))) };
  } });
  const live = (m: number) => { const { live: l, ended, stopped } = turns.take('m', `f-${m}`, ms(m)); turns.end('m', `f-${m}`, ms(m)); return { live: l, ended, stopped }; };
  turns.found('m', 'f1', { step: 'stories_start', do: 'wake', waits: [{ agent: 'cody', ref: 'cody_story:5', woken: true }] }, ms(1));
  for (let m = 5; m < 9 * DAY; m += 60) await check(m);
  // Flo found something else meanwhile.
  turns.found('m', 'f2', { step: 'map_review', do: 'wake', waits: [] }, ms(9 * DAY));
  await check(9 * DAY + 5);
  assert.deepEqual(live(9 * DAY + 6), { live: { 'cody_story:5': 'BLOCKED_BUDGET_EXCEEDED' }, ended: undefined, stopped: undefined });
  await check(10 * DAY, []);
  assert.deepEqual(Object.keys(live(10 * DAY).ended ?? {}), ['cody_story:5'], 'a run the factory does not name any more is over');

  const again = { agent: 'cody', ref: 'cody_story:5', woken: true };
  turns.found('m', 'f3', { step: 'story_retry', do: 'wake', waits: [again] }, ms(11 * DAY));
  const next = [run('f3', 'flow', 11 * DAY - 1, 11 * DAY + 1), { ...run('c2', 'cody', 11 * DAY + 1, 11 * DAY + 20, by('flow', 'f3')), state: 'CANCELLED', cancelledBy: 'user:sam.ops' }, run('c3', 'cody', 11 * DAY + 1, 11 * DAY + 30, by('flow', 'f3'))];
  await check(11 * DAY + 40, next);
  assert.deepEqual([live(11 * DAY + 41).stopped, live(20 * DAY).stopped], [{ 'cody_story:5': at(11 * DAY + 20) }, { 'cody_story:5': at(11 * DAY + 20) }], 'a person stopped it, also when another one ended later, and that is kept');
});

test('when the factory cannot be read for two hours, a run that was seen no longer counts as there, until it is seen again', () => {
  const turns = new FlowTurns(), HOUR = 60 * 60_000, [w] = [{ agent: 'cody', ref: 'cody_story:5', woken: true }];
  const live = (ms: number) => { const { live: l } = turns.take('m', 'f-x', START + ms); turns.end('m', 'f-x', START + ms); return l; };
  turns.found('m', 'f1', { step: 'story_building', do: 'wake', waits: [w!] }, START);
  turns.seen('m', turns.awaited('m', START)[0]!, 'WORKING', START);
  assert.deepEqual([live(HOUR), live(2 * HOUR + 1), live(30 * HOUR)], [{ 'cody_story:5': 'WORKING' }, undefined, undefined]);
  turns.seen('m', turns.awaited('m', START + 30 * HOUR)[0]!, 'BLOCKED_BUDGET_EXCEEDED', START + 30 * HOUR);
  assert.deepEqual(live(31 * HOUR), { 'cody_story:5': 'BLOCKED_BUDGET_EXCEEDED' }, 'the factory can be read again');
  assert.deepEqual(turns.awaited('m', START + 30 * 24 * HOUR), [], 'and it is not kept for ever');
});

test('a wake that went into a run which a person then stopped is stopped, and not over', async () => {
  const { turns } = await awaited([run('f1', 'flow', 0, 2), { ...run('r0', 'rev', -5, 20, { actor: 'user:pat.po' }), state: 'CANCELLED' }], { now: 30 });
  const [w] = turns.awaited('m', START + 30 * 60_000);
  assert.deepEqual([w!.ended, w!.cancelled?.at], [undefined, at(20)]);
});
