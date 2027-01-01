// The "green check": for each agent identity, is its app installed on the repo with the permissions it needs,
// and can the access layer actually mint a minimal token and read the repo? No token or secret is stored.

import type { FleetIdentity, GitHubPermissions } from '../../../access/interface.ts';
import { missingPermissions, requiredPermissions } from './identities.ts';

export type InstallationInfo =
  | { installed: false }
  | { installed: true; permissions: GitHubPermissions; suspended?: boolean };

/**
 * Harness-specific lookup. Implementations live in ./adapters (factory, standalone). They must never return or log
 * a token; `probe` mints a metadata:read token in memory, makes one read call, and discards it.
 */
export interface InstallationInspector {
  installation(identity: FleetIdentity, repo: string): Promise<InstallationInfo>;
  probe(identity: FleetIdentity, repo: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Where the repo owner installs this identity's app, when the inspector knows it. */
  installUrl?(identity: FleetIdentity): Promise<string | undefined>;
  /** The identity's app on one owner, as the factory names it. */
  appOn?(identity: FleetIdentity, owner: string): Promise<Record<string, unknown> | undefined>;
}

export type IdentityStatus =
  | { identity: FleetIdentity; state: 'not-installed' }
  | { identity: FleetIdentity; state: 'failed'; reason: string; /** Only an admin of the factory is shown this app, so nothing is known against it. */ adminOnly?: true }
  | { identity: FleetIdentity; state: 'validated' };

export async function validateIdentity(inspector: InstallationInspector, identity: FleetIdentity, repo: string): Promise<IdentityStatus> {
  let info: InstallationInfo;
  try {
    info = await inspector.installation(identity, repo);
  } catch (err) {
    return { identity, state: 'failed', reason: `lookup_error: ${(err as Error).message}`, ...((err as { adminOnly?: true }).adminOnly ? { adminOnly: true as const } : {}) };
  }
  if (!info.installed) return { identity, state: 'not-installed' };
  if (info.suspended) return { identity, state: 'failed', reason: 'installation suspended' };
  const missing = missingPermissions(requiredPermissions(identity), info.permissions);
  if (missing.length) return { identity, state: 'failed', reason: `missing permissions: ${missing.join(', ')}` };
  const probe = await inspector.probe(identity, repo).catch((err: Error) => ({ ok: false as const, reason: err.message }));
  if (!probe.ok) return { identity, state: 'failed', reason: `probe failed: ${probe.reason}` };
  return { identity, state: 'validated' };
}

/** What a product's team is told of an app that only an admin of the factory is shown: what the last GitHub sign-in did, else that it can't be seen. */
export type TeamStatus = IdentityStatus | { identity: FleetIdentity; state: 'added' | 'not-visible'; reason: string };
export function forTeam(check: RepoCheck, added: (identity: FleetIdentity) => boolean): { repo: string; allGreen: boolean; identities: TeamStatus[] } {
  const identities = check.identities.map((s): TeamStatus => (s.state !== 'failed' || !s.adminOnly ? s
    : added(s.identity) ? { identity: s.identity, state: 'added', reason: 'Added to this repo at the last GitHub sign-in. Only an admin of the factory can see how it is now.' }
    : { identity: s.identity, state: 'not-visible', reason: 'Only an admin of the factory can see this app. That is no fault.' }));
  return { repo: check.repo, allGreen: identities.every((s) => s.state === 'validated' || s.state === 'added'), identities };
}

export interface RepoCheck { repo: string; allGreen: boolean; identities: IdentityStatus[] }

export async function validateRepos(inspector: InstallationInspector, identities: FleetIdentity[], repos: string[]): Promise<RepoCheck[]> {
  return Promise.all(
    repos.map(async (repo) => {
      const statuses = await Promise.all(identities.map((id) => validateIdentity(inspector, id, repo)));
      return { repo, allGreen: statuses.every((s) => s.state === 'validated'), identities: statuses };
    }),
  );
}
