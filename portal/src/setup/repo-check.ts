// Live repo check for guided setup: public reachability, then each required identity's installation.

import type { FleetIdentity } from '../../../access/interface.ts';
import { HOW_TO_ADD_PERMISSIONS, type IdentityApp, identitiesFor, installLinks } from '../github/identities.ts';
import { type InstallationInspector, validateRepos } from '../github/validate.ts';
import type { Deadline } from './shared-reads.ts';
import { permissionHelp, type PermissionHelp } from './app-permissions.ts';
import { githubWebOrigin } from './github-urls.ts';

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const GH_API = 'https://api.github.com';

export interface RepoCheckApp {
  identity: FleetIdentity;
  state: 'validated' | 'not-installed' | 'failed';
  reason?: string;
  /** The app is installed and lacks a permission: which one and who adds it where. Installing it again would not help. */
  permissionHelp?: string;
  permission?: PermissionHelp;
  installUrl?: string;
}

export interface RepoCheckResult {
  repo: string;
  public: 'public' | 'not_public' | 'unknown';
  verdict: 'ok' | 'apps_missing' | 'unreachable' | 'unknown';
  summary: string;
  apps: RepoCheckApp[];
}

export function isRepoName(repo: string): boolean {
  return REPO.test(repo);
}

async function publicReachability(repo: string, fetchFn: typeof fetch): Promise<RepoCheckResult['public']> {
  try {
    const res = await fetchFn(`${GH_API}/repos/${repo}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'bcl-fleet-portal' },
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000), // no answer is reported as unknown
    });
    if (res.status === 200) return 'public';
    if (res.status === 404) return 'not_public';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function checkRepo(opts: {
  repo: string;
  inspector: InstallationInspector;
  apps: IdentityApp[];
  optionalAgents?: string[];
  fetch?: typeof fetch;
  nonce?: () => string;
  /** How long the page waits. The inspector has it too. */
  deadline?: Deadline;
}): Promise<RepoCheckResult> {
  const repo = opts.repo;
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const identities = identitiesFor(opts.optionalAgents ?? []);
  const [pub, checks] = await Promise.all([
    opts.deadline ? opts.deadline.within(publicReachability(repo, fetchFn), 'unknown' as const) : publicReachability(repo, fetchFn),
    validateRepos(opts.inspector, identities, [repo]),
  ]);
  const links = installLinks(opts.apps, identities, () => (opts.nonce ?? (() => 'setup'))());
  const statuses = checks[0]?.identities ?? [];
  const apps: RepoCheckApp[] = await Promise.all(statuses.map(async (s) => {
    const link = links.find((l) => l.identity === s.identity);
    let installUrl = link && 'url' in link ? link.url : undefined;
    if (!installUrl && s.state !== 'validated' && opts.inspector.installUrl) {
      installUrl = await opts.inspector.installUrl(s.identity).catch(() => undefined);
    }
    if (s.state === 'validated') return { identity: s.identity, state: 'validated', installUrl };
    if (s.state === 'not-installed') return { identity: s.identity, state: 'not-installed', installUrl };
    const lacks = /^missing permissions: (.+)$/.exec(s.reason)?.[1];
    const owner = repo.split('/')[0]!;
    const app = lacks && opts.inspector.appOn ? await opts.inspector.appOn(s.identity, owner).catch(() => undefined) : undefined;
    const help = lacks && app ? permissionHelp('add', s.identity, app, owner, lacks.split(/,\s*/), githubWebOrigin()) : null;
    return { identity: s.identity, state: 'failed', reason: s.reason, installUrl, ...(lacks ? { permissionHelp: `${s.identity}'s app is installed and lacks ${lacks}. ${HOW_TO_ADD_PERMISSIONS}.` } : {}), ...(help ? { permission: help } : {}) };
  }));

  const missing = apps.filter((a) => a.state !== 'validated');
  const names = (xs: RepoCheckApp[]) => xs.map((a) => a.identity).join(', ');
  let verdict: RepoCheckResult['verdict'];
  let summary: string;
  if (!missing.length) {
    verdict = 'ok';
    summary = `All of the fleet's apps can work in it (${names(apps)}).`;
  } else if (apps.some((a) => a.state === 'failed' && a.reason?.startsWith('lookup_error'))) {
    verdict = 'unknown';
    summary = `I couldn't confirm the fleet's apps can work in ${repo}.`;
  } else if (pub === 'not_public' && apps.every((a) => a.state !== 'validated')) {
    verdict = 'unreachable';
    summary = `I can't reach ${repo}. Either it doesn't exist (check the spelling), or it's private and the fleet's apps haven't been given access to it yet.`;
  } else if (missing.every((a) => a.permissionHelp)) {
    verdict = 'apps_missing';
    summary = `I can reach ${repo}. These apps lack a permission, so part of their work has to wait: ${names(missing)}.`;
  } else {
    verdict = 'apps_missing';
    summary = `I can reach ${repo}, but ${names(missing)} can't work in it yet.`;
  }
  return { repo, public: pub, verdict, summary, apps };
}
