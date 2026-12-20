// Record whether an identity's GitHub App installation covers a repo. Uses the app JWT; never returns a token.

import { AccessLayerError } from './errors.ts';
import { defaultGitHubFetch, githubJson, type GitHubFetch } from './http.ts';
import type { AppVisibility, FleetIdentity, RepoVisibilityChecker, SecretStore } from './interface.ts';
import { signAppJwt } from './jwt.ts';
import type { AppIdentityConfig } from './standalone-broker.ts';

export class StandaloneRepoVisibility implements RepoVisibilityChecker {
  private readonly apps: Partial<Record<string, AppIdentityConfig>>;
  private readonly secrets: SecretStore;
  private readonly fetchFn: GitHubFetch;
  private readonly apiBase: string;
  constructor(
    apps: Partial<Record<string, AppIdentityConfig>>,
    secrets: SecretStore,
    fetchFn: GitHubFetch = defaultGitHubFetch,
    apiBase = 'https://api.github.com',
  ) {
    this.apps = apps; this.secrets = secrets; this.fetchFn = fetchFn; this.apiBase = apiBase;
  }

  async canSeeRepo(identity: FleetIdentity, repo: string): Promise<AppVisibility> {
    const app = this.apps[identity];
    if (!app) return { identity, canSee: false, reason: `identity ${identity} is unknown` };
    let pem: string;
    try {
      pem = await this.secrets.get(app.privateKeySecret);
    } catch {
      throw new AccessLayerError('secret_store_unavailable', 'secret store unavailable', 503);
    }
    if (!pem) throw new AccessLayerError('secret_store_unavailable', 'secret store unavailable', 503);
    const jwt = signAppJwt(app.appId, pem);
    const inst = await githubJson(this.fetchFn, `${this.apiBase}/repos/${repo}/installation`, { token: jwt });
    if (inst.status === 200) return { identity, canSee: true };
    if (inst.status === 404) return { identity, canSee: false, reason: `the ${identity} app cannot see ${repo}` };
    return { identity, canSee: false, reason: `installation lookup for ${identity} on ${repo} returned ${inst.status}` };
  }
}

export interface GatekeeperVisibilityClient {
  canSeeRepo(identity: FleetIdentity, repo: string): Promise<AppVisibility>;
}

export class FactoryRepoVisibility implements RepoVisibilityChecker {
  private readonly gk: GatekeeperVisibilityClient;
  constructor(gk: GatekeeperVisibilityClient) { this.gk = gk; }
  canSeeRepo(identity: FleetIdentity, repo: string): Promise<AppVisibility> {
    return this.gk.canSeeRepo(identity, repo);
  }
}

export const unconfiguredRepoVisibility: RepoVisibilityChecker = {
  async canSeeRepo(identity) {
    return { identity, canSee: false, reason: 'no access adapter configured to check app visibility' };
  },
};
