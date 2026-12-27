// process/quality-dial.md item 10 and process/review-loop.md: a kept finding that asks for the opposite of the last
// round, for the same file and rule, becomes the owner's question and costs no send-back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decideGate } from '../../../portal/src/review/loop.ts';
import { parseMarker } from '../src/gate.ts';
import { runRound } from '../src/round.ts';
import { DEFAULT_REVIEW_CONFIG, plantedDiff, sandboxRuntime, SANDBOX_SHA_1 } from '../src/sandbox.ts';
import type { Finding, MergedFinding } from '../src/types.ts';

const ask = (change: string, over: Partial<Finding> = {}): Finding => ({
  id: 'f', severity: 'bug', file: 'src/add.ts', line: 2, finding: `health endpoint: ${change}`, rule: 'auth.health', change, ...over,
});
const previous = (over: Partial<Finding> = {}): MergedFinding => ({ ...ask('require-auth', over), id: 'm1', source_ids: ['a'], raised_by: ['juror-1'], kept_by: ['voter-1'] });

async function round(findings: Finding[], over: Record<string, unknown> = {}) {
  const runtime = sandboxRuntime();
  runtime.review = async (task) => ({ findings: task.juror === 'juror-1' ? findings : [] });
  runtime.vote = async (task) => ({ votes: task.merged.map((m) => ({ finding_id: m.id, vote: 'keep' })) });
  return runRound({
    repo: 'a/b', pr: 1, head_sha: SANDBOX_SHA_1, round: 2, prior_send_backs: 1, config: DEFAULT_REVIEW_CONFIG, config_version: 1,
    story: { goal: '', acceptance: [] }, pr_body: '', diff: plantedDiff(), changed_files: ['src/add.ts'],
    changed_lines: [{ file: 'src/add.ts', line: 2 }, { file: 'src/add.ts', line: 30 }], previous_kept: [previous()], ci_green: true, ...over,
  }, runtime);
}

test('the opposite change for the same file and rule is an open question, not a send-back', async () => {
  const result = await round([ask('allow-unauthenticated')]);
  assert.equal(result.outcome, 'approve');
  assert.equal(result.send_backs, 1, 'no send-back is spent');
  assert.deepEqual(result.kept, []);
  assert.equal(result.open_questions.length, 1);
  assert.equal(result.open_questions[0]?.open_question, 'contradiction');
  assert.equal(result.open_questions[0]?.safe_placeholder, 'require-auth', 'the fail-closed value ships');
  const marker = parseMarker(result.report) as unknown as { open_questions: number; kept: unknown[] };
  assert.equal(marker.open_questions, 1);
  assert.deepEqual(marker.kept, []);
  assert.match(result.report, /open question for the owner \(contradiction\); placeholder: require-auth/);
});

test("the last round's placeholder is used when this finding names none", async () => {
  const result = await round([ask('allow-unauthenticated')], { previous_kept: [previous({ safe_placeholder: 'closed-for-now' })] });
  assert.equal(result.open_questions[0]?.safe_placeholder, 'closed-for-now');
});

test('it also holds after the last allowed send-back, so the pull request is not closed for it', async () => {
  assert.equal((await round([ask('allow-unauthenticated')], { prior_send_backs: 3 })).outcome, 'approve');
});

test('the same change, another rule, another file or no rule still sends back', async () => {
  for (const finding of [ask('require-auth'), ask('allow-unauthenticated', { rule: 'auth.other' }), ask('allow-unauthenticated', { rule: undefined })]) {
    const result = await round([finding]);
    assert.equal(result.outcome, 'send_back', JSON.stringify(finding));
    assert.equal(result.send_backs, 2);
  }
  assert.equal((await round([ask('allow-unauthenticated')], { previous_kept: [previous({ file: 'src/b.ts' })] })).outcome, 'send_back');
});

test('another kept bug beside a contradiction still sends back, alone', async () => {
  const result = await round([ask('allow-unauthenticated'), ask('require-three', { line: 30, rule: 'tally', finding: 'quorum is wrong' })]);
  assert.equal(result.outcome, 'send_back');
  assert.deepEqual(result.kept.map((k) => k.rule), ['tally']);
  assert.equal(result.open_questions.length, 1);
});

test('a question that is already open does not send back again', async () => {
  const open = { prior_open_questions: [{ file: 'src/add.ts', rule: 'auth.health' }], previous_kept: [] };
  const result = await round([ask('require-auth')], open);
  assert.equal(result.outcome, 'approve');
  assert.equal(result.open_questions[0]?.open_question, 'already-open');
  assert.equal((await round([ask('require-auth', { rule: undefined, id: 'auth.health' })], open)).outcome, 'send_back');
});

test('the round and decideGate agree', async () => {
  for (const change of ['allow-unauthenticated', 'require-auth', 'not-require-auth', 'Allow Unauthenticated', 'enable']) {
    const result = await round([ask(change)]);
    const gate = decideGate({ story: 1, pr: 1, findings: [ask(change)], previousFindings: [previous()], prBody: '', ciGreen: true, sendBacks: 1, maxRetryLoops: 3 });
    assert.deepEqual([result.outcome, result.send_backs, result.open_questions.map((q) => q.safe_placeholder)], [gate.outcome, gate.sendBacks, gate.placeholders.map((p) => p.placeholder)], change);
  }
});
