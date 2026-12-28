import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  blockStory,
  countAttempts,
  decideGate,
  mayBlockStory,
  onPrComment,
  questionsListed,
  renderDigest,
  type AttemptEvent,
  type Finding,
  type GateInput,
  type StoryState,
} from '../src/review/loop.ts';
import { findSecrets } from '../src/secrets/detect.ts';

const ownerFinding: Finding = {
  id: 'f-owner',
  severity: 'owner-decision',
  file: 'src/api.ts',
  line: 12,
  finding: 'Is the unauthenticated health endpoint intended?',
  rule: 'auth.public-health',
  change: 'allow-unauthenticated',
  safe_placeholder: 'require-auth',
};

const bugFinding: Finding = {
  id: 'f-bug',
  severity: 'bug',
  file: 'src/tally.ts',
  line: 4,
  finding: 'tally accepts 2 votes when 3 are required',
  rule: 'tally.quorum',
  change: 'require-three',
};

function base(over: Partial<GateInput> = {}): GateInput {
  return {
    story: 20,
    pr: 7,
    findings: [],
    prBody: 'Closes #20\n',
    ciGreen: true,
    sendBacks: 0,
    maxRetryLoops: 5,
    ...over,
  };
}

test('an owner-decision finding is not a bug and does not send the pull request back', () => {
  const result = decideGate(base({ findings: [ownerFinding] }));
  assert.equal(result.outcome, 'approve');
  assert.equal(result.sendBacks, 0);
  assert.equal(result.sendBackFindings.length, 0);
  assert.equal(result.openQuestions.length, 1);
  assert.equal(result.openQuestions[0]?.source, 'owner-decision');
  assert.equal(result.prCanMerge, true);
});

test('the coder uses the safe placeholder and lists the question on the pull request', () => {
  const result = decideGate(base({ findings: [ownerFinding] }));
  assert.deepEqual(result.placeholders, [{ file: 'src/api.ts', rule: 'auth.public-health', placeholder: 'require-auth' }]);
  assert.equal(questionsListed(result.prBody, result.openQuestions), true);
  assert.match(result.prBody, /## Open questions/);
  assert.match(result.prBody, /auth\.public-health/);
  assert.match(result.prBody, /require-auth/);
});

test('the pull request can merge with an open question, and the question shows up in the digest', () => {
  const result = decideGate(base({ findings: [ownerFinding] }));
  assert.equal(result.prCanMerge, true);
  const digest = renderDigest('widget-shop', result.openQuestions);
  assert.match(digest, /Open questions for widget-shop/);
  assert.match(digest, /story #20 PR #7/);
  assert.match(digest, /unauthenticated health endpoint/);
});

test('a later round does not send the pull request back for the same owner question', () => {
  const first = decideGate(base({ findings: [ownerFinding] }));
  const second = decideGate(base({
    findings: [{ ...ownerFinding, id: 'f-owner-2', severity: 'bug', change: 'require-auth' }],
    previousFindings: [ownerFinding],
    priorOpenQuestions: first.openQuestions,
    sendBacks: first.sendBacks,
    prBody: first.prBody,
  }));
  assert.equal(second.outcome, 'approve');
  assert.equal(second.sendBacks, 0);
  assert.equal(second.sendBackFindings.length, 0);
  assert.equal(second.prCanMerge, true);
});

test('a kept bug still sends the pull request back', () => {
  const result = decideGate(base({ findings: [bugFinding, ownerFinding] }));
  assert.equal(result.outcome, 'send_back');
  assert.equal(result.sendBacks, 1);
  assert.equal(result.sendBackFindings.length, 1);
  assert.equal(result.openQuestions.length, 1);
  assert.equal(result.prCanMerge, false);
});

test('a contradicting finding on the same file and rule stops send-backs and becomes an owner question', () => {
  const previous: Finding = {
    id: 'r1',
    severity: 'bug',
    file: 'src/api.ts',
    line: 12,
    finding: 'Require authentication on the health endpoint',
    rule: 'auth.public-health',
    change: 'require-auth',
    safe_placeholder: 'require-auth',
  };
  const current: Finding = {
    id: 'r2',
    severity: 'bug',
    file: 'src/api.ts',
    line: 12,
    finding: 'Leave the health endpoint unauthenticated',
    rule: 'auth.public-health',
    change: 'allow-unauthenticated',
  };
  const result = decideGate(base({
    findings: [current],
    previousFindings: [previous],
    sendBacks: 2,
  }));
  assert.equal(result.outcome, 'approve');
  assert.equal(result.sendBacks, 2);
  assert.equal(result.sendBackFindings.length, 0);
  assert.equal(result.openQuestions[0]?.source, 'contradiction');
  assert.equal(result.placeholders[0]?.placeholder, 'require-auth');
  assert.equal(result.prCanMerge, true);
});

test('the same file and rule with the same change is not a contradiction', () => {
  const previous: Finding = { ...bugFinding, id: 'r1' };
  const result = decideGate(base({ findings: [bugFinding], previousFindings: [previous] }));
  assert.equal(result.outcome, 'send_back');
  assert.equal(result.sendBackFindings.length, 1);
});

test('nits stay notes and never send back', () => {
  const nit: Finding = { id: 'n1', severity: 'nit', file: 'README.md', line: 1, finding: 'rename a heading' };
  const result = decideGate(base({ findings: [nit] }));
  assert.equal(result.outcome, 'approve');
  assert.equal(result.notes.length, 1);
  assert.equal(result.prCanMerge, true);
});

const blocked = (over: Partial<StoryState> = {}): StoryState => ({
  story: 19,
  status: 'blocked',
  rounds: 5,
  sendBacks: 5,
  openPr: true,
  coderReply: 'ok',
  coderRetries: 1,
  ...over,
});

test('a comment from the team on a blocked story pull request wakes it and resets the round count', () => {
  const woken = onPrComment(blocked(), { human: true, team: true });
  assert.equal(woken.status, 'active');
  assert.equal(woken.rounds, 0);
  assert.equal(woken.sendBacks, 0);
});

test('a comment from an agent or from outside the team does not wake a blocked story', () => {
  for (const who of [{ human: false, team: true }, { human: true, team: false }]) {
    const same = onPrComment(blocked(), who);
    assert.deepEqual([same.status, same.rounds, same.sendBacks], ['blocked', 5, 5]);
  }
});

test('a truncated or failed coder reply is retried once before blocking', () => {
  const truncated = blocked({ status: 'active', openPr: false, coderReply: 'truncated', coderRetries: 0, rounds: 1, sendBacks: 0 });
  assert.deepEqual(mayBlockStory(truncated), {
    block: false,
    retry: true,
    reason: 'retry truncated or failed coder reply once',
  });
  const afterRetry = blockStory(truncated);
  assert.equal(afterRetry.status, 'active');
  assert.equal(afterRetry.coderRetries, 1);
  const failedAgain = { ...afterRetry, coderReply: 'failed' as const };
  assert.equal(mayBlockStory(failedAgain).block, true);
  assert.equal(blockStory(failedAgain).status, 'blocked');
});

test('the gate does not block a story that still has an open pull request', () => {
  const open = blocked({ status: 'active', openPr: true, coderReply: 'failed', coderRetries: 1 });
  assert.equal(mayBlockStory(open).block, false);
  assert.match(mayBlockStory(open).reason, /open pull request/);
  assert.equal(blockStory(open).status, 'active');
});

test('gate results and the digest hold no secret-shaped values', () => {
  const result = decideGate(base({ findings: [ownerFinding] }));
  assert.deepEqual(findSecrets(result), []);
  assert.deepEqual(findSecrets(renderDigest('widget-shop', result.openQuestions)), []);
});

test('skills/review/tests/fixtures/attempts.json: the story count gives the answers the Python tests expect', () => {
  const shared = JSON.parse(readFileSync(new URL('../../skills/review/tests/fixtures/attempts.json', import.meta.url), 'utf8')) as { cases: Array<{ name: string; events: AttemptEvent[]; limit: number; expect: unknown }> };
  for (const c of shared.cases) assert.deepEqual(countAttempts(c.events, c.limit), c.expect, c.name);
});
