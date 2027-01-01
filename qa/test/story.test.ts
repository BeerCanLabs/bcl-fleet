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

test('a visual criterion is looked at in the browser', () => {
  assert.equal(isUiCriterion({ id: 'AC1', given: 'x', when: 'they open the page', then: 'the page shows the items', verify: 'visual' }), true);
});

const steps = (when: string, then: string) => deriveSteps({ id: 'AC1', given: 'x', when, then, verify: 'e2e' });
const shows = { action: 'expect_visible', selector: 'body :visible' };

test('a page whose criterion names nothing to look for has to show something at least', () => {
  assert.deepEqual(steps('they open /pantry', 'the page shows the items'), [{ action: 'goto', path: '/pantry' }, shows]);
  assert.deepEqual(steps('they open /pantry', 'the page shows "Milk"'), [{ action: 'goto', path: '/pantry' }, { action: 'expect_text', text: 'Milk' }]);
});

test('what a page shows only after an action is not looked for on a page that nobody touched', () => {
  assert.deepEqual(steps('a guest opens /pay and sends the form', 'the page shows "Order paid"'), [{ action: 'goto', path: '/pay' }, shows]);
});

test('a word in the address is no action, and every way to say an action is one', () => {
  for (const when of ['they open /search', 'a guest opens /pay and waits', 'they open /orders/edit']) assert.equal(steps(when, 'the page shows "Hello"').length, 2, when);
  for (const act of ['pays', 'paid', 'is paying', 'marks it done', 'clears the list', 'is submitting the form', 'submitted it', 'is typing', 'saving it', 'tapped it', 'logged in', 'chose one'])
    assert.deepEqual(steps(`a guest on /shop ${act}`, 'the page shows "Hello"'), [{ action: 'goto', path: '/shop' }, shows], act);
});

test('punctuation after a path and an apostrophe in a word are no part of what is checked', () => {
  assert.deepEqual(steps('a guest opens /pay, then waits.', "the customer's orders are under the shop's name"), [{ action: 'goto', path: '/pay' }, shows]);
  assert.equal(steps('they open /pantry.', 'x')[0]?.path, '/pantry');
  assert.equal(steps('they open /', 'x')[0]?.path, '/');
  assert.deepEqual(steps('they open /', "the page shows 'Hello'")[1], { action: 'expect_text', text: 'Hello' });
});
