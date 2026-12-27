import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildDefinition, DEFINITION_VERSION, loadPublishedDefinition, publishedDefinitionPath, validateDefinition } from '../src/definition.ts';
import { findSecrets } from '../src/secrets.ts';

test('built definition validates and names no model id or secret', () => {
  const def = buildDefinition({ version: '0.1.0', commit: 'abcdef1' });
  assert.deepEqual(validateDefinition(def), []);
  assert.deepEqual(def.roles.filter((r) => r.required).map((r) => r.role), ['flow', 'cody', 'rev', 'archie', 'tessa', 'thanos']);
  assert.equal(def.roles.find((r) => r.role === 'archie')?.required, true);
  assert.equal(def.roles.length, 6);
  assert.ok(!def.roles.some((r) => /finley|finops/.test(r.role)), 'Finley is house staff, not a fleet role');
  assert.equal(findSecrets(def).length, 0);
  assert.equal(JSON.stringify(def).includes('gpt-'), false);
});

test('published artifact matches the builder for the current version', () => {
  const published = loadPublishedDefinition();
  const built = buildDefinition({ version: DEFINITION_VERSION, commit: published.bclFleetCommit });
  assert.deepEqual(published, built);
  const schema = JSON.parse(readFileSync(new URL('../schemas/fleet-definition.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.title, 'BCL Fleet definition');
  assert.ok(publishedDefinitionPath().endsWith(`fleet-definition-${DEFINITION_VERSION}.json`));
});
