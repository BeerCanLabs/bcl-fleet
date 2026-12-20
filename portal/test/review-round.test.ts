import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../src/config/schema.ts';
import { ConfigResolver, InMemoryConfigStore, InMemoryLastResolvedLog } from '../src/config/store.ts';
import { startReviewRound } from '../src/config/review-round.ts';
import { findSecrets } from '../src/secrets/detect.ts';

const diff = { bytes: 4_000, lines: 12 };

test('a product with no overrides starts a round on shipped defaults and records version 0', async () => {
  const store = new InMemoryConfigStore();
  const resolver = new ConfigResolver(store, new InMemoryLastResolvedLog());
  const round = await startReviewRound(resolver, 'plain-shop', diff);
  assert.equal(round.juror_count, DEFAULTS.review.juror_count);
  assert.equal(round.juror_model_tier, DEFAULTS.review.juror_model_tier);
  assert.equal(round.max_retry_loops, DEFAULTS.review.max_retry_loops);
  assert.equal(round.config_version, 0);
  assert.deepEqual(round.plan, { mode: 'jury', jurors: DEFAULTS.review.juror_count });
});

test('changing juror count, juror model tier, or retry loop count is used by the next round and records the settings version', async () => {
  const store = new InMemoryConfigStore();
  const resolver = new ConfigResolver(store, new InMemoryLastResolvedLog());

  const first = await startReviewRound(resolver, 'widget-shop', diff, 1);
  assert.equal(first.juror_count, 3);
  assert.equal(first.juror_model_tier, 'economy');
  assert.equal(first.max_retry_loops, 3);
  assert.equal(first.config_version, 0);

  const v1 = await store.put('widget-shop', {
    review: { juror_count: 5, juror_model_tier: 'premium', max_retry_loops: 7 },
  }, 'pm');
  const second = await startReviewRound(resolver, 'widget-shop', diff, 2);
  assert.equal(v1.version, 1);
  assert.equal(second.juror_count, 5);
  assert.equal(second.juror_model_tier, 'premium');
  assert.equal(second.max_retry_loops, 7);
  assert.equal(second.config_version, 1);
  assert.deepEqual(second.plan, { mode: 'jury', jurors: 5 });

  await store.put('widget-shop', {
    review: { juror_count: 1, juror_model_tier: 'standard', max_retry_loops: 2 },
  }, 'pm');
  const third = await startReviewRound(resolver, 'widget-shop', diff, 3);
  assert.equal(third.juror_count, 1);
  assert.equal(third.juror_model_tier, 'standard');
  assert.equal(third.max_retry_loops, 2);
  assert.equal(third.config_version, 2);
  assert.deepEqual(third.plan, { mode: 'jury', jurors: 1 });
});

test('a second product keeps the shipped defaults after another product changes its settings', async () => {
  const store = new InMemoryConfigStore();
  const resolver = new ConfigResolver(store, new InMemoryLastResolvedLog());
  await store.put('widget-shop', {
    review: { juror_count: 5, juror_model_tier: 'premium', max_retry_loops: 7 },
  }, 'pm');

  const tuned = await startReviewRound(resolver, 'widget-shop', diff);
  const other = await startReviewRound(resolver, 'other-shop', diff);

  assert.equal(tuned.juror_count, 5);
  assert.equal(tuned.config_version, 1);
  assert.equal(other.juror_count, DEFAULTS.review.juror_count);
  assert.equal(other.juror_model_tier, DEFAULTS.review.juror_model_tier);
  assert.equal(other.max_retry_loops, DEFAULTS.review.max_retry_loops);
  assert.equal(other.config_version, 0);
});

test('quality settings and the round record hold no secret-shaped values', async () => {
  const store = new InMemoryConfigStore();
  await assert.rejects(
    store.put('widget-shop', { review: { juror_model_tier: 'ghp_' + 'a'.repeat(36) } } as never, 'pm'),
    /secret_rejected/,
  );
  const saved = await store.put('widget-shop', { review: { juror_count: 4 } }, 'pm');
  const round = await startReviewRound(new ConfigResolver(store, new InMemoryLastResolvedLog()), 'widget-shop', diff);
  assert.deepEqual(findSecrets(saved), []);
  assert.deepEqual(findSecrets(round), []);
  assert.deepEqual(findSecrets(DEFAULTS), []);
});
