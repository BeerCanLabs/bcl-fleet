// Work on an approved map that stands still: when the portal wakes Flo again, how often, and what is kept
// (docs/flow-handoff.md, "Lost wakes"). The way through the whole portal is in approved-map-chain.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileLock } from '../src/file-lock.ts';
import { judgeRun, runLimits } from '../src/fleet/run-watch.ts';
import { LostWork, MOST_WAKES, OLD_MS, QUIET_MS, type MapFacts, type WakeAnswer } from '../src/fleet/lost-work.ts';
import { goPanel, type MapWatchView } from '../src/maps/go-panel.ts';
import type { MapLock } from '../src/maps/lock.ts';
import type { DemoProgress } from '../src/maps/progress.ts';
import type { StoryRecord } from '../src/stories/board.ts';
import { FlowHook } from '../src/setup/flow-hook.ts';
import { FLOW_HOOK_SECRET } from '../../thanos/src/deploy-hook.ts';
import { FLOW_HOOK_CREDENTIAL } from './helpers/fake-factory.ts';
import '../../fleet/test/no-lookup.ts';

const MINUTE = 60_000;
const START = Date.parse('2026-12-27T10:00:00Z');
const at = (minutes: number) => new Date(START + minutes * MINUTE).toISOString();
const demo = (id: string, o: Partial<DemoProgress> = {}): DemoProgress => ({ demo: id, name: `Demo ${id}`, interactive: false, state: 'not_started', stories: [], ...o });
const story = (o: Partial<StoryRecord> = {}): StoryRecord => ({ story: 'o/r#1', phase: 9, state: 'running', startedAt: at(0), updatedAt: at(0), ...o });
const facts = (o: Partial<MapFacts> = {}): MapFacts => ({
  productId: 'shop', mapId: 'epic-1', demos: [demo('d1')], needs: new Map(), stories: [], progress: [at(-60)], heard: [], checkAfterMinutes: 60, agents: new Set(['flo', 'thanos', 'acme-cody']),
  flow: { runId: 'run-1', state: 'succeeded', progress: 'x', startedBy: 'user:pat.po', purpose: 'map-handoff', goAt: at(0), watch: { since: at(0) } }, ...o,
});

function world(o: { dataDir?: string; facts?: MapFacts; ready?: boolean } = {}) {
  const w = { t: START, facts: o.facts ?? facts(), sent: [] as string[], answer: { kind: 'started', runId: 'run-2' } as WakeAnswer, ready: o.ready ?? true };
  const make = () => new LostWork({
    dataDir: o.dataDir, now: () => w.t, ready: () => w.ready, maps: async () => [w.facts],
    wake: async (_map, key) => { w.sent.push(key); return w.answer; },
  });
  const lost = make();
  /** Checks each ten minutes, and gives the minutes at which Flo was woken. */
  const run = async (minutes: number, by = lost) => {
    const woken: number[] = [];
    for (const end = w.t + minutes * MINUTE; w.t < end;) {
      w.t += 10 * MINUTE;
      const before = w.sent.length;
      await by.check();
      if (w.sent.length > before) woken.push((w.t - START) / MINUTE);
    }
    return woken;
  };
  return { w, lost, make, run };
}
const LOCK = { productId: 'shop', mapId: 'epic-1', revision: 1, approvedBy: 'user:pat.po', role: 'product_owner', lockedAt: at(-60), flow: facts().flow } as MapLock;
/** The panel of a map for which a story has begun. */
const panel = (watch: MapWatchView | null) => goPanel({ productId: 'shop', mapId: 'epic-1', lock: LOCK, canGo: true, factoryRunner: true, workBegun: true, watch, now: START });
const temp = () => mkdtempSync(join(tmpdir(), 'lost-'));

test('the limits are those of Flo\'s own tool', () => {
  const said = /^AGAIN_SECONDS, MOST_WAKES, DAY = (\d+) \* 60, (\d+), /m.exec(readFileSync(new URL('../../skills/flow-ops/flow_next.py', import.meta.url), 'utf8'))!;
  assert.equal(Number(said[2]), MOST_WAKES);
  const longer = /^LONGER = \{.*"rev": (\d+), "archie": (\d+)\}/m.exec(readFileSync(new URL('../../skills/flow-ops/flow_next.py', import.meta.url), 'utf8'))!;
  assert.deepEqual([Number(longer[1]) * 1000, Number(longer[2]) * 1000], [QUIET_MS, QUIET_MS]);
});

test('nothing moves: Flo is woken after an hour, then further apart, three times and no more; progress starts it anew', async () => {
  const { w, lost, run } = world();
  assert.deepEqual(await run(60 * 24), [60, 180, 420]);
  const still = lost.standing(w.facts);
  assert.deepEqual(still, { state: 'stopped', since: at(0), still: true, wakes: 3 });
  const from = (w.t - START) / MINUTE;
  w.facts = facts({ progress: [at(from)] });
  assert.equal(lost.standing(w.facts).state, 'moving');
  assert.deepEqual((await run(600)).map((m) => m - from), [60, 180, 420]);
  // A person's go counts as progress too; the portal's own run does not.
  const later = (w.t - START) / MINUTE;
  w.facts = facts({ progress: [at(from)], flow: { ...facts().flow, runId: 'run-2', again: true, goAt: undefined, watch: { since: at(later) } } });
  assert.deepEqual(await run(600), []);
  const go = (w.t - START) / MINUTE;
  w.facts = facts({ flow: { ...facts().flow, goAt: at(go) } });
  assert.deepEqual((await run(70)).map((m) => m - go), [60]);
});

test('the run Flo waits for has ended: she is woken minutes later, within the same three times, and never while a run of hers is live', async () => {
  const { w, lost, run } = world({ facts: facts({ ended: at(5) }) });
  w.t = START + 7 * MINUTE;
  await lost.check();
  assert.deepEqual(w.sent, [], 'its answer may still be on its way');
  w.t = START;
  assert.deepEqual(await run(600), [10, 20, 30]);
  assert.equal(lost.standing(w.facts).state, 'stopped');
  const live = world({ facts: facts({ ended: at(5), flow: { ...facts().flow, state: 'running', watch: { since: at(0), readAt: at(60) } } }) });
  live.w.t = START + 60 * MINUTE;
  await live.lost.check();
  assert.deepEqual(live.w.sent, []);
});

test('a step Flo\'s tool had not found before is progress, one it finds again is not', async () => {
  const { w, lost, run } = world();
  lost.note(w.facts, { step: 'map_review', do: 'wait', why: 'Rev was woken.' });
  await run(24 * 60);
  assert.equal(w.sent.length, 3);
  lost.note(w.facts, { step: 'map_review', do: 'wake', why: 'Again.' });
  assert.equal((await run(24 * 60)).length, 0);
  lost.note(w.facts, { step: 'stories_missing', do: 'wake', why: 'On.' });
  assert.equal((await run(24 * 60)).length, 3);
});

test('nobody is woken while a run is live, when the map is finished, or while only a person can go on', async () => {
  const live = (t: number) => ({ ...facts().flow, state: 'running' as const, watch: { since: at(0), readAt: at(t) } });
  const cases: Array<[string, Partial<MapFacts>, boolean]> = [
    ['finished', { demos: [demo('d1', { state: 'done' })] }, false],
    ['the team has to try it', { demos: [demo('d1', { state: 'waiting', waiting_on: 'your team', reason: 'Ready to try.' }), demo('d2')], needs: new Map([['d2', ['d1']]]) }, false],
    ['the product owner was named', { demos: [demo('d1', { state: 'waiting', waiting_on: 'the product owner', stories: [{ story: 'o/r#1', state: 'stopped' }] })] }, false],
    ['its run was lost twice', { demos: [demo('d1', { state: 'waiting', waiting_on: 'Flo', stories: [{ story: 'o/r#1', state: 'released' }] })], stories: [story({ state: 'released', retried: true })] }, false],
    ['somebody whose name only begins like an agent', { demos: [demo('d1', { state: 'waiting', waiting_on: 'Flo Smith in finance' })] }, false],
    ['an agent by its id', { demos: [demo('d1', { state: 'waiting', waiting_on: 'acme-cody' })] }, true],
    ['another demo can go on', { demos: [demo('d1', { state: 'waiting', waiting_on: 'your team' }), demo('d2')] }, true],
    ['it waits for an agent', { demos: [demo('d1', { state: 'waiting', waiting_on: 'Thanos' })] }, true],
    ['another story of the demo is being built', { demos: [demo('d1', { state: 'waiting', waiting_on: 'the product owner', stories: [{ story: 'o/r#1', state: 'running' }] })], stories: [story()] }, true],
  ];
  for (const [name, f, wakes] of cases) assert.equal((await world({ facts: facts(f) }).run(120)).length > 0, wakes, name);
  for (const which of ['flow', 'productRun'] as const) {
    const { w, lost } = world();
    w.t = START + 300 * MINUTE;
    w.facts = facts({ [which]: live(295) });
    await lost.check();
    assert.deepEqual(w.sent, [], `${which} is live`);
  }
  // Read long ago, or never: the portal does not know, and goes by what happens on the map.
  assert.deepEqual(await world({ facts: facts({ flow: live(0) }) }).run(70), [60]);
  assert.deepEqual(await world({ facts: facts({ flow: { ...facts().flow, state: 'running' } }) }).run(70), [60]);
});

test('a story that is being built is looked at after the time set for it, and an agent that asks about the map is somebody at work', async () => {
  assert.deepEqual(await world({ facts: facts({ stories: [story()], checkAfterMinutes: 90 }) }).run(100), [90]);
  const { lost, run } = world();
  assert.deepEqual(await run(20), []);
  lost.hear({ productId: 'shop', mapId: 'epic-1' });
  assert.deepEqual(await run(70), [80]);
});

test('Flo said that a person decides: nobody is woken until something changes', async () => {
  const { w, lost, run } = world();
  lost.note(w.facts, { step: 'epic_closed', do: 'tell_team', why: 'This epic is closed.' });
  assert.deepEqual(await run(600), []);
  assert.equal(lost.standing(w.facts).state, 'person');
  w.facts = facts({ progress: [new Date(w.t).toISOString()] });
  assert.equal((await run(60)).length, 1);

  // Something else is being built meanwhile, and its run can be lost.
  const other = world({ facts: facts({ stories: [story()] }) });
  other.lost.note(other.w.facts, { step: 'story_blocked', do: 'tell_team', why: 'Another story waits for a person.' });
  assert.deepEqual(await other.run(24 * 60), [60, 180, 420]);
});

test('a map on which nothing has happened for a week wakes nobody, and its page has the button', async () => {
  const { w, lost, run } = world();
  w.t = START + OLD_MS + MINUTE;
  assert.deepEqual(await run(24 * 60), []);
  const now = lost.standing(w.facts);
  assert.equal(now.state, 'old');
  assert.match(panel({ standing: now, wakes: true, seesRuns: true }), /After a week the portal does not wake Flo by itself.*id="flow-go"/);
  lost.hear(w.facts);
  assert.equal((await run(60)).length, 1, 'an agent asked about it');
});

test('a story is being built and Flo said that a person decides: she is still woken, and the page shows what she said with the button', async () => {
  const { w, lost, run } = world({ facts: facts({ stories: [story()] }) });
  lost.note(w.facts, { step: 'story_blocked', do: 'tell_team', why: 'The <owner> has to choose a color.' });
  const page = panel({ standing: lost.standing(w.facts), wakes: true, seesRuns: true });
  assert.match(page, /This waits for a person.*Flo said: The &lt;owner&gt; has to choose a color\. Another story is being built meanwhile.*id="flow-go"/);
  assert.deepEqual(await run(70), [60]);
  w.facts = { ...w.facts, flow: { ...w.facts.flow, state: 'running', watch: { since: at(0), readAt: new Date(w.t).toISOString() } } };
  assert.doesNotMatch(panel({ standing: lost.standing(w.facts), wakes: true, seesRuns: true }), /id="flow-go"/, 'not while she is at work');
});

test('the page shows when the work last moved, not when Flo found the same step again after a wake or an agent asked', async () => {
  const { w, lost, run } = world();
  lost.note(w.facts, { step: 'map_review', do: 'wake', why: 'Rev.' });
  await run(60);
  lost.note(w.facts, { step: 'map_review', do: 'wake', why: 'Rev again.' });
  await run(10);
  lost.hear(w.facts);
  assert.equal(lost.standing(w.facts).since, at(0));
});

test('one check asks for one map when no answer comes, and a map that stays without one does not hold up the next', async () => {
  const sent: string[] = [];
  let minutes = 61;
  const lost = new LostWork({
    now: () => START + minutes * MINUTE, ready: () => true, maps: async () => ['a', 'b'].map((mapId) => facts({ mapId })),
    wake: async (m) => { sent.push(m.mapId); return { kind: 'unknown' }; },
  });
  await lost.check();
  assert.deepEqual(sent, ['a']);
  minutes += 5;
  await lost.check();
  assert.deepEqual(sent, ['a', 'a', 'b']);
});

test('only a wake that is still open is changed by an answer, and one that was sent before is not forgotten', async () => {
  const { w, lost, run } = world();
  w.answer = { kind: 'unknown' };
  await run(60);
  // The answer to an earlier try comes while a later one is on its way.
  await lost.finishOpen(w.facts, async () => { await lost.finishOpen(w.facts, async () => ({ kind: 'started' })); return { kind: 'refused', why: 'late' }; });
  assert.deepEqual(lost.watchOf(w.facts), { wakes: [{ at: at(60) }], progressAt: at(0) });

  const other = world();
  other.w.answer = { kind: 'unknown' };
  await other.run(60);
  await other.lost.finishOpen(other.w.facts, async () => ({ kind: 'not-sent' }));
  assert.deepEqual(other.lost.standing(other.w.facts).asked, { at: at(60), long: false });
});

test('a run the factory never names counts as a wake when the next one is due, and there are three at most', async () => {
  const { w, lost, run } = world();
  w.answer = { kind: 'unknown', taken: true };
  await run(24 * 60);
  assert.deepEqual([...new Set(w.sent)], [at(60), at(180), at(420)]);
  assert.equal(lost.standing(w.facts).state, 'stopped');
});

test('a map that fails does not keep the next one from its turn, and is logged', async () => {
  const lines: string[] = [];
  const sent: string[] = [];
  const maps = [facts({ mapId: 'bad', progress: undefined as never }), facts({ mapId: 'throws', progress: [at(-90)] }), facts({ mapId: 'good' })];
  const lost = new LostWork({
    now: () => START + 61 * MINUTE, ready: () => true, maps: async () => maps, log: (l) => lines.push(l),
    wake: async (m) => { if (m.mapId === 'throws') throw new Error('no such file'); sent.push(m.mapId); return { kind: 'started' }; },
  });
  await lost.check();
  assert.deepEqual(sent, ['good']);
  assert.match(lines.join('\n'), /bad of shop could not be looked at[\s\S]*throws of shop could not be looked at \(no such file\)/);
});

test('Flo\'s run said its step and nobody can read whether it ended: that is said, and is no alert', () => {
  const run = { ...facts().flow, state: 'running' as const, watch: { since: at(0), stepAt: at(5) } };
  const late = START + 48 * 60 * MINUTE;
  const judged = judgeRun(run, 'Flo', late, runLimits(undefined));
  assert.equal(judged.alert, undefined);
  assert.match(judged.run.progress, /found its next step at 2026-12-27 10:05 UTC/);
  assert.equal(judgeRun({ ...run, watch: { since: at(0) } }, 'Flo', late, runLimits(undefined)).alert?.kind, 'stuck');
});

test('a restart forgets nothing, and of two portals on one data folder one wakes her', async () => {
  const dataDir = temp();
  const { w, make, run } = world({ dataDir });
  assert.deepEqual(await run(200), [60, 180]);
  assert.deepEqual(await run(24 * 60, make()), [420], 'the restarted portal counts on');
  const from = w.t;
  w.facts = facts({ progress: [new Date(from).toISOString()] });
  w.t += 61 * MINUTE;
  const before = w.sent.length;
  await Promise.all([make().check(), make().check()]);
  await make().check();
  assert.equal(w.sent.length, before + 1);
});

test('a lock that a stopped portal left is taken away, and the next check goes on', async () => {
  const dataDir = temp();
  const { w, lost } = world({ dataDir });
  const lock = join(dataDir, 'lost-work.json.lock');
  writeFileSync(lock, '');
  w.t += 61 * MINUTE;
  await lost.check();
  assert.ok(existsSync(lock), 'a fresh one is somebody else\'s');
  utimesSync(lock, new Date(0), new Date(0));
  await lost.check();
  assert.equal(w.sent.length, 0);
  await lost.check();
  assert.equal(w.sent.length, 1);
});

test('no answer: the same call again; a refusal is no wake, is tried again later, and is shown', async () => {
  const { w, lost, run } = world();
  w.answer = { kind: 'unknown' };
  assert.deepEqual(await run(90), [60, 70, 80, 90]);
  assert.equal(new Set(w.sent).size, 1);
  w.answer = { kind: 'started' };
  assert.deepEqual(await run(150), [100, 180]);
  assert.equal(new Set(w.sent).size, 2);

  const no = world();
  no.w.answer = { kind: 'refused', why: 'Flo\'s budget is spent' };
  assert.deepEqual(await no.run(24 * 60), [60, 120, 180, 540, 900, 1260]);
  assert.deepEqual(no.lost.watchOf(no.w.facts).refused, { at: at(1260), why: 'Flo\'s budget is spent', times: 6 });
  assert.equal(no.lost.watchOf(no.w.facts).wakes.length, 0);
  no.w.answer = { kind: 'started' };
  no.lost.tryAgain();
  assert.equal((await no.run(10)).length, 1, 'set up again, so tried again at once');
  assert.equal(no.lost.watchOf(no.w.facts).refused, undefined);
  void lost;
});

test('without the secret nothing is asked and nobody is woken', async () => {
  const { w, run } = world({ ready: false });
  assert.deepEqual(await run(600), []);
  assert.deepEqual(w.sent, []);
});

test('the page says what stands still and what the person can do, and gives the button back', () => {
  const can = { wakes: true, seesRuns: true };
  const moving = { state: 'moving', since: at(0), still: false, wakes: 0 } as const;
  const stopped = panel({ ...can, standing: { state: 'stopped', since: at(0), still: true, wakes: 3, said: { step: 'x', do: 'wait', why: 'Rev was <woken>.', at: at(0) } } });
  assert.match(stopped, /stands still\.<\/strong> Nothing has moved since <time[^>]*>2026-12-27 10:00 UTC<\/time>\. The portal woke Flo 3 times/);
  assert.match(stopped, /Rev was &lt;woken&gt;/);
  assert.match(stopped, /What you can do:.*Then press Tell Flo to go/);
  assert.match(stopped, /id="flow-go"/);
  for (const watch of [null, { ...can, standing: moving }, { ...can, wakes: false, standing: moving }, { ...can, standing: { ...moving, state: 'due', still: true } } as const]) assert.doesNotMatch(panel(watch), /id="flow-go"|stands still/);
  const refused = { at: at(0), why: 'Flo is paused', times: 1 };
  const no = panel({ ...can, standing: { ...moving, still: true, refused } });
  assert.match(no, /could not wake Flo by itself at .*: Flo is paused\./);
  assert.match(no, /id="flow-go"/);
  assert.doesNotMatch(no, /fleet setup/);
  assert.match(panel({ ...can, wakes: false, broken: true, standing: { ...moving, still: true, refused } }), /A fleet admin sets it up again in fleet setup\. The portal goes on trying/);
  // It cannot wake her at all: the page says so and has the button, also when a story has begun.
  const none = panel({ wakes: false, seesRuns: false, standing: { ...moving, state: 'due', still: true } });
  assert.match(none, /Nothing has moved on this map since .*This portal cannot wake Flo by itself\. Press Tell Flo to go.*cannot see whether a run of Flo's is still going.*id="flow-go"/);
});

// --- the secret and the signed call -------------------------------------------------------------------------------------

function factory() {
  const f = { value: '', trigger: FLOW_HOOK_SECRET as string | undefined, store: 201, status: 202, body: { runId: 'run-7', state: 'STARTING' } as unknown, calls: [] as Array<{ url: string; headers: Record<string, string>; body: string }> };
  const ask = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    if (path.endsWith('/settings')) return { status: 200, body: { settings: { triggers: f.trigger ? [{ type: 'webhook', secretRef: f.trigger }] : [] } } };
    if (method === 'GET') return { status: 200, body: { credentials: [{ name: FLOW_HOOK_CREDENTIAL, status: f.value ? 'present' : 'missing' }] } };
    assert.equal(path, `/api/v1/keymaster/agents/acme-flow/credentials/${FLOW_HOOK_CREDENTIAL}`);
    if (f.store === 201) f.value = (body as { value: string }).value;
    return { status: f.store, body: {} };
  };
  const fetchFake = (async (url: unknown, init: RequestInit) => {
    f.calls.push({ url: String(url), headers: init.headers as Record<string, string>, body: String(init.body) });
    if (!f.status) throw new Error('down');
    return Response.json(f.body, { status: f.status });
  }) as unknown as typeof fetch;
  return { f, ask, fetchFake };
}
const INPUT = { event: { type: 'phase-start', product: 'shop' }, source: 'product-portal', message: 'Look again.' };

test('the portal makes the secret once, keeps it for itself alone, and signs with it', async () => {
  const { f, ask, fetchFake } = factory();
  const dataDir = temp();
  const hook = new FlowHook({ factoryUrl: 'https://factory.example/', dataDir, fetch: fetchFake });
  assert.equal(hook.ready(), false);
  assert.deepEqual(await hook.wake(INPUT, 'k'), { kind: 'not-sent' });
  assert.equal(f.calls.length, 0);
  assert.equal(await hook.setUp('acme-flow', ask), null);
  assert.match(f.value, /^[0-9a-f]{64}$/);
  assert.equal(statSync(join(dataDir, 'flow-hook.json')).mode & 0o777, 0o600);
  const first = f.value;
  const restarted = new FlowHook({ factoryUrl: 'https://factory.example', dataDir, fetch: fetchFake });
  assert.equal(await restarted.setUp('acme-flow', ask), null);
  assert.equal(f.value, first, 'what is there is kept');
  assert.deepEqual(await restarted.wake(INPUT, 'go-again:shop:1'), { kind: 'started', runId: 'run-7', state: 'STARTING' });
  await restarted.wake(INPUT, 'go-again:shop:1');
  const [call, same] = f.calls;
  assert.equal(call!.url, 'https://factory.example/api/v1/hooks/acme-flow');
  assert.equal(call!.headers['x-factory-signature'], 'sha256=' + createHmac('sha256', first).update(call!.body).digest('hex'));
  assert.match(call!.headers['x-github-delivery']!, /^[0-9a-f]{64}$/);
  assert.equal(call!.headers.authorization, undefined, 'nobody\'s rights');
  assert.deepEqual(same, call);
  assert.ok(!call!.body.includes(first) && !JSON.stringify(await restarted.item('acme-flow', (p) => ask('GET', p), true)).includes(first));
});

test('a refused signature: tried again, and it heals; only refusals over an hour ask for a new set-up, which also heals by itself', async () => {
  const { f, ask, fetchFake } = factory();
  let now = START;
  const hook = new FlowHook({ factoryUrl: 'https://factory.example', dataDir: temp(), fetch: fetchFake, now: () => now });
  const item = () => hook.item('acme-flow', (p) => ask('GET', p), true);
  const wake = async (status: number, minutes: number) => { f.status = status; now += minutes * MINUTE; return hook.wake(INPUT, 'k'); };
  await hook.setUp('acme-flow', ask);
  const old = f.value;
  const no = await wake(401, 0);
  assert.ok(no.kind === 'refused' && /did not accept the call/.test(no.why) && !no.why.includes(old));
  assert.deepEqual([hook.ready(), hook.broken(), (await item()).state], [true, false, 'ready'], 'one refusal switches nothing off');
  assert.equal((await wake(202, 60)).kind, 'started');
  for (const minutes of [60, 1, 1, 1]) await wake(401, minutes);
  assert.equal(hook.broken(), false, 'many within minutes are one fault');
  await wake(401, 60);
  assert.deepEqual([hook.ready(), hook.broken()], [true, true]);
  assert.deepEqual([(await item()).state, (await item()).canAllow], ['not-ready', true]);
  assert.match((await item()).detail, /has not accepted the portal's calls for over an hour/);
  // Whoever tries may not store it: the portal goes on with what it has.
  f.store = 403;
  assert.match((await hook.setUp('acme-flow', ask))!, /you may not store/);
  assert.equal((await wake(202, 360)).kind, 'started');
  assert.deepEqual([hook.broken(), (await item()).state], [false, 'ready']);
  f.store = 201;
  for (const minutes of [60, 60, 60]) await wake(401, minutes);
  assert.equal(await hook.setUp('acme-flow', ask), null);
  assert.notEqual(f.value, old);
  assert.equal(hook.broken(), false);
});

test('two portals set it up at once: one does, and both sign with what the factory has', async () => {
  const { f, ask, fetchFake } = factory();
  const dataDir = temp();
  const make = () => new FlowHook({ factoryUrl: 'https://factory.example', dataDir, fetch: fetchFake });
  const [a, b] = [make(), make()];
  const said = await Promise.all([a.setUp('acme-flow', ask), b.setUp('acme-flow', ask)]);
  assert.equal(said[0], null);
  assert.match(said[1]!, /another portal is setting it up now/);
  assert.equal(await b.setUp('acme-flow', ask), null);
  for (const hook of [a, b]) await hook.wake(INPUT, 'k');
  for (const c of f.calls) assert.equal(c.headers['x-factory-signature'], 'sha256=' + createHmac('sha256', f.value).update(c.body).digest('hex'));
  assert.equal(existsSync(join(dataDir, 'flow-hook.json.lock')), false);
  // A lock that is somebody else's by now is left alone.
  const path = join(dataDir, 'x.lock');
  const release = fileLock(path)!;
  writeFileSync(path, 'theirs');
  release();
  assert.ok(existsSync(path));
});

test('what the factory answers to a wake', async () => {
  const { f, ask, fetchFake } = factory();
  const hook = new FlowHook({ factoryUrl: 'https://factory.example', fetch: fetchFake });
  await hook.setUp('acme-flow', ask);
  for (const [status, body, kind] of [[200, { ok: true, duplicate: true, runId: 'run-7' }, 'started'], [200, { ok: true, duplicate: true }, 'unknown'], [200, { ok: true, ignored: true }, 'refused'], [408, {}, 'unknown'], [429, {}, 'unknown'], [402, {}, 'refused'], [409, {}, 'refused'], [412, { runId: 'run-8' }, 'started'], [412, {}, 'refused'], [503, {}, 'unknown'], [0, {}, 'unknown']] as const) {
    Object.assign(f, { status, body });
    assert.equal((await hook.wake(INPUT, 'k')).kind, kind, `HTTP ${status}`);
  }
});

test('what is missing is said, and nothing is called ready before the factory took the secret', async () => {
  const { f, ask, fetchFake } = factory();
  const hook = new FlowHook({ factoryUrl: 'https://factory.example', dataDir: temp(), fetch: fetchFake });
  const item = (checks = true) => hook.item('acme-flow', (p) => ask('GET', p), checks);
  assert.match((await item(false)).detail, /run checks are turned off.*lost work is not picked up by itself/);
  assert.match((await item()).detail, /do not share a secret for it yet.*lost work is not picked up by itself/);
  f.store = 403;
  assert.match((await hook.setUp('acme-flow', ask))!, /you may not store the secret/);
  assert.equal(hook.ready(), false);
  f.trigger = undefined;
  assert.match((await hook.setUp('acme-flow', ask))!, /has no webhook on the factory yet/);
  assert.deepEqual([(await item()).state, (await item()).canAllow], ['not-ready', undefined]);
  f.trigger = 'OWN_HOOK';
  assert.match((await hook.setUp('acme-flow', ask))!, /the fleet did not set \(OWN_HOOK\)/);
});
