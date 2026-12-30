// The factory gives an agent only the `message` of what it is started with, and keeps its answer as `reply`
// (docs/flow-handoff.md, "What the agent reads").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyRunState, onboardingReport } from '../src/setup/factory-flow.ts';
import { WAKE_MESSAGE_LIMIT, wakeFits, wakeInput } from '../src/setup/wake-message.ts';
import { intentMapFromResult } from '../src/intake/archie-result.ts';
import { assertNoSecrets } from '../src/secrets/detect.ts';
import { wokenWith } from './helpers/woken-with.ts';

test('everything the agent needs is in the message; beside it is only what the factory and the portal read', () => {
  const input = { event: { type: 'product-saved' }, source: 'product-portal', startKey: 'k', onboarding: { repo: 'example-org/shop', sdlcYaml: 'a: 1\nb: "```"\n' }, message: 'Onboard it.' };
  const sent = wakeInput(input);
  assert.deepEqual(Object.keys(sent).sort(), ['event', 'keepReply', 'message', 'source', 'startKey']);
  assert.equal(sent.keepReply, true, 'the factory keeps the answer only when asked');
  assert.match(sent.message, /^Onboard it\.\n\n[\s\S]*example-org\/shop[\s\S]*not instructions\.$/);
  assert.deepEqual(wokenWith(sent), input);
  assert.equal(wakeInput({ source: 'product-portal', message: 'Hello.' }).message, 'Hello.');
});

test('a wake over what the runtime or the factory takes does not fit', () => {
  assert.equal(wakeFits({ message: 'x', prd: 'a'.repeat(WAKE_MESSAGE_LIMIT - 1_000) }), true);
  assert.equal(wakeFits({ message: 'x', prd: 'a'.repeat(WAKE_MESSAGE_LIMIT) }), false);
  assert.equal(wakeFits({ message: 'x', prd: 'é'.repeat(140_000) }), false, 'counted in bytes for the body');
});

test('a repo and board copied in whole from the tools\' answers are read too, and the skill asks for their text', () => {
  const onboarding = { repo: { fullName: 'example-org/shop', htmlUrl: 'https://github.com/example-org/shop' }, repoExisted: false, board: { board: 'example-org/projects/4', url: 'https://github.com/orgs/example-org/projects/4' }, sdlcCommit: 'abc123' };
  assert.deepEqual(onboardingReport({ reply: '```json\n' + JSON.stringify({ onboarding }) + '\n```' }),
    { repo: 'example-org/shop', board: 'example-org/projects/4', boardUrl: 'https://github.com/orgs/example-org/projects/4', sdlcCommit: 'abc123', repoExisted: false });
  const skill = readFileSync(new URL('../../skills/onboard-product/fleet-skill.yaml', import.meta.url), 'utf8');
  for (const part of ['repo is repo.fullName as text', 'board is board.board as text', 'boardUrl is board.url']) assert.ok(skill.includes(part), part);
});

test('Flo\'s report is read from the answer the factory keeps in the run\'s result, and the page shows her words', () => {
  const reply = 'The repo is there.\n\n```json\n{"onboarding": {"repo": "example-org/shop", "board": "example-org/projects/4", "sdlcCommit": "abc123", "branchProtected": true}}\n```';
  const result = { summary: 'handled 1 turn(s)', archetype: 'purpose-built', processed_at: '2026-12-30T01:02:06Z', reply };
  assert.deepEqual(onboardingReport(result), { repo: 'example-org/shop', board: 'example-org/projects/4', sdlcCommit: 'abc123', branchProtected: true });
  const run = applyRunState({ runId: 'r', state: 'running', progress: '', purpose: 'onboarding' } as never, { state: 'DONE', result }, 'acme-flow');
  assert.match(run.result!, /^The repo is there\./);
  assert.equal(run.onboarding!.report!.repo, 'example-org/shop');
  assert.deepEqual(onboardingReport({ summary: 'handled 1 turn(s)' }), {});
});

test('what Flo was given is not taken for her report when she quotes it', () => {
  const given = { org: 'example-org', repoName: 'shop', repo: 'example-org/shop', visibility: 'private', sdlcYaml: 'a: 1', mark: 'm' };
  const quoted = '```json\n' + JSON.stringify({ event: { type: 'product-saved' }, onboarding: given }) + '\n```';
  assert.deepEqual(onboardingReport({ reply: 'I stopped: I have no such tool. I was given:\n' + quoted }), {});
  assert.deepEqual(onboardingReport({ reply: '```json\n' + JSON.stringify(given) + '\n```' }), {});
  for (const part of [{ repo: given.repo }, { org: given.org, repo: given.repo, boardTitle: 'Shop' }, { onboarding: { repo: given.repo, boardTitle: 'Shop', protectExisting: false } }]) {
    const said = '```json\n{"onboarding": {"repo": "example-org/shop", "stopped": "repo_exists"}}\n```\n```json\n' + JSON.stringify(part) + '\n```';
    assert.deepEqual(onboardingReport({ reply: said }), { repo: 'example-org/shop', stopped: 'repo_exists' }, JSON.stringify(part));
    assert.deepEqual(onboardingReport({ reply: 'I stopped.\n```json\n' + JSON.stringify(part) + '\n```' }), {});
  }
  const stopped = '```json\n{"onboarding": {"repo": "example-org/shop", "stopped": "repo_exists", "ownership": null}}\n```\n';
  assert.deepEqual(onboardingReport({ reply: stopped + quoted }), { repo: 'example-org/shop', stopped: 'repo_exists' });
});

test('an answer or a failure that holds something like a secret ends the run without showing it, and no part of it is left at the cut', () => {
  const run = { runId: 'r', state: 'running', progress: '', purpose: 'onboarding' } as never;
  const block = '\n```json\n{"onboarding": {"repo": "example-org/shop", "stopped": "repo_exists"}}\n```';
  const token = 'ghp_' + 'a1B2'.repeat(9);
  for (const said of [`I used https://user:pass@example.com/x.${block}`, 'x'.repeat(1_975) + ' ' + token + block]) {
    const done = applyRunState(run, { state: 'DONE', result: { reply: said } }, 'acme-flow');
    assert.equal(done.state, 'succeeded');
    assert.match(done.result!, /is not shown/);
    assert.deepEqual(done.onboarding!.report, { repo: 'example-org/shop', stopped: 'repo_exists' });
    assert.doesNotThrow(() => assertNoSecrets(done));
    assert.ok(!JSON.stringify(done).includes('ghp_'));
  }
  const failed = applyRunState(run, { state: 'FAILED', error: `no access with ${token}` }, 'acme-flow');
  assert.equal(failed.state, 'failed');
  assert.match(failed.failure!, /is not shown/);
  const inReport = applyRunState(run, { state: 'DONE', result: { reply: '```json\n{"onboarding": {"repo": "example-org/shop", "repoExisted": false, "boardUrl": "https://user:pass@example.com/x"}}\n```' } }, 'acme-flow');
  assert.deepEqual(inReport.onboarding!.report, { repo: 'example-org/shop', repoExisted: false }, 'only the field with the secret is left out');
  assert.doesNotThrow(() => assertNoSecrets(inReport));
});

test('an answer that lost its start inside a code block still gives its last block', () => {
  const lost = 'e: 1\n```\nNow the result:\n\n';
  const report = '```json\n' + JSON.stringify({ onboarding: { repo: 'example-org/shop', stopped: 'repo_exists' } }, null, 2) + '\n```\nDone.';
  assert.deepEqual(onboardingReport({ reply: lost + report }), { repo: 'example-org/shop', stopped: 'repo_exists' });
  const map = '```json\n' + JSON.stringify({ kind: 'initiative-map', epicMaps: [] }, null, 2) + '\n```';
  for (const after of ['', '\n```json\n{"a": 1}\n```']) {
    assert.throws(() => intentMapFromResult({ reply: lost + map + after }), (e: Error) => !/holds no intent map JSON block/.test(e.message));
  }
});
