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
}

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
