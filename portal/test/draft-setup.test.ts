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
  parseDraftAnswer,
  writeSetupOutput,
} from '../src/setup/draft.ts';
import {
  FLEET_DEFAULTS,
  defaultDraftingTable,
  DRAFT_REQUIRED_MESSAGE,
  fleetConfigFor,
  resolveFleetConfig,
  validateFleetConfig,
} from '../src/setup/fleet-config.ts';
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

test('the DRAFT question names the toolkit and asks only for the drafting table', () => {
  assert.match(DRAFT_QUESTION, /Deployable Reference Architecture Framework Toolkit/);
  assert.match(DRAFT_QUESTION, /drafting table/);
});

const fakeInstaller = (pulled: string[] = []) => ({ installer: { pull: async (dest: string) => { pulled.push(dest); } } });

test('setup proposes <org>/<company-slug>-drafting-table; accepting it sets DRAFT up there', async () => {
  assert.equal(defaultDraftingTable('acme', 'Acme Widgets'), 'acme/acme-widgets-drafting-table');
  assert.equal(defaultDraftingTable('acme'), 'acme/acme-drafting-table');
  assert.equal(defaultDraftingTable(''), '');
  const pulled: string[] = [];
  const r = await applyDraftSetup({ org: 'acme', company: 'Acme Widgets', install_dir: '/tmp/draft-framework-test' }, fakeInstaller(pulled));
  assert.equal(r.fleet.draft.enabled, true);
  assert.equal(r.fleet.draft.adoption, 'want-to-adopt');
  assert.equal(r.fleet.draft.drafting_table, 'acme/acme-widgets-drafting-table');
  assert.deepEqual(pulled, ['/tmp/draft-framework-test']);
  // Naming the proposal itself is the same as accepting it.
  const same = await applyDraftSetup({ org: 'acme', company: 'Acme Widgets', drafting_table: 'acme-widgets-drafting-table', install_dir: '/tmp/x' }, fakeInstaller());
  assert.equal(same.fleet.draft.adoption, 'want-to-adopt');
});

test('naming another repo records that DRAFT is already installed there; a bare name is a repo in the organization', async () => {
  const pulled: string[] = [];
  const bare = await applyDraftSetup({ org: 'acme', company: 'Acme', drafting_table: 'architecture' }, fakeInstaller(pulled));
  assert.equal(bare.fleet.draft.adoption, 'already-adopted');
  assert.equal(bare.fleet.draft.drafting_table, 'acme/architecture');
  const other = await applyDraftSetup({ org: 'acme', company: 'Acme', drafting_table: 'other-org/table' }, fakeInstaller(pulled));
  assert.equal(other.fleet.draft.adoption, 'already-adopted');
  assert.equal(other.fleet.draft.drafting_table, 'other-org/table');
  assert.deepEqual(pulled, [], 'nothing is pulled in for an existing DRAFT install');
});

test('the default fleet configuration is DRAFT on with the default drafting table', () => {
  const c = fleetConfigFor('acme', 'Acme');
  assert.deepEqual(c.draft, { enabled: true, adoption: 'want-to-adopt', drafting_table: 'acme/acme-drafting-table', install_dir: null });
  assert.deepEqual(validateFleetConfig(c), []);
  assert.throws(() => fleetConfigFor(''), /organization/);
});

test('no-draft is no longer an answer: the setup step refuses it', async () => {
  for (const v of ['no-draft', 'no draft', 'none']) assert.throws(() => parseDraftAnswer(v), /DRAFT is required/);
  assert.throws(() => parseDraftAnswer('3'), /already-adopted or want-to-adopt/);
  await assert.rejects(applyDraftSetup({ answer: 'no-draft', drafting_table: 'acme/t' }), /DRAFT is required/);
  await assert.rejects(applyDraftSetup({}), /drafting table repository is required/);
});

test('a fleet file that says DRAFT is off, or names no valid adoption, fails validation with a plain message', () => {
  for (const draft of [
    { enabled: false, adoption: 'none', drafting_table: null, install_dir: null },
    { enabled: false, adoption: 'no-draft', drafting_table: null, install_dir: null },
    { enabled: false, adoption: null, drafting_table: null, install_dir: null },
  ]) {
    const c = resolveFleetConfig({ draft } as never);
    assert.deepEqual(c.draft, draft, 'read as written, never quietly changed');
    assert.deepEqual(validateFleetConfig(c), [DRAFT_REQUIRED_MESSAGE], JSON.stringify(draft));
  }
  assert.match(DRAFT_REQUIRED_MESSAGE, /DRAFT is required.*drafting table/);
  for (const adoption of ['none', 'no-draft', undefined]) {
    const c = resolveFleetConfig({ draft: { enabled: true, adoption, drafting_table: 'acme/t', install_dir: null } } as never);
    assert.equal(c.draft.enabled, true, 'not turned off');
    assert.deepEqual(validateFleetConfig(c), ['draft.adoption must be already-adopted or want-to-adopt'], String(adoption));
  }
});

test('with a fleet configuration that says DRAFT is off, the DoR DRAFT gate fails and asks for the drafting table', () => {
  const epic = parseFrontMatter(epicMd);
  const off = resolveFleetConfig({ draft: { enabled: false, adoption: 'none', drafting_table: null, install_dir: null } } as never);
  const r = checkStory(epic, undefined, ctx(), off);
  assert.equal(r.ready, false);
  assert.ok(r.errors.includes(DRAFT_REQUIRED_MESSAGE), r.errors.join('\n'));
  // Even with a check recorded, an off configuration still fails: there is no drafting table to check against.
  epic.draft_architecture_check = 'Checked against acme/drafting-table; gaps: none.';
  assert.equal(checkStory(epic, undefined, ctx(), off).ready, false);
});

test('want to adopt checks the configuration before pulling anything in', async () => {
  const pulled: string[] = [];
  await assert.rejects(
    applyDraftSetup({ answer: 'want-to-adopt', drafting_table: 'not/a/repo', install_dir: '/tmp/x' }, fakeInstaller(pulled)),
    /drafting_table must be org\/name/,
  );
  await assert.rejects(applyDraftSetup({ answer: 'none', drafting_table: 'acme/t' }, fakeInstaller(pulled)), /DRAFT is required/);
  await assert.rejects(applyDraftSetup({ answer: 'maybe', drafting_table: 'acme/t' }, fakeInstaller(pulled)), /already-adopted or want-to-adopt/);
  assert.deepEqual(pulled, [], 'nothing was cloned');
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

test('existing deployments that use DRAFT keep the check by turning the add-on on', async () => {
  const r = await keepExistingDraft('acme/existing-table');
  assert.equal(r.fleet.draft.enabled, true);
  assert.equal(r.epicDor.definition_of_ready.items.at(-1)?.id, 'epic-draft-architecture-check');
});

test('setup writes fleet config, epic DoR, and working agreement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'draft-setup-'));
  try {
    const r = await applyDraftSetup({ org: 'acme', drafting_table: 'acme/architecture' });
    await writeSetupOutput(dir, r);
    const fleet = parse(await readFile(join(dir, 'fleet.yaml'), 'utf8')) as typeof FLEET_DEFAULTS;
    const dor = await readFile(join(dir, 'dor.epic.yaml'), 'utf8');
    const agreement = await readFile(join(dir, 'working-agreement.md'), 'utf8');
    assert.equal(fleet.draft.enabled, true);
    assert.equal(fleet.draft.drafting_table, 'acme/architecture');
    assert.equal(mentionsDraft(dor), true);
    assert.equal(mentionsDraft(agreement), true);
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

test('with no fleet configuration given at all, an epic is Ready without a DRAFT check (unchanged)', () => {
  const epic = parseFrontMatter(epicMd);
  assert.equal(checkStory(epic, undefined, ctx()).ready, true);
  assert.equal(checkStory(parseFrontMatter(example), undefined, ctx()).ready, true);
});

test('already adopted without a drafting table is refused', async () => {
  await assert.rejects(applyDraftSetup({ answer: 'already-adopted' }), /drafting table/);
});

test('adopter-facing setup strings do not name the fleet vendor', async () => {
  const r = await applyDraftSetup({ org: 'acme', drafting_table: 'acme/architecture' });
  const blob = [DRAFT_QUESTION, r.workingAgreement, JSON.stringify(r.epicDor), JSON.stringify(r.fleet)].join('\n');
  assert.equal(/BeerCanLabs/i.test(blob), false);
});
