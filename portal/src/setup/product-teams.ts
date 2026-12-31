// Each product has its own team on the factory (docs/factory-teams.md). A job that is for that team keeps its memory apart from every
// other product's, and does not wait for them. A fleet admin approves once, on the factory, that the portal makes these teams; after
// that people do it with their own sign-in. The only place that calls the factory about the approval and the teams.

import { createHash } from 'node:crypto';
import { WORKFLOWS } from '../../../thanos/src/agent-workflows.ts';
import { allowWorkspace } from '../../../access/workspace-policy.ts';
import type { InMemoryProductRegistry, Product } from '../registry/product.ts';
import type { PortalSession } from '../session.ts';
import { Deadline } from './shared-reads.ts';
import { rec, type FactoryAnswer, type NoFactoryAnswer } from './factory-client.ts';
import type { FlowRunAuthorization } from './flow-run.ts';
import type { ReadinessItem } from './guided.ts';

const PREFIX = 'fleet-';
export const NEW_PRODUCTS_PER_DAY = 20;
const MOST_PER_DAY = 500; // the factory takes no more
/** Agents that remember a product from one job to the next. The others start each job with nothing. */
const REMEMBER = ['flow', 'archie'] as const;
const WITHOUT = 'Until then agents do a product\'s work without its own team: they remember nothing between jobs, and Flo, Archie and Thanos do one job at a time.';
const NO_CODY = 'This factory does not include the repos Cody works in: an admin still allows those for each product. After the factory is updated, press Approve again.';
const APPROVE = 'A fleet admin approves it in fleet setup, under "Each product has its own team"';

type Answer = FactoryAnswer | NoFactoryAnswer;
type Method = 'GET' | 'PUT' | 'POST' | 'DELETE';
export interface ProductTeamsOptions {
  registry: InMemoryProductRegistry;
  /** The portal's name as an add-on. Without one it is no add-on, and the factory makes no teams for it. */
  addon: string | undefined;
  /** One request as the signed-in person. Null when the portal holds no factory sign-in of theirs. */
  send: (sessionId: string, method: Method, path: string, body?: unknown) => Promise<Answer | null>;
  /** The six fleet agents on this factory. */
  agents: (session: PortalSession) => Promise<{ problem: string } | { agents: Array<{ role: string; id: string }> }>;
}

/** What a job is started with: the product's team, none, or why it has to wait. */
export interface TeamForJob { teamId?: string; wait?: string }
export interface TeamSource {
  forJob(auth: FlowRunAuthorization, productId: string): Promise<TeamForJob>;
  /** The factory refused the team: tell it again who is in it. False when that changed nothing. */
  tellAgain(auth: FlowRunAuthorization, productId: string): Promise<boolean>;
}

/** The factory's word for a refused start that is about the team, in words for a person. */
export function teamRefusal(body: unknown, who: string, again: string): string | undefined {
  const code = rec(body).error;
  if (code === 'team_not_allowed') return `You are not on this product's team, so the factory does not let you start ${who} for it. Ask someone on the team to ${again}, or the product owner to add you.`;
  if (code === 'agent_does_not_serve_team') return `${who} may not work for this product yet. ${APPROVE}; then ${again}.`;
  return undefined;
}

/** Sends a start. When the factory refuses the team, it is told the team as it is now, once, and asked again. */
export async function sendForTeam(send: () => Promise<Answer>, tellAgain: () => Promise<boolean> | undefined): Promise<Answer> {
  const first = await send();
  return first.status === 403 && teamRefusal((first as FactoryAnswer).body, '', '') && await tellAgain() ? send() : first;
}

export interface SetupApprovalView {
  state: 'none' | 'approved' | 'too-old' | 'not-an-addon' | 'unread';
  message: string;
  perDay: number;
  approvedBy?: string;
  approvedAt?: string;
  addedToday?: number;
  pausedSince?: string;
  /** Products without their team, or without the memory that belongs to it. */
  missing: string[];
  /** The approval covers the repos Cody works in. */
  cody: boolean;
  agents: Array<{ agent: string; jobs: string[]; repos?: true }>;
}

export class ProductTeams implements TeamSource {
  private readonly o: ProductTeamsOptions;
  private readonly going = new Map<string, Promise<unknown>>();
  /** Whether the approval covers Cody's repos, as last heard. */
  private cody: boolean | undefined;
  /** Since when new products are paused, as last heard, and when that was asked. */
  private paused: string | undefined;
  private asked = 0;
  constructor(o: ProductTeamsOptions) { this.o = o; }

  /**
   * Since when new products are paused, for the notice that fleet admins see on every page. `admin` is the session of one, or null for
   * somebody else, who only gets what is known. Asked once a minute, and only the page that asks waits for it, half a second at most.
   */
  async pausedSince(admin: PortalSession | null): Promise<string | undefined> {
    if (this.o.addon && admin && Date.now() - this.asked > 60_000) {
      this.asked = Date.now();
      await new Deadline(500).within(this.o.send(admin.id, 'GET', `${this.path}/setup-approval`).then((a) => { if (a?.status === 200) this.heard(rec((a as FactoryAnswer).body)); }).catch(() => {}), undefined);
    }
    return this.paused;
  }

  private heard(body: Record<string, unknown>): void {
    const since = rec(body.newTeams).pausedSince;
    this.paused = typeof since === 'string' ? since : undefined;
    if (body.approval) this.cody = coversCody(rec(body.approval));
    this.asked = Date.now();
  }

  /** The repos Cody may work in because their product has its team. The others an admin allows one by one. */
  async codyRepos(): Promise<string[]> {
    return (await this.o.registry.list()).filter((p) => p.factoryTeam?.cody && p.factoryTeam.told && !p.factoryTeam.problem).flatMap((p) => p.repos);
  }

  private get path(): string { return `/api/v1/addons/${encodeURIComponent(this.o.addon!)}`; }

  /** Tells the factory the product's team when it changed. Answers what is wrong, or ''. Never throws. */
  async sync(auth: { sessionId: string }, productId: string, force = false): Promise<string> {
    if (!this.o.addon || !auth.sessionId) return '';
    // One at a time for a product: two at once could each make a team.
    const job = (this.going.get(productId) ?? Promise.resolve()).then(() => this.tell(auth.sessionId, productId, force)).catch((e: unknown) => {
      console.log(`The team of ${productId} was not set (${e instanceof Error ? e.message : String(e)})`);
      return 'The portal could not set up the product\'s team. Try again in a moment.';
    });
    this.going.set(productId, job);
    const problem = await job;
    if (this.going.get(productId) === job) this.going.delete(productId);
    return problem;
  }

  private async tell(sessionId: string, productId: string, force: boolean): Promise<string> {
    const product = await this.o.registry.get(productId);
    if (!product) return '';
    const body = teamBody(product);
    const told = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    const was = product.factoryTeam;
    if (!force && was?.id && was.told === told && !was.problem) return '';
    let id = was?.id ?? '';
    let answer: Answer | null = null;
    for (const next of await this.ids(product)) {
      const put = (b: unknown) => this.o.send(sessionId, 'PUT', `${this.path}/teams/${next}`, b);
      answer = await put(body);
      // The team comes first: a repo that GitHub does not show yet must not keep the product without one.
      const repos = isRepoProblem(answer);
      if (repos) {
        const { repositories: _later, ...rest } = body;
        const first = await put(rest);
        if (first && done(first)) {
          const problem = sayProblem(answer);
          await this.o.registry.recordFactoryTeam(productId, { id: next, problem });
          return problem;
        }
        answer = first;
      }
      if (answer && done(answer)) {
        if (answer.status === 201) this.paused = undefined;
        // After a restart, what the other products have says what the approval covers.
        const cody = this.cody ?? (await this.o.registry.list()).some((p) => p.factoryTeam?.cody);
        await this.o.registry.recordFactoryTeam(productId, { id: next, told, ...(cody ? { cody: true } : {}) });
        return '';
      }
      // A deleted team's id is never used again, and one an admin made is not ours: the product gets another.
      const code = codeOf(answer);
      if (code === 'new_teams_paused') this.paused = String(rec((answer as FactoryAnswer).body).pausedSince ?? new Date().toISOString());
      if (code !== 'team_id_used' && code !== 'team_exists') break;
      if (code === 'team_id_used') await this.o.send(sessionId, 'DELETE', `${this.path}/teams/${next}`);
      id = '';
    }
    const problem = sayProblem(answer);
    // Before any product has a team, that this one has none is no problem of its people: it works as it always did.
    const kept = problem && (id || codeOf(answer) === 'new_teams_paused' || await this.used()) ? problem : '';
    if (was || kept) await this.o.registry.recordFactoryTeam(productId, { ...(id ? { id } : {}), ...(id && was?.told ? { told: was.told } : {}), ...(kept ? { problem: kept } : {}) });
    return problem;
  }

  /** The ids this product may have: its own first. None that is, or would be, another product's. */
  private async ids(product: Product): Promise<string[]> {
    const others = (await this.o.registry.list()).filter((p) => p.productId !== product.productId);
    const taken = new Set(others.flatMap((p) => [teamId(p.productId), p.factoryTeam?.id]));
    const own = Array.from({ length: 5 }, (_, i) => teamId(product.productId + (i ? `-${i + 1}` : '')));
    return [...new Set([...(product.factoryTeam?.id ? [product.factoryTeam.id] : []), ...own])].filter((id) => !taken.has(id));
  }

  /** Products have teams on this factory. */
  private async used(): Promise<boolean> { return (await this.o.registry.list()).some((p) => p.factoryTeam?.id); }

  async forJob(auth: FlowRunAuthorization, productId: string): Promise<TeamForJob> {
    await this.sync(auth, productId);
    const product = await this.o.registry.get(productId);
    const { id, problem } = product?.factoryTeam ?? {};
    if (id) return { teamId: id };
    // Where products have teams, a new product does not begin outside of one. One that is under way goes on.
    return problem && !product!.flowRun?.runId ? { wait: problem } : {};
  }

  async tellAgain(auth: FlowRunAuthorization, productId: string): Promise<boolean> {
    await this.sync(auth, productId, true);
    const team = (await this.o.registry.get(productId))?.factoryTeam;
    return Boolean(team?.id && !team.problem);
  }

  /** For a job that no person starts: the team as it is known. */
  async known(productId: string): Promise<string | undefined> {
    return (await this.o.registry.get(productId))?.factoryTeam?.id;
  }

  /** What an admin sees in fleet setup. */
  async view(session: PortalSession): Promise<SetupApprovalView> {
    const none = (state: SetupApprovalView['state'], message: string): SetupApprovalView => ({ state, message, perDay: NEW_PRODUCTS_PER_DAY, missing: [], cody: false, agents: [] });
    if (!this.o.addon) return none('not-an-addon', 'The factory did not install this portal, so it cannot make a team for each product.');
    const [answer, found] = await Promise.all([this.o.send(session.id, 'GET', `${this.path}/setup-approval`), this.o.agents(session)]);
    if (!answer || answer.status === 0) return none('unread', 'The factory did not answer. Try again in a moment.');
    if (answer.status === 404 && codeOf(answer) !== 'addon_not_installed') return none('too-old', `This factory cannot do this yet. A factory admin updates the factory first. ${WITHOUT}`);
    if (answer.status !== 200) return none('unread', `The factory did not show the approval (HTTP ${answer.status}). ${answer.status === 403 ? 'It takes a factory admin.' : 'Try again in a moment.'}`);
    if ('problem' in found) return none('unread', found.problem);
    const body = rec(answer.body);
    this.heard(body);
    const approval = body.approval ? rec(body.approval) : undefined;
    const fresh = rec(body.newTeams);
    const products = await this.o.registry.list();
    const agents = asked(found.agents);
    const covered = approval && agents.every((a) => (Array.isArray(approval.agents) ? approval.agents.map(rec) : []).some((b) => b.agent === a.agent && b.serveTeams === true && Boolean(b.hookTeams) === Boolean(a.hookTeams) && a.workflows.every((w) => Array.isArray(b.workflows) && b.workflows.includes(w))));
    const missing = products.filter((p) => !p.factoryTeam?.id || p.factoryTeam.problem).map((p) => `${p.name}${p.factoryTeam?.problem ? `: ${p.factoryTeam.problem}` : ''}`);
    if (approval && !missing.length && await this.forgetful(session, found.agents)) missing.push('Flo and Archie do not remember their products yet');
    const paused = typeof fresh.pausedSince === 'string' ? { pausedSince: fresh.pausedSince } : {};
    return {
      state: covered ? 'approved' : 'none', message: approval && !coversCody(approval) ? NO_CODY : '', missing: approval ? missing : [], cody: Boolean(approval && coversCody(approval)),
      // Those that are here already come at once when an admin approves; that is no surprise.
      perDay: typeof approval?.newTeamsPerDay === 'number' ? approval.newTeamsPerDay : Math.min(MOST_PER_DAY, Math.max(NEW_PRODUCTS_PER_DAY, products.length)),
      ...(typeof approval?.approvedBy === 'string' ? { approvedBy: approval.approvedBy } : {}), ...(typeof approval?.approvedAt === 'string' ? { approvedAt: approval.approvedAt } : {}),
      ...(typeof fresh.addedLast24Hours === 'number' ? { addedToday: fresh.addedLast24Hours } : {}), ...paused,
      agents: agents.map((a) => ({ agent: a.agent, jobs: a.workflows, ...(a.agent === codyOf(found.agents) ? { repos: true as const } : {}) })),
    };
  }

  /** The admin approves, and every product that is there gets its team at once. */
  async approve(session: PortalSession, perDay: unknown): Promise<{ status: number; message: string }> {
    if (!this.o.addon) return { status: 409, message: (await this.view(session)).message };
    if (!Number.isInteger(perDay) || (perDay as number) < 1 || (perDay as number) > MOST_PER_DAY) return { status: 400, message: `Choose a whole number from 1 to ${MOST_PER_DAY}.` };
    const found = await this.o.agents(session);
    if ('problem' in found) return { status: 502, message: found.problem };
    const cody = codyOf(found.agents);
    const agents = asked(found.agents);
    const put = (b: unknown) => this.o.send(session.id, 'PUT', `${this.path}/setup-approval`, { teamPrefix: PREFIX, newTeamsPerDay: perDay, agents: b });
    let answer = await put(agents.map((a) => (a.agent === cody ? { ...a, workspace: true } : a)));
    // A factory that does not know this yet refuses all of it. The rest is approved, and Cody's repos stay as they were.
    if (codeOf(answer) === 'invalid_approval') answer = await put(agents);
    if (!answer || !done(answer)) return { status: 502, message: adminProblem(answer) };
    this.heard(rec((answer as FactoryAnswer).body));
    const got = await this.finish(session, found.agents);
    if (!this.cody) return got;
    // The repos count only for an agent that has a workspace, and only an admin gives one: now, before the first product too.
    const workspace = await allowWorkspace(async (method, path, body) => ({ body: {}, ...(await this.o.send(session.id, method, path, body) ?? { status: 0 }) }), cody, []);
    return workspace.state === 'ready' ? got : { ...got, message: `${got.message} Cody cannot build yet: ${workspace.detail}.` };
  }

  /** Teams for the products without one, and then memory for Flo and Archie: never before, or products without a team would share it. */
  private async finish(session: PortalSession, agents: Array<{ role: string; id: string }>): Promise<{ status: number; message: string }> {
    const why = new Map<string, string>();
    for (const p of await this.o.registry.list()) why.set(p.productId, await this.sync({ sessionId: session.id }, p.productId, true));
    const left = (await this.o.registry.list()).filter((p) => !p.factoryTeam?.id);
    if (left.length) return { status: 200, message: `Approved. ${left.length === 1 ? 'One product has' : `${left.length} products have`} no team yet: ${left.slice(0, 5).map((p) => `${p.name} (${why.get(p.productId) || 'the factory made none'})`).join('; ')}${left.length > 5 ? '; and more' : ''}. Flo and Archie remember their products once each product has its team.` };
    for (const role of REMEMBER) {
      const id = agents.find((a) => a.role === role)!.id;
      const put = await this.o.send(session.id, 'PUT', `/api/v1/agents/${encodeURIComponent(id)}/settings`, { memory: { archetype: 'team-member' } });
      if (!put || !done(put)) return { status: 502, message: `Approved, and each product has its team. ${id} does not remember its products yet: the factory did not take that${put?.status ? ` (HTTP ${put.status})` : ''}. Press Approve again.` };
    }
    return { status: 200, message: `Approved. Each product has its own team, and new products get theirs without an admin.${this.cody ? '' : ` ${NO_CODY}`}` };
  }

  private async forgetful(session: PortalSession, agents: Array<{ role: string; id: string }>): Promise<boolean> {
    const got = await Promise.all(REMEMBER.map((role) => this.o.send(session.id, 'GET', `/api/v1/agents/${encodeURIComponent(agents.find((a) => a.role === role)!.id)}/settings`)));
    return got.some((g) => g?.status === 200 && rec(rec(rec((g as FactoryAnswer).body).settings).memory).archetype !== 'team-member');
  }

  /** After too many new products in a day: an admin switches them on again, and those that waited get their team. */
  async resume(session: PortalSession): Promise<{ status: number; message: string }> {
    const answer = this.o.addon ? await this.o.send(session.id, 'POST', `${this.path}/setup-approval/resume`) : null;
    if (!answer || !done(answer)) return { status: 502, message: adminProblem(answer) };
    this.paused = undefined;
    const found = await this.o.agents(session);
    if ('problem' in found) return { status: 502, message: `New products are switched on again. ${found.problem}` };
    const got = await this.finish(session, found.agents);
    return { ...got, message: got.message.replace(/^Approved\./, 'New products are switched on again.') };
  }

  async withdraw(session: PortalSession): Promise<{ status: number; message: string }> {
    const answer = this.o.addon ? await this.o.send(session.id, 'DELETE', `${this.path}/setup-approval`) : null;
    if (!answer || !done(answer)) return { status: 502, message: adminProblem(answer) };
    return { status: 200, message: 'Withdrawn. Products that have their team keep it, with their agents and jobs. A new product, or another repo for one that is there, waits until a fleet admin approves again.' };
  }

  async item(session: PortalSession): Promise<ReadinessItem | undefined> {
    const v = await this.view(session);
    if (v.state === 'not-an-addon') return undefined;
    const item = (state: ReadinessItem['state'], detail: string, canAllow = false): ReadinessItem => ({ id: 'setup-approval', label: 'Each product has its own team', state, detail, ...(canAllow ? { canAllow: true as const } : {}) });
    if (v.state === 'unread') return item('not-checked', `Not checked: ${v.message}`);
    if (v.state === 'too-old') return item('not-ready', `Not ready: ${v.message}`);
    if (v.pausedSince) return item('not-ready', `Paused: more new products were added within 24 hours than you said is normal (${v.perDay}), so new ones wait since ${v.pausedSince.slice(0, 16).replace('T', ' ')} UTC. Products that are there go on. Look at what was added, then switch new products on again.`, true);
    if (v.state === 'none') return item('not-ready', `Not ready: a fleet admin approves once that the portal gives each product its own team on the factory. ${WITHOUT}`, true);
    if (v.missing.length) return item('not-ready', `Not ready: ${v.missing.slice(0, 5).join('; ')}${v.missing.length > 5 ? `; and ${v.missing.length - 5} more` : ''}. Approve again to finish it.`, true);
    return item('ready', `Ready: approved${v.approvedBy ? ` by ${v.approvedBy}` : ''}. Products do not wait for each other, and what an agent learns for one is not known to another. ${v.cody ? 'A new product needs no admin for this, nor for the repos Cody works in.' : `A new product needs no admin for this. ${NO_CODY}`}`, true);
  }
}

const codyOf = (agents: Array<{ role: string; id: string }>): string => agents.find((a) => a.role === 'cody')!.id;
const coversCody = (approval: Record<string, unknown>): boolean => Array.isArray(approval.agents) && approval.agents.some((a) => rec(a).workspace === true);

/** What the admin approves: all six serve each product's team, because a job in a team can only wake agents that serve it. */
const asked = (agents: Array<{ role: string; id: string }>) => agents.map(({ role, id }) => ({
  agent: id, serveTeams: true, workflows: role in WORKFLOWS ? [WORKFLOWS[role as keyof typeof WORKFLOWS].split('/').at(-1)!] : [],
  // Only the portal has the secret of Flo's webhook. Thanos's is in the cloud of every product, so whoever has it must not choose a team.
  ...(role === 'flow' ? { hookTeams: true } : {}),
}));

/** `fleet-<product id>`, cut where the factory takes no longer id. */
export function teamId(productId: string): string {
  const id = PREFIX + productId;
  return id.length <= 64 ? id : `${id.slice(0, 55)}-${createHash('sha256').update(productId).digest('hex').slice(0, 8)}`;
}

/** The people on the product team, and who added the product: that person starts its first job, also when somebody else leads it. */
function teamBody(p: Product): { name: string; members: string[]; repositories: string[] } {
  const people = [...p.team.map((m) => m.id), p.owner].filter((id): id is string => typeof id === 'string' && /^(user|group):/.test(id));
  return { name: p.name, members: [...new Set(people)].sort(), repositories: [...p.repos].sort() };
}

const done = (a: Answer): boolean => a.status >= 200 && a.status < 300;
const codeOf = (a: Answer | null): string => { const e = rec((a as FactoryAnswer | null)?.body).error; return typeof e === 'string' ? e : ''; };
const REPO_PROBLEMS = ['repository_not_reachable', 'default_branch_not_supported', 'github_unavailable'];
const isRepoProblem = (a: Answer | null): boolean => REPO_PROBLEMS.includes(codeOf(a));

/** Why the product's team is not as it should be, for its people. Empty when this factory makes no teams for the portal at all. */
function sayProblem(a: Answer | null): string {
  if (!a) return '';
  const code = codeOf(a);
  const repo = rec((a as FactoryAnswer).body).repository;
  switch (code) {
    case 'setup_not_approved': case 'team_outside_approval': return `A fleet admin has to approve product setup again before a new product or another repo can be added. ${APPROVE}.`;
    case 'new_teams_paused': return 'New products are paused, because more were added within a day than is normal. The portal shows this to the fleet admins on every page, and one of them switches new products on again. Then try again.';
    case 'not_your_team': return 'Only someone on this product\'s team, or a fleet admin, can change its team on the factory.';
    case 'agent_full': return 'The factory has no room for another product. A factory admin has to look at it.';
    case 'repository_not_reachable': return `The fleet's GitHub Apps cannot reach ${typeof repo === 'string' ? repo : 'the repo'} yet, so Tessa and Thanos cannot start their jobs there. Add the apps to the repo.`;
    case 'default_branch_not_supported': return `Tessa and Thanos cannot start jobs on the default branch of ${typeof repo === 'string' ? repo : 'the repo'}. Give it a plain name, such as main.`;
    case 'github_unavailable': return 'GitHub did not answer, so it is not known yet whether Tessa and Thanos can start their jobs in the repo. The portal tries again.';
    // The portal is older or newer than what it may do here: nobody on the team can change that, and the product works as before.
    case 'addon_sign_in_required': case 'addon_not_installed': return '';
  }
  if (a.status === 404) return '';
  if (a.status === 401 || code === 'insufficient_scope') return 'Your factory sign-in does not cover this. Sign out and in again.';
  return `The factory did not set up the product's team${a.status ? ` (HTTP ${a.status}${code ? `, ${code}` : ''})` : ', because it did not answer'}. Try again in a moment.`;
}

function adminProblem(a: Answer | null): string {
  if (!a) return 'The portal has no factory sign-in for you. Sign in with the Agent Factory, then try again.';
  const code = codeOf(a);
  if (a.status === 401 || a.status === 403) return 'The factory did not let you do this. It takes a factory admin who may set policy, keep teams and manage add-ons.';
  if (a.status === 404 && code !== 'addon_not_installed') return 'This factory cannot do this yet. A factory admin updates the factory first.';
  return `The factory did not do it${a.status ? ` (HTTP ${a.status}${code ? `, ${code}` : ''})` : ', because it did not answer'}. Nothing is known to have changed; try again.`;
}
