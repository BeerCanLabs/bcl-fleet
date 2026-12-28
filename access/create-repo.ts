// Create a brand-new product repo through an app installation token. Callers never see the token.

import { AccessLayerError } from './errors.ts';
import { defaultGitHubFetch, githubJson, type GitHubFetch } from './http.ts';
import type { CreateOrgRepoInput, CreatedRepo, FleetIdentity, RepoCreator, TokenBroker } from './interface.ts';

const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}$/;

function createdFrom(body: unknown): CreatedRepo {
  const b = body as { full_name?: string; html_url?: string; default_branch?: string; private?: boolean; node_id?: string } | null;
  if (!b?.full_name) throw new AccessLayerError('github_failed', 'GitHub created the repo but did not return its name', 502);
  return {
    fullName: b.full_name,
    htmlUrl: b.html_url ?? `https://github.com/${b.full_name}`,
    defaultBranch: b.default_branch ?? 'main',
    private: b.private ?? true,
    nodeId: b.node_id ?? '',
  };
}

export class StandaloneRepoCreator implements RepoCreator {
  private readonly broker: TokenBroker;
  private readonly fetchFn: GitHubFetch;
  private readonly apiBase: string;
  constructor(broker: TokenBroker, fetchFn: GitHubFetch = defaultGitHubFetch, apiBase = 'https://api.github.com') {
    this.broker = broker; this.fetchFn = fetchFn; this.apiBase = apiBase;
  }

  async createOrgRepo(identity: FleetIdentity, input: CreateOrgRepoInput): Promise<CreatedRepo> {
    if (!REPO_NAME.test(input.name)) throw new AccessLayerError('registration_invalid', `repo name "${input.name}" is invalid`);
    const scoped = await this.broker.tokenForOrg(identity, input.org, { administration: 'write' });
    try {
      return await this.create(scoped.token, identity, input);
    } finally {
      // The administration right ends with the setup, not an hour later when the token runs out. GitHub may not answer;
      // the repo is made either way, so that is no reason to fail.
      await githubJson(this.fetchFn, `${this.apiBase}/installation/token`, { method: 'DELETE', token: scoped.token }).catch(() => undefined);
    }
  }

  private async create(token: string, identity: FleetIdentity, input: CreateOrgRepoInput): Promise<CreatedRepo> {
    const full = `${input.org}/${input.name}`;
    const existing = await githubJson(this.fetchFn, `${this.apiBase}/repos/${full}`, { token });
    if (existing.status === 200)
      throw new AccessLayerError('repo_exists', `A repo named ${full} already exists`, 409);

    const description = (input.description ?? input.name).slice(0, 300);
    const created = input.template
      ? await githubJson(this.fetchFn, `${this.apiBase}/repos/${input.template}/generate`, {
        method: 'POST',
        token,
        body: { owner: input.org, name: input.name, description, private: input.visibility !== 'public', include_all_branches: false },
      })
      : await githubJson(this.fetchFn, `${this.apiBase}/orgs/${encodeURIComponent(input.org)}/repos`, {
        method: 'POST',
        token,
        body: {
          name: input.name,
          description,
          private: input.visibility !== 'public',
          visibility: input.visibility,
          auto_init: false,
        },
      });

    if (created.status === 422) throw new AccessLayerError('repo_exists', `A repo named ${full} already exists`, 409);
    if (created.status === 403 || created.status === 404)
      throw new AccessLayerError('app_cannot_create_repos', `The ${identity} app cannot create repos in ${input.org}. It needs Administration (write) there.`, 403);
    if (created.status !== 201)
      throw new AccessLayerError('github_failed', `GitHub did not create the repo (status ${created.status})`, 502);
    return createdFrom(created.body);
  }
}

/** Factory path: the gatekeeper holds the app keys and creates the repo. The portal never sees a token. */
export interface GatekeeperRepoClient {
  createOrgRepo(identity: FleetIdentity, input: CreateOrgRepoInput): Promise<CreatedRepo>;
}

export class FactoryRepoCreator implements RepoCreator {
  private readonly gk: GatekeeperRepoClient;
  constructor(gk: GatekeeperRepoClient) { this.gk = gk; }
  createOrgRepo(identity: FleetIdentity, input: CreateOrgRepoInput): Promise<CreatedRepo> {
    return this.gk.createOrgRepo(identity, input);
  }
}

export const unconfiguredRepoCreator: RepoCreator = {
  async createOrgRepo() {
    throw new AccessLayerError('creation_unavailable', 'no access adapter configured to create a repo', 503);
  },
};
