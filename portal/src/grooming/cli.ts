// Usage:
//   node portal/src/grooming/cli.ts view <item> --role product|design|engineering
//   node portal/src/grooming/cli.ts record <item> --role <role> --actor <handle> --decision approve|na|changes [--instruction <text>] [--shown-version <stamp>]
// view prints the role view. record posts only when --instruction is an explicit instruction; otherwise it prints
// instruction_required and exits 1. Never prints secrets.

import { readFileSync } from 'node:fs';
import { recordDecision, type Decision } from './approval.ts';
import { parseGroomingItem } from './item.ts';
import { resolveRole } from './roles.ts';
import { viewForRole } from './view.ts';

const argv = process.argv.slice(2);
const flags = new Map<string, string>();
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a.startsWith('--')) flags.set(a, argv[++i] ?? '');
  else pos.push(a);
}

const [action, itemPath] = pos;
if (!action || !itemPath || (action !== 'view' && action !== 'record')) {
  console.error('usage: node src/grooming/cli.ts <view|record> <item.md|map.yaml> --role <product|design|engineering> [--actor <handle>] [--decision approve|na|changes] [--instruction <text>]');
  process.exit(2);
}

const roleRaw = flags.get('--role') ?? '';
const role = resolveRole(roleRaw);
if (!role) {
  console.error('role_unknown: --role must be product, design, or engineering');
  process.exit(2);
}

const item = parseGroomingItem(readFileSync(itemPath, 'utf8'));

if (action === 'view') {
  console.log(viewForRole(item, role).text);
  process.exit(0);
}

const decision = (flags.get('--decision') ?? '') as Decision;
const result = recordDecision({
  item,
  role,
  decision,
  actor: flags.get('--actor') ?? 'local-dev',
  explicit_instruction: flags.has('--instruction') ? flags.get('--instruction') : null,
  shown_version: flags.get('--shown-version'),
  note: flags.get('--note'),
});
if (!result.posted) {
  console.error(`${result.error}: ${result.message}`);
  process.exit(1);
}
console.log(result.comment);
process.exit(0);
