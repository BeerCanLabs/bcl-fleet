// Each product has its own team on the factory (docs/factory-teams.md). A job that is for that team keeps its memory apart from every
// other product's, and does not wait for them. A fleet admin approves once, on the factory, that the portal makes these teams; after
// that people do it with their own sign-in. The only place that calls the factory about the approval and the teams.

import { whyStatus } from '../answer-status.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { WORKFLOWS } from '../../../thanos/src/agent-workflows.ts';
import { allowWorkspace } from '../../../access/workspace-policy.ts';
import { writeDataFileSync } from '../data-folder-write.ts';
import { parseDataFile } from '../kept-file.ts';
import type { InMemoryProductRegistry, Product } from '../registry/product.ts';
import type { PortalSession } from '../session.ts';
import { productMembers } from '../intake/access.ts';
import { Deadline } from './shared-reads.ts';
import { rec, type FactoryAnswer, type NoFactoryAnswer } from './factory-client.ts';
import type { FlowRunAuthorization } from './flow-run.ts';
import type { ReadinessItem } from './guided.ts';

const PREFIX = 'fleet-';
const FILE = 'product-teams.json';
export const NEW_PRODUCTS_PER_DAY = 20;
const MOST_PER_DAY = 500; // the factory takes no more
/** Agents that remember a product from one job to the next. The others start each job with nothing. */
const REMEMBER = ['flow', 'archie'] as const;
const WITHOUT = 'Until then agents do a product\'s work without its own team: they remember nothing between jobs, and Flo, Archie and Thanos do one job at a time.';
const NO_CODY = 'This factory does not include the repos Cody works in: an admin still allows those for each product. After the factory is updated, press Approve again.';
/** After an approval that was withdrawn: what is there keeps working, and nothing new comes. */
const WITHDRAWN = 'Products that have their team keep it, with their agents, jobs and memory, and the portal goes on waking Flo for them. A new product waits until a fleet admin approves, and so does another repo or another person for one that is there.';
const APPROVE = 'A fleet admin approves it in fleet setup, under "Each product has its own team"';

/** Refusals that hold for what is new in a request, and not for taking somebody or a repo off. */
const ONLY_REMOVALS = ['setup_not_approved', 'team_outside_approval', 'agent_unavailable'];
const LOST = 'The product\'s team on the factory is gone. The next time someone on the product team starts Flo or Archie, the portal makes a new one.';

const NOT_YOURS = 'Only someone on this product\'s team, or a fleet admin, can change its team on the factory.';

type Done = { status: number; message: string };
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
  /** The products with work under way that began without a team. The agents in it wake each other without one. */
  underWay?: () => Promise<string[]>;
  /** The open session of this person, where the portal finishes by itself what they approved (`goOn`). Not given where no regular round runs. */
  signedIn?: (principal: string) => PortalSession | null | undefined;
  /** Where what is known about the approval survives a restart of the portal. */
  dataDir?: string;
  /** How long an admin's request waits for the teams of the products that are there, before the page shows how far it is. */
  waitMs?: number;
}

/** What a job is started with: the product's team, none, or why it has to wait. */
export interface TeamForJob { teamId?: string; wait?: string }
export interface TeamSource {
  forJob(auth: FlowRunAuthorization, productId: string): Promise<TeamForJob>;
  /** The factory refused the team: tell it again who is in it. Answers the team to ask with now, or what is wrong. */
  tellAgain(auth: FlowRunAuthorization, productId: string): Promise<TeamForJob>;
}

/** One start of a job for a product's team: with which team, and why not when the factory refuses it. */
export class TeamStart {
  teamId?: string;
  wait?: string;
  private readonly tellAgain: () => Promise<TeamForJob>;
  private constructor(team: TeamForJob, tellAgain: () => Promise<TeamForJob>) {
    this.teamId = team.teamId;
    this.wait = team.wait;
    this.tellAgain = tellAgain;
  }

  static async of(teams: TeamSource | undefined, auth: FlowRunAuthorization, productId: string): Promise<TeamStart> {
    return new TeamStart(await teams?.forJob(auth, productId) ?? {}, async () => await teams?.tellAgain(auth, productId) ?? {});
  }

  /** When the factory refuses the team, it is told the team as it is now, once, and asked again, with the new team when there is one. */
  async send(post: (team: { teamId?: string }) => Promise<Answer>): Promise<Answer> {
    const ask = () => post(this.teamId ? { teamId: this.teamId } : {});
    const first = await ask();
    if (first.status !== 403 || !isTeamRefusal((first as FactoryAnswer).body)) return first;
    const now = await this.tellAgain();
    this.wait = now.wait;
    if (!now.teamId) return first;
    this.teamId = now.teamId;
    return ask();
  }

  /** The factory's word for a refused start that is about the team, in words for a person. */
  refusal(body: unknown, who: string, again: string): string | undefined {
    if (!isTeamRefusal(body)) return undefined;
    if (this.wait && !this.wait.startsWith(NOT_YOURS)) return this.wait;
    if (rec(body).error === 'team_not_allowed') return `You are not on this product's team, so the factory does not let you start ${who} for it. Ask someone on the team to ${again}, or the product owner to add you.`;
    return `${who} may not work for this product yet. ${APPROVE}; then ${again}.`;
  }
}
const isTeamRefusal = (body: unknown): boolean => ['team_not_allowed', 'agent_does_not_serve_team'].includes(String(rec(body).error));

export interface SetupApprovalView {
  state: 'none' | 'approved' | 'too-old' | 'not-an-addon' | 'unread';
  message: string;
  perDay: number;
  approvedBy?: string;
  approvedAt?: string;
  addedToday?: number;
  pausedSince?: string;
  /** What is not finished yet, a sentence without its end each: products without their team, or without the memory that belongs to it. */
  missing: string[];
  /** Nobody has to press anything for what is missing: the portal goes on by itself, now or when the work that is under way has ended. */
  later?: true;
  /** The approval covers the repos Cody works in. */
  cody: boolean;
  agents: Array<{ agent: string; jobs: string[]; repos?: true }>;
  /** The products that are there are getting their team now. */
  going?: { done: number; total: number };
}

export class ProductTeams implements TeamSource {
  private readonly o: ProductTeamsOptions;
  private readonly going = new Map<string, Promise<unknown>>();
  /** Whether there is an approval, as last heard. */
  private approved = false;
  /** `given`: an admin approved once, so a product does not begin without a team, also after a withdrawal. `memoryWaits`: Flo and Archie do not remember yet. `by`: who approved. `memoryOn`: they remembered once, so whoever switched it off later meant it. Not known in a file of an older portal: then a person decides. */
  private kept: { given?: boolean; memoryWaits?: boolean; by?: string; memoryOn?: boolean } = {};
  /** The last round could not finish what was approved: not again before this time, and a person can press Approve meanwhile. */
  private stuckUntil = 0;
  /** Products whose first job waits, because the factory did not say whether they get a team. */
  private readonly unsure = new Map<string, string>();
  /** The work after an approval, while it goes on. */
  private filling?: { done: number; total: number; stop: boolean; end: Promise<Done> };
  /** Since when new products are paused, as last heard, and when that was asked. */
  private paused: string | undefined;
  private asked = 0;
  constructor(o: ProductTeamsOptions) {
    this.o = o;
    if (!o.dataDir) return;
    const file = join(o.dataDir, FILE);
    try { this.kept = rec(parseDataFile(readFileSync(file, 'utf8'), file)); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private keep(more: ProductTeams['kept']): void {
    const next = { ...this.kept, ...more };
    if (isDeepStrictEqual(next, this.kept)) return;
    this.kept = next;
    if (!this.o.dataDir) return;
    // The factory did what was asked. A disk that takes nothing now must not make that look like a failure.
    try { writeDataFileSync(join(this.o.dataDir, FILE), JSON.stringify(next, null, 2)); } catch (e) { console.log(`${FILE} was not written (${e instanceof Error ? e.message : String(e)})`); }
  }

  /** The one who approved, while they are signed in: what they approved is finished with their rights, and with nobody else's. */
  private approver(): PortalSession | null {
    return (this.kept.by && Date.now() >= this.stuckUntil && this.o.signedIn?.(this.kept.by)) || null;
  }

  /** The memory was approved and never switched on, as far as is known for sure, so it is switched on without asking again. */
  private get memoryByItself(): boolean { return Boolean(this.o.signedIn) && this.kept.memoryOn === false; }

  /** Why what was approved may not go on now, by the approval as the factory has it at this moment. '' when it may. `by`: only an approval of this admin counts. */
  private async mayNot(session: PortalSession, agents: Array<{ role: string; id: string }>, by?: string): Promise<string> {
    const answer = await this.o.send(session.id, 'GET', `${this.path}/setup-approval`);
    if (answer?.status !== 200) return answer?.status ? `the factory did not show the approval (HTTP ${answer.status})` : 'the factory did not answer';
    const body = rec((answer as FactoryAnswer).body);
    this.heard(body);
    if (!this.approved) return 'the approval was withdrawn';
    if (this.paused) return 'new products are paused';
    if (!covers(rec(body.approval), agents)) return 'the approval does not cover all that the portal needs';
    return by && this.kept.by !== by ? 'somebody else has approved since' : '';
  }

  /**
   * Finishes what an admin approved, for the regular round: a team for each product that began before products had teams, and then the
   * memory. A product whose team the factory refused is left to a person: an admin's rights could pass a limit that is meant for its people.
   */
  async goOn(): Promise<void> {
    const session = this.o.addon && !this.filling && !this.paused ? this.approver() : null;
    if (!session) return;
    const products = await this.o.registry.list();
    const old = products.filter((p) => !p.factoryTeam && !products.some((o) => o !== p && o.repos.some((r) => has(p.repos, r))));
    if (!old.length && (!this.memoryByItself || products.some((p) => !p.factoryTeam?.id) || await this.noMemory())) return;
    const stuck = (why: string): void => {
      this.stuckUntil = Date.now() + 10 * 60_000;
      console.log(`What was approved for the products' teams is not finished yet: ${why}`);
    };
    const found = await this.o.agents(session);
    if ('problem' in found) return stuck(found.problem);
    const no = await this.mayNot(session, found.agents, session.principal);
    if (no) return stuck(no);
    await this.fill(async (step) => {
      const got = await this.finish(session, found.agents, true, step, { only: old.map((p) => p.productId), memory: this.memoryByItself });
      if (got.status !== 200 || (await this.o.registry.list()).some((p) => old.some((o) => o.productId === p.productId) && !p.factoryTeam?.id)) stuck(got.message);
      return got;
    });
  }

  /** The work that kept Flo and Archie from remembering has ended, and the portal cannot switch it on by itself: the admin who approved is not signed in. */
  async memoryDue(): Promise<boolean> {
    return this.approved && Boolean(this.kept.memoryWaits) && !this.filling && !this.paused && !(this.memoryByItself && this.approver())
      && (await this.o.registry.list()).every((p) => p.factoryTeam?.id) && !await this.noMemory();
  }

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

  private forgetBy(): void { if (this.kept.by) this.keep({ by: undefined }); }

  private heard(body: Record<string, unknown>): void {
    const since = rec(body.newTeams).pausedSince;
    this.paused = typeof since === 'string' ? since : undefined;
    this.approved = Boolean(body.approval);
    const by = rec(body.approval).approvedBy;
    if (this.approved) this.keep({ given: true, ...(typeof by === 'string' ? { by } : {}) });
    else this.forgetBy();
    this.asked = Date.now();
  }

  /** The repos Cody may work in because their product has its team. The others an admin allows one by one. */
  async codyRepos(): Promise<string[]> {
    return (await this.o.registry.list()).flatMap((p) => p.repos.filter((r) => p.factoryTeam?.id && has(p.factoryTeam.workspaces ?? [], r)));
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
    let had = was?.has;
    let workspaces = was?.workspaces;
    let jobs = was?.jobs;
    let answer: Answer | null = null;
    let problem = '';
    for (const next of await this.ids(product)) {
      const put = async (b: { name?: string; members: string[]; repositories?: string[] }): Promise<Answer | null> => {
        const said = await this.o.send(sessionId, 'PUT', `${this.path}/teams/${next}`, b);
        if (!said || !done(said)) return said;
        if (said.status === 201) this.paused = undefined;
        id = next;
        had = { members: b.members, repositories: b.repositories ?? had?.repositories ?? [] };
        const open = teamOf(said).workspaces;
        jobs = jobsOf(teamOf(said).ciJobs) ?? jobs;
        if (Array.isArray(open)) workspaces = [...new Set(open.map((w) => String(rec(w).repository)))];
        return said;
      };
      answer = await put(body);
      problem = sayProblem(answer);
      if (isRepoProblem(answer)) {
        // The team comes first: a repo that GitHub does not show yet must not keep the product without one, nor keep somebody in it.
        const { repositories, ...people } = body;
        const kept = had?.repositories.filter((r) => has(repositories, r));
        let first = kept && kept.length < had!.repositories.length ? await put({ ...people, repositories: kept }) : null;
        if (!first || isRepoProblem(first)) first = await put(people);
        if (!first || !done(first)) problem = sayProblem(answer = first);
      } else if (had && ONLY_REMOVALS.includes(codeOf(answer))) {
        // Nothing new may be added now. Taking somebody or a repo off never waits.
        const less = { members: had.members.filter((m) => body.members.includes(m)), repositories: had.repositories.filter((r) => has(body.repositories, r)) };
        if (less.members.length + less.repositories.length < had.members.length + had.repositories.length) {
          const off = await put(less);
          // The factory leaves no team without people, unless an admin asks. A repo that left goes all the same.
          if (codeOf(off) === 'last_member' && less.repositories.length < had.repositories.length) await put({ members: had.members, repositories: less.repositories });
        }
      }
      // A deleted team's id is never used again, and one an admin made is not ours: the product gets another.
      const code = codeOf(answer);
      if (code === 'new_teams_paused') this.paused = String(rec((answer as FactoryAnswer).body).pausedSince ?? new Date().toISOString());
      if (code !== 'team_id_used' && code !== 'team_exists') break;
      if (code === 'team_id_used') await this.o.send(sessionId, 'DELETE', `${this.path}/teams/${next}`);
      id = '';
      ({ had, workspaces, jobs } = {} as { had?: typeof had; workspaces?: typeof workspaces; jobs?: typeof jobs });
    }
    const took = Boolean(answer && done(answer));
    // Some refusals are not a product's problem. That the factory still has who left, or not who came, is one.
    if (!problem && id && !took) problem = was?.told !== told ? UNSENT : was?.problem ?? '';
    // Whoever left and is on the team still can start its jobs, and the people of the product have to know.
    const gone = problem && id && answerCame(answer) ? (had?.members ?? []).filter((m) => !body.members.includes(m)) : [];
    const still = `${gone.join(', ')} still ${gone.length === 1 ? 'has' : 'have'} access`;
    // The portal tells the factory again by itself. Otherwise an admin has to do something first.
    if (gone.length && !problem.startsWith(UNSENT)) problem += ` ${still} until a fleet admin approves again or removes the team.`;
    else if (gone.length && problem === UNSENT) problem += ` ${still} until then.`;
    if (!problem && id && took) {
      this.unsure.delete(productId);
      await this.o.registry.recordFactoryTeam(productId, { id, told, has: had, ...(workspaces ? { workspaces } : {}), ...(jobs ? { jobs } : {}) });
      return '';
    }
    const inUse = this.kept.given || await this.used();
    // Without an answer nobody knows whether the product gets a team, so its first job waits for one.
    if (!id && !answerCame(answer)) this.unsure.set(productId, problem); else this.unsure.delete(productId);
    // Before any product has a team, that this one has none is no problem of its people: it works as it always did.
    const kept = problem && (id || codeOf(answer) === 'new_teams_paused' || inUse) ? problem : '';
    if (was || kept) {
      await this.o.registry.recordFactoryTeam(productId, {
        ...(id ? { id, ...(was?.told ? { told: was.told } : {}), ...(had ? { has: had } : {}), ...(workspaces ? { workspaces } : {}), ...(jobs ? { jobs } : {}) } : {}),
        ...(!id && (was?.id || was?.lost) ? { lost: true as const } : {}), ...(kept ? { problem: kept } : {}),
      });
    }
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
    const team = product?.factoryTeam;
    if (team?.id) return { teamId: team.id };
    if (team?.lost) return { wait: team.problem ?? LOST };
    // Where products have teams, a new product does not begin outside of one. One that is under way goes on.
    const wait = team?.problem ?? this.unsure.get(productId);
    return wait && !product!.flowRun?.runId ? { wait } : {};
  }

  async tellAgain(auth: FlowRunAuthorization, productId: string): Promise<TeamForJob> {
    const before = (await this.o.registry.get(productId))?.factoryTeam;
    const problem = await this.sync(auth, productId, true);
    const team = (await this.o.registry.get(productId))?.factoryTeam;
    // The factory took what is new about the team: a new one, or other people while a repo still has to wait.
    if (team?.id && (!problem || team.id !== before?.id || !isDeepStrictEqual(team.has, before?.has))) return { teamId: team.id };
    return { wait: problem || LOST };
  }

  /** For a job that no person starts: the team as it is known. One whose team is gone waits for a person, who gets it another. */
  async known(productId: string): Promise<TeamForJob> {
    const team = (await this.o.registry.get(productId))?.factoryTeam;
    return team?.id ? { teamId: team.id } : team?.lost ? { wait: LOST } : {};
  }

  /** What an admin sees in fleet setup. */
  async view(session: PortalSession): Promise<SetupApprovalView> {
    const none = (state: 'too-old' | 'not-an-addon' | 'unread', message: string): SetupApprovalView => ({ state, message, perDay: NEW_PRODUCTS_PER_DAY, missing: [], cody: false, agents: [] });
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
    const covered = approval && covers(approval, found.agents);
    const missing = products.filter((p) => !p.factoryTeam?.id || p.factoryTeam.problem).map((p) => (p.factoryTeam?.problem ? `${p.name}: ${p.factoryTeam.problem.replace(/\.$/, '')}` : `${p.name} has no team on the factory yet`));
    // The portal goes on by itself when each of them began before products had teams, and the one who approved is signed in.
    let later = products.every((p) => p.factoryTeam?.id ? !p.factoryTeam.problem : !p.factoryTeam) && Boolean(this.approver());
    const forgets = Boolean(approval) && !missing.length && !this.filling && await this.forgetful(session, found.agents);
    if (forgets !== undefined && approval && !missing.length && !this.filling) this.keep({ memoryWaits: forgets, ...(forgets ? {} : { memoryOn: true }) });
    if (forgets === undefined) missing.push(NOT_READ);
    const waits = forgets ? await this.noMemory() : '';
    if (forgets) later = Boolean(waits) || (this.memoryByItself && Boolean(this.approver()));
    if (forgets) missing.push(waits || 'Flo and Archie do not remember their products yet');
    const teams = products.some((p) => p.factoryTeam?.id) || Boolean(this.kept.given);
    const paused = typeof fresh.pausedSince === 'string' ? { pausedSince: fresh.pausedSince } : {};
    return {
      state: covered ? 'approved' : 'none', message: !approval ? (teams ? `There is no approval now. ${WITHDRAWN}` : '') : coversCody(approval) ? '' : NO_CODY, missing: approval ? missing : [], ...(approval && missing.length && later ? { later: true as const } : {}), cody: Boolean(approval && coversCody(approval)),
      perDay: typeof approval?.newTeamsPerDay === 'number' ? approval.newTeamsPerDay : NEW_PRODUCTS_PER_DAY,
      ...(this.filling ? { going: { done: this.filling.done, total: this.filling.total } } : {}),
      ...(typeof approval?.approvedBy === 'string' ? { approvedBy: approval.approvedBy } : {}), ...(typeof approval?.approvedAt === 'string' ? { approvedAt: approval.approvedAt } : {}),
      ...(typeof fresh.addedLast24Hours === 'number' ? { addedToday: fresh.addedLast24Hours } : {}), ...paused,
      agents: agents.map((a) => ({ agent: a.agent, jobs: a.workflows, ...(a.agent === codyOf(found.agents) ? { repos: true as const } : {}) })),
    };
  }

  /** The admin approves, and every product that is there gets its team at once. */
  async approve(session: PortalSession, perDay: unknown): Promise<Done> {
    if (!this.o.addon) return { status: 409, message: (await this.view(session)).message };
    if (!Number.isInteger(perDay) || (perDay as number) < 1 || (perDay as number) > MOST_PER_DAY) return { status: 400, message: `Choose a whole number from 1 to ${MOST_PER_DAY}.` };
    if (this.filling) return this.progress();
    const found = await this.o.agents(session);
    if ('problem' in found) return refusedBy(found.problem);
    const cody = codyOf(found.agents);
    let agents: unknown[] = asked(found.agents).map((a) => (a.agent === cody ? { ...a, workspace: true } : a));
    const put = () => this.o.send(session.id, 'PUT', `${this.path}/setup-approval`, { teamPrefix: PREFIX, newTeamsPerDay: perDay, agents });
    let answer = await put();
    // A factory that does not know this yet refuses all of it. The rest is approved, and Cody's repos stay as they were.
    if (codeOf(answer) === 'invalid_approval') {
      agents = asked(found.agents);
      answer = await put();
    }
    if (!answer || !done(answer)) return refusedBy(adminProblem(answer));
    this.heard(rec((answer as FactoryAnswer).body));
    this.keep({ memoryOn: false });
    this.stuckUntil = 0;
    const covers = coversCody(rec(rec((answer as FactoryAnswer).body).approval));
    return this.fill(async (step) => {
      let got = await this.finish(session, found.agents, covers, step);
      if (!covers) return got;
      // The repos count only for an agent that has a workspace, and only an admin gives one: now, before the first product too.
      const workspace = await allowWorkspace(async (method, path, body) => ({ body: {}, ...(await this.o.send(session.id, method, path, body) ?? { status: 0 }) }), cody, []);
      if (workspace.state !== 'ready') got = { ...got, message: `${got.message} Cody cannot build yet: ${workspace.detail}.` };
      return got;
    });
  }

  /** Runs `work`, which can take longer than a request may: the page then shows how far it is. `step` says whether to go on. */
  private async fill(work: (step: () => boolean) => Promise<Done>): Promise<Done> {
    if (this.filling) return this.progress();
    const now: NonNullable<ProductTeams['filling']> = { done: 0, total: 0, stop: false, end: Promise.resolve(NOT_FINISHED) };
    this.filling = now;
    now.end = (async () => {
      now.total = (await this.o.registry.list()).length;
      return work(() => { now.done++; return !now.stop; });
    })().catch((e: unknown) => {
      console.log(`The products' teams were not finished (${e instanceof Error ? e.message : String(e)})`);
      return NOT_FINISHED;
    }).finally(() => { this.filling = undefined; });
    return await new Deadline(this.o.waitMs ?? 8000).within<Done | null>(now.end, null) ?? this.progress();
  }

  private progress(): Done {
    return { status: 200, message: `Approved. The portal is giving each product its team now: ${this.filling?.done ?? 0} of ${this.filling?.total ?? 0} are done. It goes on when you leave this page.` };
  }

  /**
   * Teams for the products without one, and then memory for Flo and Archie: never before, or products without a team would share it.
   * The admin asks for them, and what an admin adds does not count as new products of the day.
   */
  private async finish(session: PortalSession, agents: Array<{ role: string; id: string }>, cody: boolean, step: () => boolean, round?: { only: string[]; memory: boolean }): Promise<Done> {
    const why = new Map<string, string>();
    for (const p of (await this.o.registry.list()).filter((p) => !round || round.only.includes(p.productId))) {
      why.set(p.productId, await this.sync({ sessionId: session.id }, p.productId, true));
      if (!step()) return NOT_FINISHED;
    }
    const products = await this.o.registry.list(), without = products.filter((p) => !p.factoryTeam?.id);
    const listed = (some: Product[]): string => `${some.slice(0, 5).map((p) => `${p.name} (${(why.get(p.productId) || 'the factory made none').replace(/\.$/, '')})`).join('; ')}${some.length > 5 ? '; and more' : ''}`;
    const forgets = await this.forgetful(session, agents);
    if (forgets !== undefined) this.keep({ memoryWaits: forgets });
    if (without.length) return { status: 200, message: `Approved. ${without.length === 1 ? 'One product has' : `${without.length} products have`} no team yet: ${listed(without)}. Flo and Archie remember their products once each product has its team.` };
    // They have a team, and the factory did not take what is new about it.
    const refused = products.filter((p) => why.get(p.productId));
    const refusal = refused.length ? `The factory refused the team of ${listed(refused)}` : '';
    const all = refusal ? `Approved. ${refusal}` : 'Approved, and each product has its team', every = refusal || 'Each product has its own team, and new products get theirs without an admin';
    const later = await this.noMemory();
    if (later && forgets !== false) return { status: 200, message: `Approved. ${every}. ${later}.${cody ? '' : ` ${NO_CODY}`}` };
    if (forgets === undefined) return { status: 503, message: `${all}. ${NOT_READ}, so that was left as it is. Press Approve again.` };
    if (round && !round.memory) return { status: 200, message: `${refusal || 'Each product has its own team'}. Whether Flo and Archie are to remember, a fleet admin decides.` };
    for (const role of REMEMBER) {
      const id = agents.find((a) => a.role === role)!.id;
      // The teams can have taken minutes, and the approval may be gone since.
      const no = this.filling?.stop ? 'the approval is being withdrawn' : await this.mayNot(session, agents, round ? session.principal : undefined);
      if (no) return { status: whyStatus(no), message: `${refusal || 'Each product has its team'}. Flo and Archie do not remember their products yet: ${no}. Press Approve again.` };
      const put = await this.o.send(session.id, 'PUT', `/api/v1/agents/${encodeURIComponent(id)}/settings`, { memory: { archetype: 'team-member' } });
      if (!put || !done(put)) {
        const said = put?.status ? `the factory did not take that (HTTP ${put.status})` : 'the factory did not answer';
        return { status: whyStatus(said), message: `${all}. ${id} does not remember its products yet: ${said}. Press Approve again.` };
      }
    }
    this.keep({ memoryWaits: false, memoryOn: true });
    return { status: 200, message: `Approved. ${every}.${cody ? '' : ` ${NO_CODY}`}` };
  }

  /** Why Flo and Archie may not remember yet: jobs of work that began without a team would share one notebook. '' when they may. */
  private async noMemory(): Promise<string> {
    const ids = new Set(await this.o.underWay?.() ?? []);
    const names = (await this.o.registry.list()).filter((p) => ids.has(p.productId)).map((p) => p.name);
    return names.length ? `Flo and Archie do not remember their products yet, because work began before its product had a team: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ' and more' : ''}. When it is finished, or the portal has started Flo there again, ${this.memoryByItself ? 'the portal switches it on by itself' : 'press Approve again'}` : '';
  }

  /** Whether Flo or Archie keeps no memory. Undefined when the factory did not show it. */
  private async forgetful(session: PortalSession, agents: Array<{ role: string; id: string }>): Promise<boolean | undefined> {
    const got = await Promise.all(REMEMBER.map((role) => this.o.send(session.id, 'GET', `/api/v1/agents/${encodeURIComponent(agents.find((a) => a.role === role)!.id)}/settings`)));
    const kinds = got.map((g) => (g?.status === 200 ? rec(rec(rec((g as FactoryAnswer).body).settings).memory).archetype ?? '' : undefined));
    return kinds.some((k) => k !== undefined && k !== 'team-member') || (kinds.includes(undefined) ? undefined : false);
  }

  /** After too many new products in a day: an admin switches them on again, and those that waited get their team. */
  async resume(session: PortalSession): Promise<Done> {
    const answer = this.o.addon ? await this.o.send(session.id, 'POST', `${this.path}/setup-approval/resume`) : null;
    if (!answer || !done(answer)) return refusedBy(adminProblem(answer));
    const body = rec((answer as FactoryAnswer).body);
    this.heard(body);
    const found = await this.o.agents(session);
    if ('problem' in found) return { status: 503, message: `New products are switched on again. ${found.problem}` };
    const got = await this.fill((step) => this.finish(session, found.agents, coversCody(rec(body.approval)), step));
    return { ...got, message: got.message.replace(/^Approved\./, 'New products are switched on again.') };
  }

  async withdraw(session: PortalSession): Promise<Done> {
    if (this.filling) {
      this.filling.stop = true;
      await this.filling.end;
    }
    const answer = this.o.addon ? await this.o.send(session.id, 'DELETE', `${this.path}/setup-approval`) : null;
    if (!answer || !done(answer)) return refusedBy(adminProblem(answer));
    this.approved = false;
    this.forgetBy();
    return { status: 200, message: `Withdrawn. ${WITHDRAWN}` };
  }

  async item(session: PortalSession): Promise<ReadinessItem | undefined> {
    const v = await this.view(session);
    if (v.state === 'not-an-addon') return undefined;
    const item = (state: ReadinessItem['state'], detail: string, canAllow = false): ReadinessItem => ({ id: 'setup-approval', label: 'Each product has its own team', state, detail, ...(canAllow ? { canAllow: true as const } : {}) });
    if (v.state === 'unread') return item('not-checked', `Not checked: ${v.message}`);
    if (v.state === 'too-old') return item('not-ready', `Not ready: ${v.message}`);
    if (v.pausedSince) return item('not-ready', `Paused: more new products were added within 24 hours than you said is normal (${v.perDay}), so new ones wait since ${v.pausedSince.slice(0, 16).replace('T', ' ')} UTC. Products that are there go on. Look at what was added, then switch new products on again.`, true);
    if (v.going) return item('not-ready', `Not ready: the portal is giving each product its team now; ${v.going.done} of ${v.going.total} are done.`, true);
    if (v.state === 'none' && v.approvedBy) return item('not-ready', 'Not ready: the approval does not cover all that the portal needs. A fleet admin approves again.', true);
    if (v.state === 'none' && v.message) return item('not-ready', `Not ready: ${v.message[0]!.toLowerCase()}${v.message.slice(1)}`, true);
    if (v.state === 'none') return item('not-ready', `Not ready: a fleet admin approves once that the portal gives each product its own team on the factory. ${WITHOUT}`, true);
    if (v.missing.length) return item('not-ready', `Not ready: ${v.missing.slice(0, 5).join('; ')}${v.missing.length > 5 ? `; and ${v.missing.length - 5} more` : ''}. ${!v.later ? 'Approve again to finish it.' : /press Approve again$/.test(v.missing.join()) ? '' : 'Nobody has to approve again for that.'}`.trimEnd(), true);
    return item('ready', `Ready: approved${v.approvedBy ? ` by ${v.approvedBy}` : ''}. Products do not wait for each other, and what an agent learns for one is not known to another. ${v.cody ? 'A new product needs no admin for this, nor for the repos Cody works in.' : `A new product needs no admin for this. ${NO_CODY}`}`, true);
  }
}

const codyOf = (agents: Array<{ role: string; id: string }>): string => agents.find((a) => a.role === 'cody')!.id;
/** The approval names each of these agents for what it has to do. One that was installed again under another id is not in it. */
const covers = (approval: Record<string, unknown>, agents: Array<{ role: string; id: string }>): boolean => {
  const given = Array.isArray(approval.agents) ? approval.agents.map(rec) : [];
  return asked(agents).every((a) => given.some((b) => b.agent === a.agent && b.serveTeams === true && Boolean(b.hookTeams) === Boolean(a.hookTeams) && a.workflows.every((w) => Array.isArray(b.workflows) && b.workflows.includes(w))));
};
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

/** The people who are on the product for the portal too: whoever is taken off there is taken off here. */
function teamBody(p: Product): { name: string; members: string[]; repositories: string[] } {
  return { name: p.name, members: productMembers(p).filter((id) => /^(user|group):/.test(id)).sort(), repositories: [...p.repos].sort() };
}

const has = (repos: readonly string[], repo: string): boolean => repos.some((r) => r.toLowerCase() === repo.toLowerCase());
const teamOf = (a: Answer): Record<string, unknown> => { const body = rec((a as FactoryAnswer).body); return body.team ? rec(body.team) : body; };
/** The jobs the factory says it added for the team. Undefined when it does not say. */
function jobsOf(said: unknown): Array<{ repository: string; workflow: string; ref: string }> | undefined {
  if (!Array.isArray(said)) return undefined;
  const all = said.map(rec).map((j) => ({ repository: String(j.repository ?? ''), workflow: String(j.workflow ?? ''), ref: String(j.ref ?? '') }));
  return all.filter((j, i) => j.repository && j.workflow && j.ref && all.findIndex((x) => isDeepStrictEqual(x, j)) === i);
}
const UNSENT = 'The factory does not know yet who and what belongs to this product now. The portal tells it again at the next change or start.';
const NOT_READ = 'The factory did not show whether Flo and Archie remember their products';
const NOT_FINISHED: Done = { status: 503, message: 'Approved. The portal could not finish it. Press Approve again.' };
/** The factory answered, whatever it said. */
const answerCame = (a: Answer | null): boolean => !a || (a.status > 0 && a.status < 500 && a.status !== 408 && a.status !== 429);
const done = (a: Answer): boolean => a.status >= 200 && a.status < 300;
const codeOf = (a: Answer | null): string => { const e = rec((a as FactoryAnswer | null)?.body).error; return typeof e === 'string' ? e : ''; };
const REPO_PROBLEMS = ['repository_not_reachable', 'repository_taken', 'default_branch_not_supported', 'github_unavailable'];
const isRepoProblem = (a: Answer | null): boolean => REPO_PROBLEMS.includes(codeOf(a));

/** The repo a refusal is about: the factory's sentence begins with it. */
const named = (a: Answer | null): string => { const repo = /^([\w.-]+\/[\w.-]+) /.exec(String(rec((a as FactoryAnswer | null)?.body).message ?? ''))?.[1]; return repo ? ` (${repo})` : ''; };

/** Why the product's team is not as it should be, for its people. Empty when this factory makes no teams for the portal at all. */
function sayProblem(a: Answer | null): string {
  if (!a || done(a)) return '';
  const code = codeOf(a);
  const repo = rec((a as FactoryAnswer).body).repository;
  switch (code) {
    case 'setup_not_approved': case 'team_outside_approval': return `A fleet admin has to approve product setup again before a new product, another repo or another person can be added. ${APPROVE}.`;
    case 'new_teams_paused': return 'New products are paused, because more were added within a day than is normal. The portal shows this to the fleet admins on every page, and one of them switches new products on again. Then try again.';
    case 'not_your_team': return NOT_YOURS;
    case 'last_member': return 'Nobody would be left on the product\'s team, so the factory did not change it. Put somebody else on the product first.';
    case 'agent_full': return 'The factory has no room for another product. A factory admin has to look at it.';
    case 'repository_not_reachable': return `The fleet's GitHub Apps cannot reach ${typeof repo === 'string' ? repo : 'the repo'} yet, so Tessa and Thanos cannot start their jobs there. Add the apps to the repo.`;
    case 'repository_taken': return `A repo of this product already belongs to another product, so the fleet does not work in it for this one. Somebody on that product's team, or a fleet admin, can allow both${named(a)}.`;
    case 'default_branch_not_supported': return `Tessa and Thanos cannot start jobs on the default branch of ${typeof repo === 'string' ? repo : 'the repo'}. Give it a plain name, such as main.`;
    case 'github_unavailable': return 'GitHub did not answer, so it is not known yet whether Tessa and Thanos can start their jobs in the repo. The portal tries again.';
    // The portal is older or newer than what it may do here: nobody on the team can change that, and the product works as before.
    case 'addon_sign_in_required': case 'addon_not_installed': return '';
  }
  if (a.status === 404) return '';
  if (a.status === 401 || code === 'insufficient_scope') return 'Your factory sign-in does not cover this. Sign out and in again.';
  return `The factory did not set up the product's team${a.status ? ` (HTTP ${a.status}${code ? `, ${code}` : ''})` : ', because it did not answer'}. Try again in a moment.`;
}

const refusedBy = (message: string): Done => ({ status: whyStatus(message), message });

function adminProblem(a: Answer | null): string {
  if (!a) return 'The portal has no factory sign-in for you. Sign in with the Agent Factory, then try again.';
  const code = codeOf(a);
  if (a.status === 401 || a.status === 403) return 'The factory did not let you do this. It takes a factory admin who may set policy, keep teams and manage add-ons.';
  if (a.status === 404 && code !== 'addon_not_installed') return 'This factory cannot do this yet. A factory admin updates the factory first.';
  return `The factory did not do it${a.status ? ` (HTTP ${a.status}${code ? `, ${code}` : ''})` : ', because it did not answer'}. Nothing is known to have changed; try again.`;
}
