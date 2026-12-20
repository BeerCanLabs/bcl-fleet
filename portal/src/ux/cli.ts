// Usage:
//   node portal/src/ux/cli.ts plan --files a.html,b.ts [--ux-designer]
//   node portal/src/ux/cli.ts verdict --head <40-char-sha> --evidence <evidence.json>
// Prints JSON. plan always exits 0. verdict exits 0 on approve and 1 on changes requested.

import { readFileSync } from 'node:fs';
import { uxVerdictPlan } from './plan.ts';
import { buildUxVerdict } from './verdict.ts';
import type { UxEvidence } from './checklist.ts';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flags = new Map<string, string>();
for (let i = 1; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === '--ux-designer') flags.set(a, 'true');
  else if (a.startsWith('--')) flags.set(a, argv[++i] ?? '');
}

if (cmd === 'plan') {
  const files = (flags.get('--files') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const plan = uxVerdictPlan({ uxDesignerEnabled: flags.get('--ux-designer') === 'true', files });
  console.log(JSON.stringify(plan));
  process.exit(0);
}

if (cmd === 'verdict') {
  const head = flags.get('--head') ?? '';
  const evidencePath = flags.get('--evidence');
  if (!evidencePath) {
    console.error('usage: node src/ux/cli.ts verdict --head <sha> --evidence <evidence.json>');
    process.exit(2);
  }
  const evidence = JSON.parse(readFileSync(evidencePath, 'utf8')) as UxEvidence;
  const verdict = buildUxVerdict(head, evidence);
  console.log(JSON.stringify(verdict, null, 2));
  process.exit(verdict.outcome === 'approve' ? 0 : 1);
}

console.error('usage: node src/ux/cli.ts plan --files <paths> [--ux-designer]');
console.error('       node src/ux/cli.ts verdict --head <sha> --evidence <evidence.json>');
process.exit(2);
