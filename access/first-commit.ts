// Write sdlc.yaml as the first commit on a brand-new repo. Callers never see the token.

import { AccessLayerError } from './errors.ts';
import { defaultGitHubFetch, githubJson, type GitHubFetch } from './http.ts';
import type { FirstCommit, FirstCommitInput, FirstCommitWriter, FleetIdentity, TokenBroker } from './interface.ts';

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PATH = /^[A-Za-z0-9._-]+$/;

export class StandaloneFirstCommitWriter implements FirstCommitWriter {
  private readonly broker: TokenBroker;
  private readonly fetchFn: GitHubFetch;
  private readonly apiBase: string;
  constructor(broker: TokenBroker, fetchFn: GitHubFetch = defaultGitHubFetch, apiBase = 'https://api.github.com') {
    this.broker = broker; this.fetchFn = fetchFn; this.apiBase = apiBase;
  }

  async writeFirstCommit(identity: FleetIdentity, input: FirstCommitInput): Promise<FirstCommit> {
    if (!REPO.test(input.repo)) throw new AccessLayerError('registration_invalid', `repo "${input.repo}" must be owner/name`);
    if (!PATH.test(input.path)) throw new AccessLayerError('registration_invalid', `path "${input.path}" is invalid`);
    const scoped = await this.broker.tokenFor(identity, [input.repo], { contents: 'write' });
    const branch = (input.branch ?? 'main').trim() || 'main';
    const put = await githubJson(this.fetchFn, `${this.apiBase}/repos/${input.repo}/contents/${encodeURIComponent(input.path)}`, {
      method: 'PUT',
      token: scoped.token,
      body: {
        message: input.message,
        content: Buffer.from(input.content, 'utf8').toString('base64'),
        branch,
      },
    });
    if (put.status === 403 || put.status === 404)
      throw new AccessLayerError('app_cannot_write_contents', `The ${identity} app cannot write ${input.path} in ${input.repo}. It needs Contents (write) there.`, 403);
    if (put.status !== 201 && put.status !== 200)
      throw new AccessLayerError('github_failed', `GitHub did not write ${input.path} (status ${put.status})`, 502);
    const sha = (put.body as { commit?: { sha?: string } } | null)?.commit?.sha;
    if (!sha) throw new AccessLayerError('github_failed', `GitHub wrote ${input.path} but did not return a commit`, 502);
    return { repo: input.repo, path: input.path, sha, branch };
  }
}

export interface GatekeeperCommitClient {
  writeFirstCommit(identity: FleetIdentity, input: FirstCommitInput): Promise<FirstCommit>;
}

export class FactoryFirstCommitWriter implements FirstCommitWriter {
  private readonly gk: GatekeeperCommitClient;
  constructor(gk: GatekeeperCommitClient) { this.gk = gk; }
  writeFirstCommit(identity: FleetIdentity, input: FirstCommitInput): Promise<FirstCommit> {
    return this.gk.writeFirstCommit(identity, input);
  }
}

export const unconfiguredFirstCommitWriter: FirstCommitWriter = {
  async writeFirstCommit() {
    throw new AccessLayerError('creation_unavailable', 'no access adapter configured to write the first commit', 503);
  },
};
