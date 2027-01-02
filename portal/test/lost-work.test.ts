// Work on an approved map that stopped: when the portal starts Flo again, how often, and what is kept
// (docs/flow-handoff.md, "Lost wakes"). The way through the whole portal is in approved-map-chain.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileLock } from '../src/file-lock.ts';
import { judgeRun, runLimits } from '../src/fleet/run-watch.ts';
import { LostWork, MOST_AN_HOUR, OLD_MS, QUIET_MS, type MapFacts, type WakeAnswer } from '../src/fleet/lost-work.ts';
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
/** The panel of a map for which a person told Flo to go. */
const panel = (watch: MapWatchView | null, lock: MapLock = LOCK) => goPanel({ productId: 'shop', mapId: 'epic-1', lock, canGo: true, factoryRunner: true, told: true, watch: watch && { now: START, ...watch } });
const temp = () => mkdtempSync(join(tmpdir(), 'lost-'));

test('the limits are those of Flo\'s own tool', () => {
  const longer = /^LONGER = \{.*"rev": (\d+) \* 60, "archie": (\d+) \* 60\}/m.exec(readFileSync(new URL('../../skills/flow-ops/flow_next.py', import.meta.url), 'utf8'))!;
  for (const minutes of longer.slice(1).map(Number)) assert.ok(minutes * MINUTE < QUIET_MS && minutes * MINUTE >= QUIET_MS - 5 * MINUTE, 'a start of the portal never comes before her tool calls the wake lost');
});

test('nothing moves: Flo is woken after an hour, then further apart, and never for the last time; progress starts the pauses anew', async () => {
  const { w, lost, run } = world();
  assert.deepEqual(await run(60 * 24), [60, 180, 420, 900]);
  const now = lost.standing(w.facts);
  assert.deepEqual([now.state, now.since, now.wakes, now.next], ['moving', at(0), 4, at(1860)]);
  const from = (w.t - START) / MINUTE;
  w.facts = facts({ progress: [at(from)] });
  assert.equal(lost.standing(w.facts).wakes, 0);
  assert.deepEqual((await run(600)).map((m) => m - from), [60, 180, 420]);
  // The portal's own run is no progress, so the pause goes on.
  const later = (w.t - START) / MINUTE;
  w.facts = facts({ progress: [at(from)], flow: { ...facts().flow, runId: 'run-2', again: true, goAt: undefined, watch: { since: at(later) } } });
  assert.deepEqual((await run(600)).map((m) => m - later), [480]);
});

test('the run Flo waits for has ended: she is woken minutes later, with growing pauses, and never while a run of hers is live', async () => {
  const { w, lost, run } = world({ facts: facts({ ended: at(5) }) });
  w.t = START + 7 * MINUTE;
  await lost.check();
  assert.deepEqual(w.sent, [], 'its answer may still be on its way');
  w.t = START;
  assert.deepEqual(await run(24 * 60), [10, 20, 40, 70, 120, 220, 420, 810]);
  const live = world({ facts: facts({ ended: at(5), flow: { ...facts().flow, state: 'running', watch: { since: at(0), readAt: at(60) } } }) });
  live.w.t = START + 60 * MINUTE;
  await live.lost.check();
  assert.deepEqual(live.w.sent, []);
});

test('a step Flo\'s tool had not found before is progress, one it finds again is not; what a person had to do and did is', async () => {
  const { w, lost, run } = world();
  const note = (step: string, how = 'wake') => lost.note(w.facts, { step, do: how, why: 'On.' });
  note('map_review', 'wait');
  await run(300);
  const two = lost.standing(w.facts).wakes;
  assert.equal(two, 2);
  note('map_review');
  assert.equal(lost.standing(w.facts).wakes, two);
  note('stories_missing');
  assert.equal(lost.standing(w.facts).wakes, 0);
  note('epic_closed', 'tell_team');
  assert.deepEqual(await run(24 * 60), []);
  note('stories_missing');
  assert.equal(lost.standing(w.facts).since, new Date(w.t).toISOString(), 'the person did it');
});

test('what the run waited for is over in every way it can be: the portal starts Flo after the pause for it', () => {
  const f = facts().flow, none = (o: Partial<MapFacts> = {}) => facts(o);
  const note = { step: 'map_review', do: 'wake', why: 'Rev.' };
  const cases: Array<[string, MapFacts, { step: string; do: string; why: string } | null, number | undefined]> = [
    ['the run of the agent ended and Flo was not told', none({ ended: at(0) }), note, 3],
    ['Cody\'s run ended without a word', none({ missed: { kind: 'unsaid', at: at(1) } }), note, 4],
    ['Flo\'s run ended without a step', none({ missed: { kind: 'empty', at: at(1) } }), note, 4],
    ['Flo\'s run failed, and nothing else is known of it', none({ flow: { ...f, state: 'failed', watch: { since: at(2) } } }), null, 5],
    ['the factory lost it', none({ flow: { ...f, state: 'lost', watch: { since: at(2) } } }), null, 5],
    ['the factory could not start her on the go', none({ flow: { ...f, state: 'failed', later: true } }), null, 3],
    ['nothing was heard of her since she was started', none({ flow: { ...f, state: 'unknown' } }), null, 15],
    ['she found nobody to wake', none(), { step: 'board', do: 'none', why: 'Nothing.' }, 3],
    ['an agent did not manage its work twice', none(), { step: 'story_lost', do: 'tell_team', why: 'Twice.' }, 31],
    ['a person signed off and Flo was not told', none({ acted: at(4), demos: [demo('d1', { state: 'waiting', waiting_on: 'your team' })] }), note, 7],
    ['a person decides, and can do it where the portal does not see it', none(), { step: 'story_blocked', do: 'tell_team', why: 'Choose.' }, 24 * 60],
    ['an agent was asked too often today', none(), { step: 'map_review-stuck', do: 'tell_team', why: 'Rev.' }, 24 * 60],
    ['the epic is closed', none(), { step: 'epic_closed', do: 'tell_team', why: 'Closed.' }, undefined],
    ['a person stopped the run of the agent', none({ ended: at(1), cancelled: { who: 'rev', at: at(1) } }), note, undefined],
    ['a person stopped Flo\'s run', none({ flow: { ...f, state: 'failed', watch: { since: at(2), factoryState: 'CANCELLED' } } }), null, undefined],
    ['nothing says how it stopped', none(), note, 60],
  ];
  for (const [name, f2, said, minutes] of cases) {
    const { w, lost } = world({ facts: f2 });
    if (said) lost.note(f2, said);
    w.t = START + 4 * MINUTE;
    assert.equal(lost.standing(f2).next, minutes && at(minutes), name);
  }
});

test('whatever goes wrong, Flo is started at most six times an hour for one map, and goes on after that', async () => {
  const { w, lost } = world();
  const woken: number[] = [];
  // Each run seems to move the work on and then comes to nothing at once, so no pause grows.
  for (let m = 0; m < 180; m++) {
    w.t = START + m * MINUTE;
    w.facts = facts({ progress: [at(m - 4)], ended: at(m - 4) });
    const before = w.sent.length;
    await lost.check();
    if (w.sent.length > before) woken.push(m);
  }
  for (const m of woken) assert.ok(woken.filter((x) => x >= m && x < m + 60).length <= MOST_AN_HOUR, String(woken));
  assert.ok(woken.length > 2 * MOST_AN_HOUR, String(woken));
});

test('nobody is woken while a run is live, when the map is finished, or while only a person can go on', async () => {
  const live = (t: number) => ({ ...facts().flow, state: 'running' as const, watch: { since: at(0), readAt: at(t) } });
  const cases: Array<[string, Partial<MapFacts>, boolean]> = [
    ['finished', { demos: [demo('d1', { state: 'done' })] }, false],
    ['the team has to try it, and what is said in the portal is seen there', { demos: [demo('d1', { state: 'waiting', waiting_on: 'your team', reason: 'Ready to try.' }), demo('d2')], needs: new Map([['d2', ['d1']]]) }, false],
    ['the product owner was named', { demos: [demo('d1', { state: 'waiting', waiting_on: 'the product owner', stories: [{ story: 'o/r#1', state: 'stopped' }] })] }, false],
    ['its run was lost twice', { demos: [demo('d1', { state: 'waiting', waiting_on: 'Flo', stories: [{ story: 'o/r#1', state: 'released' }] })], stories: [story({ state: 'released', retried: true })] }, true],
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
  for (const flow of [live(0), { ...facts().flow, state: 'running' as const }]) {
    assert.deepEqual(await world({ facts: facts({ flow }) }).run(70), [20, 40, 60], 'nothing was heard of her');
    const heard = world({ facts: facts({ flow }) });
    heard.lost.note(heard.w.facts, { step: 'map_review', do: 'wake', why: 'Rev.' });
    assert.deepEqual(await heard.run(70), [60]);
  }
});

test('a story that is being built is looked at after the time set for it, and an agent that asks about the map is somebody at work', async () => {
  assert.deepEqual(await world({ facts: facts({ stories: [story()], checkAfterMinutes: 90 }) }).run(100), [90]);
  const { lost, run } = world();
  assert.deepEqual(await run(20), []);
  lost.hear({ productId: 'shop', mapId: 'epic-1' });
  assert.deepEqual(await run(70), [80]);
});

test('Flo said that a person decides: the map waits for that person, and Flo looks once a day whether it is done', async () => {
  const { w, lost, run } = world();
  lost.note(w.facts, { step: 'story_blocked', do: 'tell_team', why: 'The owner has to choose.', on: 'o/r#7' });
  assert.deepEqual(await run(2 * 24 * 60), [1440, 2880]);
  const now = lost.standing(w.facts);
  assert.equal(now.state, 'person');
  const page = panel({ standing: now, wakes: true });
  assert.match(page, /This waits for a person<\/strong>, since .*Flo said: The owner has to choose\. <a href="https:\/\/github\.com\/o\/r\/issues\/7">Open #7 on GitHub<\/a>/);
  assert.match(page, /For anything done elsewhere, such as on GitHub, write to Flo here and she goes on at once\. By herself she looks at .*2026-12-30 10:00 UTC/);
  assert.match(page, /<form method="post" action="\/api\/products\/shop\/maps\/epic-1\/write-to-flo"/);
  assert.doesNotMatch(page, /Tell Flo|Work is going on/);
  w.facts = facts({ progress: [new Date(w.t).toISOString()] });
  assert.equal((await run(60)).length, 1);

  // Something else is being built meanwhile, and its run can be lost.
  const other = world({ facts: facts({ stories: [story()] }) });
  other.lost.note(other.w.facts, { step: 'story_blocked', do: 'tell_team', why: 'Another story waits for a person.' });
  assert.equal(other.lost.standing(other.w.facts).state, 'moving');
  assert.deepEqual(await other.run(24 * 60), [60, 180, 420, 900]);
});

test('for a week nothing came further and nobody did anything: the map rests, whatever Flo found meanwhile, until a person acts', async () => {
  const old = world();
  old.w.t = START + OLD_MS + MINUTE; // also one that was that old when the portal was upgraded
  assert.deepEqual(await old.run(3 * 24 * 60), []);
  const rests = old.lost.standing(old.w.facts);
  assert.deepEqual([rests.state, rests.restsSince, rests.next], ['resting', new Date(START + OLD_MS).toISOString(), undefined]);
  const page = panel({ standing: rests, wakes: true, now: old.w.t });
  assert.match(page, /This map rests<\/strong> since .*2027-01-03 10:00 UTC.*Nothing on it has come further since .*2026-12-27 10:00 UTC.*If its epic is closed on GitHub, open it again first/);
  assert.match(page, /write-to-flo/);
  assert.doesNotMatch(page, /Work is going on|flow-next/);
  old.lost.hear(old.w.facts);
  assert.deepEqual(await old.run(24 * 60), [], 'an agent that asks is no person');
  old.lost.write(old.w.facts, 'user:pat.po', 'Go on.');
  assert.equal((await old.run(10)).length, 1);
  old.lost.note(old.w.facts, { step: 'epic_closed', do: 'tell_team', why: 'This epic is closed.' });
  assert.equal(old.lost.standing(old.w.facts).state, 'person');
  assert.deepEqual(await old.run(14 * 24 * 60), [], 'a closed epic ends it');
});

test('the factory takes no start, holds a run, or GitHub does not answer for more than a week: when that is over the work goes on by itself', async () => {
  const DAY = 24 * 60, paused = world();
  paused.w.answer = { kind: 'refused', why: 'Flo is paused in the factory' };
  await paused.run(10 * DAY);
  paused.w.answer = { kind: 'started' };
  assert.equal((await paused.run(70)).length, 1, 'paused for ten days');
  assert.equal(paused.lost.standing(paused.w.facts).state, 'moving');
  paused.w.answer = { kind: 'refused', why: 'x' };
  paused.w.facts.demos = [demo('d1', { state: 'done' })];
  assert.equal(paused.lost.standing(paused.w.facts).state, 'finished');

  const held = world();
  for (let d = 0; d < 9 * 24; d++) {
    held.w.facts = facts({ waits: [{ agent: 'cody', ref: 'cody_story:5', run: 'r', at: at(0), seen: new Date(held.w.t + 55 * MINUTE).toISOString(), state: 'BLOCKED_BUDGET_EXCEEDED' }] });
    assert.deepEqual(await held.run(60), [], 'its run is there');
  }
  held.w.facts = facts({ ended: new Date(held.w.t).toISOString() });
  assert.ok((await held.run(30)).length > 0, 'its run ended after nine days');

  // GitHub: each of her runs finds nothing out, so they get rarer, and they do not go on for ever.
  const down = world(), starts: number[] = [];
  for (let d = 0; d < 60; d++) {
    const n = (await down.run(DAY)).length;
    starts.push(n);
    if (n) down.lost.held(down.w.facts);
    if (d === 10) assert.equal(down.lost.standing(down.w.facts).state, 'moving', 'down for more than a week');
  }
  assert.ok(starts.reduce((a, b) => a + b) <= 40 && starts.slice(45).every((n) => n === 0), JSON.stringify(starts));
});

test('what Flo said is shown as it is now: no button that is gone, and on a map that rests nothing about looks that do not come', async () => {
  const { w, lost } = world(), says = (why: string) => { lost.note(w.facts, { step: 'story_held', do: 'tell_team', why }); return panel({ standing: lost.standing(w.facts), wakes: true, now: w.t }); };
  const old = says('Story #5 is held. Raise its budget. Then, on the map\'s page in the Product Portal, press Tell Flo to go.');
  assert.match(old, /Story #5 is held\. Raise its budget\. When it is settled, write to Flo on the map(&#39;|')s page\./);
  assert.doesNotMatch(old, /press Tell Flo/);
  assert.doesNotMatch(says('It is held. Then, on the map\'s page in the Product Portal, press Tell Flo to g'), /Product Portal, press/, 'what was cut off');
  const goesOn = /^GOES_ON = f"(.*)"$/m.exec(readFileSync(new URL('../../skills/flow-ops/flow_next.py', import.meta.url), 'utf8'))![1]!.replace('{NOW}', 'write to her on the map\'s page in the Product Portal');
  const why = `It is held. ${goesOn}`;
  assert.match(says(why), /She looks once a day by herself, but no longer after a week without progress/);
  for (const said of [why, why.slice(0, -5), 'It is held. After that Flo goes on. She looks once a day by herself; to have her look at once, write to her.']) {
    says(said);
    w.t += OLD_MS + MINUTE;
    const page = panel({ standing: lost.standing(w.facts), wakes: true, now: w.t });
    assert.match(page, /This map rests.*The last thing Flo said: It is held\.<\/p>/);
    assert.doesNotMatch(page, /once a day|look at once/);
    lost.write(w.facts, 'user:pat.po', 'x');
    await lost.check();
  }
});

test('a story is being built and Flo said that a person decides: she is still woken, and the page shows both', async () => {
  const { w, lost, run } = world({ facts: facts({ stories: [story()], waits: [{ agent: 'cody', ref: 'cody_story:12', at: at(0), seen: at(0), state: 'WORKING' }] as MapFacts['waits'] }) });
  lost.note(w.facts, { step: 'story_blocked', do: 'tell_team', why: 'The <owner> has to choose a color.' });
  const page = panel({ standing: lost.standing(w.facts), wakes: true });
  assert.match(page, /Work is going on\..*Cody is building story #12 \(since .*10:00 UTC<\/time>\).*One part waits for a person.*Flo said: The &lt;owner&gt; has to choose a color\. The rest goes on meanwhile/);
  assert.match(page, /write-to-flo/);
  assert.deepEqual(await run(70), [60]);
});

test('an agent works: nobody is started while its run is seen, and the page says who, since when and what comes next', async () => {
  const { w, lost } = world();
  lost.note(w.facts, { step: 'map_review', do: 'wake', why: 'Rev.', did: 'opened the pull request with the map' });
  for (let m = 0; m < 300; m += 5) {
    w.t = START + m * MINUTE;
    w.facts = facts({ waits: [{ agent: 'rev', ref: 'map_review', at: at(1), seen: at(m), state: 'WORKING' }] as MapFacts['waits'] });
    await lost.check();
  }
  assert.deepEqual(w.sent, []);
  const now = lost.standing(w.facts);
  assert.deepEqual([now.state, now.next], ['moving', undefined]);
  const page = panel({ standing: now, wakes: true });
  assert.match(page, /Work is going on\.<\/strong><\/p><p>Rev is reviewing the map \(since <time[^>]*>2026-12-27 10:01 UTC<\/time>\)\./);
  assert.match(page, /Last: Flo opened the pull request with the map \(.*Next: the stories\./);
  assert.doesNotMatch(page, /<button|Tell Flo|flow-next/);
  // Asked, and not begun yet: the short gap between two agents.
  const gap = panel({ standing: { ...now, waits: [{ agent: 'tessa', ref: 'story_test:3', at: at(2) }] as never }, wakes: true });
  assert.match(gap, /Work is going on\..*Flo asked Tessa to test a story \(at/);
  // Its budget is spent: who can change it, and that it then goes on.
  const held = panel({ standing: { ...now, waits: [{ agent: 'rev', ref: 'map_review', at: at(2), seen: at(2), state: 'BLOCKED_BUDGET_EXCEEDED' }] as never }, wakes: true });
  assert.match(held, /Rev<\/strong> has no budget left in the factory, so the run waits\. A factory admin can raise it\. The work then goes on by itself/);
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

test('no answer comes: the page says that the portal goes on asking, and the map is not called stopped', async () => {
  const { w, lost, run } = world();
  w.answer = { kind: 'unknown' };
  await run(60);
  assert.deepEqual(lost.standing(w.facts).asked, { at: at(60) });
  const page = panel({ standing: lost.standing(w.facts), wakes: true });
  assert.match(page, /Work is going on\..*The portal is starting Flo since .*goes on asking/);
  assert.doesNotMatch(page, /<button/);
});

test('a run the factory never names counts as a wake when the next one is due', async () => {
  const { w, lost, run } = world();
  w.answer = { kind: 'unknown', taken: true };
  await run(24 * 60);
  const calls = [...new Set(w.sent)];
  assert.deepEqual(calls.slice(0, 2), [at(60), at(180)]);
  assert.ok(calls.length >= 4 && calls.length <= 6, String(calls));
  assert.equal(lost.standing(w.facts).state, 'moving');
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
  assert.deepEqual(await run(720, make()), [420, 900], 'the restarted portal counts on');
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
  assert.deepEqual(await no.run(300), [60, 70, 80, 100, 140, 200, 260]);
  assert.deepEqual(no.lost.watchOf(no.w.facts).refused, { at: at(260), why: 'Flo\'s budget is spent', times: 7 });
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

test('the page says why the portal could not start Flo, who can change it, and when it tries again; there is never a second button', () => {
  const moving = { state: 'moving', since: at(0), wakes: 0, next: at(30) } as const;
  const refused = { at: at(0), why: 'Flo is paused, and a factory admin can resume her', times: 1 };
  const no = panel({ wakes: true, standing: { ...moving, refused } });
  assert.match(no, /The portal could not start Flo<\/strong> at .*: Flo is paused, and a factory admin can resume her\. It tries again at .*10:30 UTC/);
  const broken = panel({ wakes: false, broken: true, standing: { ...moving, refused } });
  assert.match(broken, /cannot start Flo by itself any more.*A fleet admin lets it, once, in <a href="\/ui\/setup">fleet setup<\/a>/);
  const failed = { ...LOCK, flow: { ...LOCK.flow, state: 'failed', failure: 'The model did not answer.' } } as MapLock;
  const missed = { kind: 'empty', at: at(20), state: 'FAILED' } as const;
  const run = panel({ wakes: true, standing: { ...moving, missed } }, failed);
  assert.match(run, /Flo's last run failed at .*10:20 UTC<\/time> \(The model did not answer\)\. The portal starts her again by itself at .*10:30 UTC/);
  const all = [no, broken, run, panel(null), panel({ wakes: false, standing: moving }), panel({ wakes: true, standing: { ...moving, state: 'person' } }), panel({ wakes: true, standing: { ...moving, state: 'finished' } })];
  for (const page of all) assert.doesNotMatch(page, /Tell Flo to go|stands still|action="[^"]*\/go"/);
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
  assert.match((await item(false)).detail, /run checks are turned off.*Until then the work on a map stops when an agent's run is lost.*goes on by itself/);
  assert.match((await item()).detail, /do not share a secret for it yet.*Until then the work on a map stops when an agent's run is lost/);
  f.store = 403;
  assert.match((await hook.setUp('acme-flow', ask))!, /you may not store the secret/);
  assert.equal(hook.ready(), false);
  f.trigger = undefined;
  assert.match((await hook.setUp('acme-flow', ask))!, /has no webhook on the factory yet/);
  assert.deepEqual([(await item()).state, (await item()).canAllow], ['not-ready', undefined]);
  f.trigger = 'OWN_HOOK';
  assert.match((await hook.setUp('acme-flow', ask))!, /the fleet did not set \(OWN_HOOK\)/);
});
