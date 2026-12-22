// Usage:
//   node portal/src/grooming/cli.ts view <item> --role product|design|engineering
//   node portal/src/grooming/cli.ts record <item> --role <role> --actor <handle> --decision approve|na|changes [--instruction <text>] [--shown-version <stamp>]
//   node portal/src/grooming/cli.ts propose <prd.md> [--role product|design|engineering] [--out <dir>] [--start-number <n>]
//          [--product <id> --team <team.yaml> --data <dir>]
//   node portal/src/grooming/cli.ts list --product <id> --actor <handle> --data <dir>
//   node portal/src/grooming/cli.ts approve --product <id> --epic <n> --actor <handle> --instruction <text> --data <dir>
//   node portal/src/grooming/cli.ts breakdown --product <id> --epic <n> --data <dir> [--out <dir>]
// view prints the role view. record posts only when --instruction is an explicit instruction.
// propose reads a PRD and presents it through the role views. With --product, the packet is stored for that product.
// breakdown refuses an unapproved epic. list shows grooming only to a member of that product's team: the product's
// current team when the data folder's products.json lists the product, otherwise the team kept in the grooming record.
// approve and breakdown decide which approvals count from the product's current team and current approval rule when
// the data folder's products.json lists the product, otherwise from the team and approval rule kept in the record.
// approve keeps the approvals it records in approvals.json too when the data folder has one.
// Never prints secrets. Never marks a proposal approved.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { FileApprovalStore } from '../approval/store.ts';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { TeamMember } from '../approval/count.ts';
import { isExplicitInstruction, recordDecision, type Decision } from './approval.ts';
import { formatBreakdown } from './breakdown.ts';
import { parseGroomingItem } from './item.ts';
import { formatProposal, proposeFromPrd, ProposeError } from './propose.ts';
import { resolveRole } from './roles.ts';
import { viewForRole } from './view.ts';
import { GROOMING_RECORD_FS_UNREADABLE, GroomingError, GroomingRecordFsError, GroomingWorkspace } from './workspace.ts';
import { assertCanSeeGrooming } from './gate.ts';
import { FileProductRegistry, RegistryFileError } from '../registry/product.ts';
import { FileConfigStore } from '../config/store.ts';
import { resolveConfig } from '../config/schema.ts';
import type { CurrentApprovalBasis } from './workspace.ts';

const argv = process.argv.slice(2);
const flags = new Map<string, string>();
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a.startsWith('--')) flags.set(a, argv[++i] ?? '');
  else pos.push(a);
}

function usage(): never {
  console.error('usage: node src/grooming/cli.ts <view|record|propose|list|approve|breakdown> ...');
  process.exit(2);
}

function fail(err: unknown): never {
  if (err instanceof GroomingRecordFsError) {
    // A grooming record that cannot be read because of a file system error: exit 1 with a plain message, and do not
    // print the file path on disk (docs/guided-setup.md, "The grooming command-line tool leaves out the file path when
    // a grooming record cannot be read because of a file system error").
    console.error(`data_folder_unreadable: ${GROOMING_RECORD_FS_UNREADABLE}`);
    process.exit(1);
  }
  const code = (err as { code?: string }).code
    ?? (err instanceof ProposeError ? err.code : 'error');
  const message = err instanceof Error ? err.message.replace(/^[a-z_]+:\s*/, '') : 'error';
  console.error(`${code}: ${message}`);
  process.exit(1);
}

function loadTeam(path: string): TeamMember[] {
  const team = parse(readFileSync(path, 'utf8')) as TeamMember[];
  if (!Array.isArray(team)) {
    console.error('team file must be a YAML list of {id, role}');
    process.exit(2);
  }
  return team;
}

function workspace(): GroomingWorkspace {
  return new GroomingWorkspace({ dataDir: dataDir() });
}

function dataDir(): string {
  return flags.get('--data') ?? process.env.PORTAL_DATA_DIR ?? '.portal-data';
}

/**
 * The product's current team from the product registry (products.json) in the data folder, when the product is
 * listed there; otherwise null, and the team kept in the grooming record is used
 * (docs/guided-setup.md, "The grooming command-line tool's list uses the product's current team").
 * A products.json that cannot be used throws RegistryFileError.
 */
async function currentTeam(data: string, productId: string): Promise<TeamMember[] | null> {
  if (!existsSync(join(data, 'products.json'))) return null;
  const product = await new FileProductRegistry(data).get(productId);
  return product ? product.team ?? [] : null;
}

/** The product's config file in the data folder cannot be used, so its current approval rule is unknown. */
class ConfigFileUnusable extends Error {}

/**
 * The product's current team and current approval rule, when the data folder's products.json lists the product;
 * otherwise null, and the team and approval rule kept in the grooming record are used (docs/guided-setup.md,
 * "The grooming command-line tool's approve and breakdown use the product's current team and approval rule").
 * A products.json that cannot be used throws RegistryFileError; a config file that cannot be used throws
 * ConfigFileUnusable.
 */
async function currentBasis(data: string, productId: string): Promise<CurrentApprovalBasis | null> {
  const team = await currentTeam(data, productId);
  if (team === null) return null;
  let roles: string[];
  try {
    const latest = await new FileConfigStore(data).latest(productId);
    roles = resolveConfig(latest?.overrides ?? {}).approval_rule.roles;
  } catch {
    throw new ConfigFileUnusable();
  }
  return { team, approval_rule: { roles: [...roles] } };
}

/** The approvals file in the data folder cannot be read or written, so an approval cannot be kept there. */
class ApprovalsFileUnusable extends Error {}

/**
 * The workspace for approve and breakdown. When the data folder has an approvals.json, the portal's kept
 * approvals, they are read from and written to it as well as the grooming record, so an approval recorded by approve is
 * kept in approvals.json too (docs/guided-setup.md, "The grooming command-line tool's approve keeps its approval in
 * approvals.json"). Without an approvals.json, approvals are kept in the grooming record only, as before.
 * An approvals.json that cannot be used throws ApprovalsFileUnusable.
 */
function approvalsWorkspace(): GroomingWorkspace {
  const data = dataDir();
  if (!existsSync(join(data, 'approvals.json'))) return new GroomingWorkspace({ dataDir: data });
  try {
    return new GroomingWorkspace({ approvals: new FileApprovalStore(data), dataDir: data });
  } catch {
    throw new ApprovalsFileUnusable();
  }
}

/** A file system error from reading or writing approvals.json or its temporary file approvals.json.tmp. */
function approvalsWriteFailed(err: unknown): boolean {
  const e = err as { code?: unknown; path?: unknown; dest?: unknown; syscall?: unknown };
  if (!e || typeof e !== 'object' || typeof e.syscall !== 'string' || typeof e.code !== 'string') return false;
  return [e.path, e.dest].some((p) => typeof p === 'string' && /(^|[\\/])approvals\.json(\.tmp|\.lock)?$/.test(p));
}

const [action, itemPath] = pos;
if (!action) usage();

if (action === 'list' || action === 'approve' || action === 'breakdown') {
  const productId = flags.get('--product') ?? '';
  if (!productId) {
    console.error('usage: --product <id> is required');
    process.exit(2);
  }
  let store = workspace();
  try {
    if (action === 'approve' || action === 'breakdown') store = approvalsWorkspace();
    if (action === 'list') {
      const actor = flags.get('--actor') ?? '';
      let record;
      const team = await currentTeam(dataDir(), productId);
      if (team === null) {
        record = store.view(productId, actor);
      } else {
        const found = store.peek(productId);
        if (!found) throw new GroomingError('grooming_not_found', [`no grooming for ${productId}`]);
        assertCanSeeGrooming(actor, team);
        record = found;
      }
      console.log(JSON.stringify({
        productId: record.productId,
        status: record.proposal.status,
        epics: record.proposal.epics.map((e) => e.number),
        breakdowns: Object.keys(record.breakdowns),
      }, null, 2));
      process.exit(0);
    }
    if (action === 'approve') {
      const actor = flags.get('--actor') ?? '';
      const epicNumber = Number(flags.get('--epic') ?? '');
      const instruction = flags.has('--instruction') ? flags.get('--instruction') : null;
      if (!Number.isInteger(epicNumber) || epicNumber < 1) {
        console.error('usage: --epic <n> is required');
        process.exit(2);
      }
      if (!isExplicitInstruction(instruction, 'approve')) {
        console.error('instruction_required: no explicit instruction in this session; nothing was posted');
        process.exit(1);
      }
      const current = (await currentBasis(dataDir(), productId)) ?? undefined;
      const result = store.approveEpic({
        productId,
        epicNumber,
        actor,
        role: flags.get('--role') || undefined,
        current,
      });
      console.log(JSON.stringify({
        productId,
        epic: epicNumber,
        epic_counts: result.epic.decision.counts,
        map_counts: result.map.decision.counts,
        epic_reason: result.epic.decision.reason,
        map_reason: result.map.decision.reason,
        approved: result.move_on.approved,
      }, null, 2));
      process.exit(result.epic.decision.counts && result.map.decision.counts ? 0 : 1);
    }
    const epicNumber = Number(flags.get('--epic') ?? '');
    if (!Number.isInteger(epicNumber) || epicNumber < 1) {
      console.error('usage: --epic <n> is required');
      process.exit(2);
    }
    const current = (await currentBasis(dataDir(), productId)) ?? undefined;
    const breakdown = store.breakdown(productId, epicNumber, current);
    const out = flags.get('--out');
    if (out) {
      mkdirSync(join(out, 'stories'), { recursive: true });
      for (const story of breakdown.stories) {
        writeFileSync(join(out, 'stories', `${story.ref.replace('#', 'story-')}.md`), story.markdown);
      }
    }
    console.log(formatBreakdown(breakdown));
    process.exit(0);
  } catch (err) {
    if ((action === 'approve' || action === 'breakdown') && err instanceof RegistryFileError) {
      // Fail closed, and do not print the file path on disk (docs/guided-setup.md,
      // "The grooming command-line tool's approve and breakdown use the product's current team and approval rule").
      console.error(`registry_file_unreadable: products.json in the data folder cannot be used, so the current team is unknown. Nothing was ${action === 'approve' ? 'approved' : 'broken down'}.`);
      process.exit(1);
    }
    if ((action === 'approve' || action === 'breakdown') && err instanceof ConfigFileUnusable) {
      console.error(`config_file_unreadable: ${productId}.config.json in the data folder cannot be used, so the current approval rule is unknown. Nothing was ${action === 'approve' ? 'approved' : 'broken down'}.`);
      process.exit(1);
    }
    if ((action === 'approve' || action === 'breakdown') && err instanceof ApprovalsFileUnusable) {
      // Fail closed, and do not print the file path on disk (docs/guided-setup.md,
      // "The grooming command-line tool's approve keeps its approval in approvals.json").
      console.error(`approvals_file_unreadable: approvals.json in the data folder cannot be used, so recorded approvals cannot be read from it. Nothing was ${action === 'approve' ? 'approved' : 'broken down'}.`);
      process.exit(1);
    }
    if ((action === 'approve' || action === 'breakdown') && approvalsWriteFailed(err)) {
      // approvals.json could not be written: nothing was recorded, and the file path on disk is not printed
      // (docs/guided-setup.md, "The grooming command-line tool's approve keeps its approval in approvals.json").
      console.error(`approvals_file_unwritable: approvals.json in the data folder could not be written, so the recorded approvals were not kept. Nothing was ${action === 'approve' ? 'approved' : 'broken down'}.`);
      process.exit(1);
    }
    if (action === 'list' && err instanceof RegistryFileError) {
      // Fail closed, and do not print the file path on disk (docs/guided-setup.md,
      // "The grooming command-line tool's list uses the product's current team").
      console.error('registry_file_unreadable: products.json in the data folder cannot be used, so the current team is unknown. Nothing was listed.');
      process.exit(1);
    }
    fail(err);
  }
}

if (action === 'propose') {
  if (!itemPath) usage();
  const roleRaw = flags.get('--role');
  const role = roleRaw ? resolveRole(roleRaw) : undefined;
  if (roleRaw && !role) {
    console.error('role_unknown: --role must be product, design, or engineering');
    process.exit(2);
  }
  try {
    const start = flags.has('--start-number') ? Number(flags.get('--start-number')) : undefined;
    const prd = readFileSync(itemPath, 'utf8');
    const proposal = proposeFromPrd(prd, { start_number: start });
    const productId = flags.get('--product');
    if (productId) {
      const teamPath = flags.get('--team');
      if (!teamPath) {
        console.error('usage: --team <team.yaml> is required with --product');
        process.exit(2);
      }
      const roles = (flags.get('--roles') ?? 'product_owner').split(',').map((r) => r.trim()).filter(Boolean);
      workspace().propose({
        productId,
        prd,
        team: loadTeam(teamPath),
        approval_rule: { roles },
        start_number: start,
      });
    }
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
    if (err instanceof GroomingRecordFsError) {
      // As for list, approve and breakdown: a plain message, without the file path on disk.
      console.error(`data_folder_unreadable: ${GROOMING_RECORD_FS_UNREADABLE}`);
      process.exit(1);
    }
    const code = err instanceof ProposeError || err instanceof GroomingError ? (err as { code: string }).code : 'prd_invalid';
    // A GroomingError message starts with its code; print the code once, as the other commands do.
    const message = err instanceof Error ? err.message.replace(/^[a-z_]+:\s*/, '') : 'prd_invalid';
    console.error(`${code}: ${message}`);
    process.exit(1);
  }
}

if (!itemPath || (action !== 'view' && action !== 'record')) usage();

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
