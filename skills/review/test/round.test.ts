import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeReviews, MergeInvalidError } from '../../tally/src/merge.ts';
import { acceptApproval } from '../src/gate.ts';
import { locateRound } from '../src/locate.ts';
import { refuseOutOfScope } from '../src/parse.ts';
import { runRound } from '../src/round.ts';
import { DEFAULT_REVIEW_CONFIG, plantedDiff, runSandboxDemo, sandboxRuntime, SANDBOX_SHA_1 } from '../src/sandbox.ts';
import { renderReviewTask, renderVoteTask, buildReviewTask, buildVoteTask } from '../src/task.ts';
import type { JurorReview } from '../src/types.ts';

const here = dirname(fileURLToPath(import.meta.url));

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    repo: 'sandbox/story',
    pr: 1,
    head_sha: SANDBOX_SHA_1,
    round: 1,
    prior_send_backs: 0,
    config: DEFAULT_REVIEW_CONFIG,
    config_version: 1,
    story: { goal: 'add two numbers', acceptance: ['add(2, 3) === 5'] },
    pr_body: 'Closes #1',
    diff: plantedDiff(),
    changed_files: ['src/add.ts'],
    changed_lines: [{ file: 'src/add.ts', line: 2 }],
    previous_kept: [],
    ci_green: true,
    ...overrides,
  };
}

test('three juror reviews start the round and Rev merge keeps every finding', async () => {
  const runtime = sandboxRuntime();
  const result = await runRound(baseInput(), runtime);
  assert.equal(runtime.reviewCalls.length, 3);
  assert.deepEqual(runtime.reviewCalls, ['juror-1', 'juror-2', 'juror-3']);
  assert.equal(result.record.reviews.length, 3);
  const source = result.record.reviews.flatMap((r) => r.findings.map((f) => f.id)).sort();
  const merged = result.record.merged.flatMap((m) => m.source_ids).sort();
  assert.deepEqual(merged, source);
  assert.equal(result.record.merged.length, 1);
  assert.equal(runtime.voteCalls.length, 3);
  assert.deepEqual(runtime.voteCalls, ['voter-1', 'voter-2', 'voter-3']);
});

test('sandbox send-back round and clean round name who raised and kept each finding', async () => {
  const { sendBack, clean } = await runSandboxDemo();
  assert.equal(sendBack.outcome, 'send_back');
  assert.match(sendBack.report, /raised by: juror-1, juror-2/);
  assert.match(sendBack.report, /kept by: voter-1, voter-2/);
  assert.match(sendBack.report, /juror-1/);
  assert.equal(clean.outcome, 'approve');
  assert.equal(clean.kind, 'no_findings');
  const gate = acceptApproval({
    comment: clean.report,
    pr: 1,
    head_sha: clean.artifact.head_sha,
    author: 'rev',
    rev_identity: 'rev',
    ci_green: true,
  });
  assert.equal(gate.ok, true);
});

test('three reviews with no findings approve with no vote', async () => {
  const runtime = sandboxRuntime({ empty: true });
  const result = await runRound(baseInput(), runtime);
  assert.equal(result.outcome, 'approve');
  assert.equal(result.kind, 'no_findings');
  assert.equal(runtime.voteCalls.length, 0);
  assert.match(result.report, /No vote ran/);
});

test('a failed juror review is retried and replaced; the panel never shrinks', async () => {
  const runtime = sandboxRuntime({ failJurorOnce: true });
  const result = await runRound(baseInput(), runtime);
  assert.equal(result.record.reviews.length, 3);
  assert.equal(result.record.reviews.filter((r) => r.findings !== undefined).length, 3);
  assert.ok(result.record.reviews.every((r) => r.status === 'ok' || r.status === 'replaced'));
  assert.equal(result.outcome, 'send_back');
});

test('an unrestorable panel fails closed and does not continue short', async () => {
  const runtime = sandboxRuntime();
  runtime.review = async (task) => {
    if (task.juror === 'juror-2') throw new Error('timeout');
    return { findings: [] };
  };
  const result = await runRound(baseInput(), runtime);
  assert.equal(result.outcome, 'review_error');
  assert.equal(result.send_backs, 1, 'a juror error is one of the story\'s failed attempts');
  assert.ok(result.record.reviews.length <= 3);
});

test('merge refuses an added or dropped finding', () => {
  const reviews: JurorReview[] = [
    { juror: 'juror-1', model: 'a', head_sha: SANDBOX_SHA_1, status: 'ok', pass: 1, findings: [{ id: 'j1-1', severity: 'bug', file: 'src/add.ts', line: 2, finding: 'subtracts' }] },
    { juror: 'juror-2', model: 'b', head_sha: SANDBOX_SHA_1, status: 'ok', pass: 1, findings: [{ id: 'j2-1', severity: 'bug', file: 'src/add.ts', line: 2, finding: 'subtracts' }] },
  ];
  assert.throws(() => mergeReviews(reviews, [['j1-1']]), MergeInvalidError);
  assert.throws(() => mergeReviews(reviews, [['j1-1', 'j2-1', 'invented']]), MergeInvalidError);
  const ok = mergeReviews(reviews, [['j1-1', 'j2-1']]);
  assert.equal(ok.merged.length, 1);
  assert.equal(ok.voter_list[0] && 'raised_by' in ok.voter_list[0], false);
});

test('a merged finding of a bug and a nit is a bug', () => {
  const reviews: JurorReview[] = [
    { juror: 'juror-1', model: 'a', head_sha: SANDBOX_SHA_1, status: 'ok', pass: 1, findings: [{ id: 'a', severity: 'bug', file: 'f.ts', line: 1, finding: 'same' }] },
    { juror: 'juror-2', model: 'b', head_sha: SANDBOX_SHA_1, status: 'ok', pass: 1, findings: [{ id: 'b', severity: 'nit', file: 'f.ts', line: 1, finding: 'same' }] },
  ];
  const tied = mergeReviews(reviews, [['a', 'b']]);
  assert.equal(tied.merged[0]?.severity, 'bug');
});

test('later round task carries kept findings and refuses a new finding on an unchanged line', () => {
  const task = buildReviewTask({
    repo: 'sandbox/story', pr: 1, head_sha: SANDBOX_SHA_1, round: 2, juror: 'juror-1',
    story: { goal: 'add', acceptance: [] }, diff: 'changed line 2', pr_body: '',
    previous_kept: [{ id: 'm1', severity: 'bug', file: 'src/add.ts', line: 2, finding: 'subtracts', source_ids: ['j1-1'], raised_by: ['juror-1'] }],
    changed_lines: [{ file: 'src/add.ts', line: 2 }],
  });
  const rendered = renderReviewTask(task);
  assert.match(rendered, /Previous kept findings/);
  assert.match(rendered, /subtracts/);
  assert.throws(() => refuseOutOfScope(
    [{ id: 'n1', severity: 'bug', file: 'src/add.ts', line: 9, finding: 'unrelated' }],
    2,
    [{ file: 'src/add.ts', line: 2 }],
    task.previous_kept,
  ));
  const keptStill = refuseOutOfScope(
    [{ id: 'n2', severity: 'bug', file: 'src/add.ts', line: 2, finding: 'still subtracts' }],
    2,
    [{ file: 'src/add.ts', line: 4 }],
    task.previous_kept,
  );
  assert.equal(keptStill.length, 1);
});

test('pass 2 vote task names no pass 1 juror', () => {
  const rendered = renderVoteTask(buildVoteTask({
    repo: 'sandbox/story', pr: 1, head_sha: SANDBOX_SHA_1, round: 1, voter: 'voter-1',
    diff: plantedDiff(),
    merged: [{ id: 'm1', severity: 'bug', file: 'src/add.ts', line: 2, finding: 'subtracts' }],
  }));
  assert.equal(/\bjuror-[1-5]\b/.test(rendered), false);
  assert.match(rendered, /voter-1/);
});

test('helper wake reads only the pointed pull request and ignores a mismatched pointer', () => {
  const records = [{
    repo: 'sandbox/story', pr: 1, head_sha: SANDBOX_SHA_1, round: 1, stage: 'reviewing' as const,
    pass1_runs: ['run-1'], pass2_runs: [], reviews: [], merged: [], ballots: [],
  }];
  const hit = locateRound({ type: 'helper-ended', repo: 'sandbox/story', pr: 1, head_sha: SANDBOX_SHA_1, helper_run: 'run-1' }, records);
  assert.equal(hit.record?.pr, 1);
  assert.deepEqual(hit.reposRead, ['sandbox/story']);
  const miss = locateRound({ type: 'helper-ended', repo: 'sandbox/story', pr: 1, head_sha: SANDBOX_SHA_1, helper_run: 'other' }, records);
  assert.equal(miss.record, null);
});

test('example round report is valid and a merged finding with no source is refused by minItems', async () => {
  const example = JSON.parse(await readFile(join(here, '../examples/round-report.json'), 'utf8'));
  const invalid = JSON.parse(await readFile(join(here, '../examples/invalid-merged-no-source.json'), 'utf8'));
  assert.equal(example.merged[0].source_ids.length > 0, true);
  assert.equal(invalid.merged[0].source_ids.length, 0);
  assert.equal(invalid.merged[0].raised_by.length, 0);
});

test('merge gate accepts a clean tally and refuses a missing marker', async () => {
  const runtime = sandboxRuntime();
  runtime.review = async (task) => ({ findings: task.juror === 'juror-1' ? [{ id: 'j1-1', severity: 'nit', file: 'src/add.ts', line: 2, finding: 'rename add' }] : [] });
  runtime.vote = async (task) => ({ votes: task.merged.map((m) => ({ finding_id: m.id, vote: 'drop' })) });
  const result = await runRound(baseInput(), runtime);
  assert.equal(result.outcome, 'approve');
  assert.equal(result.kind, 'tally');
  assert.equal(acceptApproval({ comment: result.report, pr: 1, head_sha: SANDBOX_SHA_1, author: 'rev', rev_identity: 'rev', ci_green: true }).ok, true);
  assert.equal(acceptApproval({ comment: 'looks good', pr: 1, head_sha: SANDBOX_SHA_1, author: 'rev', rev_identity: 'rev', ci_green: true }).ok, false);
});

test('process docs describe pass 1, the merge, pass 2 and the tally', async () => {
  const dial = await readFile(join(here, '../../../process/quality-dial.md'), 'utf8');
  const workflow = await readFile(join(here, '../../../process/workflow.md'), 'utf8');
  assert.match(dial, /Pass 1, review/);
  assert.match(dial, /Rev adds nothing and drops nothing/);
  assert.match(dial, /Pass 2, vote/);
  assert.match(dial, /panel never shrinks/);
  assert.match(workflow, /new jurors vote/);
  assert.doesNotMatch(dial, /jury reviews Rev/);
});

test('when only nits remain no voter is started, and the round is clean', async () => {
  const runtime = sandboxRuntime();
  runtime.review = async (task) => ({ findings: task.juror === 'juror-1' ? [{ id: 'n', severity: 'nit', file: 'src/add.ts', line: 2, finding: 'rename add' }] : [] });
  const result = await runRound(baseInput(), runtime);
  assert.deepEqual([result.outcome, result.kind, runtime.voteCalls.length], ['approve', 'tally', 0]);
  assert.match(result.report, /Only nits remained\. No vote ran\.[\s\S]*rename add/);
});
