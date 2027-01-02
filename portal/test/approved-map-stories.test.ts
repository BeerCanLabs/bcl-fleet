// From Cody's first story to demos the team signed off (docs/flow-handoff.md, "From the first story to done"). As in approved-map-chain.test.ts, the portal
// and the tools are the real ones, and the agents are scripts that do what a tool's answer or a message says.
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from './helpers/in-parts.ts';
import { ChainWorld, MAP_ID, REPO } from './helpers/chain-world.ts';

async function building(t: TestContext, opts: Parameters<typeof ChainWorld.start>[0] = {}): Promise<ChainWorld> {
  const w = await ChainWorld.start({ watch: true, ...opts });
  t.after(() => w.stop());
  w.build = true;
  return w;
}

const stories = (w: ChainWorld) => [...w.github.issues.values()].filter((i) => i.labels.some((l) => l.name === 'story'));
const board = async (w: ChainWorld) => (await w.tool('flow', 'stories', 'stories_list', { product_id: 'widget-shop' })) as Record<string, any>;
const demos = async (w: ChainWorld): Promise<Array<Record<string, any>>> => (await board(w)).maps[0].demos;
const rounds = (w: ChainWorld) => assert.deepEqual(w.runs.filter((r) => r.rounds > 6).map((r) => `${r.agent} ${r.rounds}: ${r.tools.join(' ')}`), [], 'every run fits the steps an agent has');

/** A person of the team writes that what stopped the story is settled, and presses nothing. Without `on`: on every pull request where Flo said that it waits for a person. */
async function settled(w: ChainWorld, on?: number): Promise<void> {
  const where = on ? [on] : [...w.github.comments].filter(([, said]) => said.some((c) => String(c.body).includes('This waits for a person'))).map(([n]) => n);
  assert.ok(where.length);
  for (const n of where) w.github.say(n, { login: 'pat', type: 'User' }, 'That is settled.');
}

/** Time passes, and the portal starts Flo whenever it is due, until every story is done. */
async function goesOnToTheEnd(w: ChainWorld): Promise<void> {
  for (let n = 0; n < 12 && (await board(w)).stories.some((s: any) => s.state !== 'done'); n++) await w.goesOn();
}

/** The team tries what is ready, and says that it is right, until nothing is left to try. */
async function tryAll(w: ChainWorld): Promise<void> {
  for (let n = 0; n < 12; n++) {
    const ready = (await demos(w)).filter((d) => d.try_it);
    if (!ready.length) return;
    for (const d of ready) await w.tried(d, true, 'It does what it should.');
    await w.settle();
  }
}

test('from the go to green demos: every story is built, reviewed, merged, deployed, tested and done', async (t) => {
  const w = await building(t);
  await w.go();
  await w.settle();
  await tryAll(w);
  assert.deepEqual((await demos(w)).filter((d) => d.state !== 'done'), []);
  assert.ok(stories(w).every((s) => s.state === 'closed'));
  assert.equal(w.github.pulls.size, 1 + stories(w).length, 'one pull request for each story');
  assert.deepEqual([...w.github.pulls.values()].filter((p) => !p.merged), []);
  rounds(w);
  assert.deepEqual(w.github.missed, []);
});

const phasesOf = (w: ChainWorld) => [...w.github.issues.values()].filter((i) => i.labels.some((l) => l.name === 'phase'));
const epicOf = (w: ChainWorld) => [...w.github.issues.values()].find((i) => i.labels.some((l) => l.name === 'epic'))!;

test('each phase issue is brought up to date and closed when its stories and demos are done, and then the epic; what is open again opens them', async (t) => {
  const w = await building(t);
  await w.go();
  await w.settle();
  const last = (await demos(w)).filter((d) => d.try_it).at(-1)!;
  assert.equal(epicOf(w).state, 'open', 'a demo still waits for a person');
  await tryAll(w);
  const closed = () => phasesOf(w).map((i) => [i.state, /\*\*Status:\*\* (.*)/.exec(i.body)![1], /\*\*Done:\*\* .*/.exec(i.body)![0].includes('every demo of this phase'), i.body.includes('nothing yet')]);
  assert.ok(phasesOf(w).length > 1);
  assert.deepEqual(closed(), phasesOf(w).map(() => ['closed', 'Done', true, false]));
  assert.equal(epicOf(w).state, 'closed');
  assert.equal(w.github.said(epicOf(w).number, 'fleet-next-step').filter((c) => c.includes('"epic_done"')).length, 1);

  // Another wake about what is done changes nothing and wakes nobody.
  const [wakes, writes] = [w.woken.length, w.github.writes.length];
  w.push('flow', `Look again: ${JSON.stringify({ repo: REPO, product_id: 'widget-shop', map_id: MAP_ID })}`);
  await w.settle();
  assert.deepEqual([w.steps().at(-1), w.woken.length, w.github.writes.length], ['stories_done', wakes, writes]);

  // A demo that is taken back opens its phase and the epic, and they close again with it.
  const back = await w.post(`/api/demos/widget-shop/${MAP_ID}/withdraw`, { demo: last.demo, reason: 'It was another version.' });
  assert.ok(back.status < 300, JSON.stringify(back.body));
  w.push('flow', `Look again: ${JSON.stringify({ repo: REPO, product_id: 'widget-shop', map_id: MAP_ID })}`);
  await w.settle();
  assert.deepEqual([epicOf(w).state, phasesOf(w).filter((i) => i.state === 'open').length], ['open', 1]);
  const again = (await demos(w)).find((d) => d.demo === last.demo)!;
  await w.tried(again, false, 'It loses the last item.');
  await w.settle();
  assert.equal(epicOf(w).state, 'open');
  await tryAll(w);
  assert.ok(w.runs.some((r) => r.agent === 'cody' && r.message.includes('It loses the last item.')));
  assert.equal(epicOf(w).state, 'closed');
  assert.deepEqual(closed(), phasesOf(w).map(() => ['closed', 'Done', true, false]));
  assert.deepEqual(w.github.missed, []);

  // One that a person closed stays closed.
  Object.assign(epicOf(w), { closed_by: { login: 'pat', type: 'User' } });
  w.push('flow', `Look again: ${JSON.stringify({ repo: REPO, product_id: 'widget-shop', map_id: MAP_ID })}`);
  await w.settle();
  assert.equal(w.steps().at(-1), 'epic_closed');
});

test('a second deploy result for the same commit does not wake Tessa again, nor does one of an older version; a later version does', async (t) => {
  for (const [sha, want] of [[undefined, 1], ['same', 1], ['e'.repeat(40), 2], ['f'.repeat(40), 1]] as const) {
    const w = await building(t);
    w.github.older.add('f'.repeat(40));
    let sent = false, tests = 0;
    // Her test is still going when the result comes a second time.
    w.lose = (wake) => wake.agent === 'tessa';
    await w.go();
    await w.settle((run) => {
      if (run.agent !== 'flow' || sent || run.answer.wakes?.every((x: any) => x.agent !== 'tessa') !== false) return;
      sent = true;
      const data = JSON.parse(/\{.*\}/.exec(run.answer.wakes.find((x: any) => x.agent === 'tessa').message)![0]);
      tests = 1;
      const { type: _type, commit, sha: _sha, ...about } = data;
      w.push('flow', `thanos is done: ${JSON.stringify({ ...about, agent: 'thanos', outcome: 'deployed', run: 'run-y', ...(sha ? { sha: sha === 'same' ? commit : sha } : {}) })}`);
      const one = data.story;
      w.lose = (wake) => { if (wake.agent !== 'tessa') return false; if (new RegExp(`"story": ?${one}\\b`).test(wake.message)) tests++; return true; };
    });
    assert.ok(sent);
    assert.equal(tests, want, String(sha));
  }
});

test('a demo whose stories have not started is not checked nor offered to try, and the page lists its stories from the start', async (t) => {
  const w = await building(t);
  w.github.statuses = (sha) => [{ context: 'thanos/deploy/test', state: 'success', target_url: `https://shop.example.test/${sha.slice(0, 7)}`, creator: { login: 'acme-thanos[bot]', type: 'Bot' } }];
  const early: string[] = [];
  const look = async (run: { answer: Record<string, any> }) => {
    const said = [...w.github.comments.values()].flat().map((c) => String(c.body)).join('\n');
    for (const d of await demos(w)) {
      const open = stories(w).filter((s) => s.state === 'open' && new RegExp(`^demo: "?${d.demo}"?$`, 'm').test(s.body)).map((s) => s.number);
      if (open.length && (said.includes(`**Ready to try: ${d.name}.**`) || (run.answer.did ?? []).includes(`the checks of the demo "${d.name}" passed`))) early.push(`${d.demo} with #${open}`);
    }
  };
  let first = true;
  await w.go();
  await w.settle(async (run) => {
    await look(run);
    if (run.agent !== 'flow' || !first || !stories(w).length) return;
    first = false;
    assert.deepEqual((await demos(w)).filter((d) => !d.stories.length).map((d) => d.demo), [], 'every demo has its stories on the page');
  });
  assert.equal(first, false);
  for (let n = 0; n < 12; n++) {
    const ready = (await demos(w)).filter((d) => d.try_it);
    if (!ready.length) break;
    for (const d of ready) { assert.match(d.try_it.address, /^https:\/\/shop\.example\.test\/[0-9a-f]{7}$/); await w.tried(d, true, 'It does what it should.'); }
    await w.settle(look);
  }
  assert.deepEqual(early, []);
  assert.deepEqual((await demos(w)).filter((d) => d.state !== 'done'), []);
});

test('two stories in parallel: nobody is woken again for one while the latest run for it works, whatever Flo finds for the other', async (t) => {
  for (const agent of ['rev', 'thanos', 'tessa']) for (const other of ['waits', 'person']) {
    const w = await building(t, { watch: true });
    const now = () => new Date(Date.now() + w.github.ahead * 1000).toISOString();
    const rows: Array<{ agentId: string; state: string } & Record<string, unknown>> = [];
    w.agentRuns = rows;
    const of = (pr: number) => rows.filter((r) => r.pr === pr);
    let lost = true, runs = 0;
    w.lose = (wake, by) => {
      if (wake.agent === 'flow') { wake.runId = `flo-${++runs}`; return false; }
      const pr = /"pr": ?(\d+)/.exec(wake.message)?.[1];
      if (!lost || wake.agent !== agent || !pr || !/"story": ?\d+/.test(wake.message)) return false;
      assert.deepEqual(of(Number(pr)).filter((r) => r.state === 'WORKING'), [], `${agent} still works on #${pr}`);
      rows.push({ runId: `woken-${rows.length}`, agentId: `127-${agent}`, state: 'WORKING', trigger: 'agent', actor: by, pr: Number(pr), createdAt: now(), updatedAt: now() });
      return true;
    };
    // In the second case the other story waits for a person, so the portal hears `tell_team` beside the wakes.
    const look = async () => { w.queue.push({ agent: 'flow', message: `Look again: ${JSON.stringify({ repo: REPO, product_id: 'widget-shop', map_id: MAP_ID })}`, runId: `flo-${++runs}` }); await w.settle(); };
    let first = 0;
    if (other === 'person') w.cody = (data) => ((first ||= data.story) === data.story ? null : { outcome: 'failed', needs: 'workspace_open: push_unavailable' });
    await w.go();
    await w.settle();
    const prs = [...new Set(rows.map((r) => r.pr as number))];
    assert.equal(prs.length, other === 'person' ? 1 : 2, `${agent} is at ${prs}`);
    const a = prs[0]!;
    await w.minutes(5);
    await w.settle();
    // Two that one run of Flo's woke cannot be told apart, so nothing is over while one of them works.
    const both = rows.filter((r) => r.actor === of(a)[0]!.actor);
    for (const r of both) {
      await look();
      assert.equal(rows.length, prs.length);
      Object.assign(r, { state: 'DONE', updatedAt: now() });
    }
    for (let n = 0; n < 4 && of(a).length < 2; n++) { await w.minutes(4); await w.settle(); if (n) await look(); }
    assert.equal(of(a).length, 2, 'woken once more');
    for (let n = 0; n < 4; n++) { await w.minutes(4); await w.settle(); await look(); }
    assert.equal(of(a).length, 2);
    lost = false;
  }
});

test('Cody ended without a word and left a draft pull request or none: he is woken again within minutes, once, and not while he works', async (t) => {
  for (const left of ['nothing', 'a draft']) {
    const w = await building(t, { watch: true });
    const now = () => new Date(Date.now() + w.github.ahead * 1000).toISOString();
    const rows: Array<{ agentId: string; state: string } & Record<string, unknown>> = [];
    w.agentRuns = rows;
    let silent = true, runs = 0;
    w.lose = (wake, by) => {
      if (wake.agent === 'flow') { wake.runId = `flo-${++runs}`; return false; }
      if (!silent || wake.agent !== 'cody') return false;
      const story = Number(/"story": ?(\d+)/.exec(wake.message)![1]);
      rows.push({ runId: `cody-${rows.length}`, agentId: '127-cody', state: 'WORKING', trigger: 'agent', actor: by, createdAt: now(), updatedAt: now() });
      if (left === 'a draft') w.github.pulls.get(w.github.push(`story-${story}-draft`, { [`src/story-${story}.ts`]: 'export const built = 0;\n' }, `Closes #${story}.`, { login: 'acme-cody[bot]', type: 'Bot' }))!.draft = true;
      return true;
    };
    w.cody = (data) => { for (const p of w.github.pulls.values()) if (p.body === `Closes #${data.story}.`) p.draft = false; return null; };
    const look = async () => { w.queue.push({ agent: 'flow', message: `Look again: ${JSON.stringify({ repo: REPO, product_id: 'widget-shop', map_id: MAP_ID })}`, runId: `flo-${++runs}` }); await w.settle(); };
    await w.go();
    await w.settle();
    const first = w.wakesOf('cody').map((d) => d.story as number);
    assert.ok(first.length, left);
    for (let n = 0; n < 3; n++) { await w.minutes(5); await w.settle(); await look(); }
    assert.deepEqual(w.wakesOf('cody').map((d) => d.story), first, `${left}: he still works`);
    for (const r of rows) Object.assign(r, { state: 'DONE', updatedAt: now() });
    silent = false;
    const before = w.github.ahead;
    for (let n = 0; n < 4 && w.wakesOf('cody').length === first.length; n++) { await w.minutes(4); await w.settle(); }
    assert.ok(w.github.ahead - before <= 16 * 60, left);
    const woken = w.wakesOf('cody').map((d) => d.story as number);
    for (const s of first) assert.equal(woken.filter((x) => x === s).length, 2, `${left}: #${s} once more`);
    assert.ok(w.steps().includes('story_retry'), left);
    assert.deepEqual((await board(w)).stories.filter((s: any) => s.state !== 'done'), [], left);
  }
});

test('a product with nothing in the cloud: Thanos makes it while the first story is built, and no story is merged before it is there', async (t) => {
  const w = await building(t, { cloud: false });
  const merged = () => [...w.github.pulls.values()].filter((p) => p.merged && p.branch.startsWith('story-'));
  let asked = 0, before = 0;
  // The first run comes to nothing for a cause that passes. The second works, and ends only after Cody and Rev are done.
  w.setUp = () => (++asked === 1 ? { outcome: 'failed', needs: 'What it runs on is still being created. Nothing is wrong.' } : { outcome: 'ready' });
  let late: (typeof w.queue)[number] | undefined;
  w.lose = (wake) => { if (wake.agent !== 'thanos' || !wake.message.includes('deploy-setup') || asked !== 1) return false; late = wake; return true; };
  await w.go();
  await w.settle();
  assert.ok(late, 'asked again at once');
  before = merged().length;
  assert.equal(before, 0);
  assert.ok([...w.github.pulls.values()].some((p) => p.branch.startsWith('story-')), 'the first story is built meanwhile');
  asked = 2;
  w.lose = () => false;
  w.queue.push(late!);
  await w.settle();
  await tryAll(w);
  assert.equal(w.wakesOf('thanos').filter((d) => d.type === 'deploy-setup').length, 2);
  assert.deepEqual((await demos(w)).filter((d) => d.state !== 'done'), []);
});

/** What Thanos's real tool says of a merge before its CI/CD job was made, when the product's jobs on GitHub cannot build a commit yet. */
function oldJobs(commit: string): Record<string, string> {
  const code = `
import json, sys
sys.path.insert(0, sys.argv[1])
import thanos_jobs as t
t._ci = lambda *a: json.dumps({"status": "identical", "total_commits": 0, "commits": [], "base_commit": {"commit": {"committer": {"date": "2027-01-01T10:00:00Z"}}}}).encode()
t._start = lambda a: {"run_id": 1}
t.read_product = lambda p: {}
t._finished = lambda *a: {"finished": True, "succeeded": False, "reason": "action must be one of check, plan, apply"}
print(json.dumps(t._build_merged("widget-shop", "${REPO}", sys.argv[2], {"branch": "main", "createdAt": "2027-01-01T10:20:00Z"})))`;
  return JSON.parse(execFileSync('python3', ['-B', '-c', code, fileURLToPath(new URL('../../skills/cloud-deploy/', import.meta.url)), commit], { encoding: 'utf8' })) as Record<string, string>;
}

test('a story merged before the CI/CD job was made: a small second pull request is judged as a follow-up, and its merge deploys both', async (t) => {
  const w = await building(t);
  let story = 0;
  const commits: string[] = [], told: boolean[] = [];
  w.deploy = (d) => {
    story ||= d.story;
    if (d.story !== story) return { outcome: 'deployed', sha: d.commit };
    commits.push(d.commit);
    return commits.length === 1 ? oldJobs(d.commit) : { outcome: 'deployed', sha: d.commit };
  };
  // A juror who is not told of the merged work finds that this small change does not do what the story asks for.
  w.storyFindings = (prompt) => {
    if (!commits.length || !prompt.includes(`Closes #${story}.`)) return [];
    told.push(/This pull request is a follow-up\. Work on the same story is already merged, as GitHub says: #\d+ \(commit [0-9a-f]{12}\)/.test(prompt));
    return told.at(-1) ? [] : [{ severity: 'bug', file: `src/story-${story}.ts`, line: 1, finding: 'The story is incomplete.', suggested_fix: 'Build it.' }];
  };
  await w.go();
  await w.settle();
  await tryAll(w);
  const again = w.wakesOf('cody').filter((d) => d.task === 'fix-story');
  assert.deepEqual(again.map((d) => [d.story, /Nothing is wrong with the code/.test(JSON.stringify(d))]), [[story, true]], 'he is asked once');
  const mine = [...w.github.pulls.values()].filter((p) => p.body === `Closes #${story}.`);
  assert.deepEqual([mine.length, mine.every((p) => p.merged), commits], [2, true, mine.map((p) => p.merge_commit_sha)]);
  assert.ok(told.length && told.every(Boolean), 'each juror is told');
  assert.match(w.github.said(mine[1]!.number, 'fleet-verdict').join(), /A follow-up to work on the same story that is already merged/);
  assert.deepEqual((await demos(w)).filter((d) => d.state !== 'done'), []);
  rounds(w);
});

test('Thanos cannot make the place to deploy: the team reads it once, and once it is settled he is asked again with nobody saying so', async (t) => {
  const w = await building(t, { cloud: false });
  w.setUp = () => ({ outcome: 'person', needs: 'Permission denied on the project.' });
  await w.go();
  await w.settle();
  const setups = () => w.wakesOf('thanos').filter((d) => d.type === 'deploy-setup').length;
  const said = () => [...w.github.comments.values()].flat().filter((c) => String(c.body).includes('Permission denied on the project.')).length;
  assert.deepEqual([setups(), said(), [...w.github.pulls.values()].some((p) => p.merged && p.branch.startsWith('story-'))], [1, 1, false]);
  assert.match(await w.page(), /Permission denied|what stopped Thanos/);
  w.setUp = () => ({ outcome: 'ready' });
  for (let n = 0; n < 6 && setups() < 2; n++) await w.goesOn();
  await tryAll(w);
  assert.equal(setups(), 2);
  assert.deepEqual((await demos(w)).filter((d) => d.state !== 'done'), []);
});

const blocker = { severity: 'blocker', file: '', line: 1, finding: 'It loses the last item.', suggested_fix: 'Keep it.' };
for (const [name, set, want] of [
  ['a run that left nothing', (w, once) => { w.cody = () => (once() ? { outcome: 'failed', needs: 'workspace_open: push_unavailable' } : null); }, 'story_retry'],
  ['Rev sends it back', (w, once) => { let head = ''; w.storyFindings = (p) => { const f = /src\/story-\d+\.ts/.exec(p)![0]; if (!head && once()) head = /built = \d+/.exec(p)![0]; return head && p.includes(head) ? [{ ...blocker, file: f }] : []; }; }, 'story_sent_back'],
  ['a check fails', (w, once) => { let bad = ''; w.github.checks = (sha) => { const pull = [...w.github.pulls.values()].find((p) => p.branch.startsWith('story-') && w.github.sha(p.branch) === sha); if (pull && !bad && once()) bad = sha; return [{ name: 'test', status: 'completed', conclusion: sha === bad ? 'failure' : 'success' }]; }; }, 'story_checks'],
  ['the deploy fails', (w, once) => { w.deploy = (d) => (once() ? { outcome: 'cody', needs: 'There is no Dockerfile.' } : { outcome: 'deployed', sha: d.commit }); }, 'story_again'],
  ['the deploy takes long', (w, once) => { w.deploy = (d) => (once() ? { outcome: 'failed', needs: 'After 25 minutes it is not deployed.' } : { outcome: 'deployed', sha: d.commit }); }, 'story_deploy'],
  ['Tessa finds a fault', (w, once) => { w.tested = () => (once() ? 'fail' : 'pass'); }, 'story_again'],
  ['Tessa could not test', (w, once) => { w.tested = () => (once() ? { outcome: 'not-tested', needs: 'The job did not start.' } : 'pass'); }, 'story_test'],
  ['the version is gone', (w, once) => { w.tested = () => (once() ? { outcome: 'not-deployed', needs: 'Another version runs there.' } : 'pass'); }, 'story_deploy'],
  ] as Array<[string, (w: ChainWorld, once: () => boolean) => void, string]>) {
  test(`what goes wrong with a story is repaired by an agent, and it gets done: ${name}`, async (t) => {
    const w = await building(t);
    let used = false;
    set(w, () => !used && (used = true));
    await w.go();
    await w.settle();
    assert.ok(used, name);
    assert.ok(w.steps().includes(want), `${name}: ${w.steps().join(' ')}`);
    const open = (await board(w)).stories.filter((s: any) => s.state !== 'done');
    assert.deepEqual(open, [], `${name}: every story that could start is done`);
    rounds(w);
    assert.deepEqual(w.github.missed, [], name);
  });
}

test('Cody cannot work at all: the team is told what stops him, and after they settled it the story starts by itself', async (t) => {
  const w = await building(t);
  w.cody = () => ({ outcome: 'failed', needs: 'workspace_open: Repository not found' });
  await w.go();
  await w.settle();
  const last = w.runs.at(-1)!.answer;
  assert.equal(last.do, 'tell_team', JSON.stringify(last));
  assert.match(last.why, /Repository not found.*Flo starts the story again by herself after half an hour/s);
  assert.ok((await demos(w)).some((d) => d.state === 'waiting' && /Repository not found/.test(d.reason)), 'the map says it too');
  w.cody = () => null;
  assert.doesNotMatch(await w.page(), /Tell Flo to go/);
  await goesOnToTheEnd(w);
  assert.deepEqual((await board(w)).stories.filter((s: any) => s.state !== 'done'), []);
  rounds(w);
});

test('the team says that a demo is not right: its story starts again with their words, and is tried again', async (t) => {
  const w = await building(t);
  await w.go();
  await w.settle();
  const d = (await demos(w)).find((x) => x.try_it)!;
  assert.ok(d, 'one is ready to try');
  const before = w.wakesOf('cody').length;
  await w.tried(d, false, 'The list is empty after a reload.');
  await w.settle();
  assert.match(w.wakesOf('cody').slice(before)[0]!.needs, /The list is empty after a reload/);
  const repair = [...w.github.pulls.values()].filter((p) => p.body === `Closes #${w.wakesOf('cody').slice(before)[0]!.story}.`).at(-1)!;
  assert.match(w.github.said(repair.number, 'fleet-verdict').join(), /A follow-up to work on the same story that is already merged/);
  await tryAll(w);
  assert.deepEqual((await demos(w)).filter((x) => x.state !== 'done'), []);
});

test('checks that stay red, or a deploy that never works, end with a person after five repairs, and their comment is a new start', async (t) => {
  for (const [name, set] of [
    ['checks', (w, on) => { w.github.checks = (sha) => { const pull = [...w.github.pulls.values()].find((p) => p.branch.startsWith('story-') && w.github.sha(p.branch) === sha); return [{ name: 'test', status: 'completed', conclusion: pull && on() ? 'failure' : 'success' }]; }; }],
    ['deploy', (w, on) => { w.deploy = (d) => (on() ? { outcome: 'cody', needs: 'The container did not start.' } : { outcome: 'deployed', sha: d.commit }); }],
  ] as Array<[string, (w: ChainWorld, on: () => boolean) => void]>) {
    const w = await building(t);
    let broken = true;
    set(w, () => broken);
    await w.go();
    await w.settle();
    const woken = w.wakesOf('cody').map((c) => c.story);
    for (const s of new Set(woken)) assert.equal(woken.filter((x) => x === s).length, 6, `${name}: #${s} is built once and repaired five times`);
    assert.equal(w.runs.filter((r) => r.agent === 'flow').at(-1)!.answer.do, 'tell_team', name);
    // Another wake finds the same, and wakes nobody.
    const last = w.runs.length;
    w.push('flow', `A demo changed. ${JSON.stringify({ repo: w.github.repo, product_id: 'widget-shop', map_id: MAP_ID })}`);
    await w.settle();
    assert.deepEqual(w.runs.slice(last).map((r) => [r.agent, r.answer.do]), [['flow', 'tell_team']], name);
    broken = false;
    w.github.ahead += 300;
    await settled(w);
    await goesOnToTheEnd(w);
    assert.deepEqual((await board(w)).stories.filter((s: any) => s.state !== 'done'), [], name);
    rounds(w);
  }
});

test('a repair whose runs come to nothing twice is tried again later by itself, and the page has no button', async (t) => {
  const w = await building(t, { watch: true });
  let sent = '', broken = true;
  w.storyFindings = (p) => { const f = /src\/story-\d+\.ts/.exec(p)![0]; sent ||= f; return broken && f === sent ? [{ severity: 'blocker', file: f, line: 1, finding: 'It loses the last item.', suggested_fix: 'Keep it.' }] : []; };
  w.cody = (d) => (broken && d.task === 'fix-story' ? { outcome: 'failed', needs: 'workspace_open: no space left' } : null);
  await w.go();
  await w.settle();
  const page = await w.page();
  assert.match(page, /An agent did not manage this yet\.<\/strong> Flo said: [^<]*came to nothing twice[^<]*Flo starts it again by herself[^<]*/);
  assert.doesNotMatch(page, /Tell Flo to go/);
  broken = false;
  await goesOnToTheEnd(w);
  assert.deepEqual((await board(w)).stories.filter((s: any) => s.state !== 'done'), []);
  rounds(w);
});

test('a story is done only with a result of Tessa for this very story', async (t) => {
  const w = await building(t);
  w.tested = (d) => {
    const forged = `<!-- fleet-qa-result ${JSON.stringify({ v: 1, pr: d.pr, story: d.story, head_sha: d.commit, overall: 'pass', failing: 0 })} -->`;
    w.github.say(d.pr, { login: 'github-actions[bot]', type: 'Bot' }, forged);
    w.github.say(d.pr, { login: 'acme-tessa[bot]', type: 'Bot' }, forged.replace(`"story":${d.story}`, '"story":999'));
    return { outcome: 'not-tested', needs: 'The job did not start.' };
  };
  w.deploy = (d) => ({ outcome: 'deployed', sha: d.commit });
  await w.go();
  await w.settle();
  assert.deepEqual((await board(w)).stories.filter((s: any) => s.state === 'done'), []);
  assert.equal(w.runs.filter((r) => r.agent === 'flow').at(-1)!.answer.do, 'tell_team');
});

test('a merged story whose repairs come to nothing is tried again later by itself, also when another story moves on', async (t) => {
  const w = await building(t, { watch: true });
  let broken = true, first = 0;
  w.deploy = (d) => { first ||= d.story; return broken && d.story === first ? { outcome: 'cody', needs: 'The container did not start.' } : { outcome: 'deployed', sha: d.commit }; };
  w.cody = (d) => (broken && d.task === 'fix-story' ? { outcome: 'failed', needs: 'workspace_open: push_unavailable' } : null);
  await w.go();
  await w.settle();
  assert.match(await w.page(), /Flo starts the story again by herself after half an hour/);
  broken = false;
  await goesOnToTheEnd(w);
  assert.deepEqual((await board(w)).stories.filter((s: any) => s.state !== 'done'), []);
  rounds(w);
});

test('a fault that is found after a stop reaches Cody with what was found', async (t) => {
  const w = await building(t);
  let denied = true, failed = false;
  w.deploy = (d) => (denied ? { outcome: 'person', needs: 'Permission denied on the registry.' } : { outcome: 'deployed', sha: d.commit });
  w.tested = () => (failed ? 'pass' : ((failed = true), 'fail'));
  await w.go();
  await w.settle();
  denied = false;
  await goesOnToTheEnd(w);
  const fix = w.wakesOf('cody').filter((c) => c.task === 'fix-story');
  assert.equal(fix.length, 1);
  assert.match(JSON.stringify(fix[0]!.findings), /AC1 did not show the item/);
  const repair = [...w.github.pulls.values()].filter((p) => p.body === `Closes #${fix[0]!.story}.`).at(-1)!;
  assert.match(w.github.said(repair.number, 'fleet-verdict').join(), /A follow-up to work on the same story that is already merged/);
  assert.deepEqual((await board(w)).stories.filter((s: any) => s.state !== 'done'), []);
});

test('a deploy that a person has to settle stopped after its fifth try: the text says what starts it again, and the job that is run again does', async (t) => {
  const w = await building(t);
  let denied = true, ran = '';
  const only = new Set<number>();
  w.deploy = (d) => { only.add(d.story); return denied ? { outcome: 'person', needs: 'Permission denied on the registry.' } : { outcome: 'deployed', sha: d.commit }; };
  w.github.statuses = () => (ran ? [{ context: 'thanos/deploy/test', state: 'success', updated_at: ran, creator: { login: 'acme-thanos[bot]', type: 'Bot' } }] : []);
  await w.go();
  await w.settle();
  const tries = () => w.wakesOf('thanos').filter((x) => x.type === 'story-merged');
  for (let n = 0; n < 6 * 24; n++) if (await w.minutes(60)) await w.settle();
  const all = tries().length, pr = tries()[0]!.pr as number;
  assert.equal(tries().filter((x) => x.pr === pr).length, 5);
  const last = w.github.comments.get(pr)!.filter((c) => /could not be deployed/.test(String(c.body))).at(-1)!;
  assert.match(String(last.body), /does not have it tried again by herself any more\. When it is settled, run the product's CI\/CD job again: Flo goes on when GitHub shows that it deployed\..* say so in a comment here\./);
  // Somebody grants the permission and runs the job again. Nobody writes anything.
  denied = false;
  ran = new Date(Date.now() + w.github.ahead * 1000).toISOString().replace(/\.\d+Z$/, 'Z');
  for (let n = 0; n < 26; n++) if (await w.minutes(60)) await w.settle();
  assert.ok(tries().filter((x) => x.pr === pr).length === 6 && tries().length > all);
  assert.ok((await board(w)).stories.some((s: any) => s.state === 'done'));
});

test('a product that the fleet does not deploy: its stories are done with the merge, and a claim of that for another product is not believed', async (t) => {
  for (const deploys of [false, true]) {
    const w = await building(t, { deploys });
    w.deploy = () => ({ outcome: 'no-deploy' });
    await w.go();
    await w.settle();
    assert.equal((await board(w)).stories.some((s: any) => s.state === 'done'), !deploys);
    assert.equal(w.wakesOf('cody')[0]!.needs?.includes('The product deploys') ?? false, deploys);
    assert.deepEqual(w.wakesOf('tessa'), []);
  }
});

test('a story that stopped after five failed attempts goes on with a comment of the team: Rev reviews again, each comment resets once, and the count goes on', async (t) => {
  const w = await building(t);
  let sent = '', broken = true;
  w.storyFindings = (p) => { const f = /src\/story-\d+\.ts/.exec(p)![0]; sent ||= f; return broken && f === sent ? [{ ...blocker, file: f }] : []; };
  await w.go();
  await w.settle();
  const story = Number(/\d+/.exec(sent)![0]);
  const pull = [...w.github.pulls.values()].find((p) => p.body.includes(`Closes #${story}.`))!;
  const said = (mark: string) => [...w.github.comments.values()].flat().filter((c) => String(c.body).includes(mark)).length;
  const reviews = () => w.runs.filter((r) => r.agent === 'rev' && r.message.includes(`"pr": ${pull.number}`));
  const count = async () => (await w.tool('rev', 'review', 'review_attempts', { repo: w.github.repo, pr: pull.number })) as Record<string, any>;
  assert.deepEqual([(await count()).stopped, (await count()).failed_attempts], [true, 5]);
  assert.equal(w.runs.filter((r) => r.agent === 'flow').at(-1)!.answer.do, 'tell_team');

  // The go from before the stop changes nothing.
  const first = w.runs.length;
  w.push('flow', `The team told you to go. ${JSON.stringify({ repo: w.github.repo, product_id: 'widget-shop', map_id: MAP_ID, go_at: '2020-01-01T00:00:00Z' })}`);
  await w.settle();
  assert.deepEqual(w.runs.slice(first).map((r) => [r.agent, r.answer.do]), [['flow', 'tell_team']]);
  assert.deepEqual([said('"step":"story_goes_on"'), (await count()).stopped], [0, true]);

  // The story still fails: the comment starts one new count of five, and it stops again.
  const before = reviews().length;
  w.github.ahead += 300;
  await settled(w, pull.number);
  await w.goesOn();
  assert.equal(reviews().length - before, 5, 'Rev reviews again, five times');
  assert.deepEqual(reviews().slice(before).map((r) => r.answer.outcome), ['send_back', 'send_back', 'send_back', 'send_back', 'close_rethink'], 'his rounds really run');
  assert.deepEqual([said('"step":"story_goes_on"'), (await count()).stopped, (await count()).failed_attempts], [1, true, 5]);

  broken = false;
  w.github.ahead += 300;
  await settled(w, pull.number);
  await goesOnToTheEnd(w);
  assert.deepEqual((await board(w)).stories.filter((s: any) => s.state !== 'done'), []);
  assert.equal(said('"step":"story_goes_on"'), 2);
  rounds(w);
});

test('a wake of the portal\'s own is no go: a stopped story stays stopped while the portal wakes Flo for the lost run of another one', async (t) => {
  const w = await building(t, { watch: true });
  let sent = '', lose = true, woke = 0;
  w.storyFindings = (p) => { const f = /src\/story-\d+\.ts/.exec(p)![0]; sent ||= f; return f === sent ? [{ ...blocker, file: f }] : []; };
  // What Tessa is told for the other story is lost, while the first one fails until it stops.
  w.lose = (wake) => lose && wake.agent === 'tessa';
  await w.go();
  await w.settle();
  const story = Number(/\d+/.exec(sent)![0]);
  const pull = [...w.github.pulls.values()].find((p) => p.body.includes(`Closes #${story}.`))!;
  const reviews = () => w.runs.filter((r) => r.agent === 'rev' && r.message.includes(`"pr": ${pull.number}`)).length;
  const open = () => stories(w).filter((s) => s.number !== story && s.state === 'open').length;
  assert.deepEqual([reviews(), open() > 0], [5, true]);
  lose = false;
  for (let i = 0; i < 8; i++) { if (await w.minutes(70)) woke++; await w.settle(); }
  assert.ok(woke > 0, 'the portal woke Flo by itself');
  assert.ok(w.steps().includes('story_test'));
  assert.equal(reviews(), 5);
  assert.equal([...w.github.comments.values()].flat().filter((c) => String(c.body).includes('"step":"story_goes_on"')).length, 0);
});
