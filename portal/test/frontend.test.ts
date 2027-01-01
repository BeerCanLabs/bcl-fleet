import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkStoryLayer } from '../src/dor/frontend.ts';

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

test('a frontend story says where its browser check runs: where it is deployed or in the demo', () => {
  const errors = (testability: string) => checkStoryLayer({
    layer: 'frontend', api_contract: { role: 'none' }, dependencies: [], acceptance_criteria: [{ verify: 'e2e' }],
    lenses: { design: 'accessibility WCAG 2.2 AA', testability },
  });
  assert.deepEqual(errors('Tessa does the browser check where it is deployed.'), []);
  assert.deepEqual(errors('Browser check in the demo.'), []);
  assert.deepEqual(errors('Browser check on the preview.'), []);
  assert.match(errors('A browser check.').join(), /where that check runs/);
});
