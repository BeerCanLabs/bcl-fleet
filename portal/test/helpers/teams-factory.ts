// The factory's side of a product's team, for tests: the approval, the teams and who may start a job for one. Its rules are those
// of agent-factory docs/design/addon-services.md, "How it sets up products (AS7)", and docs/design/teams.md. No real factory.
const AGENTS = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'].map((r) => `acme-${r}`);
const JOBS: Record<string, string> = { 'acme-tessa': 'fleet-tessa.yml', 'acme-thanos': 'fleet-thanos.yml' };
/** What an admin has approved with the portal's own request. */
export const approvalOf = (newTeamsPerDay = 20): Body => ({
  teamPrefix: 'fleet-', newTeamsPerDay,
  agents: AGENTS.map((agent) => ({ agent, serveTeams: true, workflows: JOBS[agent] ? [JOBS[agent]] : [], ...(agent === 'acme-flow' ? { hookTeams: true } : {}), ...(agent === 'acme-cody' ? { workspace: true } : {}) })),
});
interface Team { name: string; members: string[]; repositories: string[]; createdBy: string; /** Who made it has been in it, so being taken off counts for them too. */ creatorJoined?: true; /** Flo's webhook may name it after the approval too. */ hook?: true; workspaces: Array<{ agent: string; repository: string }> }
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
  /** An agent of the approval is not on the factory. */
  agentGone = false;
  /** Only a request for this team gets no answer. */
  mute = '';
  /** Each request takes this long. */
  slowMs = 0;
  approval: Body | undefined;
  pausedSince: string | undefined;
  added = 0;
  readonly teams = new Map<string, Team>();
  readonly used = new Set<string>();
  readonly settings = new Map<string, Body>(AGENTS.map((id) => [id, { memory: { archetype: 'purpose-built' } }]));
  /** Repos the fleet's GitHub Apps are not on. */
  readonly unreachable = new Set<string>();
  /** Agents with a workspace of their own, and its settings. */
  readonly workspaces = new Map<string, Body>();
  /** What each agent may start, as its own policy on the factory has it: the only thing the factory asks when a job starts. */
  readonly ciJobs = new Map<string, Body[]>();
  /** The default branch of a repo, where it is not main. */
  readonly branches = new Map<string, string>();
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
      if (method === 'PUT' && body.ciJobs) this.ciJobs.set(policy[1]!, body.ciJobs);
      return [200, { ...(this.ciJobs.has(policy[1]!) ? { ciJobs: this.ciJobs.get(policy[1]!) } : {}), ...(this.workspaces.has(policy[1]!) ? { workspace: this.workspaces.get(policy[1]!) } : {}), revision: 'p1:1' }];
    }
    if (path === '/api/v1/registry/agents') return [200, AGENTS.map((id) => ({ id, state: 'SLEEPING' })) as unknown as Body];
    const at = /^\/api\/v1\/addons\/fleet\/(.+)$/.exec(path);
    if (!at) return undefined;
    this.requests.push(`${method} ${at[1]} ${who}`);
    if (this.down || (this.mute && at[1] === `teams/${this.mute}`)) return [503, { error: 'unavailable' }];
    if (this.old) return [404, { error: 'not_found' }];
    const shown = (): Answer => [200, { addon: 'fleet', approval: this.approval ?? null, teamsUsed: this.teams.size, newTeams: { perDay: this.approval?.newTeamsPerDay ?? null, addedLast24Hours: this.added, paused: Boolean(this.pausedSince), pausedSince: this.pausedSince ?? null } }];
    if (at[1]!.startsWith('setup-approval')) {
      if (!this.admins.has(who)) return [403, { error: 'forbidden' }];
      if (method === 'PUT' && this.noWorkspaces && body.agents.some((a: Body) => 'workspace' in a)) return [400, { error: 'invalid_approval', message: 'each agent must be { agent, serveTeams, workflows }, and hookTeams if wanted' }];
      // What the webhook may name now stays so.
      if ((method === 'PUT' || method === 'DELETE') && this.hooks()) for (const t of this.teams.values()) t.hook = true;
      if (method === 'PUT') this.approval = { ...body, approvedBy: who, approvedAt: '2026-12-31T10:00:00.000Z' };
      if (method === 'DELETE') this.approval = undefined;
      if (method === 'POST' && at[1] === 'setup-approval/resume' && this.pausedSince) { this.pausedSince = undefined; this.added = 0; }
      return shown();
    }
    const id = at[1]!.replace(/^teams\//, '');
    const team = this.teams.get(id);
    const mine = team && (team.members.includes(who) || this.admins.has(who) || (team.createdBy === who && !team.creatorJoined));
    if (method === 'DELETE') { if (team && !mine) return [403, { error: 'not_your_team' }]; this.teams.delete(id); return [200, {}]; }
    if (method !== 'PUT') return [405, {}];
    const less = (now: string[], had: string[]) => now.every((x) => had.includes(x)) && now.length < had.length;
    const same = (now: string[], had: string[]) => now.every((x) => had.includes(x)) && now.length === had.length;
    const [members, repositories] = [body.members ?? team?.members ?? [], body.repositories ?? team?.repositories ?? []] as [string[], string[]];
    const removes = team && mine && (body.name === undefined || body.name === team.name) && (less(members, team.members) || same(members, team.members)) && (less(repositories, team.repositories) || same(repositories, team.repositories)) && (less(members, team.members) || less(repositories, team.repositories));
    if (!this.approval && !removes) return [403, { error: 'setup_not_approved' }];
    // Said to everyone: no team is behind the id any more.
    if (!team && this.used.has(id)) return [409, { error: 'team_id_used' }];
    if (team && !mine) return [403, { error: 'not_your_team' }];
    if (team?.members.length && !members.length && !this.admins.has(who)) return [409, { error: 'last_member' }];
    if (this.agentGone && !removes) return [409, { error: 'agent_unavailable', agent: 'acme-rev' }];
    if (!team && this.pausedSince) return [409, { error: 'new_teams_paused', pausedSince: this.pausedSince }];
    // What an admin adds is no new product of the day.
    const counts = !team && !this.admins.has(who);
    if (counts && this.added >= this.approval!.newTeamsPerDay) {
      this.pausedSince = '2026-12-31T12:00:00.000Z';
      return [409, { error: 'new_teams_paused', pausedSince: this.pausedSince }];
    }
    const far = this.approval && (body.repositories ?? []).find((r: string) => this.unreachable.has(r));
    if (far) return [422, { error: 'repository_not_reachable', repository: far, agent: 'acme-tessa' }];
    // A repo belongs to one product, unless somebody who may change the other product too asks.
    const taken = (body.repositories ?? []).find((r: string) => !team?.repositories.some((had) => had.toLowerCase() === r.toLowerCase()) && [...this.teams].some(([other, t]) => other !== id && !this.admins.has(who) && !t.members.includes(who) && t.repositories.some((had) => had.toLowerCase() === r.toLowerCase())));
    if (taken) return [409, { error: 'repository_taken', message: `${taken} already belongs to another product. Ask somebody in that product's team, or an admin` }];
    if (counts) this.added++;
    if (!team) this.used.add(id);
    const createdBy = team?.createdBy ?? who;
    const open = (this.approval?.agents as Body[] | undefined)?.filter((a) => a.workspace).flatMap((a) => (body.repositories ?? []).map((repository: string) => ({ agent: a.agent as string, repository }))) ?? [];
    const workspaces = [...(team?.workspaces ?? []).filter((w) => repositories.includes(w.repository) && !open.some((o: Body) => o.repository === w.repository)), ...open];
    this.teams.set(id, { name: body.name ?? team?.name, members, repositories, createdBy, workspaces, ...(team?.creatorJoined || members.includes(createdBy) ? { creatorJoined: true } : {}), ...(team?.hook ? { hook: true } : {}) });
    // As the factory does: the approved jobs of the team's repos go into the agents' own policies, and out again with the repo.
    const jobs = ((this.approval?.agents ?? []) as Body[]).flatMap((a) => (a.workflows as string[]).flatMap((workflow) => repositories.map((repository) => ({ agent: a.agent as string, repository, workflow, ref: this.branches.get(repository) ?? 'main' }))));
    const gone = (team?.repositories ?? []).filter((r) => !repositories.includes(r));
    for (const a of (this.approval?.agents ?? []) as Body[]) {
      const had = (this.ciJobs.get(a.agent) ?? []).filter((j) => !gone.includes(j.repository));
      const add = jobs.filter((j) => j.agent === a.agent && !had.some((h) => h.repository === j.repository && h.workflow === j.workflow && h.ref === j.ref)).map(({ agent: _agent, ...j }) => j);
      if (had.length + add.length || this.ciJobs.has(a.agent)) this.ciJobs.set(a.agent, [...had, ...add]);
    }
    return [team ? 200 : 201, { team: { id, workspaces, ciJobs: jobs } }];
  }

  private hooks(): boolean { return Boolean(this.approval?.agents.some((a: Body) => a.hookTeams)); }

  /** Why a signed call to Flo's webhook that names this team is refused. It is never started without one. */
  hookRefusal(teamId: unknown): string | undefined {
    if (teamId === undefined) return undefined;
    const team = this.teams.get(String(teamId));
    return team && (this.hooks() || team.hook) ? undefined : 'team_not_allowed';
  }

  /** Why a person's job with this `teamId` is refused. An agent that serves the teams goes on serving them after the approval ends. */
  refusal(agent: string, teamId: unknown, who: string): string | undefined {
    if (teamId === undefined) return undefined;
    if (!this.teams.get(String(teamId))?.members.includes(who)) return 'team_not_allowed';
    return AGENTS.includes(agent) ? undefined : 'agent_does_not_serve_team';
  }

  /** The repos an agent may work in: those of the teams, when it was approved for that and has a workspace. */
  worksIn(agent: string): string[] {
    return this.workspaces.has(agent) ? [...this.teams.values()].flatMap((t) => t.workspaces.filter((w) => w.agent === agent).map((w) => w.repository)) : [];
  }

  /** The jobs an agent may start: what was approved, for the repos of the teams. */
  jobs(agent: string): string[] {
    const files = (this.approval?.agents as Body[] | undefined)?.find((a) => a.agent === agent)?.workflows ?? [];
    return [...this.teams.values()].flatMap((t) => t.repositories.flatMap((r) => files.map((f: string) => `${r} ${f}`)));
  }
}
