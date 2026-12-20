import { hashTicketText } from '../../skills/review/src/ticket.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { checkStory, parseFrontMatter, type EpicContext } from '../src/dor/validate.ts';
import { parseEpicMap } from '../src/epicmap/validate.ts';
import {
  DRAFT_QUESTION,
  applyDraftSetup,
  composeEpicDor,
  composeWorkingAgreement,
  keepExistingDraft,
  loadBaseEpicDor,
  loadBaseWorkingAgreement,
  loadDraftDorItem,
  loadDraftWorkingAgreementAddon,
  mentionsDraft,
  writeSetupOutput,
} from '../src/setup/draft.ts';
import { FLEET_DEFAULTS, resolveFleetConfig, validateFleetConfig } from '../src/setup/fleet-config.ts';
import { readFileSync } from 'node:fs';

const example = readFileSync(new URL('../../process/templates/examples/story.example.md', import.meta.url), 'utf8');
const epicMd = readFileSync(new URL('../../process/templates/examples/epic.example.md', import.meta.url), 'utf8');
const mapYaml = readFileSync(new URL('../../process/templates/examples/epic-map-40.yaml', import.meta.url), 'utf8');
const ctx = (over: Partial<EpicContext> = {}): EpicContext => ({
  epic: parseFrontMatter(epicMd),
  map: parseEpicMap(mapYaml),
  approval: { label: 'epic-map:approved', approved_version: 1 },
  epic_markdown: epicMd,
  // #79: an epic is Ready only after a clean Rev review of its current text.
  review: { outcome: 'pass_to_approval', text_sha256: hashTicketText(epicMd), author: 'rev' },
  // #75: Ready signatures count only from the product team.
  team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }],
  ...over,
});

test('the DRAFT question names the toolkit and offers three answers', () => {
  assert.match(DRAFT_QUESTION, /Deployable Reference Architecture Framework Toolkit/);
});

test('base epic DoR and working agreement contain no DRAFT rule', async () => {
  const items = await loadBaseEpicDor();
  assert.equal(items.some((i) => mentionsDraft(`${i.id} ${i.text}`)), false);
  const agreement = await loadBaseWorkingAgreement();
  const composed = composeWorkingAgreement(agreement, await loadDraftWorkingAgreementAddon(), false);
  assert.equal(mentionsDraft(composed), false);
});

test('already adopted points config at the drafting table and turns the add-on on', async () => {
  const r = await applyDraftSetup({ answer: 'already-adopted', drafting_table: 'acme/drafting-table' });
  assert.equal(r.fleet.draft.enabled, true);
  assert.equal(r.fleet.draft.adoption, 'already-adopted');
  assert.equal(r.fleet.draft.drafting_table, 'acme/drafting-table');
  assert.equal(r.epicDor.definition_of_ready.items.some((i) => i.id === 'epic-draft-architecture-check'), true);
  assert.equal(mentionsDraft(r.workingAgreement), true);
  assert.deepEqual(validateFleetConfig(r.fleet), []);
});

test('want to adopt pulls in the DRAFT installation and turns the add-on on', async () => {
  const pulled: string[] = [];
  const r = await applyDraftSetup(
    { answer: 'want-to-adopt', drafting_table: 'acme/new-table', install_dir: '/tmp/draft-framework-test' },
    { installer: { pull: async (dest) => { pulled.push(dest); } } },
  );
  assert.deepEqual(pulled, ['/tmp/draft-framework-test']);
  assert.equal(r.fleet.draft.enabled, true);
  assert.equal(r.fleet.draft.adoption, 'want-to-adopt');
  assert.equal(r.fleet.draft.install_dir, '/tmp/draft-framework-test');
  assert.equal(r.fleet.draft.drafting_table, 'acme/new-table');
  assert.ok(r.next_steps.some((s) => s.includes('drafting table')));
});

test('no DRAFT leaves the rule out of DoR and working agreement', async () => {
  const r = await applyDraftSetup({ answer: 'no-draft' });
  assert.equal(r.fleet.draft.enabled, false);
  assert.deepEqual(r.fleet, FLEET_DEFAULTS);
  const dorText = r.epicDor.definition_of_ready.items.map((i) => `${i.id} ${i.text}`).join('\n');
  assert.equal(mentionsDraft(dorText), false);
  assert.equal(mentionsDraft(r.workingAgreement), false);
});

test('existing deployments that use DRAFT keep the check by turning the add-on on', async () => {
  const r = await keepExistingDraft('acme/existing-table');
  assert.equal(r.fleet.draft.enabled, true);
  assert.equal(r.epicDor.definition_of_ready.items.at(-1)?.id, 'epic-draft-architecture-check');
});

test('setup writes fleet config, epic DoR, and working agreement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'draft-setup-'));
  try {
    const r = await applyDraftSetup({ answer: 'no-draft' });
    await writeSetupOutput(dir, r);
    const fleet = parse(await readFile(join(dir, 'fleet.yaml'), 'utf8')) as typeof FLEET_DEFAULTS;
    const dor = await readFile(join(dir, 'dor.epic.yaml'), 'utf8');
    const agreement = await readFile(join(dir, 'working-agreement.md'), 'utf8');
    assert.equal(fleet.draft.enabled, false);
    assert.equal(mentionsDraft(dor), false);
    assert.equal(mentionsDraft(agreement), false);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test('composeEpicDor never keeps a DRAFT item unless the add-on is on', async () => {
  const base = await loadBaseEpicDor();
  const addon = await loadDraftDorItem();
  assert.equal(composeEpicDor(base, addon, false).some((i) => i.id === addon.id), false);
  assert.equal(composeEpicDor(base, addon, true).some((i) => i.id === addon.id), true);
});

test('with the add-on on, an epic needs the DRAFT architecture check recorded', () => {
  const epic = parseFrontMatter(epicMd);
  const fleet = resolveFleetConfig({ draft: { enabled: true, adoption: 'already-adopted', drafting_table: 'acme/drafting-table', install_dir: null } });
  const missing = checkStory(epic, undefined, ctx(), fleet);
  assert.equal(missing.ready, false);
  assert.ok(missing.errors.some((e) => e.includes('DRAFT')));
  epic.draft_architecture_check = 'Checked against acme/drafting-table; gaps: none.';
  assert.equal(checkStory(epic, undefined, ctx(), fleet).ready, true);
});

test('with the add-on off, an epic is Ready without a DRAFT check', () => {
  const epic = parseFrontMatter(epicMd);
  assert.equal(checkStory(epic, undefined, ctx()).ready, true);
  assert.equal(checkStory(parseFrontMatter(example), undefined, ctx()).ready, true);
});

test('already adopted without a drafting table is refused', async () => {
  await assert.rejects(applyDraftSetup({ answer: 'already-adopted' }), /drafting table/);
});

test('adopter-facing setup strings do not name the fleet vendor', async () => {
  const r = await applyDraftSetup({ answer: 'no-draft' });
  const blob = [DRAFT_QUESTION, r.workingAgreement, JSON.stringify(r.epicDor), JSON.stringify(r.fleet)].join('\n');
  assert.equal(/BeerCanLabs/i.test(blob), false);
});
