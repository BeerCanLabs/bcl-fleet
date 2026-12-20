// Fleet setup DRAFT step.
// Usage:
//   node src/setup/cli.ts --answer already-adopted|want-to-adopt|no-draft [--drafting-table org/name] [--install-dir path] [--out-dir dir]
//   node src/setup/cli.ts --keep-existing-draft --drafting-table org/name [--out-dir dir]
// With no --answer, asks the three-way DRAFT question on stdin.

import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import {
  DRAFT_ANSWERS,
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
    let answer: DraftAnswer;
    if (typeof flags.get('--answer') === 'string') {
      answer = parseDraftAnswer(String(flags.get('--answer')));
    } else {
      console.log(DRAFT_QUESTION);
      for (const [i, a] of DRAFT_ANSWERS.entries()) console.log(`  ${i + 1}. ${a.label}`);
      answer = parseDraftAnswer(await ask('Answer (1, 2, or 3): '));
    }

    let drafting_table = typeof flags.get('--drafting-table') === 'string' ? String(flags.get('--drafting-table')) : undefined;
    if (answer !== 'no-draft' && !drafting_table) {
      drafting_table = await ask('Drafting table repository (org/name): ');
    }
    const install_dir = typeof flags.get('--install-dir') === 'string' ? String(flags.get('--install-dir')) : undefined;
    result = await applyDraftSetup({ answer, drafting_table, install_dir });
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
