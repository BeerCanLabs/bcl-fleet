// GA gap 4: compare each fleet agent's GitHub App permissions, as the factory reports them, with that agent's
// minimum permissions (docs/it/install-path.md, "The install and status compare each GitHub App's permissions
// with the agent's minimum"). Permission levels only; never a key.

import { HOW_TO_ADD_PERMISSIONS, holdsSetupPermission, REMOVE_SETUP_PERMISSION, REQUIRED_PERMISSIONS, missingPermissions } from '../../portal/src/github/identities.ts';
import type { GitHubPermissions } from '../../access/interface.ts';
import type { FleetDefinition, LiveState } from './types.ts';
import { agentId, selectedRoles } from './plan.ts';

export type AppPermissionState = 'meets-minimum' | 'missing' | 'unconfirmed' | 'not-configured' | 'read-unconfirmed';

export interface AppPermissionCheck {
  id: string;
  role: string;
  state: AppPermissionState;
  /** Minimum permissions the app does not have, as `<permission>:<level>` (only for `missing`). */
  missing: string[];
  detail: string;
  /** The app also holds a permission this agent needs only while it sets up a repo. A reminder, not a fault. */
  holdsSetup?: true;
}

const RANK: Record<string, number> = { read: 1, write: 2 };

function minimumFor(role: string): GitHubPermissions | undefined {
  return Object.hasOwn(REQUIRED_PERMISSIONS, role) ? (REQUIRED_PERMISSIONS as Record<string, GitHubPermissions>)[role] : undefined;
}

/** Missing minimum permissions across the reported installations: a permission is missing when any installation lacks it. */
function missingAcross(required: GitHubPermissions, installations: Array<Record<string, string>>): string[] {
  const missing = new Set<string>();
  for (const granted of installations) {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(granted)) if (typeof v === 'string' && RANK[v]) clean[k] = v;
    for (const m of missingPermissions(required, clean as GitHubPermissions)) missing.add(m);
  }
  return Object.keys(required).map((k) => `${k}:${required[k as keyof GitHubPermissions]}`).filter((m) => missing.has(m));
}

export function checkAppPermissions(
  definition: FleetDefinition,
  company: string,
  live: LiveState,
  /** `install` and `upgrade` create an agent the factory answered is not there; that agent has no GitHub App yet (review of #150). */
  opts: { createsMissingAgents?: boolean } = {},
): AppPermissionCheck[] {
  return selectedRoles(definition).filter((r) => r.github).map((role) => {
    const id = agentId(company, role.role);
    const app = live.apps[id];
    if (!app) {
      const why = opts.createsMissingAgents && !live.agents[id] && live.appReadsAgentAbsent?.[id] ? undefined : live.appReadsUnconfirmed?.[id];
      if (why) {
        return {
          id, role: role.role, state: 'read-unconfirmed' as const, missing: [],
          detail: `${id}: the factory did not report the GitHub App (${why}), so whether it is configured could not be confirmed`,
        };
      }
      return { id, role: role.role, state: 'not-configured' as const, missing: [], detail: `${id}: no GitHub App is configured` };
    }
    const minimum = minimumFor(role.identity) ?? minimumFor(role.role);
    const reported = app.installationPermissions;
    const known = (reported ?? []).filter((p): p is Record<string, string> => p !== undefined);
    const someUnreported = reported === undefined || reported.length === 0 || known.length !== reported.length;
    const missing = minimum ? missingAcross(minimum, known) : [];
    const setup = holdsSetupPermission(role.role, known) ? { holdsSetup: true as const } : {};
    if (missing.length) {
      return {
        id, role: role.role, state: 'missing' as const, missing, ...setup,
        detail: `${id}: GitHub App is missing minimum permissions ${missing.join(', ')}; open step for the person who manages ${id}'s GitHub App on GitHub`,
      };
    }
    if (!minimum || someUnreported) {
      return { id, role: role.role, state: 'unconfirmed' as const, missing: [], ...setup, detail: `${id}: the factory did not report the GitHub App permissions, so they could not be confirmed` };
    }
    return { id, role: role.role, state: 'meets-minimum' as const, missing: [], ...setup, detail: `${id}: GitHub App has its minimum permissions` };
  });
}

export function renderAppPermissions(checks: AppPermissionCheck[]): string {
  const lines = ['GitHub App permissions (compared with each agent\'s minimum):'];
  for (const c of checks) {
    const mark = c.state === 'meets-minimum' ? 'ok' : c.state === 'missing' ? 'missing' : c.state === 'unconfirmed' || c.state === 'read-unconfirmed' ? 'unknown' : 'none';
    lines.push(`  ${mark.padEnd(8)} ${c.detail}`);
  }
  const missing = checks.filter((c) => c.state === 'missing').length;
  const unknown = checks.filter((c) => c.state === 'unconfirmed').length;
  const unread = checks.filter((c) => c.state === 'read-unconfirmed').length;
  if (missing) lines.push(`${missing} GitHub App(s) missing minimum permissions. ${HOW_TO_ADD_PERMISSIONS}.`);
  if (unknown) lines.push(`${unknown} GitHub App(s) whose permissions could not be confirmed.`);
  if (unread) lines.push(`${unread} GitHub App(s) that could not be confirmed, because the factory did not report them.`);
  if (checks.some((c) => c.holdsSetup)) lines.push(`${REMOVE_SETUP_PERMISSION}.`);
  if (!missing && !unknown && checks.every((c) => c.state === 'meets-minimum')) lines.push('All configured GitHub Apps have their minimum permissions.');
  return `${lines.join('\n')}\n`;
}

export function anyAppPermissionsMissing(checks: AppPermissionCheck[]): boolean {
  return checks.some((c) => c.state === 'missing');
}
