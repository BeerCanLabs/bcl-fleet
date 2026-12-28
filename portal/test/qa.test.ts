import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, resolveConfig, validateConfig } from '../src/config/schema.ts';
import { gateQaResult } from '../src/qa/gate.ts';
import { countAttempts } from '../src/review/loop.ts';
import { checkQaResult, type QaResult } from '../src/qa/result.ts';

const EXAMPLES = new URL('../../harness/schemas/examples/', import.meta.url);
const load = (name: string) => JSON.parse(readFileSync(new URL(name, EXAMPLES), 'utf8')) as QaResult;
const pass = () => load('qa-result.pass.json');
const fail = () => load('qa-result.fail.json');

test('example qa-result files match the contract', () => {
  assert.deepEqual(checkQaResult(pass()).errors, []);
  assert.deepEqual(checkQaResult(fail()).errors, []);
  assert.equal(pass().schema, 'qa-result');
  assert.equal(fail().overall, 'fail');
});

test('Flo moves a story to review only with a passing QA result', () => {
  const decision = gateQaResult({ result: pass(), current_head_sha: pass().head_sha });
  assert.equal(decision.action, 'move-to-review');
  if (decision.action !== 'move-to-review') return;
  assert.equal(decision.story, 21);
  assert.equal(decision.pr, 7);
  assert.equal(decision.repo, 'example-org/widget-shop');
});

test('Flo sends a failing result back to Cody with the failing criteria listed', () => {
  const decision = gateQaResult({ result: fail() });
  assert.equal(decision.action, 'send-back-to-cody');
  if (decision.action !== 'send-back-to-cody') return;
  assert.deepEqual(decision.failing_criteria.map((c) => c.id), ['AC2']);
  assert.match(decision.failing_criteria[0]?.criterion ?? '', /failing QA result/);
  assert.equal(decision.failing_criteria[0]?.evidence[0]?.summary, 'AC2 failed: failing criteria were not listed');
});

test('a missing, invalid, or stale result does not move the story to review', () => {
  assert.equal(gateQaResult({ result: null }).action, 'hold');
  assert.equal(gateQaResult({ result: { schema: 'qa-result' } }).action, 'hold');
  const stale = gateQaResult({ result: pass(), current_head_sha: 'cccccccccccccccccccccccccccccccccccccccc' });
  assert.equal(stale.action, 'hold');
  if (stale.action === 'hold') assert.equal(stale.reason, 'qa_result_stale');
});

test('overall must agree with the criterion results', () => {
  const bad = pass();
  bad.overall = 'fail';
  assert.match(checkQaResult(bad).errors.join('\n'), /overall/);
  const mismatch = fail();
  mismatch.overall = 'pass';
  assert.equal(gateQaResult({ result: mismatch }).action, 'hold');
});

test('open QA tunables stay unset, and a stored value of the retired one is ignored', () => {
  assert.equal(DEFAULTS.qa.relative_to_review, null);
  assert.equal(DEFAULTS.qa.model_tier, null);
  const stored = resolveConfig({ qa: { failure_counts_toward_send_back_limit: false } } as never);
  assert.deepEqual(validateConfig(stored), []);
  assert.deepEqual(stored, DEFAULTS);
});

test('a QA failure is one of the story\'s failed attempts, and the last one stops the story', () => {
  const qa = (n: number) => countAttempts(Array.from({ length: n }, () => ({ kind: 'qa' as const })), DEFAULTS.review.max_retry_loops);
  const fourth = gateQaResult({ result: fail(), attempts: qa(4) });
  assert.deepEqual(fourth.action === 'send-back-to-cody' && [fourth.failed_attempts, fourth.limit], [4, 5]);
  const fifth = gateQaResult({ result: fail(), attempts: qa(5) });
  assert.equal(fifth.action, 'stop-story');
  if (fifth.action === 'stop-story') assert.match(fifth.why ?? '', /^Stopped after 5 failed attempts \(limit 5\): 0 review send-backs, 5 QA failures, 0 juror errors\./);
  const late = gateQaResult({ result: pass(), attempts: qa(5) });
  assert.deepEqual(late.action === 'hold' && late.reason, 'story_stopped');
});

test('a qa-result that contains a secret-shaped value is rejected', () => {
  const leak = pass();
  leak.criteria[0]!.evidence[0]!.summary = 'token ghp_' + 'a'.repeat(36);
  const checked = checkQaResult(leak);
  assert.equal(checked.ok, false);
  assert.match(checked.errors.join('\n'), /secret_rejected/);
  assert.equal(gateQaResult({ result: leak }).action, 'hold');
});

const CLI = fileURLToPath(new URL('../src/qa/cli.ts', import.meta.url));
const PASS_FILE = fileURLToPath(new URL('../../harness/schemas/examples/qa-result.pass.json', import.meta.url));
const FAIL_FILE = fileURLToPath(new URL('../../harness/schemas/examples/qa-result.fail.json', import.meta.url));

test('cli gates the example passing and failing results', () => {
  const ok = spawnSync(process.execPath, [CLI, PASS_FILE], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /"action": "move-to-review"/);
  const back = spawnSync(process.execPath, [CLI, FAIL_FILE], { encoding: 'utf8' });
  assert.equal(back.status, 0, back.stdout + back.stderr);
  assert.match(back.stdout, /"action": "send-back-to-cody"/);
  assert.match(back.stdout, /"id": "AC2"/);
});
