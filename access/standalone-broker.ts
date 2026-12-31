// Standalone TokenBroker: reads each app private key from the SecretStore, signs a JWT in memory,
// and exchanges it for a short-lived installation token. Never caches keys or tokens to disk.

import { AccessLayerError } from './errors.ts';
import { defaultGitHubFetch, githubJson, type GitHubFetch } from './http.ts';
import type {
  FleetIdentity, GitHubPermissions, OrgScopedToken, ProductRegistry, ScopedToken, SecretStore, TokenBroker,
} from './interface.ts';
import { signAppJwt } from './jwt.ts';

export interface AppIdentityConfig {
  appId: string;
  /** Secret-store name of the PEM private key. Never the key itself. */
  privateKeySecret: string;
  /** The most this app's token may be asked for, when an instance gives it more or less than its role's default. */
  maxPermissions?: GitHubPermissions;
}

/** The most each role's token may be asked for: what process/roles.md and the fleet definition give that role. */
export const ROLE_CEILINGS: Readonly<Record<string, GitHubPermissions>> = {
  flow: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read', organization_projects: 'write', workflows: 'write' },
  cody: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read' },
  rev: { metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read' },
  archie: { metadata: 'read', contents: 'read', issues: 'write', checks: 'read', statuses: 'read', organization_projects: 'write' },
  tessa: { metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'read', checks: 'read', statuses: 'read', actions: 'write' },
  thanos: { metadata: 'read', contents: 'read', pull_requests: 'read', issues: 'write', checks: 'read', statuses: 'write', actions: 'write' },
  uxDesigner: { metadata: 'read', contents: 'read', issues: 'write', pull_requests: 'write' },
};

/** What a role may ask for only in an organization token, to set up a repo that does not exist yet. Its app keeps the permission. */
export const SETUP_CEILINGS: Readonly<Record<string, GitHubPermissions>> = { flow: { administration: 'write' } };

const LEVEL: Record<string, number> = { read: 1, write: 2 };

export class StandaloneTokenBroker implements TokenBroker {
  private readonly apps: Partial<Record<string, AppIdentityConfig>>;
  private readonly secrets: SecretStore;
  private readonly registry: ProductRegistry;
  private readonly fetchFn: GitHubFetch;
  private readonly apiBase: string;

  constructor(
    apps: Partial<Record<string, AppIdentityConfig>>,
    secrets: SecretStore,
    registry: ProductRegistry,
    fetchFn: GitHubFetch = defaultGitHubFetch,
    apiBase = 'https://api.github.com',
  ) {
    this.apps = apps;
    this.secrets = secrets;
    this.registry = registry;
    this.fetchFn = fetchFn;
    this.apiBase = apiBase;
  }

  async tokenFor(identity: FleetIdentity, repos: string[], permissions: GitHubPermissions): Promise<ScopedToken> {
    if (!repos.length) throw new AccessLayerError('repo_not_registered', 'at least one repo is required');
    for (const repo of repos) {
      const owner = await this.registry.productForRepo(repo);
      if (!owner) throw new AccessLayerError('repo_not_registered', `repo ${repo} is not claimed by a registered product`, 403);
    }
    const org = repos[0]!.split('/')[0]!;
    if (repos.some((r) => r.split('/')[0]!.toLowerCase() !== org.toLowerCase()))
      throw new AccessLayerError('permission_exceeds_grant', 'one token covers one org');
    const minted = await this.mint(identity, org, permissions, repos.map((r) => r.split('/')[1]!));
    return { token: minted.token, expiresAt: minted.expiresAt, repos: [...repos], permissions };
  }

  async tokenForOrg(identity: FleetIdentity, org: string, permissions: GitHubPermissions): Promise<OrgScopedToken> {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(org))
      throw new AccessLayerError('installation_not_found', `org ${org} is not a GitHub organization name`, 400);
    const minted = await this.mint(identity, org, permissions);
    return { token: minted.token, expiresAt: minted.expiresAt, org, permissions };
  }

  private async mint(
    identity: FleetIdentity,
    org: string,
    permissions: GitHubPermissions,
    repositories?: string[],
  ): Promise<{ token: string; expiresAt: string }> {
    const app = this.apps[identity];
    if (!app) throw new AccessLayerError('identity_unknown', `identity ${identity} is unknown`, 400);
    const own = (of: Readonly<Record<string, GitHubPermissions>>) => (Object.hasOwn(of, identity) ? of[identity]! : {});
    const { administration, ...rest } = app.maxPermissions ?? { ...own(ROLE_CEILINGS), ...own(SETUP_CEILINGS) };
    // Administration could change the rules that stop an agent from merging its own work, so no token for a product's
    // repo has it, whatever the instance allows: only the organization token that creates a repo.
    if (permissions.administration && Object.keys(permissions).length > 1)
      throw new AccessLayerError('permission_exceeds_grant', 'a token with administration may have nothing else', 403);
    const ceiling: GitHubPermissions = repositories || !administration ? rest : { ...rest, administration };
    for (const [name, level] of Object.entries(permissions)) {
      const most = Object.hasOwn(ceiling, name) ? ceiling[name as keyof GitHubPermissions]! : undefined;
      if (!most || !(LEVEL[level as string]! <= LEVEL[most]!))
        throw new AccessLayerError('permission_exceeds_grant', `the ${identity} role may not ask for ${name}: ${level}`, 403);
    }
    let pem: string;
    try {
      pem = await this.secrets.get(app.privateKeySecret);
    } catch {
      throw new AccessLayerError('secret_store_unavailable', 'secret store unavailable', 503);
    }
    if (!pem) throw new AccessLayerError('secret_store_unavailable', 'secret store unavailable', 503);
    const jwt = signAppJwt(app.appId, pem);
    const inst = await githubJson(this.fetchFn, `${this.apiBase}/orgs/${encodeURIComponent(org)}/installation`, { token: jwt });
    if (inst.status === 404)
      throw new AccessLayerError('installation_not_found', `the ${identity} app is not installed on ${org}`, 404);
    if (inst.status !== 200)
      throw new AccessLayerError('installation_not_found', `installation lookup for ${org} returned ${inst.status}`, 502);
    const installationId = (inst.body as { id?: number } | null)?.id;
    if (!installationId)
      throw new AccessLayerError('installation_not_found', `the ${identity} app is not installed on ${org}`, 404);
    const body: Record<string, unknown> = { permissions };
    if (repositories) body.repositories = repositories;
    const tok = await githubJson(this.fetchFn, `${this.apiBase}/app/installations/${installationId}/access_tokens`, {
      method: 'POST', token: jwt, body,
    });
    const minted = tok.body as { token?: string; expires_at?: string } | null;
    if (tok.status !== 201 || !minted?.token)
      throw new AccessLayerError('secret_store_unavailable', `GitHub refused an installation token (${tok.status})`, 502);
    return { token: minted.token, expiresAt: minted.expires_at ?? '' };
  }
}
