import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, resolveConfig, uxDesignerEnabled } from '../src/config/schema.ts';
import { reviewPlan } from '../src/config/review-plan.ts';
import { compareFleets, loadTodayStory, loadUiStory, runFleetPath, SCREEN_FILES } from '../src/uxoptional/check.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

test('a fleet without the UX Designer skips grooming and the verdict on a UI story', () => {
  const story = loadUiStory();
  const off = runFleetPath(DEFAULTS, story, SCREEN_FILES, root);
  assert.equal(uxDesignerEnabled(DEFAULTS), false);
  assert.equal(off.live.woke, false);
  assert.equal(off.live.skipped, 'role_disabled');
  assert.equal(off.groom.woke, false);
  assert.equal(off.groom.markdown, story);
  assert.deepEqual(off.ux_grooming_errors, []);
  assert.deepEqual(off.verdict, { run: false, reason: 'ux-designer-unset' });
  assert.equal(off.identities.includes('uxDesigner'), false);
  assert.deepEqual(off.identities, ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos']);
});

test('a fleet without the UX Designer reviews a UI pull request as it does today', () => {
  const off = runFleetPath(DEFAULTS, loadUiStory(), SCREEN_FILES, root);
  const today = reviewPlan(DEFAULTS, { bytes: 2_000, files: [...SCREEN_FILES] });
  assert.deepEqual(off.review, today);
  assert.deepEqual(off.review, { mode: 'jury', jurors: 3 });
  assert.equal(off.today_story_dor.ready, true);
  assert.equal(loadTodayStory().includes('order history'), true);
});

test('a fleet with the live UX Designer runs grooming and the verdict path', () => {
  const on = resolveConfig({ fleet: { uxDesigner: {} } });
  const live = runFleetPath(on, loadUiStory(), SCREEN_FILES, root);
  assert.equal(live.live.woke, true);
  assert.equal(live.live.skill, 'ux-designer');
  assert.equal(live.live.model, null);
  assert.equal(live.groom.woke, true);
  assert.ok(live.groom.criteria.length >= 1);
  assert.equal(live.groom.mockup_request?.status, 'requested');
  assert.deepEqual(live.verdict, { run: true });
  assert.equal(live.identities.includes('uxDesigner'), true);
  assert.equal(on.fleet.uxDesigner?.verdict, null);
});

test('optionality check compares the live fleet against one without the role', () => {
  const result = compareFleets(root);
  assert.equal(result.demo, 'Fleet without UX Designer unchanged');
  assert.equal(result.grooming_skipped_when_off, true);
  assert.equal(result.verdict_skipped_when_off, true);
  assert.equal(result.today_grooming_unchanged, true);
  assert.equal(result.today_review_unchanged, true);
  assert.equal(result.live_grooming_runs, true);
  assert.equal(result.live_verdict_runs, true);
  assert.equal(result.model_unset, true);
  assert.equal(result.verdict_policy_unset, true);
  assert.equal(result.pass, true);
  assert.deepEqual(result.without.review, result.with_live.review);
});

test('process describes the fleet-without-UX-Designer check', () => {
  const doc = readFileSync(join(root, 'process/ux-designer-optional.md'), 'utf8');
  const roles = readFileSync(join(root, 'process/roles.md'), 'utf8');
  assert.match(doc, /Fleet without UX Designer unchanged/);
  assert.match(doc, /grooming path and the verdict path/);
  assert.match(doc, /exactly as it does today/);
  assert.match(doc, /model.+unset|stays unset until chosen/i);
  assert.match(doc, /required or advisory stays unset/);
  assert.match(roles, /works as it does today/);
});
