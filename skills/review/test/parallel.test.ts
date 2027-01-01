import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideGate } from '../../../portal/src/review/loop.ts';
import { tallyVotes } from '../../tally/src/tally.ts';
import { runEpicRound } from '../src/epic-round.ts';
import { epicSandboxRuntime, plantedEpic } from '../src/epic-sandbox.ts';
import { runRound } from '../src/round.ts';
import { DEFAULT_REVIEW_CONFIG, plantedDiff, sandboxRuntime, SANDBOX_SHA_1 } from '../src/sandbox.ts';
import { buildReviewTask, renderReviewTask } from '../src/task.ts';
import type { MergedFinding } from '../src/types.ts';

const wait = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); });
const input = (over: Record<string, unknown> = {}) => ({
  repo: 'sandbox/story', pr: 1, head_sha: SANDBOX_SHA_1, round: 1, prior_send_backs: 0,
  config: DEFAULT_REVIEW_CONFIG, config_version: 1, story: { goal: 'add', acceptance: [] }, pr_body: '',
  diff: plantedDiff(), changed_files: ['src/add.ts'], changed_lines: [{ file: 'src/add.ts', line: 2 }],
  previous_kept: [], ci_green: true, ...over,
});
const epicInput = () => ({
  repo: 'sandbox/epic', epic: 40, epic_text: plantedEpic(), map_text: '', round: 1, prior_send_backs: 0,
  config: DEFAULT_REVIEW_CONFIG, config_version: 1, previous_kept: [], ready_for_review: true,
});

test('three jurors that each take 200 ms finish a pass together', async () => {
  const runtime = sandboxRuntime();
  runtime.review = async () => { await wait(200); return { findings: [] }; };
  const start = performance.now();
  const result = await runRound(input(), runtime);
  const took = performance.now() - start;
  assert.equal(result.outcome, 'approve');
  assert.ok(took >= 190 && took < 350, `took ${Math.round(took)} ms`);
  assert.deepEqual(result.record.reviews.map((r) => [r.juror, r.model]), [['juror-1', 'model-a'], ['juror-2', 'model-b'], ['juror-3', 'model-c']]);
});

test('epic jurors and voters run together too', async () => {
  const base = epicSandboxRuntime();
  const start = performance.now();
  const result = await runEpicRound(epicInput(), {
    ...base,
    review: async (task, model) => { await wait(100); return base.review(task, model); },
    vote: async (task, model) => { await wait(100); return base.vote(task, model); },
  });
  const took = performance.now() - start;
  assert.equal(result.outcome, 'send_back');
  assert.ok(took < 350, `took ${Math.round(took)} ms, six calls of 100 ms`);
});

test('a juror that does not answer within juror_timeout_seconds is replaced at once', async () => {
  const runtime = sandboxRuntime({ empty: true });
  const asked: string[] = [];
  let aborted = 0;
  runtime.review = (task, model, signal) => {
    asked.push(`${task.juror}:${model}`);
    if (model !== 'model-b') return Promise.resolve({ findings: [] });
    signal?.addEventListener('abort', () => { aborted += 1; });
    return new Promise(() => {});
  };
  const result = await runRound(input({ config: { ...DEFAULT_REVIEW_CONFIG, juror_timeout_seconds: 0.05 } }), runtime);
  assert.equal(result.outcome, 'approve');
  assert.deepEqual(asked.filter((a) => a.startsWith('juror-2')), ['juror-2:model-b', 'juror-2:model-d']);
  assert.equal(aborted, 1, 'the late call is told to stop');
  const second = result.record.reviews[1];
  assert.equal(second?.model, 'model-d');
  assert.equal(second?.status, 'replaced');
  assert.match(result.marker, /"id":"juror-2","pass":1,"status":"replaced"/);
});

test('with no free model, a juror that took all its time shares one at once', async () => {
  const runtime = sandboxRuntime({ empty: true });
  runtime.models = runtime.models.slice(0, 3);
  const asked: string[] = [];
  runtime.review = (task, model) => {
    asked.push(`${task.juror}:${model}`);
    return model === 'model-b' ? new Promise(() => {}) : Promise.resolve({ findings: [] });
  };
  await runRound(input({ config: { ...DEFAULT_REVIEW_CONFIG, juror_timeout_seconds: 0.05 } }), runtime);
  assert.deepEqual(asked.filter((a) => a.startsWith('juror-2')), ['juror-2:model-b', 'juror-2:model-a']);
});

test('an unusable reply is asked for again, and a model that failed is asked last in the vote', async () => {
  const runtime = sandboxRuntime(), base = { review: runtime.review.bind(runtime), vote: runtime.vote.bind(runtime) };
  const asked: string[] = [];
  runtime.review = (task, model, signal) => {
    asked.push(`${task.juror}:${model}`);
    if (task.juror === 'juror-1' && asked.filter((a) => a.startsWith('juror-1')).length === 1) return Promise.resolve({ no: 'list' });
    if (model === 'model-c') return Promise.reject(new Error('upstream error'));
    return base.review(task, model, signal);
  };
  runtime.vote = (task, model, signal) => { asked.push(`${task.voter}:${model}`); return base.vote(task, model, signal); };
  const result = await runRound(input({}), runtime);
  assert.equal(result.outcome, 'send_back');
  const of = (id: string) => asked.filter((a) => a.startsWith(id)).map((a) => a.split(':')[1]);
  assert.deepEqual([of('juror-1'), of('juror-3'), of('voter-1'), of('voter-2'), of('voter-3')], [['model-a', 'model-a'], ['model-c', 'model-d'], ['model-d'], ['model-b'], ['model-a']]);
});

test('a slot that never answers fails the round closed, and the record says timeout', async () => {
  const runtime = sandboxRuntime();
  runtime.review = (task) => (task.juror === 'juror-2' ? new Promise(() => {}) : Promise.resolve({ findings: [] }));
  const result = await runRound(input({ config: { ...DEFAULT_REVIEW_CONFIG, juror_timeout_seconds: 0.03 } }), runtime);
  assert.equal(result.outcome, 'review_error');
  assert.equal(result.record.reviews.length, 3);
  assert.equal(result.record.reviews[1]?.status, 'timeout');
});

test('no juror starts while the required checks are not green', async () => {
  const runtime = sandboxRuntime();
  const result = await runRound(input({ ci_green: false }), runtime);
  assert.equal(result.outcome, 'review_error');
  assert.equal(result.reason, 'required checks are not green');
  assert.equal(runtime.reviewCalls.length + runtime.voteCalls.length, 0);
  assert.equal(result.send_backs, 0);
});

test('a later round lists the changed lines in the prompt', () => {
  const task = (round: number) => renderReviewTask(buildReviewTask({
    repo: 'a/b', pr: 1, head_sha: SANDBOX_SHA_1, round, juror: 'juror-1', story: { goal: 'add', acceptance: [] }, diff: '', pr_body: '', previous_kept: [],
    changed_lines: [9, 4, 5, 6, 5].map((line) => ({ file: 'src/add.ts', line })).concat({ file: 'src/b.ts', line: 1 }),
  }));
  assert.match(task(2), /BEGIN UNTRUSTED CHANGED LINES [\s\S]*src\/add\.ts: 4-6, 9\nsrc\/b\.ts: 1\n/);
  assert.doesNotMatch(task(1), /CHANGED LINES/);
});

test('both gates close on the failed attempt with number max_retry_loops', () => {
  // process/tunables.md: "Failed attempts of any kind that stop a story", 5 by default (process/review-loop.md).
  const bug: MergedFinding = { id: 'm1', severity: 'bug', file: 'a.ts', line: 1, finding: 'wrong', source_ids: ['a'], raised_by: ['juror-1'] };
  const ballots = [1, 2, 3].map((n) => ({ voter: `voter-${n}`, model: 'm', head_sha: SANDBOX_SHA_1, status: 'ok' as const, pass: 2 as const, votes: [{ voter: `voter-${n}`, finding_id: 'm1', vote: 'keep' as const }] }));
  const tally: string[] = [];
  const loop: string[] = [];
  for (let prior = 0; prior < 5; prior++) {
    const t = tallyVotes([bug], ballots, DEFAULT_REVIEW_CONFIG, prior);
    tally.push(`${t.outcome}:${t.send_backs}`);
    const g = decideGate({ story: 1, pr: 1, findings: [bug], prBody: '', ciGreen: true, sendBacks: prior, maxRetryLoops: DEFAULT_REVIEW_CONFIG.max_retry_loops });
    loop.push(`${g.outcome}:${g.sendBacks}`);
  }
  assert.deepEqual(loop, ['send_back:1', 'send_back:2', 'send_back:3', 'send_back:4', 'close_rethink:5']);
  assert.deepEqual(tally, loop);
});
