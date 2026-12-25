// DRAFT add-on setup: DRAFT is required. Setup asks only for the drafting table, proposing
// <org>/<company-slug>-drafting-table, and writes the DRAFT rule into the adopting company's
// Definition of Ready and working agreement.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { assertNoSecrets } from '../secrets/detect.ts';
import {
  type DraftAdoption,
  type FleetConfig,
  defaultDraftingTable,
  resolveFleetConfig,
  validateFleetConfig,
} from './fleet-config.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export const DRAFT_INSTALL_REPO = 'https://github.com/BeerCanLabs/draftsman.git';
export const DRAFT_QUESTION =
  'Which repo is the drafting table? DRAFT (the Deployable Reference Architecture Framework Toolkit) keeps the company\'s architecture work there.';
/** How the drafting table came to be. There is no "no DRAFT" answer: DRAFT is required. */
export const DRAFT_ANSWERS = [
  { id: 'already-adopted', label: 'DRAFT is already installed in this repo' },
  { id: 'want-to-adopt', label: 'Set up DRAFT in this new repo' },
] as const;

export type DraftAnswer = (typeof DRAFT_ANSWERS)[number]['id'];

export const NO_DRAFT_REFUSED =
  'DRAFT is required, so no-draft is no longer an answer. Name the drafting table instead (--drafting-table org/name).';

export interface DorItem { id: string; text: string }

export interface DraftSetupInput {
  /** Left out: the proposed drafting table means want-to-adopt, any other repo means already-adopted. */
  answer?: string;
  drafting_table?: string;
  /** GitHub organization and company name, to propose <org>/<company-slug>-drafting-table. */
  org?: string;
  company?: string;
  install_dir?: string;
}

export interface DraftInstaller {
  /** Fetch the DRAFT installation into dest. Tests inject a fake; production clones draftsman. */
  pull(dest: string): Promise<void>;
}

export interface SetupResult {
  fleet: FleetConfig;
  epicDor: { definition_of_ready: { level: 'epic'; items: DorItem[] } };
  workingAgreement: string;
  next_steps: string[];
}

export function parseDraftAnswer(raw: string): DraftAnswer {
  const v = raw.trim().toLowerCase();
  if (v === 'already-adopted' || v === 'already adopted' || v === '1') return 'already-adopted';
  if (v === 'want-to-adopt' || v === 'want to adopt' || v === '2') return 'want-to-adopt';
  if (v === 'no-draft' || v === 'no draft' || v === 'none') throw new Error(NO_DRAFT_REFUSED);
  throw new Error('answer must be already-adopted or want-to-adopt');
}

/** Accepting the proposed drafting table sets DRAFT up there; naming another repo means DRAFT is already installed. */
export function adoptionFor(table: string, proposal: string): DraftAnswer {
  return proposal && table.toLowerCase() === proposal.toLowerCase() ? 'want-to-adopt' : 'already-adopted';
}

export async function loadBaseEpicDor(root = ROOT): Promise<DorItem[]> {
  const raw = parse(await readFile(join(root, 'process/dor.epic.yaml'), 'utf8')) as {
    definition_of_ready: { items: DorItem[] };
  };
  return raw.definition_of_ready.items;
}

export async function loadDraftDorItem(root = ROOT): Promise<DorItem> {
  return parse(await readFile(join(root, 'addons/draft/dor.epic.addon.yaml'), 'utf8')) as DorItem;
}

export async function loadBaseWorkingAgreement(root = ROOT): Promise<string> {
  return readFile(join(root, 'process/working-agreement.md'), 'utf8');
}

export async function loadDraftWorkingAgreementAddon(root = ROOT): Promise<string> {
  return readFile(join(root, 'addons/draft/working-agreement.addon.md'), 'utf8');
}

export function composeEpicDor(base: DorItem[], addon: DorItem | null, enabled: boolean): DorItem[] {
  const items = base.filter((i) => i.id !== 'epic-draft-architecture-check' && !/DRAFT/i.test(i.text));
  if (enabled && addon) items.push(addon);
  return items;
}

export function composeWorkingAgreement(base: string, addon: string | null, enabled: boolean): string {
  if (!enabled || !addon) return base.trimEnd() + '\n';
  return `${base.trimEnd()}\n\n${addon.trim()}\n`;
}

export function mentionsDraft(text: string): boolean {
  return /\bDRAFT\b/.test(text);
}

async function defaultPull(dest: string): Promise<void> {
  const { spawn } = await import('node:child_process');
  await mkdir(dirname(dest), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const child = spawn('git', ['clone', '--depth', '1', DRAFT_INSTALL_REPO, dest], { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`DRAFT installation clone failed (${code})`))));
  });
}

export async function applyDraftSetup(
  input: DraftSetupInput,
  opts: { installer?: DraftInstaller; root?: string } = {},
): Promise<SetupResult> {
  const root = opts.root ?? ROOT;
  const installer = opts.installer ?? { pull: defaultPull };
  const next_steps: string[] = [];
  // Any given answer goes through the same parser as the CLI, so no-draft, none and unknown answers are refused.
  const answer: DraftAnswer | undefined = input.answer === undefined ? undefined : parseDraftAnswer(input.answer);

  const proposal = defaultDraftingTable(input.org ?? '', input.company ?? '');
  // A bare repo name is a repo in the organization.
  const raw = input.drafting_table?.trim() ?? '';
  const org = input.org?.trim() ?? '';
  const given = raw && !raw.includes('/') && org ? `${org}/${raw}` : raw;
  const table = given || proposal;
  if (!table) throw new Error('drafting table repository is required (org/name)');
  const adoption: DraftAdoption = answer ?? (given ? adoptionFor(given, proposal) : 'want-to-adopt');
  const install_dir = adoption === 'want-to-adopt' ? input.install_dir?.trim() || join(process.cwd(), 'draft-framework') : null;
  const fleet: FleetConfig = resolveFleetConfig({
    draft: { enabled: true, adoption, drafting_table: table, install_dir },
  });

  // Check everything before pulling anything in.
  assertNoSecrets(fleet);
  const errors = validateFleetConfig(fleet);
  if (errors.length) throw new Error(errors.join('; '));
  if (install_dir) {
    await installer.pull(install_dir);
    next_steps.push(
      `DRAFT installation is in ${install_dir}. Set up the drafting table with install-draft-table.sh or the draftsman-bootstrap skill, then keep draft.drafting_table pointed at ${table}.`,
    );
  }

  const epicDor = {
    definition_of_ready: {
      level: 'epic' as const,
      items: composeEpicDor(await loadBaseEpicDor(root), await loadDraftDorItem(root), true),
    },
  };
  const workingAgreement = composeWorkingAgreement(
    await loadBaseWorkingAgreement(root),
    await loadDraftWorkingAgreementAddon(root),
    true,
  );

  return { fleet, epicDor, workingAgreement, next_steps };
}

/** Existing deployments that already use DRAFT keep the check by turning the add-on on. */
export async function keepExistingDraft(
  drafting_table: string,
  opts: { root?: string } = {},
): Promise<SetupResult> {
  return applyDraftSetup({ answer: 'already-adopted', drafting_table }, opts);
}

export async function writeSetupOutput(outDir: string, result: SetupResult): Promise<void> {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, 'fleet.yaml'), stringify(result.fleet));
  await writeFile(join(outDir, 'dor.epic.yaml'), stringify(result.epicDor));
  await writeFile(join(outDir, 'working-agreement.md'), result.workingAgreement);
}
