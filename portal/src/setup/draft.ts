// DRAFT add-on setup: the fleet-setup question, the three answers, and the files
// written into the adopting company's Definition of Ready and working agreement.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';
import { assertNoSecrets } from '../secrets/detect.ts';
import {
  type DraftAdoption,
  type FleetConfig,
  FLEET_DEFAULTS,
  resolveFleetConfig,
  validateFleetConfig,
} from './fleet-config.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

export const DRAFT_INSTALL_REPO = 'https://github.com/getdraft/draftsman.git';
export const DRAFT_QUESTION =
  'Does this company use DRAFT (the Deployable Reference Architecture Framework Toolkit)?';
export const DRAFT_ANSWERS = [
  { id: 'already-adopted', label: 'Already adopted DRAFT' },
  { id: 'want-to-adopt', label: 'Want to adopt DRAFT' },
  { id: 'no-draft', label: 'No DRAFT' },
] as const;

export type DraftAnswer = (typeof DRAFT_ANSWERS)[number]['id'];

export interface DorItem { id: string; text: string }

export interface DraftSetupInput {
  answer: DraftAnswer;
  drafting_table?: string;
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
  if (v === 'no-draft' || v === 'no draft' || v === 'none' || v === '3') return 'no-draft';
  throw new Error('answer must be already-adopted, want-to-adopt, or no-draft');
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
  let fleet: FleetConfig;

  if (input.answer === 'no-draft') {
    fleet = resolveFleetConfig(FLEET_DEFAULTS);
  } else {
    const table = input.drafting_table?.trim() ?? '';
    if (!table) throw new Error('drafting table repository is required (org/name)');
    let install_dir: string | null = null;
    if (input.answer === 'want-to-adopt') {
      install_dir = input.install_dir?.trim() || join(process.cwd(), 'draft-framework');
      await installer.pull(install_dir);
      next_steps.push(
        `DRAFT installation is in ${install_dir}. Set up the drafting table with install-draft-table.sh or the draftsman-bootstrap skill, then keep draft.drafting_table pointed at ${table}.`,
      );
    }
    const adoption: DraftAdoption = input.answer;
    fleet = resolveFleetConfig({
      draft: { enabled: true, adoption, drafting_table: table, install_dir },
    });
  }

  assertNoSecrets(fleet);
  const errors = validateFleetConfig(fleet);
  if (errors.length) throw new Error(errors.join('; '));

  const enabled = fleet.draft.enabled;
  const epicDor = {
    definition_of_ready: {
      level: 'epic' as const,
      items: composeEpicDor(await loadBaseEpicDor(root), enabled ? await loadDraftDorItem(root) : null, enabled),
    },
  };
  const workingAgreement = composeWorkingAgreement(
    await loadBaseWorkingAgreement(root),
    enabled ? await loadDraftWorkingAgreementAddon(root) : null,
    enabled,
  );

  if (!enabled) {
    const dorText = epicDor.definition_of_ready.items.map((i) => `${i.id} ${i.text}`).join('\n');
    if (mentionsDraft(dorText) || mentionsDraft(workingAgreement)) {
      throw new Error('no-draft setup left a DRAFT rule in the Definition of Ready or working agreement');
    }
  }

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
