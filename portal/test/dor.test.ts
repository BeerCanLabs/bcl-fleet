import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkStory, checkStoryMarkdown, parseFrontMatter } from '../src/dor/validate.ts';
import { resolveConfig } from '../src/config/schema.ts';

const example = readFileSync(new URL('../../process/templates/examples/story.example.md', import.meta.url), 'utf8');
const blank = readFileSync(new URL('../../process/templates/story.md', import.meta.url), 'utf8');
const epicExample = readFileSync(new URL('../../process/templates/examples/epic.example.md', import.meta.url), 'utf8');
const epicBlank = readFileSync(new URL('../../process/templates/epic.md', import.meta.url), 'utf8');

test('the example story is Ready under default signers', () => {
  const r = checkStoryMarkdown(example);
  assert.deepEqual(r.errors, []);
  assert.equal(r.ready, true);
});

test('the blank template parses but is not Ready', () => {
  const r = checkStoryMarkdown(blank);
  assert.equal(r.ready, false);
  assert.ok(r.errors.some((e) => e.includes('placeholders')));
});

test('vague acceptance criteria are rejected', () => {
  const h = parseFrontMatter(example);
  (h.acceptance_criteria as Array<Record<string, string>>)[0]!.then = 'it works properly';
  assert.ok(checkStory(h).errors.some((e) => e.includes('vague')));
});

test('a version bump voids old signatures', () => {
  const h = parseFrontMatter(example);
  h.version = 3;
  const r = checkStory(h);
  assert.equal(r.ready, false);
  assert.ok(r.warnings.some((w) => w.includes('older version')));
});

test('signer rules come from product config', () => {
  const h = parseFrontMatter(example);
  const cfg = resolveConfig({ dor: { signers: [
    { role: 'product_owner', lenses: ['product', 'design'], min: 1 },
    { role: 'tech_lead', lenses: ['architecture', 'testability'], min: 1 },
    { role: 'security', lenses: ['security'], min: 1 },
  ] } });
  const r = checkStory(h, cfg);
  assert.ok(r.errors.some((e) => e.includes('lens security') && e.includes('security')));
});

test('one person in two roles is refused unless allowed', () => {
  const h = parseFrontMatter(example);
  for (const s of h.signatures as Array<Record<string, unknown>>) s.signer = 'same.person';
  assert.ok(checkStory(h).errors.some((e) => e.includes('two roles')));
  assert.equal(checkStory(h, resolveConfig({ dor: { allow_same_person_multiple_roles: true } })).ready, true);
});

test('the example epic is Ready and the blank epic template fails with placeholder errors', () => {
  const ok = checkStoryMarkdown(epicExample);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.ready, true);

  const notReady = checkStoryMarkdown(epicBlank);
  assert.equal(notReady.ready, false);
  assert.ok(notReady.errors.some((e) => e.includes('placeholders')));
});

test('epic slices with vague demo, missing story coverage, or cycle are rejected', () => {
  const vague = parseFrontMatter(epicExample);
  (vague.slices as Array<Record<string, unknown>>)[0]!.demo = 'it works properly';
  assert.ok(checkStory(vague).errors.some((e) => e.includes('vague')));

  const unassigned = parseFrontMatter(epicExample);
  (unassigned.slices as Array<Record<string, unknown>>)[0]!.stories = ['#41'];
  assert.ok(checkStory(unassigned).errors.some((e) => e.includes('#42') && e.includes('unassigned')));

  const cyclic = parseFrontMatter(epicExample);
  (cyclic.slices as Array<Record<string, unknown>>)[0]!.depends_on = ['S4'];
  assert.ok(checkStory(cyclic).errors.some((e) => e.includes('slice dependency cycle')));
});
