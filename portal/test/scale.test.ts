import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../src/config/schema.ts';
import { ConfigResolver, InMemoryConfigStore, InMemoryLastResolvedLog } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import {
  DEFAULT_REVIEW_ROUND_GITHUB_CALLS,
  STORY_START_GITHUB_CALLS,
  recoveryGithubCalls,
  reviewRoundGithubCalls,
} from '../src/fleet/budget.ts';
import { dispatchEvent } from '../src/fleet/dispatch.ts';
import { GitHubCallLog, MemoryGitHub } from '../src/fleet/github.ts';
import { reviewRound, storyStart } from '../src/fleet/paths.ts';
import { recoveryScan, recoveryScanAll } from '../src/fleet/recovery.ts';
import { RepoSettingsResolver } from '../src/fleet/settings.ts';

const SHA = 'a'.repeat(40);
const DIFF = 'diff --git a/README.md b/README.md\n+hello\n';

async function fleetOf(n: number) {
  const registry = new InMemoryProductRegistry();
  const store = new InMemoryConfigStore();
  const log = new GitHubCallLog();
  const github = new MemoryGitHub(log);
  for (let i = 1; i <= n; i++) {
    const name = `Product ${i}`;
    const repo = `example-org/repo-${i}`;
    const product = await registry.register({ name, repos: [repo], techLead: 'tl', pm: 'pm' });
    github.seedIssue(repo, { number: 10, title: `Story ${i}`, body: 'Closes nothing' });
    github.seedPull(repo, { number: 7, head_sha: SHA, title: `PR ${i}` }, DIFF);
    github.seedFile(repo, 'sdlc.yaml', 'review:\n  juror_count: 3\n');
    github.seedChecks(repo, SHA, true);
    await store.put(product.productId, {}, 'pm');
  }
  const settings = new RepoSettingsResolver(registry, new ConfigResolver(store, new InMemoryLastResolvedLog()), github);
  return { registry, store, log, github, settings };
}

test('repo lookup is by name; adding a product does not require a new resolver', async () => {
  const { registry, settings } = await fleetOf(1);
  const first = await settings.settingsForRepo('example-org/repo-1');
  assert.equal(first?.productId, 'product-1');
  await registry.register({ name: 'Product 2', repos: ['example-org/repo-2'], techLead: 'tl', pm: 'pm' });
  const added = await settings.settingsForRepo('Example-Org/Repo-2');
  assert.equal(added?.productId, 'product-2');
  assert.equal(await registry.productForRepo('example-org/missing'), null);
});

test('story start GitHub calls stay constant at 1 repo and at 300 repos', async () => {
  const one = await fleetOf(1);
  await storyStart(one.settings, one.github, { repo: 'example-org/repo-1', issue: 10 });
  assert.equal(one.log.count, STORY_START_GITHUB_CALLS);
  assert.deepEqual(one.log.reposTouched(), ['example-org/repo-1']);

  const many = await fleetOf(300);
  await storyStart(many.settings, many.github, { repo: 'example-org/repo-150', issue: 10 });
  assert.equal(many.log.count, STORY_START_GITHUB_CALLS);
  assert.equal(many.log.count, one.log.count);
  assert.deepEqual(many.log.reposTouched(), ['example-org/repo-150']);
});

test('review round GitHub calls stay constant at 1 repo and at 300 repos', async () => {
  assert.equal(DEFAULT_REVIEW_ROUND_GITHUB_CALLS, reviewRoundGithubCalls(DEFAULTS.review.juror_count));

  const one = await fleetOf(1);
  await reviewRound(one.settings, one.github, { repo: 'example-org/repo-1', pr: 7, issue: 10 });
  assert.equal(one.log.count, DEFAULT_REVIEW_ROUND_GITHUB_CALLS);
  assert.deepEqual(one.log.reposTouched(), ['example-org/repo-1']);

  const many = await fleetOf(300);
  await reviewRound(many.settings, many.github, { repo: 'example-org/repo-300', pr: 7, issue: 10 });
  assert.equal(many.log.count, DEFAULT_REVIEW_ROUND_GITHUB_CALLS);
  assert.equal(many.log.count, one.log.count);
  assert.deepEqual(many.log.reposTouched(), ['example-org/repo-300']);
});

test('dispatch of one PR or story event never touches another fleet repo', async () => {
  const f = await fleetOf(300);
  await dispatchEvent(f, { type: 'story-ready', repo: 'example-org/repo-8', issue: 10, product: 'product-8' });
  await dispatchEvent(f, { type: 'review-requested', repo: 'example-org/repo-8', pr: 7, issue: 10 });
  assert.deepEqual(f.log.reposTouched(), ['example-org/repo-8']);
  assert.equal(f.log.count, STORY_START_GITHUB_CALLS + DEFAULT_REVIEW_ROUND_GITHUB_CALLS);
  // A comment on a pull request is one of these events: Flo runs the merge gate on that pull request.
  assert.deepEqual(await dispatchEvent(f, { type: 'pr-comment', repo: 'example-org/repo-8', pr: 7 }), { handled: 'pr-comment' });
  assert.deepEqual(f.log.reposTouched(), ['example-org/repo-8']);
});

test('recovery after un-pause is bounded per product and resumable across the fleet', async () => {
  const f = await fleetOf(300);
  const first = await recoveryScan(f.registry, f.github, DEFAULTS);
  assert.equal(first.productsTouched.length, DEFAULTS.recovery.products_per_run);
  assert.equal(first.done, false);
  assert.equal(f.log.count, recoveryGithubCalls(1, 1));
  assert.deepEqual(f.log.reposTouched(), ['example-org/repo-1']);

  const second = await recoveryScan(f.registry, f.github, DEFAULTS, { after: first.nextCursor ?? undefined });
  assert.deepEqual(second.productsTouched, ['product-2']);
  assert.equal(f.log.count, 2);

  const resumed = await dispatchEvent(f, { type: 'fleet-resumed' });
  assert.equal(resumed.recovery?.productsTouched.length, 1);
  assert.ok((resumed.recovery?.reposTouched.length ?? 0) <= 1);

  const all = await fleetOf(5);
  const runs = await recoveryScanAll(all.registry, all.github, DEFAULTS);
  assert.equal(runs.length, 5);
  assert.equal(runs.at(-1)?.done, true);
  assert.equal(all.log.count, 5);
  assert.equal(all.log.reposTouched().length, 5);
});

test('an event that does not name a repo is refused instead of scanning the fleet', async () => {
  const f = await fleetOf(3);
  await assert.rejects(dispatchEvent(f, { type: 'review-requested', pr: 7 }), /event_scope/);
  assert.equal(f.log.count, 0);
});
