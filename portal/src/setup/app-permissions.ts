// Where a fleet admin changes an agent's GitHub App permissions (docs/guided-setup.md, "Every setup screen shows the next
// step"). Every address is built here on GitHub's own web origin from checked names; none is taken from the factory as it is.

import type { GitHubPermissions } from '../../../access/interface.ts';
import { missingPermissions } from '../github/identities.ts';

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** What whoever installs an agent's app chooses on GitHub. The portal adds each product's repos later. */
export const ONLY_SELECTED = 'Choose "Only select repositories" and pick the repos the fleet works on, never "All repositories".';

export interface PermissionLink { label: string; url: string }
/** One app's permission change: what to change, and where on GitHub. */
export interface PermissionHelp {
  kind: 'add' | 'accept';
  agent: string;
  /** The app's current name on GitHub; '' when the factory did not give it. */
  app: string;
  org: string;
  permissions: string[];
  text: string;
  links: PermissionLink[];
}

const NAMES: Record<string, string> = {
  administration: 'Administration', installation_repositories: 'GitHub App installation repository access (organization permission)', contents: 'Contents', pull_requests: 'Pull requests', issues: 'Issues', checks: 'Checks',
  statuses: 'Commit statuses', metadata: 'Metadata', workflows: 'Workflows', actions: 'Actions', organization_projects: 'Organization projects',
};
/** "administration:write" as GitHub's page says it: "Administration: Read and write". */
export function permissionWords(p: string): string {
  const [k = '', lvl] = p.split(':');
  const name = NAMES[k] ?? (k.charAt(0).toUpperCase() + k.slice(1)).replace(/_/g, ' ');
  return `${name}: ${lvl === 'write' ? 'Read and write' : 'Read-only'}`;
}

/** The app's settings pages. A factory that reports the app's current name, owner or installation id is believed. */
export function appPages(owner: Record<string, unknown>, org: string, origin: string): { app: string; permissions: string; apps: string; accept: string; current: boolean } | null {
  const where = typeof owner.org === 'string' && OWNER.test(owner.org) ? owner.org : org;
  if (!OWNER.test(where)) return null;
  const live = typeof owner.currentApp === 'string' && SLUG.test(owner.currentApp) ? owner.currentApp : '';
  // The stored name may be out of date after a rename, so without the current one the organization's list is used.
  const app = live;
  const by = rec(owner.appOwner);
  const byLogin = typeof by.login === 'string' && OWNER.test(by.login) ? by.login : where;
  const personal = by.type === 'User';
  const settings = personal ? `${origin}/settings` : `${origin}/organizations/${byLogin}/settings`;
  const id = Number.isSafeInteger(owner.installationId) && (owner.installationId as number) > 0 ? String(owner.installationId) : '';
  const installed = personal && byLogin.toLowerCase() === where.toLowerCase() ? `${origin}/settings/installations` : `${origin}/organizations/${where}/settings/installations`;
  return {
    app, current: Boolean(live),
    apps: `${settings}/apps`,
    permissions: app ? `${settings}/apps/${app}/permissions` : `${settings}/apps`,
    accept: id ? `${installed}/${id}` : installed,
  };
}

export function permissionHelp(kind: PermissionHelp['kind'], agent: string, owner: Record<string, unknown>, org: string, permissions: string[], origin: string): PermissionHelp | null {
  const pages = appPages(owner, org, origin);
  if (!pages) return null;
  const where = typeof owner.org === 'string' && OWNER.test(owner.org) ? owner.org : org;
  const app = pages.app ? `${agent}'s GitHub App ${pages.app}` : `${agent}'s GitHub App`;
  const words = permissions.map(permissionWords);
  const list = words.join(', ');
  const by = rec(owner.appOwner);
  const byLogin = typeof by.login === 'string' && OWNER.test(by.login) ? by.login : where;
  const listName = by.type === 'User' ? `${byLogin}'s personal list of GitHub Apps` : `${byLogin}'s list of GitHub Apps`;
  const change: PermissionLink = pages.current
    ? { label: `Open ${pages.app}'s Permissions & events`, url: pages.permissions }
    : { label: `Open ${byLogin}'s GitHub Apps`, url: pages.apps };
  const accept: PermissionLink = { label: `Accept the change on ${where}`, url: pages.accept };
  const find = `open ${listName}, open ${agent}'s app there, then Permissions & events`;
  const text = kind === 'accept'
    ? `${app} has ${list} on the app, but GitHub still refused. An owner of ${where} accepts the new permission on the installation.` + (pages.current ? '' : ` To check the app, ${find}.`)
    : pages.current
      ? `${app} needs ${list}. Set it on the app's Permissions & events page and save, then accept the change on ${where}.`
      : `${app} needs ${list}. Open ${listName}, open ${agent}'s app there, then Permissions & events. Set it there and save, then accept the change on ${where}.`;
  const links = kind === 'accept' ? [accept, change] : [change, accept];
  return { kind, agent, app: pages.app, org: where, permissions: words, text, links };
}

/** What creating a repo and protecting its default branch needs. */
const CREATES_REPOS: GitHubPermissions = { administration: 'write' };

/** Flo's app on `org` from the factory's installations answer, and what it lacks for creating a repo. */
export function flowAppOn(answer: { status: number; body: unknown } | null, org: string): { owner: Record<string, unknown>; missing: string[] | null } | null {
  if (answer?.status !== 200) return null;
  const b = rec(answer.body);
  if (b.configured === false || !Array.isArray(b.owners)) return null;
  const here = b.owners.map(rec).filter((o) => String(o.org ?? '').toLowerCase() === org.toLowerCase());
  const owner = here.find((o) => o.installed === true) ?? here[0];
  if (!owner) return null;
  const perms = owner.permissions && typeof owner.permissions === 'object' && !Array.isArray(owner.permissions) ? owner.permissions as GitHubPermissions : null;
  return { owner, missing: perms && Object.keys(perms).length ? missingPermissions(CREATES_REPOS, perms) : null };
}
