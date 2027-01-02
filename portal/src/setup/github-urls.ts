// GitHub addresses the portal sends a fleet admin to during GitHub App setup (map demo d8). Every one comes from the
// factory, but the portal redirects the admin there and posts the factory's signed state there, so each is pinned to
// GitHub's own web origin: https://github.com, or a GitHub Enterprise Server set with PORTAL_GITHUB_WEB_URL.

const SLUG = '[A-Za-z0-9][A-Za-z0-9-]{0,99}';
const INSTALL_PATH = new RegExp(`^/apps/${SLUG}/installations/new$`);
const INSTALLATION_PATH = /^\/organizations\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/settings\/installations\/\d{1,20}$/;
const ACTION_PATH = /^\/(?:organizations\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/)?settings\/apps\/new$/;

/** GitHub's web origin, such as https://github.com. An unusable setting falls back to https://github.com. */
export function githubWebOrigin(env: Record<string, string | undefined> = process.env): string {
  const raw = env.PORTAL_GITHUB_WEB_URL?.trim();
  if (!raw) return 'https://github.com';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password) return 'https://github.com';
    return u.origin;
  } catch {
    return 'https://github.com';
  }
}

function onGitHub(raw: unknown, origin: string): URL | null {
  if (typeof raw !== 'string') return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.origin !== origin || u.username || u.password || u.hash) return null;
  return u;
}

/** The app's install page on GitHub (/apps/<slug>/installations/new, no query), or '' when it is anything else. */
export function githubInstallUrl(raw: unknown, origin: string): string {
  const u = onGitHub(raw, origin);
  return u && !u.search && INSTALL_PATH.test(u.pathname) ? u.toString() : '';
}

/**
 * The page of an app that is on an organization already (/organizations/<org>/settings/installations/<id>, no query), where
 * an admin of a repo adds that repo, or '' when it is anything else.
 */
export function githubInstallationUrl(raw: unknown, origin: string): string {
  const u = onGitHub(raw, origin);
  return u && !u.search && INSTALLATION_PATH.test(u.pathname) ? u.toString() : '';
}

/** Where a repo is added to an app: one of the two pages above, or ''. */
export const githubAddRepoUrl = (raw: unknown, origin: string): string => githubInstallationUrl(raw, origin) || githubInstallUrl(raw, origin);

/** Whether a create-from-manifest address is GitHub's own page, carrying exactly this signed state. */
export function isGitHubManifestAction(raw: unknown, origin: string, state: string): boolean {
  const u = onGitHub(raw, origin);
  return Boolean(u && state && ACTION_PATH.test(u.pathname) && u.searchParams.get('state') === state && [...u.searchParams.keys()].length === 1);
}

/**
 * GitHub's page where a person authorizes the app, or '' when it is anything else: it carries exactly this state, comes
 * back to exactly this address, uses PKCE and asks for nothing the portal does not know.
 */
export function githubAuthorizeUrl(raw: unknown, origin: string, want: { state: string; redirectUri: string }): string {
  const u = onGitHub(raw, origin);
  if (!u || !want.state || u.pathname !== '/login/oauth/authorize') return '';
  const keys = [...u.searchParams.keys()].sort().join(' ');
  return keys === 'client_id code_challenge code_challenge_method redirect_uri state' && u.searchParams.get('client_id')
    && u.searchParams.get('state') === want.state && u.searchParams.get('redirect_uri') === want.redirectUri
    && u.searchParams.get('code_challenge_method') === 'S256' && /^[A-Za-z0-9_-]{43}$/.test(u.searchParams.get('code_challenge') ?? '') ? u.toString() : '';
}

/** GitHub's single sign-on page of this organization, or ''. */
export function githubSsoUrl(raw: unknown, origin: string, org: string): string {
  const u = onGitHub(raw, origin);
  return u && u.pathname.toLowerCase() === `/orgs/${org.toLowerCase()}/sso` ? u.toString() : '';
}
