// Usage:
//   node portal/src/grooming/cli.ts view <item> --role product|design|engineering
//   node portal/src/grooming/cli.ts record <item> --role <role> --actor <handle> --decision approve|na|changes [--instruction <text>] [--shown-version <stamp>]
//   node portal/src/grooming/cli.ts propose <prd.md> [--role product|design|engineering] [--out <dir>] [--start-number <n>]
// view prints the role view. record posts only when --instruction is an explicit instruction; otherwise it prints
// instruction_required and exits 1. propose reads a PRD, writes a proposed packet, and presents it through the role
// views. Never prints secrets. Never marks a proposal approved.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { recordDecision, type Decision } from './approval.ts';
import { parseGroomingItem } from './item.ts';
import { formatProposal, proposeFromPrd, ProposeError } from './propose.ts';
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
if (!action || !itemPath || (action !== 'view' && action !== 'record' && action !== 'propose')) {
  console.error('usage: node src/grooming/cli.ts <view|record|propose> <item.md|map.yaml|prd.md> [--role <product|design|engineering>] [--actor <handle>] [--decision approve|na|changes] [--instruction <text>] [--out <dir>]');
  process.exit(2);
}

if (action === 'propose') {
  const roleRaw = flags.get('--role');
  const role = roleRaw ? resolveRole(roleRaw) : undefined;
  if (roleRaw && !role) {
    console.error('role_unknown: --role must be product, design, or engineering');
    process.exit(2);
  }
  try {
    const start = flags.has('--start-number') ? Number(flags.get('--start-number')) : undefined;
    const proposal = proposeFromPrd(readFileSync(itemPath, 'utf8'), { start_number: start });
    const out = flags.get('--out');
    if (out) {
      mkdirSync(join(out, 'epics'), { recursive: true });
      mkdirSync(join(out, 'maps'), { recursive: true });
      writeFileSync(join(out, 'proposal.md'), `${proposal.packet}\n`);
      for (const epic of proposal.epics) writeFileSync(join(out, 'epics', `epic-${epic.number}.md`), epic.markdown);
      for (const map of proposal.maps) {
        writeFileSync(join(out, 'maps', `epic-${map.epic_number}.yaml`), map.yaml);
        writeFileSync(join(out, 'maps', `epic-${map.epic_number}.svg`), map.svg);
        writeFileSync(join(out, 'maps', `epic-${map.epic_number}.md`), map.md);
      }
    }
    console.log(formatProposal(proposal, role ?? undefined));
    process.exit(0);
  } catch (err) {
    const code = err instanceof ProposeError ? err.code : 'prd_invalid';
    const message = err instanceof Error ? err.message : 'prd_invalid';
    console.error(`${code}: ${message}`);
    process.exit(1);
  }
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
