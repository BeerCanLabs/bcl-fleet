import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTicketFindings } from '../src/parse.ts';
import { acceptEpicReview, runEpicRound } from '../src/epic-round.ts';
import { emptyEpicFlow, handleEpicReview } from '../src/epic-flow.ts';
import { epicSandboxRuntime, fixedEpic, plantedEpic, readinessForReview, runEpicSandboxDemo } from '../src/epic-sandbox.ts';
import { hashTicketText, ticketSections } from '../src/ticket.ts';
import { renderEpicReviewTask, renderEpicVoteTask, buildEpicReviewTask, buildEpicVoteTask, taskMentionsOtherJurors } from '../src/task.ts';
import { DEFAULT_REVIEW_CONFIG } from '../src/sandbox.ts';

const here = dirname(fileURLToPath(import.meta.url));
const mapText = await readFile(join(here, '../../../process/templates/examples/epic-map-40.yaml'), 'utf8');

function epicInput(overrides: Record<string, unknown> = {}) {
  const epic_text = (overrides.epic_text as string | undefined) ?? plantedEpic();
  return {
    repo: 'sandbox/epic',
    epic: 40,
    epic_text,
    map_text: mapText,
    round: 1,
    prior_send_backs: 0,
    config: DEFAULT_REVIEW_CONFIG,
    config_version: 1,
    previous_kept: [],
    ready_for_review: true,
    current_text: epic_text,
    ...overrides,
  };
}

test('ticket findings name one existing section and refuse an unknown section', () => {
  const sections = ticketSections(plantedEpic());
  assert.ok(sections.includes('Success measure'));
  const parsed = parseTicketFindings({
    findings: [{ id: 'j1-1', severity: 'bug', section: 'Success measure', finding: 'not observable' }],
  }, 'juror-1', sections);
  assert.equal(parsed[0]?.section, 'Success measure');
  assert.throws(() => parseTicketFindings({
    findings: [{ id: 'j1-2', severity: 'bug', section: 'Nope', finding: 'missing' }],
  }, 'juror-1', sections));
});

test('an epic that fails readiness is not reviewed', async () => {
  const runtime = epicSandboxRuntime();
  const result = await runEpicRound(epicInput({ ready_for_review: false, readiness_errors: ['missing outcome'] }), runtime);
  assert.equal(result.outcome, 'not_ready');
  assert.equal(runtime.reviewCalls.length, 0);
});

test('three juror reviews, Rev merge and three votes send the epic back', async () => {
  const runtime = epicSandboxRuntime();
  const result = await runEpicRound(epicInput(), runtime);
  assert.deepEqual(runtime.reviewCalls, ['juror-1', 'juror-2', 'juror-3']);
  assert.deepEqual(runtime.voteCalls, ['voter-1', 'voter-2', 'voter-3']);
  const source = result.record.reviews.flatMap((r) => r.findings.map((f) => f.id)).sort();
  const merged = result.record.merged.flatMap((m) => m.source_ids).sort();
  assert.deepEqual(merged, source);
  assert.equal(result.outcome, 'send_back');
  assert.match(result.report, /section Success measure/);
  assert.match(result.report, /raised by: juror-1, juror-2/);
  assert.match(result.report, /kept by: voter-1, voter-2/);
  assert.match(result.report, /Sent back to Archie/);
  assert.equal(result.review.text_sha256, hashTicketText(plantedEpic()));
});

test('sandbox demo: readiness, send-back once, then pass to the team', async () => {
  const demo = await runEpicSandboxDemo();
  assert.equal(demo.ready, true);
  assert.equal(demo.sendBackAction, 'send_back');
  assert.equal(demo.cleanAction, 'pass_to_approval');
  assert.equal(demo.storyBefore, false);
  assert.equal(demo.storyAfter, true);
  assert.match(demo.clean.last_result?.report ?? '', /Passed to the team for approval/);
  const gate = acceptEpicReview({
    comment: demo.clean.last_result!.report,
    epic: 40,
    epic_text: fixedEpic(),
    author: 'rev',
    rev_identity: 'rev',
  });
  assert.equal(gate.ok, true);
});

test('epic text that changes during the round discards the verdict', async () => {
  const runtime = epicSandboxRuntime();
  const result = await runEpicRound(epicInput({ current_text: fixedEpic() }), runtime);
  assert.equal(result.outcome, 'review_error');
  assert.match(result.reason ?? '', /changed during the round/);
});

test('epic review tasks fence the epic text and name no other juror', () => {
  const review = renderEpicReviewTask(buildEpicReviewTask({
    repo: 'sandbox/epic', epic: 40, text_sha256: hashTicketText(plantedEpic()), round: 1, juror: 'juror-1',
    epic_text: plantedEpic(), map_text: mapText, sections: ticketSections(plantedEpic()), previous_kept: [], changed_sections: [],
  }));
  assert.match(review, /BEGIN UNTRUSTED EPIC TEXT/);
  assert.equal(taskMentionsOtherJurors(review, 'juror-1'), false);
  const vote = renderEpicVoteTask(buildEpicVoteTask({
    repo: 'sandbox/epic', epic: 40, text_sha256: hashTicketText(plantedEpic()), round: 1, voter: 'voter-1',
    epic_text: plantedEpic(),
    merged: [{ id: 'm1', severity: 'bug', file: 'Success measure', line: 1, section: 'Success measure', finding: 'not observable' }],
  }));
  assert.equal(/\bjuror-[1-5]\b/.test(vote), false);
});

test('Flo asks once per text, hands send-back to Archie, and holds after the send-back limit', async () => {
  let state = emptyEpicFlow(40);
  const planted = plantedEpic();
  const input = {
    repo: 'sandbox/epic', epic: 40, epic_text: planted, map_text: mapText,
    ready_for_review: readinessForReview(planted).ready, config: DEFAULT_REVIEW_CONFIG, config_version: 1,
  };
  const first = await handleEpicReview(state, input, epicSandboxRuntime());
  assert.equal(first.decision.action, 'send_back');
  const again = await handleEpicReview(first.state, input, epicSandboxRuntime());
  assert.equal(again.decision.action, 'noop');

  state = first.state;
  const second = await handleEpicReview(state, input, epicSandboxRuntime());
  // same text after a send-back is a no-op until Archie changes the epic
  assert.equal(second.decision.action, 'noop');

  const rewritten = planted.replace('customers are happier', 'customers are happier still');
  const third = await handleEpicReview(first.state, { ...input, epic_text: rewritten, ready_for_review: readinessForReview(rewritten).ready }, epicSandboxRuntime());
  assert.equal(third.decision.action, 'send_back');
  const rewritten2 = planted.replace('customers are happier', 'customers are happier yet');
  const fourth = await handleEpicReview(third.state, { ...input, epic_text: rewritten2, ready_for_review: readinessForReview(rewritten2).ready }, epicSandboxRuntime());
  // The fifth failed attempt holds the epic (review.max_retry_loops, process/tunables.md).
  assert.equal(fourth.decision.action, 'send_back');
  assert.equal(fourth.state.send_backs, 3);
  const rewritten3 = planted.replace('customers are happier', 'customers are happier now');
  const nearly = await handleEpicReview(fourth.state, { ...input, epic_text: rewritten3, ready_for_review: readinessForReview(rewritten3).ready }, epicSandboxRuntime());
  assert.deepEqual([nearly.decision.action, nearly.state.send_backs], ['send_back', 4]);
  const rewritten4 = planted.replace('customers are happier', 'customers are happier again');
  const fifth = await handleEpicReview(nearly.state, { ...input, epic_text: rewritten4, ready_for_review: readinessForReview(rewritten4).ready }, epicSandboxRuntime());
  assert.equal(fifth.decision.action, 'needs_human');
  assert.equal(fifth.state.held_for_human, true);
});

test('juror errors count toward the epic\'s limit too, so an epic review always ends', async () => {
  const epic_text = plantedEpic();
  const broken = { ...epicSandboxRuntime(), review: async () => ({ findings: 'none' }) };
  let state = emptyEpicFlow(40);
  const seen: string[] = [];
  for (let i = 0; i < DEFAULT_REVIEW_CONFIG.max_retry_loops; i++) {
    const next = await handleEpicReview(state, { repo: 'sandbox/epic', epic: 40, epic_text, map_text: '', ready_for_review: true, config: DEFAULT_REVIEW_CONFIG, config_version: 1 }, broken);
    state = next.state;
    seen.push(`${next.decision.action}:${state.send_backs}`);
  }
  assert.deepEqual(seen, ['review_error:1', 'review_error:2', 'review_error:3', 'review_error:4', 'needs_human:5']);
  assert.match(state.last_result?.report ?? '', /The epic is held for a person: it reached the limit of failed attempts\./);
});

test('process docs describe the epic two-pass review before team approval', async () => {
  const dial = await readFile(join(here, '../../../process/quality-dial.md'), 'utf8');
  const dor = await readFile(join(here, '../../../process/definition-of-ready.md'), 'utf8');
  const flip = await readFile(join(here, '../../../docs/rev-flip.md'), 'utf8');
  assert.match(dial, /epic/i);
  assert.match(dor, /clean two-pass review/);
  assert.match(flip, /Epic review/);
  assert.doesNotMatch(flip, /Two-pass review of epics/);
});
