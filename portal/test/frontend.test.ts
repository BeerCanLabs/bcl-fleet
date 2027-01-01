import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFrontendDone, checkStoryLayer } from '../src/dor/frontend.ts';

test('backend stories skip the preview and visual Done checks', () => {
  const r = checkFrontendDone('backend', 'Implements the orders API.');
  assert.equal(r.ok, true);
  assert.deepEqual(r.errors, []);
});

test('a frontend PR is Done only with a preview link and a visual or browser check', () => {
  const missing = checkFrontendDone('frontend', 'Closes #42');
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e) => e.includes('Preview:')));
  assert.ok(missing.errors.some((e) => e.includes('visual or browser')));

  const previewOnly = checkFrontendDone('frontend', 'Preview: https://preview.example.test/pr-42\n');
  assert.equal(previewOnly.ok, false);
  assert.ok(previewOnly.errors.some((e) => e.includes('visual or browser')));

  const ok = checkFrontendDone(
    'frontend',
    'Preview: https://preview.example.test/pr-42\nVisual check: screenshot of /account empty state.\n',
  );
  assert.equal(ok.ok, true);
});

test('defining an API contract on a frontend story is refused', () => {
  const errors = checkStoryLayer({
    layer: 'frontend',
    api_contract: { role: 'defines', name: 'GET /orders' },
    dependencies: [],
    acceptance_criteria: [{ verify: 'e2e' }],
    lenses: { design: 'accessibility WCAG 2.2 AA', testability: 'preview and e2e' },
  });
  assert.ok(errors.some((e) => e.includes('defines an API contract is backend')));
});

test('a frontend story says where its browser check runs: where it is deployed or on the preview', () => {
  const errors = (testability: string) => checkStoryLayer({
    layer: 'frontend', api_contract: { role: 'none' }, dependencies: [], acceptance_criteria: [{ verify: 'e2e' }],
    lenses: { design: 'accessibility WCAG 2.2 AA', testability },
  });
  assert.deepEqual(errors('Tessa does the browser check where it is deployed.'), []);
  assert.deepEqual(errors('Browser check on the preview.'), []);
  assert.match(errors('A browser check.').join(), /where that check runs/);
});
