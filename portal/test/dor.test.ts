import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { checkEpicReadyForReview, checkStory, checkStoryMarkdown, parseFrontMatter, type EpicContext } from '../src/dor/validate.ts';
import { parseEpicMap } from '../src/epicmap/validate.ts';
import { resolveConfig } from '../src/config/schema.ts';
import { hashTicketText } from '../../skills/review/src/ticket.ts';

const example = readFileSync(new URL('../../process/templates/examples/story.example.md', import.meta.url), 'utf8');
const backendExample = readFileSync(new URL('../../process/templates/examples/story-backend.example.md', import.meta.url), 'utf8');
const epicMd = readFileSync(new URL('../../process/templates/examples/epic.example.md', import.meta.url), 'utf8');
const mapYaml = readFileSync(new URL('../../process/templates/examples/epic-map-40.yaml', import.meta.url), 'utf8');
const team = [
  { id: 'pat.po', role: 'product_owner' },
  { id: 'tl.lee', role: 'tech_lead' },
];
/** The epic, its map, the product team, and the product team's approval of version 1, as the harness would hand them over. */
const ctx = (over: Partial<EpicContext> = {}): EpicContext => ({
  epic: parseFrontMatter(epicMd),
  epic_markdown: epicMd,
  map: parseEpicMap(mapYaml),
  approval: { label: 'epic-map:approved', approved_version: 1 },
  review: { outcome: 'pass_to_approval', text_sha256: hashTicketText(epicMd), author: 'rev' },
  team,
  productId: 'widget-shop',
  ...over,
});
const blank = readFileSync(new URL('../../process/templates/story.md', import.meta.url), 'utf8');

test('the example story is Ready under default signers', () => {
  const r = checkStoryMarkdown(example, undefined, ctx());
  assert.deepEqual(r.errors, []);
  assert.equal(r.ready, true);
});

test('the backend contract example is Ready under default signers', () => {
  const r = checkStoryMarkdown(backendExample, undefined, ctx());
  assert.deepEqual(r.errors, []);
  assert.equal(r.ready, true);
});

test('a story without a layer tag is not Ready', () => {
  const h = parseFrontMatter(example);
  delete h.layer;
  assert.ok(checkStory(h, undefined, ctx()).errors.some((e) => e.includes('layer')));
});

test('a frontend story that consumes a contract must depend on the defining story', () => {
  const h = parseFrontMatter(example);
  h.dependencies = [];
  assert.ok(checkStory(h, undefined, ctx()).errors.some((e) => e.includes('API contract first')));
});

test('a frontend story needs a visual or browser acceptance criterion', () => {
  const h = parseFrontMatter(example);
  for (const ac of h.acceptance_criteria as Array<Record<string, string>>) ac.verify = 'unit';
  assert.ok(checkStory(h, undefined, ctx()).errors.some((e) => e.includes('visual, e2e, or manual')));
});

test('the blank template parses but is not Ready', () => {
  const r = checkStoryMarkdown(blank);
  assert.equal(r.ready, false);
  assert.ok(r.errors.some((e) => e.includes('placeholders')));
});

test('vague acceptance criteria are rejected', () => {
  const h = parseFrontMatter(example);
  (h.acceptance_criteria as Array<Record<string, string>>)[0]!.then = 'it works properly';
  assert.ok(checkStory(h, undefined, ctx()).errors.some((e) => e.includes('vague')));
});

test('a version bump voids old signatures', () => {
  const h = parseFrontMatter(example);
  h.version = 3;
  const r = checkStory(h, undefined, ctx());
  assert.equal(r.ready, false);
  assert.ok(r.warnings.some((w) => w.includes('older version') || w.includes('version 2')));
});

test('signer rules come from product config', () => {
  const h = parseFrontMatter(example);
  const cfg = resolveConfig({ dor: { signers: [
    { role: 'product_owner', lenses: ['product', 'design'], min: 1 },
    { role: 'tech_lead', lenses: ['architecture', 'testability'], min: 1 },
    { role: 'security', lenses: ['security'], min: 1 },
  ] } });
  const r = checkStory(h, cfg, ctx());
  assert.ok(r.errors.some((e) => e.includes('lens security') && e.includes('security')));
});

test('one person in two roles is refused unless allowed', () => {
  const h = parseFrontMatter(example);
  for (const s of h.signatures as Array<Record<string, unknown>>) s.signer = 'same.person';
  const bothRoles = ctx({ team: [{ id: 'same.person', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }] });
  assert.ok(checkStory(h, undefined, bothRoles).errors.some((e) => e.includes('two roles')));
  assert.equal(checkStory(h, resolveConfig({ dor: { allow_same_person_multiple_roles: true } }), bothRoles).ready, true);
});

// ---- the epic gate: epic with an outcome, an approved valid map, and the story in a slice ----

const gate = (header: Record<string, unknown>, c: EpicContext) => checkStory(header, undefined, c).errors.filter((e) => /epic|slice/i.test(e));

test('a story with no epic context is never Ready (fails closed)', () => {
  const r = checkStory(parseFrontMatter(example));
  assert.equal(r.ready, false);
  assert.ok(r.errors.some((e) => e.includes('epic #40 was not found')));
});

test('a story whose epic has no map is not Ready', () => {
  assert.ok(gate(parseFrontMatter(example), ctx({ map: undefined })).some((e) => e.includes('has no epic map')));
});

test('a story whose epic map is not approved is not Ready', () => {
  const e = gate(parseFrontMatter(example), ctx({ approval: { label: 'epic-map:proposed', approved_version: null } }));
  assert.ok(e.some((x) => x.includes('epic map is not approved')));
});

test('a map changed after approval takes its stories out of Ready until re-approved', () => {
  const map = parseEpicMap(mapYaml);
  map.version = 2;
  const e = gate(parseFrontMatter(example), ctx({ map }));
  assert.ok(e.some((x) => x.includes('changed after approval') && x.includes('approved version 1, map is version 2')));
  const again = checkStory(parseFrontMatter(example), undefined, ctx({ map, approval: { label: 'epic-map:approved', approved_version: 2 } }));
  assert.equal(again.ready, true);
});

test('an invalid map is not Ready even when approved', () => {
  const map = parseEpicMap(mapYaml);
  map.slices[1]!.depends_on = ['C'];
  assert.ok(gate(parseFrontMatter(example), ctx({ map })).some((x) => x.startsWith('epic map:')));
});

test('a story not assigned to a slice of the map is not Ready', () => {
  const h = parseFrontMatter(example);
  h.slice = 'Z';
  assert.ok(gate(h, ctx()).some((x) => x.includes('slice Z, which is not in the epic map')));
  const h2 = parseFrontMatter(example);
  h2.slice = 'C';
  assert.ok(gate(h2, ctx()).some((x) => x.includes('slice C of the epic map does not include story #42')));
  const h3 = parseFrontMatter(example);
  h3.ref = '#99';
  assert.ok(gate(h3, ctx()).some((x) => x.includes('#99 is not one of the epic map')));
});

test('the epic must use the epic template with a business outcome', () => {
  const epic = parseFrontMatter(epicMd);
  delete epic.outcome;
  assert.ok(gate(parseFrontMatter(example), ctx({ epic })).some((x) => x.includes('epic #40:') && x.includes('outcome')));
  const wrongEpic = parseFrontMatter(epicMd);
  wrongEpic.number = 41;
  assert.ok(gate(parseFrontMatter(example), ctx({ epic: wrongEpic })).length > 0);
});

test('an epic itself is Ready only with an approved, valid map', () => {
  const epic = parseFrontMatter(epicMd);
  assert.equal(checkStory(epic, undefined, ctx()).ready, true);
  const r = checkStory(epic, undefined, ctx({ approval: { label: 'epic-map:proposed', approved_version: null } }));
  assert.equal(r.ready, false);
  assert.ok(r.errors.some((e) => e.includes('epic map is not approved')));
});

test('an epic can start review before the team approves the map', () => {
  const epic = parseFrontMatter(epicMd);
  const r = checkEpicReadyForReview(epic, undefined, ctx({
    approval: { label: 'epic-map:proposed', approved_version: null },
    review: undefined,
  }));
  assert.equal(r.ready, true);
});

test('a story is not Ready until the epic has a clean review of its current text', () => {
  const header = parseFrontMatter(example);
  const missing = checkStory(header, undefined, ctx({ review: undefined }));
  assert.equal(missing.ready, false);
  assert.ok(missing.errors.some((e) => e.includes('no clean review record')));
  const stale = checkStory(header, undefined, ctx({
    review: { outcome: 'pass_to_approval', text_sha256: hashTicketText(epicMd + '\nchanged'), author: 'rev' },
  }));
  assert.equal(stale.ready, false);
  assert.ok(stale.errors.some((e) => e.includes('review is stale')));
  const foreign = checkStory(header, undefined, ctx({
    review: { outcome: 'pass_to_approval', text_sha256: hashTicketText(epicMd), author: 'archie' },
  }));
  assert.equal(foreign.ready, false);
  assert.ok(foreign.errors.some((e) => e.includes('not from the Rev identity')));
  assert.equal(checkStory(header, undefined, ctx()).ready, true);
});
