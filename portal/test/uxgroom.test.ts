import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveConfig } from '../src/config/schema.ts';
import { parseFrontMatter, checkStoryMarkdown, type EpicContext } from '../src/dor/validate.ts';
import { parseEpicMap } from '../src/epicmap/validate.ts';
import { hashTicketText } from '../../skills/review/src/ticket.ts';
import { addsNewScreen, applyUxGrooming, checkUxGrooming, shouldWakeUxDesigner } from '../src/uxgroom/groom.ts';

const existing = readFileSync(new URL('../../process/templates/examples/story.example.md', import.meta.url), 'utf8');
const neu = readFileSync(new URL('../../process/templates/examples/story-new-screen.example.md', import.meta.url), 'utf8');
const epicMd = readFileSync(new URL('../../process/templates/examples/epic.example.md', import.meta.url), 'utf8');
const mapYaml = readFileSync(new URL('../../process/templates/examples/epic-map-40.yaml', import.meta.url), 'utf8');
const withUx = resolveConfig({ fleet: { uxDesigner: {} } });
const ctx = (): EpicContext => ({
  epic: parseFrontMatter(epicMd),
  map: parseEpicMap(mapYaml),
  epic_markdown: epicMd,
  review: { outcome: 'pass_to_approval', text_sha256: hashTicketText(epicMd), author: 'rev' },
  // #75: Ready signatures count only from the product team.
  team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }],
  approval: { label: 'epic-map:approved', approved_version: 1 },
});

test('a story that adds a new screen is classified as a new screen', () => {
  assert.equal(addsNewScreen(parseFrontMatter(neu)), true);
  assert.equal(addsNewScreen(parseFrontMatter(existing)), false);
});

test('Flow wakes the UX Designer only when the role is set and the story adds a new screen', () => {
  assert.equal(shouldWakeUxDesigner(parseFrontMatter(neu), withUx), true);
  assert.equal(shouldWakeUxDesigner(parseFrontMatter(neu)), false);
  assert.equal(shouldWakeUxDesigner(parseFrontMatter(existing), withUx), false);
});

test('grooming a new-screen story adds e2e UX criteria and a mockup request', () => {
  const r = applyUxGrooming(neu, withUx);
  assert.equal(r.woke, true);
  assert.ok(r.criteria.length >= 1);
  for (const c of r.criteria) {
    assert.ok(c.given.length >= 3);
    assert.ok(c.when.length >= 3);
    assert.ok(c.then.length >= 3);
    assert.equal(c.verify, 'e2e');
  }
  assert.equal(r.mockup_request?.screen, 'Notifications');
  assert.equal(r.mockup_request?.reason, 'new screen');
  assert.equal(r.mockup_request?.status, 'requested');
  const header = parseFrontMatter(r.markdown);
  assert.deepEqual(checkUxGrooming(header, withUx), []);
  assert.match(r.markdown, /## UX grooming/);
  assert.match(r.markdown, /Mockup request: Notifications/);
  const ac = header.acceptance_criteria as Array<Record<string, string>>;
  for (const c of r.criteria) assert.ok(ac.some((a) => a.id === c.id && a.verify === 'e2e'));
});

test('a second grooming wake updates in place and does not duplicate criteria', () => {
  const first = applyUxGrooming(neu, withUx);
  const second = applyUxGrooming(first.markdown, withUx);
  assert.equal(second.woke, true);
  assert.equal(second.criteria.length, first.criteria.length);
  const header = parseFrontMatter(second.markdown);
  const ac = header.acceptance_criteria as Array<Record<string, string>>;
  const ids = ac.map((a) => a.id);
  assert.equal(ids.length, new Set(ids).size);
  assert.equal((second.markdown.match(/## UX grooming/g) ?? []).length, 1);
  assert.equal(header.version, parseFrontMatter(first.markdown).version);
});

test('grooming is skipped when fleet.uxDesigner is unset', () => {
  const r = applyUxGrooming(neu);
  assert.equal(r.woke, false);
  assert.equal(r.markdown, neu);
  assert.deepEqual(checkUxGrooming(parseFrontMatter(neu)), []);
});

test('grooming is skipped for a story that does not add a new screen', () => {
  const r = applyUxGrooming(existing, withUx);
  assert.equal(r.woke, false);
  assert.equal(r.markdown, existing);
});

test('with the UX Designer set, a new-screen story is not Ready until UX grooming lands', () => {
  const before = checkUxGrooming(parseFrontMatter(neu), withUx);
  assert.ok(before.some((e) => e.includes('UX acceptance criteria')));
  assert.ok(before.some((e) => e.includes('mockup request')));
  const groomed = applyUxGrooming(neu, withUx);
  assert.deepEqual(checkUxGrooming(parseFrontMatter(groomed.markdown), withUx), []);
});

test('an existing-screen story stays Ready under default config (UX Designer unset)', () => {
  const r = checkStoryMarkdown(existing, undefined, ctx());
  assert.deepEqual(r.errors, []);
  assert.equal(r.ready, true);
});
