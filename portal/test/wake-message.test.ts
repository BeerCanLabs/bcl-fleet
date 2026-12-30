// The factory gives an agent only the `message` of what it is started with, and keeps its answer as `reply`
// (docs/flow-handoff.md, "What the agent reads").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyRunState, onboardingReport } from '../src/setup/factory-flow.ts';
import { WAKE_MESSAGE_LIMIT, wakeFits, wakeInput } from '../src/setup/wake-message.ts';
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
