// From a person's go on an approved map to Cody's first story (docs/flow-handoff.md, "From the go to the first story"), with
// the real portal and the real tools of the skills. The agents are scripts that do what a tool's answer or a message says, so
// what is proven here is that those answers are enough; a real model and a real factory are not part of it.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { ChainWorld, MAP_ID, REPO } from './helpers/chain-world.ts';

async function world(t: TestContext): Promise<ChainWorld> {
  const w = await ChainWorld.start();
  t.after(() => w.stop());
  return w;
}

const epics = (w: ChainWorld) => [...w.github.issues.values()].filter((i) => i.labels.some((l) => l.name === 'epic'));
const MAP_REVIEW = ['epic_missing', 'map_review'];
const TO_CODY = ['epic_review', 'epic_sent_back', 'epic_review', 'stories_start'];

/** What has to be true once Cody was woken, whatever happened on the way. */
function arrived(w: ChainWorld): void {
  const issues = [...w.github.issues.values()];
  const labelled = (name: string) => issues.filter((i) => i.labels.some((l) => l.name === name));
  assert.deepEqual(['epic', 'story', 'phase'].map((l) => labelled(l).length), [1, 6, 1], 'nothing was made twice');
  assert.equal(w.github.pulls.size, 1);
  assert.equal([...w.github.pulls.values()][0]!.merged, true);
  assert.ok(Object.keys(w.github.branches.get('main')!).some((f) => /^docs\/epic-maps\/epic-\d+\.json$/.test(f)));
  const cody = w.wakesOf('cody');
  assert.ok(cody.length > 0, 'Cody was woken');
  assert.equal(new Set(cody.map((c) => c.story)).size, cody.length, 'once for each story');
  const [epic, phase] = [labelled('epic')[0]!.number, labelled('phase')[0]!.number];
  for (const c of cody) {
    assert.deepEqual({ ...c, story: 0 }, { task: 'build-story', repo: REPO, story: 0, epic, phase, product_id: 'widget-shop', map_id: MAP_ID });
    assert.match(w.github.issues.get(c.story)!.body, /^demo: "?d[123]"?$/m, 'a story of the first phase');
  }
  const most = Math.max(...w.runs.map((r) => r.rounds));
  assert.ok(most <= 6, `a run took ${most} rounds`);
  assert.deepEqual(w.github.missed, []);
}

test('from the go to Cody: slow checks, an epic sent back once, the go pressed again, and every question asked twice', async (t) => {
  const w = await world(t);
  w.twice = true;
  w.github.checks = (_sha, look) => [{ name: 'test', ...(look < 5 ? { status: 'in_progress', conclusion: null } : { status: 'completed', conclusion: 'success' }) }];
  assert.equal(await w.go(), true);
  assert.equal(await w.go(), false, 'while she works a second press starts nobody');
  await w.settle(async (run) => {
    if (run.agent !== 'flow') return;
    // Asked again at once, the tool wakes nobody. Before there is an epic it has nowhere to write that down.
    if (run.answer.step !== 'epic_missing') assert.deepEqual([run.again!.wakes ?? [], run.again!.did], [[], []], `${run.answer.step} twice`);
    if (run.answer.step !== 'epic_missing' && run.answer.step !== 'stories_start') await w.go();
  });
  arrived(w);
  assert.equal(w.wakesOf('rev').length, 3, 'the map, the epic, and the epic after its fix');
  assert.equal(w.wakesOf('archie').length, 3, 'the epic, its stories, and the fix');
  const order = w.runs.filter((r) => r.answer.do === 'wake').map((r) => r.answer.step);
  assert.deepEqual(order, [...MAP_REVIEW, 'stories_missing', ...TO_CODY]);
  t.diagnostic(`rounds: ${w.runs.map((r) => `${r.agent} ${r.rounds}`).join(', ')}`);
});

test('a second go before the epic is there makes no second epic', async (t) => {
  const w = await world(t);
  await w.go();
  let pressed = false;
  await w.settle(async (run) => { if (!pressed && run.agent === 'flow') { pressed = true; assert.equal(await w.go(), true); } });
  assert.equal(epics(w).length, 1);
  arrived(w);
});

test('a lost wake: a go soon after waits, a go after half an hour wakes again, and it goes on from there', async (t) => {
  for (const [lost, step] of [['rev', 'map_review'], ['archie', 'stories_missing']] as const) {
    const w = await world(t);
    let once = true;
    w.lose = (wake) => wake.agent === lost && w.steps().length >= 1 && once && !(once = false);
    await w.go();
    await w.settle();
    assert.equal(w.runs.at(-1)!.answer.step, step);
    await w.go();
    await w.settle();
    assert.deepEqual([w.runs.at(-1)!.answer.step, w.runs.at(-1)!.answer.do], [step, 'wait']);
    assert.match(w.runs.at(-1)!.answer.why, /press Tell Flo to go\./);
    w.github.ahead += 31 * 60;
    await w.go();
    await w.settle();
    arrived(w);
  }
});

test('the wake back to Flo is lost: the go takes the next step from what is there', async (t) => {
  const w = await world(t);
  let left = 3;
  w.lose = (wake) => wake.agent === 'flow' && left > 0 && left-- > 0;
  await w.go();
  await w.settle();
  for (let n = 0; n < 3; n++) { assert.equal(w.wakesOf('cody').length, 0); await w.go(); await w.settle(); }
  arrived(w);
});

test('checks that outlast the wait are said once on the pull request, and a go goes on when they are green', async (t) => {
  const w = await world(t);
  w.waitSeconds = 0.3;
  let green = false;
  w.github.checks = () => [{ name: 'test', status: green ? 'completed' : 'queued', conclusion: green ? 'success' : null }];
  await w.go();
  await w.settle();
  for (const posted of [true, false]) {
    const { step, do: act, pr, posted: said } = w.runs.at(-1)!.answer;
    assert.deepEqual([step, act, said], ['map_checks_slow', 'tell_team', posted]);
    assert.equal(w.github.said(pr, 'fleet-next-step').length, 1);
    if (posted) { await w.go(); await w.settle(); }
  }
  assert.equal(w.wakesOf('rev').length, 0, 'Rev gets no pull request whose checks still run');
  green = true;
  await w.go();
  await w.settle();
  arrived(w);
});

test('failed checks and a repo without checks wait for a person, who is told once', async (t) => {
  const w = await world(t);
  let checks: ReturnType<typeof w.github.checks> = [{ name: 'lint', status: 'completed', conclusion: 'failure' }];
  w.github.checks = () => checks;
  await w.go();
  await w.settle();
  assert.equal(w.runs.at(-1)!.answer.step, 'map_checks_failed');
  assert.match(w.runs.at(-1)!.answer.why, /lint/);
  checks = [];
  await w.go();
  await w.settle();
  const { step, pr } = w.runs.at(-1)!.answer;
  assert.equal(step, 'map_without_checks');
  assert.equal(w.github.said(pr, 'fleet-next-step').length, 2);
  assert.equal(w.wakesOf('rev').length, 0);
});

test('an approved map that Rev sends back waits for the team; nobody changes it, and a merge by a person goes on', async (t) => {
  const w = await world(t);
  w.mapFinding = { severity: 'blocker', file: 'docs/epic-maps/epic-1.json', line: 3, finding: 'The second demo shows nothing a person can see.', suggested_fix: 'Show the log.' };
  await w.go();
  await w.settle();
  const { answer } = w.runs.at(-1)!;
  assert.deepEqual([answer.step, answer.do, answer.posted], ['map_sent_back', 'tell_team', true]);
  assert.match(answer.why, /locked[\s\S]*Product Portal[\s\S]*merges this pull request/);
  assert.match(answer.why, /The second demo shows nothing/);
  await w.go();
  await w.settle();
  assert.equal(w.runs.at(-1)!.answer.posted, false);
  assert.equal(w.github.said(answer.pr, 'fleet-next-step').filter((c) => c.includes('waits for a person')).length, 1);
  assert.equal(w.wakesOf('archie').length, 1, 'Archie only saved the epic');
  w.github.merge(answer.pr);
  await w.go();
  await w.settle();
  arrived(w);
});

test('a wake that names only the pull request or only the epic is enough', async (t) => {
  const w = await world(t);
  w.lose = (wake) => wake.agent === 'rev';
  await w.go();
  await w.settle();
  const [epic, pr] = [epics(w)[0]!.number, [...w.github.pulls.keys()][0]!];
  for (const by of [{ pr }, { epic }]) {
    const got = await w.tool('flow', 'flow-ops', 'flow_ops_next_step', { repo: REPO, ...by });
    assert.deepEqual([got.step, got.epic, got.product_id, got.map_id], ['map_review', epic, 'widget-shop', MAP_ID]);
  }
  const other = await w.tool('flow', 'flow-ops', 'flow_ops_next_step', { repo: REPO, pr: 999 });
  assert.ok(other.error, 'a pull request that is not there is an error');
});

test('a story that is not Ready goes back to Archie while the others start, and a list that lost its stories is made whole', async (t) => {
  const w = await world(t);
  w.lose = (wake) => wake.agent === 'archie' && wake.message.includes('fix-stories');
  let spoilt = false;
  await w.go();
  await w.settle((run) => {
    if (spoilt || run.agent !== 'archie' || !run.answer.stories) return;
    spoilt = true;
    const second = [...w.github.issues.values()].find((i) => /^demo: "?d2"?$/m.test(i.body))!;
    second.body = second.body.replace(/^goal: .*$/m, 'goal: ""');
    epics(w)[0]!.body = epics(w)[0]!.body.replace(/^stories: .*$/m, 'stories: []');
  });
  assert.ok(w.steps().includes('stories_not_listed'), w.steps().join());
  const { answer } = w.runs.at(-1)!;
  assert.deepEqual([answer.step, answer.wakes.map((x: { agent: string }) => x.agent), answer.not_ready.length], ['stories_start', ['cody', 'cody', 'archie'], 1]);
  assert.ok(!answer.started.includes(answer.not_ready[0]));
  assert.equal(await w.go(), false, 'the work has begun');
  const again = await w.tool('flow', 'flow-ops', 'flow_ops_next_step', { repo: REPO, epic: answer.epic });
  assert.deepEqual([again.do, again.wakes, again.not_ready], ['wait', undefined, answer.not_ready], 'asked again it wakes nobody');
  // The wake was not lost after all: Archie corrects the story, and Flo finds nothing wrong any more.
  w.queue.push(w.woken.findLast((x) => x.agent === 'archie')!);
  await w.settle();
  assert.equal(w.runs.at(-1)!.answer.not_ready, undefined, JSON.stringify(w.runs.at(-1)!.answer));
});
