import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deriveSteps, isUiCriterion, parseStory } from '../src/story.ts';

const passStory = readFileSync(new URL('../fixtures/story-pass.md', import.meta.url), 'utf8');

test('parses story acceptance criteria including explicit browser steps', () => {
  const story = parseStory(passStory);
  assert.equal(story.ref, '#21');
  assert.equal(story.acceptance_criteria.length, 3);
  assert.equal(story.acceptance_criteria[0]?.browser?.[0]?.action, 'goto');
});

test('derives goto and quoted then-text when browser steps are omitted', () => {
  const steps = deriveSteps({
    id: 'AC2',
    given: 'a signed-in customer with no orders',
    when: 'they open /account',
    then: 'the page shows "No orders yet" and a link to the shop',
    verify: 'e2e',
  });
  assert.deepEqual(steps[0], { action: 'goto', path: '/account' });
  assert.ok(steps.some((s) => s.action === 'expect_text' && s.text === 'No orders yet'));
});

test('unit and integration criteria are not UI checks unless they carry browser steps', () => {
  assert.equal(isUiCriterion({ id: 'AC3', given: 'x', when: 'y', then: 'z', verify: 'unit' }), false);
  assert.equal(isUiCriterion({ id: 'AC1', given: 'x', when: 'they open /', then: 'shows "Hi"', verify: 'e2e' }), true);
});
