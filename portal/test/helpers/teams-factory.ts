// The factory's side of a product's team, for tests: the approval, the teams and who may start a job for one. Its rules are those
// of agent-factory docs/design/addon-services.md, "How it sets up products (AS7)", and docs/design/teams.md. No real factory.
const AGENTS = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'].map((r) => `acme-${r}`);
type Body = Record<string, any>;
type Answer = [status: number, body: Body];

export class TeamsFactory {
  /** An older factory: it knows none of these addresses. */
  old = false;
  /** It knows teams, but not yet agents that work in the products' repos. */
  noWorkspaces = false;
  /** It has no image for a workspace. */
  noImage = false;
  down = false;
  approval: Body | undefined;
  pausedSince: string | undefined;
  added = 0;
  readonly teams = new Map<string, { name: string; members: string[]; repositories: string[]; createdBy: string }>();
  readonly used = new Set<string>();
  readonly settings = new Map<string, Body>(AGENTS.map((id) => [id, { memory: { archetype: 'purpose-built' } }]));
  /** Repos the fleet's GitHub Apps are not on. */
  readonly unreachable = new Set<string>();
  /** Agents with a workspace of their own, and its settings. */
  readonly workspaces = new Map<string, Body>();
  readonly requests: string[] = [];
  readonly admins = new Set(['user:ada.admin']);

  /** Undefined: not one of these addresses. */
  handle(method: string, path: string, body: Body, who: string): Answer | undefined {
    const settings = /^\/api\/v1\/agents\/([^/]+)\/settings$/.exec(path);
    if (settings && this.settings.has(settings[1]!)) {
      if (method === 'PUT') {
        if (!this.admins.has(who)) return [403, { error: 'forbidden' }];
        Object.assign(this.settings.get(settings[1]!)!, body);
      }
      return [200, { agentId: settings[1], settings: this.settings.get(settings[1]!) }];
    }
    const policy = /^\/api\/v1\/agents\/([^/]+)\/policy$/.exec(path.split('?')[0]!);
    if (policy) {
      if (!this.admins.has(who)) return [403, { error: 'forbidden' }];
      if (method === 'PUT' && this.noImage) return [409, { error: 'workspace_not_configured' }];
      if (method === 'PUT') this.workspaces.set(policy[1]!, body.workspace);
      return [200, { ...(this.workspaces.has(policy[1]!) ? { workspace: this.workspaces.get(policy[1]!) } : {}), revision: 'p1:1' }];
    }
    if (path === '/api/v1/registry/agents') return [200, AGENTS.map((id) => ({ id, state: 'SLEEPING' })) as unknown as Body];
    const at = /^\/api\/v1\/addons\/fleet\/(.+)$/.exec(path);
    if (!at) return undefined;
    this.requests.push(`${method} ${at[1]} ${who}`);
    if (this.down) return [503, { error: 'unavailable' }];
    if (this.old) return [404, { error: 'not_found' }];
    const shown = (): Answer => [200, { addon: 'fleet', approval: this.approval ?? null, teamsUsed: this.teams.size, newTeams: { perDay: this.approval?.newTeamsPerDay ?? null, addedLast24Hours: this.added, paused: Boolean(this.pausedSince), pausedSince: this.pausedSince ?? null } }];
    if (at[1]!.startsWith('setup-approval')) {
      if (!this.admins.has(who)) return [403, { error: 'forbidden' }];
      if (method === 'PUT' && this.noWorkspaces && body.agents.some((a: Body) => 'workspace' in a)) return [400, { error: 'invalid_approval', message: 'each agent must be { agent, serveTeams, workflows }, and hookTeams if wanted' }];
      if (method === 'PUT') this.approval = { ...body, approvedBy: who, approvedAt: '2026-12-31T10:00:00.000Z' };
      if (method === 'DELETE') this.approval = undefined;
      if (method === 'POST' && at[1] === 'setup-approval/resume') { this.pausedSince = undefined; this.added = 0; }
      return shown();
    }
    const id = at[1]!.replace(/^teams\//, '');
    const team = this.teams.get(id);
    const mine = team && (team.createdBy === who || team.members.includes(who) || this.admins.has(who));
    if (method === 'DELETE') { this.teams.delete(id); return [200, {}]; }
    if (method !== 'PUT') return [405, {}];
    const removes = team && mine && body.members?.every((m: string) => team.members.includes(m)) && (body.repositories ?? []).every((r: string) => team.repositories.includes(r));
    if (!this.approval && !removes) return [403, { error: 'setup_not_approved' }];
    if (team && !mine) return [403, { error: 'not_your_team' }];
    if (!team && this.used.has(id)) return [409, { error: 'team_id_used' }];
    if (!team && this.pausedSince) return [409, { error: 'new_teams_paused', pausedSince: this.pausedSince }];
    if (!team && this.added >= this.approval!.newTeamsPerDay) {
      this.pausedSince = '2026-12-31T12:00:00.000Z';
      return [409, { error: 'new_teams_paused', pausedSince: this.pausedSince }];
    }
    const far = (body.repositories ?? []).find((r: string) => this.unreachable.has(r));
    if (far) return [422, { error: 'repository_not_reachable', repository: far, agent: 'acme-tessa' }];
    if (!team) { this.added++; this.used.add(id); }
    this.teams.set(id, { name: body.name, members: body.members, repositories: body.repositories ?? team?.repositories ?? [], createdBy: team?.createdBy ?? who });
    return [team ? 200 : 201, { team: { id } }];
  }

  /** Why a person's job with this `teamId` is refused. An agent that serves the teams goes on serving them after the approval ends. */
  refusal(agent: string, teamId: unknown, who: string): string | undefined {
    if (teamId === undefined) return undefined;
    if (!this.teams.get(String(teamId))?.members.includes(who)) return 'team_not_allowed';
    return AGENTS.includes(agent) ? undefined : 'agent_does_not_serve_team';
  }

  /** The repos an agent may work in: those of the teams, when it was approved for that and has a workspace. */
  worksIn(agent: string): string[] {
    return this.workspaces.has(agent) && this.approval?.agents.some((a: Body) => a.agent === agent && a.workspace) ? [...this.teams.values()].flatMap((t) => t.repositories) : [];
  }

  /** The jobs an agent may start: what was approved, for the repos of the teams. */
  jobs(agent: string): string[] {
    const files = (this.approval?.agents as Body[] | undefined)?.find((a) => a.agent === agent)?.workflows ?? [];
    return [...this.teams.values()].flatMap((t) => t.repositories.flatMap((r) => files.map((f: string) => `${r} ${f}`)));
  }
}
