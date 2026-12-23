// Fleet setup DRAFT step. DRAFT is required; this step only settles the drafting table.
// Usage:
//   node src/setup/cli.ts --org org [--company name] [--drafting-table org/name] [--answer already-adopted|want-to-adopt] [--install-dir path] [--out-dir dir]
//   node src/setup/cli.ts --keep-existing-draft --drafting-table org/name [--out-dir dir]
// The proposed drafting table is <org>/<company-slug>-drafting-table. Accepting it sets DRAFT up there (want-to-adopt);
// naming another repo, where DRAFT is already installed, records already-adopted. With no --drafting-table, asks on stdin.

import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { defaultDraftingTable } from './fleet-config.ts';
import {
  DRAFT_QUESTION,
  applyDraftSetup,
  keepExistingDraft,
  parseDraftAnswer,
  writeSetupOutput,
  type DraftAnswer,
} from './draft.ts';

const argv = process.argv.slice(2);
const flags = new Map<string, string | true>();
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (!a.startsWith('--')) continue;
  const next = argv[i + 1];
  if (!next || next.startsWith('--')) flags.set(a, true);
  else { flags.set(a, next); i++; }
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input, output });
  try { return (await rl.question(question)).trim(); }
  finally { rl.close(); }
}

async function main() {
  const outDir = typeof flags.get('--out-dir') === 'string' ? String(flags.get('--out-dir')) : null;
  let result;

  if (flags.has('--keep-existing-draft')) {
    const table = String(flags.get('--drafting-table') ?? '');
    if (!table) {
      console.error('drafting table repository is required (org/name)');
      process.exit(2);
    }
    result = await keepExistingDraft(table);
  } else {
    const answer: DraftAnswer | undefined = typeof flags.get('--answer') === 'string'
      ? parseDraftAnswer(String(flags.get('--answer')))
      : undefined;
    const org = typeof flags.get('--org') === 'string' ? String(flags.get('--org')) : '';
    const company = typeof flags.get('--company') === 'string' ? String(flags.get('--company')) : '';
    let drafting_table = typeof flags.get('--drafting-table') === 'string' ? String(flags.get('--drafting-table')) : undefined;
    if (!drafting_table) {
      const proposal = defaultDraftingTable(org, company);
      console.log(DRAFT_QUESTION);
      if (proposal) console.log(`Press Enter to use ${proposal}, or name the repo where DRAFT is already installed.`);
      drafting_table = (await ask(proposal ? `Drafting table [${proposal}]: ` : 'Drafting table (org/name): ')) || undefined;
    }
    const install_dir = typeof flags.get('--install-dir') === 'string' ? String(flags.get('--install-dir')) : undefined;
    result = await applyDraftSetup({ answer, drafting_table, org, company, install_dir });
  }

  if (outDir) await writeSetupOutput(outDir, result);
  console.log(`DRAFT add-on: ${result.fleet.draft.enabled ? 'on' : 'off'}`);
  if (result.fleet.draft.drafting_table) console.log(`Drafting table: ${result.fleet.draft.drafting_table}`);
  for (const step of result.next_steps) console.log(step);
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
