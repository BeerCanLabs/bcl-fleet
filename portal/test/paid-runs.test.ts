// What an approved map costs when nothing on it comes further (docs/flow-handoff.md, "Lost wakes"): fourteen days pass on a clock that is moved, and
// every run that would be paid for is counted. The portal and the tools are the real ones, as in approved-map-chain.test.ts.
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { test } from './helpers/in-parts.ts';
import { ChainWorld, MAP_ID, REPO } from './helpers/chain-world.ts';
import { LostWork, type MapFacts } from '../src/fleet/lost-work.ts';

const DAYS = 14, TICK = 30;
type Counts = Record<string, number>;

/** The runs of each agent from `from` on: those that worked, and those that were started and came to nothing. */
const count = (w: ChainWorld, from = { runs: 0, lost: 0 }, lost: string[] = []): Counts => {
  const out: Counts = {};
  for (const a of [...w.runs.slice(from.runs).map((r) => r.agent), ...lost.slice(from.lost)]) out[a] = (out[a] ?? 0) + 1;
  return out;
};

/** Days pass, and nobody does anything but the portal and the agents. Gives the runs of each day. */
async function pass(w: ChainWorld, days = DAYS, lost: string[] = []): Promise<Counts[]> {
  const each: Counts[] = [];
  for (let d = 0; d < days; d++) {
    const from = { runs: w.runs.length, lost: lost.length };
    for (let m = 0; m < 24 * 60; m += TICK) if (await w.minutes(TICK)) await w.settle();
    each.push(count(w, from, lost));
  }
  return each;
}
const sum = (days: Counts[], agent: string): number => days.reduce((n, d) => n + (d[agent] ?? 0), 0);
/** Nothing is paid for any more after this day. */
const quietFrom = (days: Counts[], day: number) => assert.deepEqual(days.slice(day).filter((d) => Object.keys(d).length), [], JSON.stringify(days));

async function world(t: TestContext, build = false): Promise<ChainWorld> {
  const w = await ChainWorld.start({ watch: true });
  t.after(() => w.stop());
  w.build = build;
  return w;
}
const epicOf = (w: ChainWorld) => [...w.github.issues.values()].find((i) => i.labels.some((l) => l.name === 'epic'))!;
const report = (t: TestContext, name: string, all: Counts, days: Counts[]) => t.diagnostic(`${name}: in all ${JSON.stringify(all)}; by day ${JSON.stringify(days)}`);

test('a map that was left a month ago, and is there when the portal is upgraded: no run at all, until somebody writes to Flo', async (t) => {
  const w = await world(t);
  w.lose = (wake) => wake.agent === 'rev';
  await w.go();
  await w.settle();
  w.github.ahead += 30 * 24 * 3600;
  const from = w.runs.length, days = await pass(w);
  report(t, 'left a month ago', count(w, { runs: from, lost: 0 }), days);
  quietFrom(days, 0);
  assert.match(await w.page(), /This map rests<\/strong> since .*write to Flo here/);
  w.lose = () => false;
  await w.writes('Please go on.');
  assert.ok(w.wakesOf('cody').length > 0, 'and then it goes on');
});

test('a closed epic: Flo finds it once, and nothing is paid for after that; open again, the work goes on when somebody writes to her', async (t) => {
  const w = await world(t);
  await w.go();
  await w.settle();
  epicOf(w).state = 'closed';
  const from = w.runs.length, days = await pass(w);
  report(t, 'closed epic', count(w, { runs: from, lost: 0 }), days);
  assert.deepEqual([sum(days, 'flow'), sum(days, 'cody')], [1, 0]);
  quietFrom(days, 1);
  assert.match(await w.page(), /This epic is closed, so nothing is built from its map/);
  epicOf(w).state = 'open';
  await w.writes('The epic is open again.');
  assert.notEqual(w.steps().at(-1), 'epic_closed');
});

test('an agent whose runs always end without a result: it is started five times in all, the team is told once, and the map rests after a week', async (t) => {
  for (const [lost, step] of [['archie', 'epic_missing'], ['rev', 'map_review']] as const) {
    const w = await world(t), runs: string[] = [];
    const now = () => new Date(Date.now() + w.github.ahead * 1000).toISOString();
    const rows: Array<{ agentId: string; state: string } & Record<string, unknown>> = [];
    w.agentRuns = rows;
    w.lose = (wake, by) => wake.agent === lost && Boolean(runs.push(lost)) && Boolean(rows.push({ runId: `woken-${rows.length}`, agentId: `127-${lost}`, state: 'DONE', trigger: 'agent', actor: by, createdAt: now(), updatedAt: now() }));
    await w.go();
    await w.settle();
    const first = count(w, undefined, runs), days = await pass(w, DAYS, runs);
    report(t, `${lost} always fails (before: ${JSON.stringify(first)})`, count(w, undefined, runs), days);
    assert.equal(runs.length, 5);
    assert.equal(w.steps().at(-1), `${step}-stopped`);
    assert.ok(sum(days, 'flow') <= 14, JSON.stringify(days));
    quietFrom(days, 9);
    assert.match(await w.page(), /This map rests<\/strong>/);
  }
});

test('a story whose runs of Cody always come to nothing: five in all for each story, then it stops and a comment starts it again', async (t) => {
  const w = await world(t, true);
  w.cody = () => ({ outcome: 'failed', needs: 'workspace_open: no space left' });
  await w.go();
  await w.settle();
  const before = count(w), days = await pass(w);
  report(t, `stories always fail (before: ${JSON.stringify(before)})`, count(w), days);
  const woken = w.wakesOf('cody').map((c) => c.story as number), each = new Set(woken);
  for (const s of each) assert.equal(woken.filter((x) => x === s).length, 5, `#${s}`);
  const said = [...each].map((s) => w.github.comments.get(s)!.filter((c) => /has stopped: 5 runs of Cody/.test(String(c.body))).length);
  assert.deepEqual(said, [...each].map(() => 1), 'the team is told once for each');
  assert.ok(sum(days, 'flow') <= 20, JSON.stringify(days));
  quietFrom(days, 9);
  // The team answers on one of them, and that one goes on.
  const one = [...each][0]!;
  w.cody = () => null;
  w.github.say(one, { login: 'pat', type: 'User' }, 'There is space now.');
  await w.writes('There is space now.');
  assert.ok(w.wakesOf('cody').slice(woken.length).some((c) => c.story === one));
});

test('a repair that always comes to nothing, before the merge or after it: the same limit for each story; new commits that are sent back have the limit of failed attempts', async (t) => {
  for (const [when, most] of [['before', 6], ['after', 6], ['before, with a new commit at each start', 15]] as const) {
    const w = await world(t, true);
    if (when !== 'after') w.storyFindings = (p) => [{ severity: 'blocker', file: /src\/story-\d+\.ts/.exec(p)![0], line: 1, finding: 'It loses the last item.', suggested_fix: 'Keep it.' }];
    else w.deploy = () => ({ outcome: 'cody', needs: 'The container did not start.' });
    const built = new Set<number>();
    w.cody = (d) => (d.task === 'fix-story' || (most === 6 && (built.has(d.story) || !built.add(d.story))) ? { outcome: 'failed', needs: 'workspace_open: push_unavailable' } : null);
    await w.go();
    await w.settle();
    const before = count(w), days = await pass(w);
    report(t, `repairs always fail, ${when} the merge (before: ${JSON.stringify(before)})`, count(w), days);
    const woken = w.wakesOf('cody').filter((c) => c.task !== 'fix-checks').map((c) => c.story as number);
    for (const s of new Set(woken)) assert.ok(woken.filter((x) => x === s).length <= most, `${when}: #${s} ${woken.filter((x) => x === s).length}`);
    assert.ok(sum(days, 'flow') <= (most === 6 ? 25 : 60), JSON.stringify(days));
    quietFrom(days, 10);
  }
});

test('demos that wait for a sign-off: no run on the first day but the last look, then one a day at most, none after a week, and a sign-off starts Flo at once', async (t) => {
  const w = await world(t, true);
  await w.go();
  await w.settle();
  const demos = async () => ((await w.tool('flow', 'stories', 'stories_list', { product_id: 'widget-shop' })) as Record<string, any>).maps[0].demos as Array<Record<string, any>>;
  assert.ok((await demos()).some((d) => d.try_it));
  const before = count(w), from = w.runs.length, days = await pass(w);
  report(t, `waits for a sign-off (before: ${JSON.stringify(before)})`, count(w, { runs: from, lost: 0 }), days);
  for (const d of days) assert.ok((d.flow ?? 0) <= 1 && Object.keys(d).every((a) => a === 'flow'), JSON.stringify(days));
  assert.ok(sum(days, 'flow') <= 7, JSON.stringify(days));
  quietFrom(days, 7);
  // `tried` fails when the portal does not start her for it.
  await w.tried((await demos()).find((d) => d.try_it)!, true, 'It does what it should.');
  await w.settle();
});

test('checks of the map that never pass: Thanos is started five times in all', async (t) => {
  const w = await world(t);
  w.github.checks = () => [{ name: 'build', app: { slug: 'google-cloud-build' }, details_url: 'https://ci.example/1', status: 'completed', conclusion: 'failure' }];
  await w.go();
  await w.settle();
  const before = count(w), days = await pass(w);
  report(t, `checks never pass (before: ${JSON.stringify(before)})`, count(w), days);
  assert.ok(w.wakesOf('thanos').length + w.wakesOf('cody').length <= 10, JSON.stringify(days));
  quietFrom(days, 9);
});

test('a run that a person stopped in the factory: nobody starts it again, and the page says who stopped it and how it goes on', async (t) => {
  const w = await world(t), runs: string[] = [];
  const now = () => new Date(Date.now() + w.github.ahead * 1000).toISOString();
  const rows: Array<{ agentId: string; state: string } & Record<string, unknown>> = [];
  w.agentRuns = rows;
  let stop = true;
  w.lose = (wake, by) => stop && wake.agent === 'rev' && Boolean(runs.push('rev')) && Boolean(rows.push({ runId: `woken-${rows.length}`, agentId: '127-rev', state: 'WORKING', trigger: 'agent', actor: by, createdAt: now(), updatedAt: now() }));
  await w.go();
  await w.settle();
  await w.minutes(10);
  Object.assign(rows[0]!, { state: 'CANCELLED', cancelledBy: 'user:sam.ops', updatedAt: now() });
  const from = w.runs.length, days = await pass(w, DAYS, runs);
  report(t, 'a person stopped Rev', count(w, { runs: from, lost: 1 }, runs), days);
  quietFrom(days, 0);
  assert.match(await w.page(), /user:sam\.ops stopped Rev's run in the factory<\/strong>.*starts nobody for this map.*when someone on the team writes to Flo here/);
  // Another agent's wake makes Flo look: her tool does not start it again either.
  await w.askAgain();
  assert.deepEqual([w.steps().at(-1), runs.length], ['map_review-cancelled', 1]);
  stop = false;
  await w.writes('Rev may go on.');
  assert.ok(w.wakesOf('cody').length > 0);
});

test('a person stopped the runs of Cody for his stories: none of them starts again until somebody writes to Flo, and then each does', async (t) => {
  const w = await world(t, true), runs: string[] = [];
  const now = () => new Date(Date.now() + w.github.ahead * 1000).toISOString();
  const rows: Array<{ agentId: string; state: string } & Record<string, unknown>> = [];
  w.agentRuns = rows;
  let stop = true, n = 0;
  w.lose = (wake, by) => {
    if (wake.agent === 'flow') wake.runId = `flo-${++n}`;
    return stop && wake.agent === 'cody' && Boolean(runs.push('cody')) && Boolean(rows.push({ runId: `cody-${rows.length}`, agentId: '127-cody', state: 'WORKING', trigger: 'agent', actor: by, createdAt: now(), updatedAt: now() }));
  };
  await w.go();
  await w.settle();
  await w.minutes(10);
  const first = runs.length;
  assert.ok(first > 0);
  for (const r of rows) Object.assign(r, { state: 'CANCELLED', updatedAt: now() });
  const from = { runs: w.runs.length, lost: first }, days = await pass(w, DAYS, runs);
  report(t, 'a person stopped Cody', count(w, from, runs), days);
  quietFrom(days, 0);
  await w.askAgain();
  assert.deepEqual([w.steps().at(-1), runs.length], ['story_run-cancelled', first]);
  stop = false;
  await w.writes('Cody may go on.');
  for (let k = 0; k < 6; k++) if (await w.minutes(10)) await w.settle();
  assert.equal(new Set(w.wakesOf('cody').slice(first).map((c) => c.story)).size >= first, true, w.steps().slice(-8).join(' '));
});

/** The factory lists each run of the agents that `listed` names, and a wake of them waits there as long as `held` says so. */
function factoryRuns(w: ChainWorld, held: (agent: string, by: string) => Record<string, unknown> | null) {
  const now = () => new Date(Date.now() + w.github.ahead * 1000).toISOString(), rows: Array<{ agentId: string; state: string } & Record<string, unknown>> = [];
  w.agentRuns = rows;
  w.lose = (wake, by) => {
    wake.runId = `${wake.agent}-${rows.length}`;
    const as = held(wake.agent, by);
    rows.push({ runId: wake.runId, agentId: `127-${wake.agent}`, state: 'DONE', trigger: 'agent', actor: by, createdAt: now(), updatedAt: now(), ...as });
    return Boolean(as);
  };
  return { rows, now };
}

test('a person stops a run of Flo\'s that an agent had woken: nobody starts her in fourteen days, until somebody writes to her', async (t) => {
  const w = await world(t);
  let stop = true;
  const { rows } = factoryRuns(w, (agent, by) => (stop && agent === 'flow' && by.includes('rev') ? { state: 'CANCELLED', cancelledBy: 'user:sam.ops' } : null));
  await w.go();
  await w.settle();
  assert.equal(rows.filter((r) => r.state === 'CANCELLED').length, 1);
  const from = w.runs.length, days = await pass(w);
  report(t, 'a person stopped Flo', count(w, { runs: from, lost: 0 }), days);
  quietFrom(days, 0);
  assert.match(await w.page(), /user:sam\.ops stopped Flo's run in the factory<\/strong>/);
  stop = false;
  await w.writes('Flo may go on.');
  assert.ok(w.wakesOf('cody').length > 0);
});

test('Cody\'s runs wait for their budget for twelve days: each story has that one run, nothing says that it ended, and the work goes on with it', async (t) => {
  const w = await world(t, true);
  let held = true;
  const { rows, now } = factoryRuns(w, (agent) => (held && agent === 'cody' ? { state: 'BLOCKED_BUDGET_EXCEEDED' } : null));
  await w.go();
  await w.settle();
  const waiting = w.woken.filter((x) => x.agent === 'cody'), first = waiting.length;
  assert.ok(first > 0);
  const from = w.runs.length, days = await pass(w, 12);
  report(t, 'Cody waits for his budget', count(w, { runs: from, lost: 0 }), days);
  assert.equal(w.wakesOf('cody').length, first, 'no second run while one is there');
  assert.ok(sum(days, 'flow') <= 2, JSON.stringify(days));
  assert.match(await w.page(), /Cody<\/strong> has no budget left in the factory, so the run waits/);
  for (let k = 0; k < 3; k++) await w.askAgain();
  await w.writes('What is going on?');
  assert.equal(w.wakesOf('cody').length, first, 'also when Flo looks');
  for (const s of waiting.map((x) => JSON.parse(/\{.*\}(?= At the end)/.exec(x.message)![0]).story as number)) assert.doesNotMatch(JSON.stringify(w.github.comments.get(s) ?? []), /run for story #\d+ ended/);
  // The budget is there again, and the same runs go on.
  held = false;
  for (const r of rows.filter((x) => x.agentId === '127-cody')) Object.assign(r, { state: 'DONE', updatedAt: now() });
  for (const x of waiting) w.push('cody', x.message);
  await w.settle();
  assert.ok(w.steps().slice(-first * 3).some((s) => /^story_(review|deploy|test)/.test(s)), w.steps().slice(-9).join(' '));
});

test('Flo\'s own model never answers, or nobody ever hears of her: further and further apart, and none after a week', async (t) => {
  const MINUTE = 60_000, START = Date.parse('2027-01-01T10:00:00Z'), iso = (ms: number) => new Date(ms).toISOString();
  for (const state of ['failed', 'lost', 'unknown', 'succeeded'] as const) {
    let now = START, n = 0;
    const days: number[] = [], flow = { runId: 'f1', state, progress: '', startedBy: 'user:pat.po', purpose: 'map-handoff', goAt: iso(START), updatedAt: iso(START), watch: { since: iso(START) } };
    const facts: MapFacts = { productId: 'p', mapId: MAP_ID, needs: new Map(), stories: [], progress: [iso(START)], heard: [], checkAfterMinutes: 60, agents: new Set(['flo']), demos: [{ demo: 'd1', name: REPO, interactive: false, state: 'not_started', stories: [] }], flow: flow as unknown as MapFacts['flow'] };
    const lost = new LostWork({ now: () => now, ready: () => true, maps: async () => [facts], wake: async () => { n++; Object.assign(facts.flow, { again: true, watch: { since: iso(now) } }); return { kind: 'started' }; } });
    for (let d = 0; d < DAYS; d++) {
      const was = n;
      for (let m = 0; m < 24 * 60; m++) { now += MINUTE; await lost.check(); }
      days.push(n - was);
    }
    t.diagnostic(`Flo's run always ends ${state}: in all ${n}; by day ${JSON.stringify(days)}`);
    assert.ok(n <= 16, `${state}: ${days}`);
    assert.equal(days.slice(7).reduce((a, b) => a + b, 0), 0, `${state}: ${days}`);
  }
});
