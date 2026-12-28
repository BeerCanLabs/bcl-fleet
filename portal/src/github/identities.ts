// Agent identities, their minimum GitHub permissions, and install-link generation.
// App slugs come from the adopter's instance config, never from this repo.

import type { FleetIdentity, GitHubPermissions } from '../../../access/interface.ts';

/** Process minimum per identity (process/roles.md). An instance may add permissions, never remove these. */
export const REQUIRED_PERMISSIONS: Record<'flow' | 'cody' | 'rev' | 'archie' | 'uxDesigner' | 'tessa' | 'thanos', GitHubPermissions> = {
  // Organization projects (write): Flo creates a brand-new product's board (#202). Administration: SETUP_PERMISSIONS.
  // Workflows (write): she adds the starter workflow to a repo she creates, so its pull requests can merge.
  flow: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read', organization_projects: 'write', workflows: 'write' },
  // Issues (write): the rethink note on the story.
  cody: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write' },
  // Issues (write): the round report on an epic. Contents stays read: Rev cannot push.
  rev: { metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read' },
  archie: { metadata: 'read', contents: 'read', issues: 'write' },
  // Comment on stories and post a UX verdict. No contents write: cannot merge. No deploy permissions.
  uxDesigner: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write' },
  // Actions (write): she starts her checks as a CI job (docs/agent-ci-jobs.md). The factory starts only approved jobs.
  tessa: { metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'read', checks: 'read', statuses: 'read', actions: 'write' },
  // Deploy, watchdog, diagnose-and-ticket. Reads code, pull requests, checks and statuses; starts and reads his CI jobs;
  // writes commit statuses (deploy results) and issues (tickets). No contents or pull requests write: cannot push, approve or merge.
  thanos: { metadata: 'read', contents: 'read', pull_requests: 'read', issues: 'write', checks: 'read', statuses: 'write', actions: 'write' },
};

/**
 * What Flo needs only while she sets up a brand-new product's repo: Administration (write) creates it and its branch
 * ruleset. It would also let her change the rules that stop an agent from merging its own work, so it is no part of
 * her minimum. A new app starts with it; it is taken away on GitHub once the repo is set up.
 */
export const SETUP_PERMISSIONS: Record<string, GitHubPermissions> = { flow: { administration: 'write' } };

/** Said wherever Flo's app is seen to hold it. The factory gives her every permission her app has. */
export const REMOVE_SETUP_PERMISSION = "Flo's GitHub App also holds Administration (write), which she needs only while she sets up a repo. When no repo is being set up, the person who manages the app removes it on GitHub under Permissions & events. Before the next brand-new product, add it again and accept the request";

/** Whether an app with these permissions holds one its agent needs only for setup. */
export function holdsSetupPermission(role: string, granted: Array<Record<string, string>>): boolean {
  const setup = Object.hasOwn(SETUP_PERMISSIONS, role) ? Object.keys(SETUP_PERMISSIONS[role]!) : [];
  return granted.some((g) => setup.some((k) => Boolean(g[k])));
}

/** The six fleet agents, each with its own GitHub App (docs/it/install-path.md). */
export const REQUIRED_IDENTITIES: FleetIdentity[] = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];

export interface IdentityApp {
  identity: FleetIdentity;
  /** Public GitHub App slug, e.g. "acme-fleet-flow". Not a secret. */
  appSlug: string;
}

/** `optionalAgents` is kept for older product configs; Archie and Tessa are fleet agents and always included. */
export function identitiesFor(_optionalAgents: string[], uxDesignerOn = false): FleetIdentity[] {
  const ids: FleetIdentity[] = [...REQUIRED_IDENTITIES];
  if (uxDesignerOn) ids.push('uxDesigner');
  return ids;
}

export function requiredPermissions(identity: FleetIdentity): GitHubPermissions {
  const p = (REQUIRED_PERMISSIONS as Record<string, GitHubPermissions>)[identity];
  if (!p) throw new Error(`identity_unknown: ${identity}`);
  return p;
}

/**
 * GitHub's install flow for one app. The repo owner picks the repo and approves; one link per app.
 * `state` is echoed back to the portal's setup URL so it can match the install to the product. It must be an
 * opaque, single-use nonce issued by the portal (not a secret, but not guessable either).
 */
export function installLink(app: IdentityApp, state: string): string {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(app.appSlug)) throw new Error(`invalid app slug for ${app.identity}`);
  const u = new URL(`https://github.com/apps/${app.appSlug}/installations/new`);
  u.searchParams.set('state', state);
  return u.toString();
}

export function installLinks(apps: IdentityApp[], identities: FleetIdentity[], nonce: (identity: FleetIdentity) => string) {
  return identities.map((identity) => {
    const app = apps.find((a) => a.identity === identity);
    if (!app) return { identity, error: 'identity_unknown' as const };
    return { identity, appSlug: app.appSlug, url: installLink(app, nonce(identity)) };
  });
}

/**
 * How a permission reaches a GitHub App that already exists. The factory cannot add it: GitHub asks two people.
 * New apps are created with every permission in REQUIRED_PERMISSIONS and SETUP_PERMISSIONS.
 */
export const HOW_TO_ADD_PERMISSIONS = "An app that already exists does not get a new permission by itself: the person who manages the app adds it on GitHub under Permissions & events, and an owner of each organization that has the app then accepts the request in the organization's Settings, GitHub Apps. Until then the app keeps the permissions it has";

const RANK = { read: 1, write: 2 } as const;

/** Permissions in `required` that `granted` does not satisfy (write satisfies read). */
export function missingPermissions(required: GitHubPermissions, granted: GitHubPermissions): string[] {
  return Object.entries(required)
    .filter(([k, lvl]) => {
      const g = granted[k as keyof GitHubPermissions];
      return !g || RANK[g] < RANK[lvl as 'read' | 'write'];
    })
    .map(([k, lvl]) => `${k}:${lvl}`);
}
