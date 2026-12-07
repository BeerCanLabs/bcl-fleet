import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, resolveConfig } from '../src/config/schema.ts';
import { reviewPlan } from '../src/config/review-plan.ts';

const underLimit = { bytes: 4_000, lines: 5 };
const largeUnderLimit = { bytes: 50_000, lines: 5_000 };
const overLimit = { bytes: DEFAULTS.review.diff_split_limit_bytes + 1, lines: 100 };

test('a 5-line diff and a 5,000-line diff under the byte limit both get the configured juror_count', () => {
  const three = resolveConfig();
  assert.equal(three.review.juror_count, 3);
  assert.deepEqual(reviewPlan(three, underLimit), { mode: 'jury', jurors: 3 });
  assert.deepEqual(reviewPlan(three, largeUnderLimit), { mode: 'jury', jurors: 3 });

  const five = resolveConfig({ review: { juror_count: 5 } });
  assert.deepEqual(reviewPlan(five, underLimit), { mode: 'jury', jurors: 5 });
  assert.deepEqual(reviewPlan(five, largeUnderLimit), { mode: 'jury', jurors: 5 });
});

test('juror_count 0 is Rev alone, regardless of line count', () => {
  const alone = resolveConfig({ review: { juror_count: 0 } });
  assert.deepEqual(reviewPlan(alone, underLimit), { mode: 'rev-alone', jurors: 0 });
  assert.deepEqual(reviewPlan(alone, largeUnderLimit), { mode: 'rev-alone', jurors: 0 });
});

test('a diff over diff_split_limit_bytes is needs-split, even when juror_count is 0', () => {
  assert.deepEqual(reviewPlan(DEFAULTS, overLimit), { mode: 'needs-split' });
  assert.deepEqual(reviewPlan(resolveConfig({ review: { juror_count: 0 } }), overLimit), { mode: 'needs-split' });
  assert.deepEqual(reviewPlan(DEFAULTS, { bytes: DEFAULTS.review.diff_split_limit_bytes, lines: 9_999 }), { mode: 'jury', jurors: 3 });
});

test('a docs-only diff gets the same plan as a code diff, including juror_count 0', () => {
  const docsOnly = { bytes: 2_000, lines: 40, files: ['docs/README.md', 'docs/onboarding.md'] };
  const code = { bytes: 2_000, lines: 40, files: ['portal/src/config/schema.ts'] };
  const configured = resolveConfig();
  const expected = { mode: 'jury' as const, jurors: configured.review.juror_count };
  assert.deepEqual(reviewPlan(configured, docsOnly), expected);
  assert.deepEqual(reviewPlan(configured, code), expected);
  const alone = resolveConfig({ review: { juror_count: 0 } });
  assert.deepEqual(reviewPlan(alone, docsOnly), { mode: 'rev-alone', jurors: 0 });
  assert.deepEqual(reviewPlan(alone, code), { mode: 'rev-alone', jurors: 0 });
});
