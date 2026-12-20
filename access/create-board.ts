// Create a Projects v2 board and link it to the repo that was just created. Callers never see the token.

import { AccessLayerError } from './errors.ts';
import { defaultGitHubFetch, githubGraphql, githubJson, type GitHubFetch } from './http.ts';
import type {
  BoardCreator, CreateLinkedBoardInput, CreatedBoard, FleetIdentity, TokenBroker,
} from './interface.ts';

const PROJECT_REF = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/projects\/([1-9][0-9]*)$/;

function graphqlFailed(errors: unknown, fallback: string): never {
  const first = Array.isArray(errors) ? (errors[0] as { message?: string } | undefined)?.message : undefined;
  throw new AccessLayerError('board_not_created', first ? `${fallback}: ${first}` : fallback, 502);
}

export class StandaloneBoardCreator implements BoardCreator {
  private readonly broker: TokenBroker;
  private readonly fetchFn: GitHubFetch;
  private readonly apiBase: string;
  constructor(broker: TokenBroker, fetchFn: GitHubFetch = defaultGitHubFetch, apiBase = 'https://api.github.com') {
    this.broker = broker; this.fetchFn = fetchFn; this.apiBase = apiBase;
  }

  async createLinkedBoard(identity: FleetIdentity, input: CreateLinkedBoardInput): Promise<CreatedBoard> {
    const title = input.title.trim();
    if (!title) throw new AccessLayerError('registration_invalid', 'board title is required');
    const scoped = await this.broker.tokenForOrg(identity, input.org, { organization_projects: 'write' });
    const token = scoped.token;

    let repoNodeId = input.repoNodeId;
    if (!repoNodeId) {
      const repo = await githubJson(this.fetchFn, `${this.apiBase}/repos/${input.repo}`, { token });
      repoNodeId = (repo.body as { node_id?: string } | null)?.node_id ?? '';
    }
    if (!repoNodeId) throw new AccessLayerError('board_not_created', `GitHub did not return a node id for ${input.repo}`, 502);

    const org = await githubGraphql(this.fetchFn, this.apiBase, token,
      'query($l:String!){organization(login:$l){id}}', { l: input.org });
    if (org.status === 403 || org.status === 404)
      throw new AccessLayerError('app_cannot_create_boards', `The ${identity} app cannot create boards in ${input.org}. It needs Organization projects (write) there.`, 403);
    const ownerId = (org.data as { organization?: { id?: string } } | null)?.organization?.id;
    if (!ownerId) graphqlFailed(org.errors, `GitHub did not return the organization id for ${input.org}`);

    let project: { id?: string; number?: number; url?: string } | undefined;
    if (input.templateProject) {
      const m = PROJECT_REF.exec(input.templateProject);
      if (!m) throw new AccessLayerError('registration_invalid', `board template "${input.templateProject}" must be org/projects/N`);
      const tmpl = await githubGraphql(this.fetchFn, this.apiBase, token,
        'query($l:String!,$n:Int!){organization(login:$l){projectV2(number:$n){id}}}',
        { l: m[1], n: Number(m[2]) });
      const projectId = (tmpl.data as { organization?: { projectV2?: { id?: string } } } | null)?.organization?.projectV2?.id;
      if (!projectId) graphqlFailed(tmpl.errors, `GitHub did not find the board template ${input.templateProject}`);
      const copied = await githubGraphql(this.fetchFn, this.apiBase, token,
        'mutation($o:ID!,$p:ID!,$t:String!){copyProjectV2(input:{ownerId:$o,projectId:$p,title:$t,includeDraftIssues:false}){projectV2{id number url}}}',
        { o: ownerId, p: projectId, t: title });
      project = (copied.data as { copyProjectV2?: { projectV2?: { id?: string; number?: number; url?: string } } } | null)?.copyProjectV2?.projectV2;
      if (!project?.id) graphqlFailed(copied.errors, 'GitHub did not copy the board');
    } else {
      const created = await githubGraphql(this.fetchFn, this.apiBase, token,
        'mutation($o:ID!,$t:String!){createProjectV2(input:{ownerId:$o,title:$t}){projectV2{id number url}}}',
        { o: ownerId, t: title });
      project = (created.data as { createProjectV2?: { projectV2?: { id?: string; number?: number; url?: string } } } | null)?.createProjectV2?.projectV2;
      if (!project?.id) graphqlFailed(created.errors, 'GitHub did not create the board. The app needs Organization projects (write).');
      const columns = (input.columns ?? []).map((c) => c.trim()).filter(Boolean);
      if (columns.length) await this.setStatusColumns(token, project.id, columns);
    }

    const linked = await githubGraphql(this.fetchFn, this.apiBase, token,
      'mutation($p:ID!,$r:ID!){linkProjectV2ToRepository(input:{projectId:$p,repositoryId:$r}){repository{id}}}',
      { p: project!.id, r: repoNodeId });
    const linkedId = (linked.data as { linkProjectV2ToRepository?: { repository?: { id?: string } } } | null)
      ?.linkProjectV2ToRepository?.repository?.id;
    if (!linkedId) graphqlFailed(linked.errors, `GitHub did not link the board to ${input.repo}`);

    const number = project!.number ?? 0;
    return {
      board: `${input.org}/projects/${number}`,
      url: project!.url ?? `https://github.com/orgs/${input.org}/projects/${number}`,
      number,
      title,
      columns: (input.columns ?? []).map((c) => c.trim()).filter(Boolean),
    };
  }

  private async setStatusColumns(token: string, projectId: string, columns: string[]): Promise<void> {
    const field = await githubGraphql(this.fetchFn, this.apiBase, token,
      'query($p:ID!){node(id:$p){... on ProjectV2{field(name:"Status"){... on ProjectV2SingleSelectField{id}}}}}',
      { p: projectId });
    const fieldId = (field.data as { node?: { field?: { id?: string } } } | null)?.node?.field?.id;
    if (!fieldId) graphqlFailed(field.errors, 'GitHub did not return the board Status field');
    const updated = await githubGraphql(this.fetchFn, this.apiBase, token,
      'mutation($f:ID!,$o:[ProjectV2SingleSelectFieldOptionInput!]){updateProjectV2Field(input:{fieldId:$f,singleSelectOptions:$o}){projectV2Field{... on ProjectV2SingleSelectField{id}}}}',
      { f: fieldId, o: columns.map((name) => ({ name, color: 'GRAY', description: '' })) });
    const updatedId = (updated.data as { updateProjectV2Field?: { projectV2Field?: { id?: string } } } | null)
      ?.updateProjectV2Field?.projectV2Field?.id;
    if (!updatedId) graphqlFailed(updated.errors, 'GitHub did not set the board columns');
  }
}

export interface GatekeeperBoardClient {
  createLinkedBoard(identity: FleetIdentity, input: CreateLinkedBoardInput): Promise<CreatedBoard>;
}

export class FactoryBoardCreator implements BoardCreator {
  private readonly gk: GatekeeperBoardClient;
  constructor(gk: GatekeeperBoardClient) { this.gk = gk; }
  createLinkedBoard(identity: FleetIdentity, input: CreateLinkedBoardInput): Promise<CreatedBoard> {
    return this.gk.createLinkedBoard(identity, input);
  }
}

export const unconfiguredBoardCreator: BoardCreator = {
  async createLinkedBoard() {
    throw new AccessLayerError('creation_unavailable', 'no access adapter configured to create a board', 503);
  },
};
