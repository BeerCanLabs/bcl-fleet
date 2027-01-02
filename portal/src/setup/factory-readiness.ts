// Guided setup readiness on a portal pointed at a factory: the six fleet agents running with LLM access,
// Chuck Finley available from the factory house staff, and each fleet agent's GitHub App with the permissions
// correct for that agent (GA gap 4), checked from the factory with the signed-in fleet admin's
// own factory authorization (docs/guided-setup.md, "Readiness checks the fleet agents and Chuck Finley from the
// factory"; GA gaps 3 and 7). The same rules as `factory fleet status` without --verify. Reads only: no agent is
// woken, resumed or changed. The authorization is never logged or returned.

import type { FactoryGrant, PortalSession, SessionStore } from '../session.ts';
import { refreshFactoryGrant } from './factory-client.ts';
import type { Deadline, SharedReads } from './shared-reads.ts';
import { agentListOf } from './installed-agent.ts';
import { deployHookItem } from './deploy-hook-item.ts';
import type { FactoryRead } from './factory-prices.ts';
import type { KnownFleetStore } from './known-fleet.ts';
import { agentJobsItem, writeJobEntries } from './agent-jobs.ts';
import type { Product } from '../registry/product.ts';
import { jurorsItem, jurorsNotChecked, type JurorsItem } from './juror-models.ts';
import { orgAccessLabel, orgAccessNotChecked, type ReadinessItem } from './guided.ts';
import { readSideBySide, SIDE_BY_SIDE_ROLES } from '../../../access/side-by-side.ts';
import { hasWorkspaces, readWorkspace } from '../../../access/workspace-policy.ts';
import { appPages, ONLY_SELECTED, permissionHelp, type PermissionHelp } from './app-permissions.ts';
import { listOf as named } from './github-repo-setup.ts';
import { agentWorkDetail, AGENT_WORK_LABEL, chatNotYetText } from '../../../access/factory-limits.ts';
import { actionGaps, actionGapText, actionGrantsPath, WHO_APPROVES_ACTIONS } from '../../../access/action-grants.ts';
import { companyFromHost } from '../../../fleet/company.ts';
import { HOW_TO_ADD_PERMISSIONS, REQUIRED_PERMISSIONS, missingPermissions } from '../github/identities.ts';
import type { GitHubPermissions } from '../../../access/interface.ts';
import { githubInstallUrl, githubWebOrigin } from './github-urls.ts';

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

function listOf(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  const o = rec(body);
  if (Array.isArray(o.items)) return o.items;
  if (Array.isArray(o.agents)) return o.agents;
  if (Array.isArray(o.models)) return o.models;
  return [];
}

const COMPANY_SLUG = /^[a-z0-9][a-z0-9-]{0,40}$/;
const ROLES = [
  ['flow', 'Flo'], ['archie', 'Archie'], ['cody', 'Cody'], ['rev', 'Rev'], ['tessa', 'Tessa'], ['thanos', 'Thanos'],
] as const;
const RUNNABLE_STATES = ['SLEEPING', 'IDLE', 'RUNNING', 'WORKING', 'TRAINING'];

interface Answer { status: number; body: unknown }
type Row = Record<string, unknown>;
type AgentResult = 'ok' | 'attention' | 'missing' | 'unknown';

export interface FactoryReadinessOptions {
  factoryUrl: string;
  sessions: SessionStore;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Reads used again for a few seconds, across requests. A write drops the session's. */
  reads?: SharedReads;
  /** How long this request waits for its reads together. Writes are never cut short. */
  deadline?: Deadline;
  /** Keeps the names of the fleet's agents for people who may not read them. */
  known?: KnownFleetStore;
}

const notChecked = (id: 'agents' | 'finley' | 'github-apps', label: string, why: string, gap: string): ReadinessItem =>
  ({ id, label, state: 'not-checked', detail: `Not checked: ${why}`, gap });

export const AGENTS_LABEL = 'Fleet agents running with LLM access (Flo, Archie, Cody, Rev, Tessa, Thanos)';
export const FINLEY_LABEL = 'Chuck Finley available (factory house staff, budget governance)';
const AGENTS_GAP = 'GA gap: fleet agents running with access to LLMs';
const FINLEY_GAP = 'GA gap: Chuck Finley availability';
export const GITHUB_APPS_LABEL = 'One GitHub App per fleet agent';
const GITHUB_APPS_GAP = 'GA gap: GitHub Apps per agent';
const RANK: Record<string, number> = { read: 1, write: 2 };

type AppResult = 'meets' | 'missing' | 'not-configured' | 'unknown';

interface AppRead { role: string; name: string; id: string; ambiguous?: string[]; listed: boolean; answer: Answer | null }

/** What an agent in state PENDING_BUDGET waits for, said once for every agent that shares it. */
const BUDGET_WAIT = 'waiting for the fleet budget';

/** How long the chat's organization access check is reused for one session and organization. */
export const ORG_ACCESS_TTL_MS = 60_000;

/**
 * One phrase per distinct problem, naming every agent that shares it, so six agents with the same problem are
 * named once ("all six fleet agents are waiting for the fleet budget") rather than six times.
 */
function groupedText(rows: Array<{ name: string; id: string; word: string; reason: string }>): string {
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = r.word + '\u0000' + r.reason;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.values()].map((g) => {
    const { word, reason } = g[0]!;
    const who = g.length === ROLES.length ? 'all six fleet agents'
      : g.map((r) => `${r.name}${r.id ? ` (${r.id})` : ''}`).join(g.length === 2 ? ' and ' : ', ');
    if (reason === BUDGET_WAIT) return `${who} ${g.length === 1 ? 'is' : 'are'} ${BUDGET_WAIT}`;
    if (g.length === 1) return `${who}${word ? ` ${word}` : ''}: ${reason}`;
    return `${who}${word ? ` (${word})` : ''}: ${reason}`;
  }).join('; ');
}

function permsOf(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (typeof x === 'string' && RANK[x]) out[k] = x;
  return out;
}

/** Minimum permissions any reported installation lacks; write satisfies read. */
function missingAcross(role: string, granted: Array<Record<string, string>>): string[] {
  const required = (REQUIRED_PERMISSIONS as Record<string, GitHubPermissions>)[role]!;
  const missing = new Set<string>();
  for (const g of granted) for (const m of missingPermissions(required, g as GitHubPermissions)) missing.add(m);
  return Object.keys(required).map((k) => `${k}:${required[k as keyof GitHubPermissions]}`).filter((m) => missing.has(m));
}

/** One fleet agent's GitHub App on the fleet's GitHub organization, in plain words, for the GitHub Apps step. */
export interface FleetAppRow {
  role: string;
  name: string;
  id: string;
  /** no-app: create it; not-installed: install it on the organization; installed: done; missing-permissions, unknown: say why. */
  state: 'no-app' | 'not-installed' | 'installed' | 'missing-permissions' | 'unknown';
  detail: string;
  /** GitHub's install page for the app, when the factory named it for this organization. */
  installUrl?: string;
  /** The app's name as the factory knows it. */
  app?: string;
  /** What to change on the app, with links to GitHub. */
  permission?: PermissionHelp;
  /** Which repos of the organization it may use. Left out when the factory does not say. */
  selection?: 'all' | 'selected';
  /** GitHub's page of the installation, where an owner changes that. */
  settingsUrl?: string;
}

/** The factory still holds the key of an app that was deleted on GitHub. Creating it again replaces it. */
const deletedOnGitHub = (owners: unknown): boolean => Array.isArray(owners) && owners.map(rec).some((o) => o.deleted === true);

function appRow(r: AppRead, org: string, github: string): FleetAppRow {
  const base = { role: r.role, name: r.name, id: r.id };
  const unknown = (detail: string): FleetAppRow => ({ ...base, state: 'unknown', detail });
  if (r.ambiguous) return unknown(`The factory lists more than one agent that could be ${r.name} (${r.ambiguous.join(', ')}).`);
  const a = r.answer;
  if (!a) return unknown('The factory did not answer for its GitHub App.');
  if (a.status === 404) return r.listed ? { ...base, state: 'no-app', detail: 'No GitHub App yet.' } : unknown(`${r.id} is not installed on the factory yet.`);
  if (a.status === 401 || a.status === 403) return unknown('The factory did not let you see its GitHub App.');
  if (a.status !== 200) return unknown('The factory could not report its GitHub App just now.');
  const b = rec(a.body);
  if (!Array.isArray(b.owners)) return unknown("The factory's answer for its GitHub App was not understood.");
  if (b.configured === false) return { ...base, state: 'no-app', detail: 'No GitHub App yet.' };
  if (deletedOnGitHub(b.owners)) return { ...base, state: 'no-app', detail: 'Its GitHub App was deleted on GitHub. Create it again; the new one takes its place.' };
  const want = org.toLowerCase();
  const here = b.owners.map(rec).filter((o) => String(o.org ?? '').toLowerCase() === want);
  const link = here.map((o) => githubInstallUrl(o.installUrl, github)).find(Boolean);
  const named = here.map((o) => (typeof o.app === 'string' ? o.app : '')).find((s) => /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(s));
  const withLink = { ...(link ? { installUrl: link } : {}), ...(named ? { app: named } : {}) };
  const installed = here.filter((o) => o.installed === true);
  if (!installed.length) return { ...base, state: 'not-installed', detail: `Its GitHub App is not installed on ${org} yet.`, ...withLink };
  const granted = installed.map((o) => permsOf(o.permissions));
  const known = granted.filter((x): x is Record<string, string> => x !== undefined);
  const missing = missingAcross(r.role, known);
  const owner = installed[0]!;
  const all = installed.find((o) => o.repositorySelection === 'all');
  const settings = appPages(all ?? owner, org, github)?.accept;
  const reach = { ...(all ? { selection: 'all' as const } : installed.every((o) => o.repositorySelection === 'selected') ? { selection: 'selected' as const } : {}), ...(settings ? { settingsUrl: settings } : {}) };
  const help = (h: PermissionHelp | null) => (h ? { permission: h } : {});
  if (missing.length) return { ...base, state: 'missing-permissions', detail: `Its GitHub App is installed on ${org} but lacks ${missing.join(', ')}. ${HOW_TO_ADD_PERMISSIONS}.`, ...withLink, ...reach, ...help(permissionHelp('add', r.name, owner, org, missing, github)) };
  if (known.length !== granted.length) return unknown(`Its GitHub App is installed on ${org}, but the factory did not report its permissions.`);
  return { ...base, state: 'installed', detail: `Installed on ${org} with its minimum permissions.${all ? ` It may use all repositories of ${org}; an owner limits it to the fleet's.` : ''}`, ...withLink, ...reach };
}

export class FactoryReadiness {
  private readonly apiOrigin: string;
  private readonly sessions: SessionStore;
  private readonly env: Record<string, string | undefined>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly hostCompany: string;
  private readonly reads?: SharedReads;
  private readonly deadline?: Deadline;
  private readonly known?: KnownFleetStore;
  private readonly orgCache = new Map<string, { at: number; item: ReadinessItem }>();

  constructor(opts: FactoryReadinessOptions) {
    this.apiOrigin = new URL(opts.factoryUrl).origin;
    this.sessions = opts.sessions;
    this.env = opts.env ?? process.env;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.now = opts.now ?? Date.now;
    this.hostCompany = companyFromHost(new URL(opts.factoryUrl).host);
    this.reads = opts.reads;
    this.deadline = opts.deadline;
    this.known = opts.known;
  }

  /** The agents and Finley items for one signed-in fleet admin's portal session. */
  async itemsFor(session: PortalSession | null, configuredApps = '', org = '', repos: readonly string[] = [], jobs?: { products: readonly Product[]; branch: string; codyRepos?: readonly string[] }, flowHookItem?: (flow: string, read: FactoryRead) => Promise<ReadinessItem>): Promise<{ agents: ReadinessItem; flowHook?: ReadinessItem; finley: ReadinessItem; githubApps: ReadinessItem; githubOrg: ReadinessItem; jurors: JurorsItem; work: ReadinessItem; chat?: ReadinessItem; deployHook?: ReadinessItem; sideBySide?: ReadinessItem; workspace?: ReadinessItem; agentJobs?: ReadinessItem }> {
    // Says what no setup can change yet. No later step waits for it.
    const work: ReadinessItem = { id: 'agent-work', label: AGENT_WORK_LABEL, state: 'not-ready', detail: agentWorkDetail('unknown') };
    const grant = session?.factoryGrant;
    if (!session || !grant) {
      const why = 'the portal has no factory authorization for you; sign in with the Agent Factory to check the factory.';
      return {
        agents: notChecked('agents', AGENTS_LABEL, why, AGENTS_GAP),
        finley: notChecked('finley', FINLEY_LABEL, why, FINLEY_GAP),
        githubApps: this.appsNotChecked(configuredApps, why),
        githubOrg: orgAccessNotChecked(org, why),
        jurors: jurorsNotChecked(why), work,
      };
    }
    // Each address is read once, also when two items need it.
    const reads = new Map<string, Promise<Answer | null>>();
    const call = (path: string) => reads.get(path) ?? reads.set(path, this.call(session, grant, path)).get(path)!;
    const list = await call('/api/v1/registry/agents');
    const listProblem = !list
      ? 'could not read the factory agent list (the factory did not answer)'
      : list.status !== 200
        ? `could not read the factory agent list (HTTP ${list.status})${list.status === 401 || list.status === 403 ? '; you may not be allowed to read agents' : ''}`
        : !agentListOf(list.body) ? 'the factory agent list answered in a shape that is not an agent list, so the state is not known' : '';
    if (listProblem) {
      return {
        agents: notChecked('agents', AGENTS_LABEL, `${listProblem}.`, AGENTS_GAP),
        finley: notChecked('finley', FINLEY_LABEL, `${listProblem}.`, FINLEY_GAP),
        githubApps: this.appsNotChecked(configuredApps, `${listProblem}.`),
        githubOrg: orgAccessNotChecked(org, `${listProblem}.`),
        jurors: jurorsNotChecked(`${listProblem}.`), work,
      };
    }
    const rows = (agentListOf(list!.body) ?? []).map(rec);
    const rev = this.pick('rev', rows);
    const revFound = !rev.ambiguous && rows.some((x) => String(x.id ?? x.agentId ?? '') === rev.id);
    const thanos = this.pick('thanos', rows);
    const tessa = this.pick('tessa', rows);
    const flow = this.pick('flow', rows);
    const [apps, agents, jurors, flowHook, deployHook, sideBySide, workspace, agentJobs, workspaces] = await Promise.all([
      this.appReads(rows, call), this.agents(rows, list!, call),
      revFound ? jurorsItem(rev.id, call) : jurorsNotChecked('Rev was not found on the factory.'),
      flowHookItem && !flow.ambiguous && rows.some((x) => String(x.id ?? x.agentId ?? '') === flow.id) ? flowHookItem(flow.id!, call) : undefined,
      !thanos.ambiguous && rows.some((x) => String(x.id ?? x.agentId ?? '') === thanos.id) ? deployHookItem(thanos.id, call) : undefined,
      this.sideBySide(rows, call),
      this.workspace(rows, call, repos, jobs?.codyRepos),
      jobs && tessa.id && thanos.id ? agentJobsItem(call, { tessa: tessa.id, thanos: thanos.id }, jobs.products, jobs.branch) : undefined,
      hasWorkspaces(call),
    ]);
    const codyBuilds = workspace?.state === 'ready' || workspace?.needs?.includes('repos') ? true
      : workspaces === undefined ? 'unknown' as const : workspaces ? (repos.length ? true : 'no-repo' as const) : false;
    // The chats a team chose are routes of every fleet agent, so one agent's policy shows them.
    const policy = revFound ? await call(`/api/v1/agents/${encodeURIComponent(rev.id!)}/policy?include=revision`) : null;
    const routes = rec(policy?.body).routes;
    const notYet = chatNotYetText(Array.isArray(routes) ? routes.map(String) : []);
    return {
      agents, finley: this.finley(rows), githubApps: this.githubApps(apps, org), jurors, work: { ...work, detail: agentWorkDetail(codyBuilds) }, ...(workspace ? { workspace } : {}), ...(deployHook ? { deployHook } : {}), ...(flowHook ? { flowHook } : {}), ...(agentJobs ? { agentJobs } : {}), ...(sideBySide ? { sideBySide } : {}),
      ...(notYet ? { chat: { id: 'chat', label: 'Chat with the fleet', state: 'not-ready' as const, detail: `Not ready: ${notYet}. Your team's choice is kept, and nothing has to be done.` } } : {}),
      githubOrg: org ? this.orgAccess(apps, org) : orgAccessNotChecked('', ''),
    };
  }

  /** Whether Cody may work in the repos of the products. Left out while there is none, or no Cody. */
  private async workspace(rows: Array<Record<string, unknown>>, call: (path: string) => Promise<Answer | null>, repos: readonly string[], byTeam?: readonly string[]): Promise<ReadinessItem | undefined> {
    const cody = this.pick('cody', rows);
    if (!repos.length || cody.ambiguous || !rows.some((x) => String(x.id ?? x.agentId ?? '') === cody.id)) return undefined;
    const got = await readWorkspace(call, cody.id!, repos, byTeam);
    const [state, word] = got.state === 'ready' ? ['ready', 'Ready'] as const : got.state === 'unknown' ? ['not-checked', 'Not checked'] as const : ['not-ready', 'Not ready'] as const;
    return { id: 'cody-workspace', label: "Cody can work in the products' repos", state, detail: `${word}: ${got.detail}.`, ...(got.state === 'missing' ? { needs: ['repos'] } : {}) };
  }

  /** Whether Cody, Rev and Tessa do several jobs at once. Left out on a factory that cannot do it, and while one of them is missing. */
  private async sideBySide(rows: Array<Record<string, unknown>>, call: (path: string) => Promise<Answer | null>): Promise<ReadinessItem | undefined> {
    const picks = SIDE_BY_SIDE_ROLES.map((role) => this.pick(role, rows));
    if (picks.some((p) => p.ambiguous || !rows.some((x) => String(x.id ?? x.agentId ?? '') === p.id))) return undefined;
    const got = await readSideBySide(call, picks.map((p) => p.id!));
    if (got.state === 'factory-too-old') return undefined;
    const [state, word] = got.state === 'ready' ? ['ready', 'Ready'] as const : got.state === 'not-set' || got.state === 'chat-of-a-team' ? ['not-ready', 'Not ready'] as const : ['not-checked', 'Not checked'] as const;
    return { id: 'side-by-side', label: 'Stories run at the same time', state, detail: `${word}: ${got.detail}.`.replace(/\.\.$/, '.') };
  }

  /**
   * Whether the fleet can reach one GitHub organization, for the chat's check right after the fleet admin names it.
   * Reads the agent list and each fleet agent's GitHub App installations; nothing else.
   */
  async orgAccessFor(session: PortalSession | null, org: string): Promise<ReadinessItem> {
    const grant = session?.factoryGrant;
    if (!session || !grant) return orgAccessNotChecked(org, 'the portal has no factory authorization for you; sign in with the Agent Factory to check the factory.');
    // One factory read per session and organization for about a minute, so repeated picks do not read again.
    const key = session.id + '\u0000' + org.toLowerCase();
    const hit = this.orgCache.get(key);
    if (hit && this.now() - hit.at < ORG_ACCESS_TTL_MS) return hit.item;
    const item = await this.orgAccessRead(session, grant, org);
    for (const [k, v] of this.orgCache) if (this.now() - v.at >= ORG_ACCESS_TTL_MS) this.orgCache.delete(k);
    this.orgCache.set(key, { at: this.now(), item });
    return item;
  }

  private async orgAccessRead(session: PortalSession, grant: FactoryGrant, org: string): Promise<ReadinessItem> {
    const call = (path: string) => this.call(session, grant, path);
    const list = await call('/api/v1/registry/agents');
    if (!list || list.status !== 200 || !agentListOf(list.body)) {
      return orgAccessNotChecked(org, `could not read the factory agent list${list ? ` (HTTP ${list.status})` : ' (the factory did not answer)'}.`);
    }
    return this.orgAccess(await this.appReads((agentListOf(list.body) ?? []).map(rec), call), org);
  }

  /** Whether the portal holds this person's factory authorization. */
  signedIn(session: PortalSession): boolean { return Boolean(this.sessions.get(session.id)?.factoryGrant ?? session.factoryGrant); }

  /**
   * A factory write as the signed-in fleet admin, with their own factory authorization (guided setup step d8,
   * docs/guided-setup.md, "Guided setup creates each fleet agent's GitHub App"). Null when the session has no
   * factory authorization or the factory did not answer. The authorization is never logged or returned.
   */
  async post(session: PortalSession, path: string, body: unknown, timeoutMs?: number): Promise<Answer | null> {
    const grant = this.sessions.get(session.id)?.factoryGrant ?? session.factoryGrant;
    if (!grant) return null;
    return this.call(session, grant, path, 'POST', body, timeoutMs);
  }

  /**
   * A factory read or write as the signed-in fleet admin, with their own factory authorization (the fleet budget
   * step, map demo d9). Null when the session has no factory authorization or the factory did not answer.
   */
  async request(session: PortalSession, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<Answer | null> {
    const grant = this.sessions.get(session.id)?.factoryGrant ?? session.factoryGrant;
    if (!grant) return null;
    return this.call(session, grant, path, method, body);
  }

  /**
   * Lets Tessa and Thanos start their CI jobs for these products, as the signed-in person. Empty when all is written, else
   * why not: the setup page then shows someone who may set policy the exact values (agent-jobs.ts).
   */
  async allowAgentJobs(session: PortalSession, products: readonly Product[], branch: string): Promise<string[]> {
    if (!products.some((p) => p.repos.length)) return [];
    const found = await this.fleetAgents(session);
    if ('problem' in found) return [found.problem];
    const id = (role: string) => found.agents.find((a) => a.role === role)!.id;
    return writeJobEntries((method, path, body) => this.request(session, method, path, body), { tessa: id('tessa'), thanos: id('thanos') }, products, branch);
  }

  /** The six fleet agents as the factory lists them (id, name, state), found the way readiness finds them. */
  async fleetAgents(session: PortalSession): Promise<{ problem: string; refused?: true; missing?: true } | { agents: Array<{ role: string; name: string; id: string; state: string }> }> {
    const grant = this.sessions.get(session.id)?.factoryGrant ?? session.factoryGrant;
    if (!grant) return { problem: 'The portal has no factory sign-in for you. Sign in with the Agent Factory, then try again.' };
    const list = await this.call(session, grant, '/api/v1/registry/agents');
    if (!list) return { problem: 'The factory did not answer, so I could not read the fleet agents. Try again in a moment.' };
    if (list.status === 401 || list.status === 403) return { problem: 'The factory did not let you read the fleet agents. Sign in again as a fleet admin, then try again.', ...(list.status === 403 ? { refused: true as const } : {}) };
    if (list.status !== 200 || !agentListOf(list.body)) return { problem: 'The factory could not list the fleet agents just now. Try again in a moment.' };
    const rows = (agentListOf(list.body) ?? []).map(rec);
    const agents: Array<{ role: string; name: string; id: string; state: string }> = [];
    for (const [role, name] of ROLES) {
      const p = this.pick(role, rows);
      if (p.ambiguous) return { problem: `The factory lists more than one agent that could be ${name} (${p.ambiguous.join(', ')}). A factory admin retires the extra one first.` };
      const row = rows.find((x) => String(x.id ?? x.agentId ?? '') === p.id);
      if (!row) return { problem: `${name} (${p.id}) is not installed on the factory yet. Install the fleet first.`, missing: true };
      agents.push({ role, name, id: p.id!, state: typeof row.state === 'string' ? row.state : '' });
    }
    await this.known?.note({ agents: Object.fromEntries(agents.map((a) => [a.role, a.id])) });
    return { agents };
  }

  /**
   * The six agents' ids, also for someone the factory does not show its agent list to, as a product's team: by the company
   * the portal is told, else the list, else the names kept from someone who may read it, else the usual names. The factory
   * itself checks each id again.
   */
  async fleetIds(session: PortalSession): Promise<{ problem: string } | { agents: Array<{ role: string; name: string; id: string }> }> {
    const named = (id: (role: string) => string) => ({ agents: ROLES.map(([role, name]) => ({ role, name, id: id(role) })) });
    if (COMPANY_SLUG.test(this.env.PORTAL_FLEET_COMPANY?.trim() ?? '')) return named((role) => this.pick(role, []).id);
    const read = await this.fleetAgents(session);
    if (!('refused' in read)) return read;
    const kept = (await this.known?.get().catch(() => null))?.agents ?? {};
    return named((role) => kept[role] || `${this.hostCompany}-${role}`);
  }

  /**
   * Each of the six fleet agents and its GitHub App on the organization, for the GitHub Apps step of fleet setup.
   * Reads the agent list and each agent's installations, like the readiness item; nothing else.
   */
  async fleetAppRows(session: PortalSession | null, org: string): Promise<{ problem: string } | { rows: FleetAppRow[] }> {
    const grant = session?.factoryGrant;
    if (!session || !grant) return { problem: 'The portal has no factory sign-in for you. Sign in with the Agent Factory, then try again.' };
    const call = (path: string) => this.call(session, grant, path);
    const list = await call('/api/v1/registry/agents');
    if (!list) return { problem: 'The factory did not answer, so I could not read the fleet agents. Try again in a moment.' };
    if (list.status === 401 || list.status === 403) return { problem: 'The factory did not let you read the fleet agents. Sign in again as a fleet admin, then try again.' };
    if (list.status !== 200 || !agentListOf(list.body)) return { problem: 'The factory could not list the fleet agents just now. Try again in a moment.' };
    const reads = await this.appReads((agentListOf(list.body) ?? []).map(rec), call);
    const github = githubWebOrigin(this.env);
    return { rows: reads.map((r) => appRow(r, org, github)) };
  }

  /** The factory agent id for one fleet role, found the way readiness finds it. */
  async agentIdFor(session: PortalSession, role: string): Promise<{ id: string; name: string } | { problem: string }> {
    const grant = session.factoryGrant;
    const name = ROLES.find(([r]) => r === role)?.[1];
    if (!name) return { problem: 'That is not one of the six fleet agents.' };
    if (!grant) return { problem: 'The portal has no factory sign-in for you. Sign in with the Agent Factory, then try again.' };
    const list = await this.call(session, grant, '/api/v1/registry/agents');
    if (!list || list.status !== 200 || !agentListOf(list.body)) return { problem: 'The factory could not list the fleet agents just now. Try again in a moment.' };
    const rows = (agentListOf(list.body) ?? []).map(rec);
    const p = this.pick(role, rows);
    if (p.ambiguous) return { problem: `The factory lists more than one agent that could be ${name} (${p.ambiguous.join(', ')}). A factory admin retires the extra one first.` };
    if (!rows.some((x) => String(x.id ?? x.agentId ?? '') === p.id)) return { problem: `${name} (${p.id}) is not installed on the factory yet. Install the fleet first.` };
    return { id: p.id, name };
  }

  /** One installations read per fleet agent, shared by the GitHub Apps item and the organization access item. */
  private async appReads(rows: Array<Record<string, unknown>>, call: (p: string) => Promise<Answer | null>): Promise<AppRead[]> {
    const idOf = (x: Row) => String(x.id ?? x.agentId ?? '');
    const reads = await Promise.all(ROLES.map(async ([role, name]): Promise<AppRead> => {
      const p = this.pick(role, rows);
      if (p.ambiguous) return { role, name, id: '', ambiguous: p.ambiguous, listed: false, answer: null };
      const id = p.id!;
      const listed = rows.some((x) => idOf(x) === id);
      return { role, name, id, listed, answer: await call(`/api/v1/keymaster/agents/${encodeURIComponent(id)}/github-app/installations`) };
    }));
    const links: Record<string, Record<string, string>> = {};
    for (const r of reads) {
      const owners = r.answer?.status === 200 ? rec(r.answer.body).owners : [];
      for (const o of (Array.isArray(owners) ? owners : []).map(rec)) {
        if (typeof o.org === 'string' && typeof o.installUrl === 'string') (links[o.org.toLowerCase()] ??= {})[r.role] = o.installUrl;
      }
    }
    await this.known?.note({ links, agents: Object.fromEntries(reads.filter((r) => r.listed).map((r) => [r.role, r.id])) });
    return reads;
  }

  /**
   * The organization access item from each fleet agent's installations read (docs/guided-setup.md, "The fleet
   * admin's GitHub organization is checked through the fleet's GitHub Apps"). Ready only when every one of the six
   * apps is installed on the organization; Not ready when an app is installed but not on it; otherwise Not checked.
   */
  private orgAccess(reads: AppRead[], org: string): ReadinessItem {
    const want = org.toLowerCase();
    type Res = { name: string; id: string; result: 'reaches' | 'elsewhere' | 'no-app' | 'unknown'; reason: string; selection?: 'all' | 'selected' };
    const results: Res[] = reads.map((r): Res => {
      const base = { name: r.name, id: r.id };
      if (r.ambiguous) return { ...base, result: 'unknown', reason: `the factory lists more than one agent that could be ${r.name} (${r.ambiguous.join(', ')})` };
      const a = r.answer;
      if (!a) return { ...base, result: 'unknown', reason: 'the factory did not answer for its GitHub App' };
      if (a.status === 404) return r.listed ? { ...base, result: 'no-app', reason: 'no GitHub App yet' } : { ...base, result: 'unknown', reason: `the factory has no agent ${r.id}` };
      if (a.status !== 200) return { ...base, result: 'unknown', reason: `the factory ${a.status === 401 || a.status === 403 ? 'refused to show' : 'could not report'} its GitHub App (HTTP ${a.status})` };
      const b = rec(a.body);
      if (Array.isArray(b.owners)) {
        // The factory's list_github_app_installations answer (agent-factory, control-plane github-app-install.ts):
        // { configured, owners: [{ org, installed, error?, repositorySelection?: 'all' | 'selected', repositories, truncated? }] }.
        if (b.configured === false) return { ...base, result: 'no-app', reason: 'no GitHub App yet' };
        if (deletedOnGitHub(b.owners)) return { ...base, result: 'no-app', reason: 'its GitHub App was deleted on GitHub' };
        const all = b.owners.map(rec);
        const here = all.filter((o) => String(o.org ?? '').toLowerCase() === want);
        if (!here.length) {
          const live = all.filter((o) => o.installed !== false);
          if (!live.length) return { ...base, result: 'no-app', reason: 'its GitHub App is not installed yet' };
          const orgs = live.map((o) => String(o.org ?? '')).filter(Boolean);
          if (orgs.length !== live.length) return { ...base, result: 'unknown', reason: 'the factory did not name every organization its GitHub App is installed on' };
          return { ...base, result: 'elsewhere', reason: `its GitHub App is installed on ${[...new Set(orgs)].join(', ')}, not on ${org}` };
        }
        // Installed is enough to reach it. An app that may use every repo is said, and stops nothing: a fleet works that way.
        const on = here.filter((o) => o.installed === true && typeof o.error !== 'string');
        if (on.length) {
          const selection = on.some((o) => o.repositorySelection === 'all') ? 'all' as const : on.every((o) => o.repositorySelection === 'selected') ? 'selected' as const : undefined;
          return { ...base, result: 'reaches', reason: '', ...(selection ? { selection } : {}) };
        }
        if (here.every((o) => o.installed === false && (o.error === 'not_installed' || o.error === 'github_app_missing' || o.error === undefined))) {
          return { ...base, result: 'no-app', reason: `its GitHub App is not installed on ${org} yet` };
        }
        const err = here.map((o) => (typeof o.error === 'string' ? o.error : '')).find(Boolean);
        return { ...base, result: 'unknown', reason: err ? `the factory could not read its installation on ${org} (${err})` : `the factory did not say whether its GitHub App is installed on ${org}` };
      }
      // An older answer lists repositories only, so it does not say which organization the app is installed on.
      if (Array.isArray(b.repositories) || Array.isArray(b.installedRepos)) {
        return { ...base, result: 'unknown', reason: `the factory's answer does not say whether its GitHub App is installed on ${org}` };
      }
      return { ...base, result: 'unknown', reason: "the factory's answer for its GitHub App was not understood" };
    });
    const label = orgAccessLabel(org);
    const item = (state: ReadinessItem['state'], detail: string): ReadinessItem => ({ id: 'github-org', label, state, detail, gap: GITHUB_APPS_GAP });
    const among = (is: Res['selection']) => results.filter((r) => r.result === 'reaches' && r.selection === is).map((r) => r.name);
    const [every, unsaid] = [among('all'), among(undefined)];
    const wide = `${every.length ? ` Warning: ${named(every)} may use all repositories of ${org}. A GitHub owner limits ${every.length === 1 ? 'it' : 'them'}: ${ONLY_SELECTED}` : ''}`
      + `${unsaid.length ? ` Not known: whether ${named(unsaid)} may use all repositories or only chosen ones, because the factory does not say. A GitHub owner can look in the organization's settings, under GitHub Apps.` : ''}`;
    if (results.every((r) => r.result === 'reaches')) {
      return item('ready', `Ready: all six fleet agents' GitHub Apps are installed on ${org}. Each product team enables its own repos for them during product onboarding.${wide}`);
    }
    if (results.every((r) => r.result === 'no-app')) {
      return item('not-checked', `Not checked yet: I'll check that the fleet can reach ${org} once its GitHub Apps are installed.`);
    }
    const reach = results.filter((r) => r.result === 'reaches');
    const bad = results.filter((r) => r.result !== 'reaches');
    const failed = bad.some((r) => r.result === 'elsewhere');
    const text = groupedText(bad.map((r) => ({ name: r.name, id: r.id, word: '', reason: r.reason })));
    return item(failed ? 'not-ready' : 'not-checked',
      `${failed ? 'Not ready' : 'Not checked'}: ${text}.${reach.length ? ` ${reach.map((r) => r.name).join(', ')} ${reach.length === 1 ? 'reaches' : 'reach'} ${org}.` : ''}${wide}`);
  }

  private appsNotChecked(configuredApps: string, why: string): ReadinessItem {
    return {
      id: 'github-apps', label: GITHUB_APPS_LABEL, state: 'not-checked',
      detail: `${configuredApps ? configuredApps + ' ' : ''}Not checked: the factory's GitHub Apps for the fleet agents could not be checked: ${why}`,
      gap: GITHUB_APPS_GAP,
    };
  }

  /**
   * Each of the six fleet agents' GitHub App, from the factory's installations read, compared with that agent's
   * minimum permissions (docs/guided-setup.md, "Readiness checks each fleet agent's GitHub App from the factory").
   */
  private githubApps(reads: AppRead[], org = ''): ReadinessItem {
    if (!org) return { id: 'github-apps', label: GITHUB_APPS_LABEL, state: 'not-checked', detail: "Not checked yet: save the fleet's GitHub organization in fleet configuration first. Each agent's GitHub App is checked there.", gap: GITHUB_APPS_GAP };
    const github = githubWebOrigin(this.env);
    const helps: PermissionHelp[] = [];
    const results: Array<{ name: string; id: string; result: AppResult; reason: string }> = [];
    for (const { role, name, id, ambiguous, listed, answer: a } of reads) {
      if (ambiguous) {
        results.push({ name, id: '', result: 'unknown', reason: `the factory lists more than one agent that could be ${name} (${ambiguous.join(', ')})` });
        continue;
      }
      const unknown = (reason: string) => results.push({ name, id, result: 'unknown', reason });
      if (!a) { unknown('the factory did not answer for its GitHub App'); continue; }
      if (a.status === 404) {
        if (listed) results.push({ name, id, result: 'not-configured', reason: 'no GitHub App is configured' });
        else unknown(`the factory has no agent ${id}, so its GitHub App could not be confirmed`);
        continue;
      }
      if (a.status !== 200) {
        unknown(`the factory ${a.status === 401 || a.status === 403 ? 'refused to show' : 'could not report'} its GitHub App (HTTP ${a.status})`);
        continue;
      }
      const b = rec(a.body);
      let installs: Array<Record<string, string> | undefined>;
      if (Array.isArray(b.owners)) {
        if (b.configured === false) { results.push({ name, id, result: 'not-configured', reason: 'no GitHub App is configured' }); continue; }
        if (deletedOnGitHub(b.owners)) { results.push({ name, id, result: 'not-configured', reason: 'its GitHub App was deleted on GitHub' }); continue; }
        // Only the fleet's own organization counts, as on the GitHub Apps step.
        const owners = b.owners.map(rec).filter((o) => String(o.org ?? '').toLowerCase() === org.toLowerCase() && o.installed === true);
        if (!owners.length) { results.push({ name, id, result: 'not-configured', reason: b.configured === true ? `its GitHub App is not installed on ${org}` : 'no GitHub App is configured' }); continue; }
        installs = owners.map((o) => permsOf(o.permissions));
        const lacks = missingAcross(role, installs.filter((x): x is Record<string, string> => x !== undefined));
        const h = lacks.length ? permissionHelp('add', name, owners[0]!, org, lacks, github) : null;
        if (h) helps.push(h);
      } else if (Array.isArray(b.repositories) || Array.isArray(b.installedRepos)) {
        const listed = (Array.isArray(b.repositories) ? b.repositories : b.installedRepos) as unknown[];
        if (listed.length && !listed.some((x) => String(typeof x === 'string' ? x : rec(x).fullName ?? rec(x).full_name ?? '').toLowerCase().startsWith(org.toLowerCase() + '/'))) {
          results.push({ name, id, result: 'not-configured', reason: `its GitHub App is not installed on ${org}` }); continue;
        }
        installs = [permsOf(b.permissions)];
      } else {
        unknown("the factory's answer for its GitHub App was not understood");
        continue;
      }
      const known = installs.filter((x): x is Record<string, string> => x !== undefined);
      const missing = missingAcross(role, known);
      if (missing.length) results.push({ name, id, result: 'missing', reason: missing.join(', ') });
      else if (known.length !== installs.length) unknown('the factory did not report its GitHub App permissions');
      else results.push({ name, id, result: 'meets', reason: '' });
    }
    const meets = results.filter((r) => r.result === 'meets');
    if (meets.length === results.length) {
      return {
        id: 'github-apps', label: GITHUB_APPS_LABEL, state: 'ready',
        detail: `Ready: all six fleet agents have a GitHub App with the permissions correct for that agent (${results.map((r) => `${r.name} ${r.id}`).join(', ')}).`,
        gap: GITHUB_APPS_GAP,
      };
    }
    const bad = results.filter((r) => r.result !== 'meets');
    const text = groupedText(bad.map((r) => ({ name: r.name, id: r.id, word: r.result === 'missing' ? 'missing permissions' : r.result === 'not-configured' ? 'not configured' : 'unknown', reason: r.reason })));
    const onlyUnknown = bad.every((r) => r.result === 'unknown');
    return {
      id: 'github-apps', label: GITHUB_APPS_LABEL,
      state: onlyUnknown ? 'not-checked' : 'not-ready',
      detail: `${onlyUnknown ? 'Not checked' : 'Not ready'}: ${text}.${bad.some((r) => r.result === 'missing') ? ` ${HOW_TO_ADD_PERMISSIONS}.` : ''}${meets.length ? ` The other ${meets.length} of six have their minimum permissions.` : ''}`,
      gap: GITHUB_APPS_GAP,
      ...(helps.length ? { permissions: helps } : {}),
    };
  }

  /**
   * Find the agent for a role. Retired agents are kept here, unlike pickInstalledAgent, so a retired agent is
   * reported as retired rather than missing.
   * - PORTAL_FLEET_COMPANY set: `<company>-<role>`;
   * - otherwise the guess from the factory host when it is listed;
   * - otherwise exactly one listed id ending in `-<role>` (or, when none is listed, one retired id ending in it);
   * - otherwise more than one: ambiguous;
   * - otherwise none: missing. The id named is `<company>-<role>` with the company the other listed fleet agents
   *   share, when they share one; else the guess.
   */
  private pick(role: string, rows: Array<Record<string, unknown>>): { id: string; ambiguous?: string[] } {
    const idOf = (x: Row) => String(x.id ?? x.agentId ?? '');
    const isRetired = (x: Row) => {
      const state = typeof x.state === 'string' ? x.state : '';
      return (x.retiredAt !== undefined && x.retiredAt !== null) || state.startsWith('RETIRED') || state === 'PURGED';
    };
    const company = this.env.PORTAL_FLEET_COMPANY?.trim();
    if (company && COMPANY_SLUG.test(company)) return { id: `${company}-${role}` };
    const guess = `${this.hostCompany}-${role}`;
    const all = [...new Set(rows.map(idOf).filter(Boolean))];
    if (all.includes(guess)) return { id: guess };
    const suffix = `-${role}`;
    const ends = (id: string) => id.length > suffix.length && id.endsWith(suffix);
    const live = [...new Set(rows.filter((x) => !isRetired(x)).map(idOf).filter(Boolean))].filter(ends).sort();
    if (live.length === 1) return { id: live[0]! };
    if (live.length > 1) return { id: guess, ambiguous: live };
    const retired = all.filter(ends).sort();
    if (retired.length === 1) return { id: retired[0]! };
    if (retired.length > 1) return { id: guess, ambiguous: retired };
    const prefixes = new Set<string>();
    for (const [other] of ROLES) {
      if (other === role) continue;
      for (const id of all) if (id.length > other.length + 1 && id.endsWith(`-${other}`)) prefixes.add(id.slice(0, -(other.length + 1)));
    }
    return { id: prefixes.size === 1 ? `${[...prefixes][0]}-${role}` : guess };
  }

  /** One agent's model, from its model read or else its policy. Nothing is read for an agent that is not listed. */
  private async modelRead(p: { id: string; ambiguous?: string[] }, rows: Array<Record<string, unknown>>, call: (p: string) => Promise<Answer | null>):
    Promise<{ m: Answer | null; model?: string; modelUnknown: boolean }> {
    const id = p.id;
    if (p.ambiguous || !rows.some((x) => String(x.id ?? x.agentId ?? '') === id)) return { m: null, modelUnknown: true };
    const m = await call(`/api/v1/agents/${encodeURIComponent(id)}/models`);
    let model: string | undefined;
    let modelUnknown = false;
    if (m && m.status === 200) {
      const b = rec(m.body);
      model = typeof b.currentModel === 'string' && b.currentModel ? b.currentModel : undefined;
    } else if (m && m.status === 404) {
      model = undefined;
    } else {
      modelUnknown = true;
    }
    if (!model && !modelUnknown) {
      const pol = await call(`/api/v1/agents/${encodeURIComponent(id)}/policy?include=revision`);
      if (pol && pol.status === 200 && typeof rec(pol.body).currentModel === 'string') model = String(rec(pol.body).currentModel) || undefined;
    }
    return { m, ...(model ? { model } : {}), modelUnknown };
  }

  private async agents(rows: Array<Record<string, unknown>>, list: Answer, call: (p: string) => Promise<Answer | null>): Promise<ReadinessItem> {
    // Every read goes out at once: the catalog, and each agent's model.
    const catalogRead = call('/api/v1/models');
    const modelReads = new Map(ROLES.map(([role]) => [role, this.modelRead(this.pick(role, rows), rows, call)] as const));
    const grantReads = new Map(ROLES.map(([role]) => { const p = this.pick(role, rows); return [role, p.ambiguous || !rows.some((x) => String(x.id ?? x.agentId ?? '') === p.id) ? null : call(actionGrantsPath(p.id!))] as const; }));
    const catalogAnswer = await catalogRead;
    let approved: string[] | undefined;
    let catalogProblem = '';
    if (catalogAnswer && catalogAnswer.status === 200) {
      approved = listOf(catalogAnswer.body).map(rec).filter((m) => m.approved !== false && !m.blocked).map((m) => String(m.name ?? m.id ?? '')).filter(Boolean); // the catalog name an agent is pinned to (agent-factory #1387)
    } else {
      catalogProblem = catalogAnswer ? `the factory model catalog could not be read (HTTP ${catalogAnswer.status})` : 'the factory model catalog could not be read (the factory did not answer)';
    }
    const results: Array<{ name: string; id: string; result: AgentResult; reason: string }> = [];
    const needs = new Set<'budget' | 'model'>();
    let unapproved = false;
    for (const [role, name] of ROLES) {
      const p = this.pick(role, rows);
      if (p.ambiguous) {
        results.push({ name, id: '', result: 'unknown', reason: `the factory lists more than one agent that could be ${name} (${p.ambiguous.join(', ')})` });
        continue;
      }
      const id = p.id!;
      const row = rows.find((x) => String(x.id ?? x.agentId ?? '') === id);
      if (!row) { results.push({ name, id, result: 'missing', reason: 'not in the factory agent list' }); continue; }
      const state = typeof row.state === 'string' && row.state ? row.state : undefined;
      const problems: string[] = [];
      let unknownOnly = true;
      const retired = (row.retiredAt !== undefined && row.retiredAt !== null)
        || (state !== undefined && (state.startsWith('RETIRED') || state === 'PURGED'));
      if (retired) { problems.push(`retired${state ? ` (state ${state})` : ''}`); unknownOnly = false; }
      else if (!state) problems.push('the factory agent list reports no state for it');
      else if (state === 'PENDING_BUDGET') { problems.push(BUDGET_WAIT); unknownOnly = false; needs.add('budget'); }
      else if (!RUNNABLE_STATES.includes(state)) { problems.push(`state ${state} stops it from running`); unknownOnly = false; }

      const { m, model, modelUnknown } = (await modelReads.get(role))!;
      if (modelUnknown) problems.push(m ? `could not read its model (HTTP ${m.status})` : 'could not read its model (the factory did not answer)');
      else if (!model) { problems.push('no model'); unknownOnly = false; needs.add('model'); }
      else if (!approved) problems.push(`model ${model}, but ${catalogProblem}`);
      else if (!approved.includes(model)) { problems.push(`model ${model} is not an approved model in the factory catalog`); unknownOnly = false; needs.add('model'); }

      // A factory that refuses what nobody approved: 404 where there is no such rule.
      const grants = await grantReads.get(role);
      const gaps = grants?.status === 200 ? actionGaps(grants.body) : grants?.status === 404 ? [] : undefined;
      if (!gaps) problems.push(`could not read which of its actions are approved (${grants ? `HTTP ${grants.status}` : 'the factory did not answer'})`);
      else if (gaps.length) { problems.push(`${gaps.map(actionGapText).join(', and ')}. ${WHO_APPROVES_ACTIONS[0]!.toUpperCase()}${WHO_APPROVES_ACTIONS.slice(1)} approves them`); unknownOnly = false; unapproved = true; }

      if (!problems.length) results.push({ name, id, result: 'ok', reason: `state ${state}, model ${model}` });
      else results.push({ name, id, result: unknownOnly ? 'unknown' : 'attention', reason: problems.join('; ') });
    }
    const ok = results.filter((r) => r.result === 'ok');
    if (ok.length === results.length) {
      return { id: 'agents', label: AGENTS_LABEL, state: 'ready', detail: `Ready: all six fleet agents are set up to run, each with an approved model (${results.map((r) => `${r.name} ${r.id}`).join(', ')}).`, gap: AGENTS_GAP };
    }
    const bad = results.filter((r) => r.result !== 'ok');
    const text = groupedText(bad.map((r) => ({ name: r.name, id: r.id, word: r.result, reason: r.reason })));
    const onlyUnknown = bad.every((r) => r.result === 'unknown');
    const order = (['budget', 'model'] as const).filter((n) => needs.has(n));
    return {
      id: 'agents', label: AGENTS_LABEL,
      state: onlyUnknown ? 'not-checked' : 'not-ready',
      detail: `${onlyUnknown ? 'Not checked' : 'Not ready'}: ${text}.${ok.length ? ` The other ${ok.length} of six are ok.` : ''}`,
      gap: AGENTS_GAP,
      ...(order.length ? { needs: order } : {}), ...(unapproved ? { actions: true as const } : {}),
    };
  }

  private finley(rows: Array<Record<string, unknown>>): ReadinessItem {
        const finley = rows.find((a) => String(a.id ?? '').toLowerCase() === 'finley');
    const item = (state: ReadinessItem['state'], detail: string): ReadinessItem => ({ id: 'finley', label: FINLEY_LABEL, state, detail, gap: FINLEY_GAP });
    if (!finley) return item('not-ready', "Not available: Chuck Finley (finley) is not registered in this factory. A factory admin admits him with the factory's one-action Chuck Finley admission.");
    const houseStaff = finley.houseStaff === true
      || (finley.houseStaff !== false && !rows.some((a) => a.houseStaff === true) && typeof finley.name === 'string' && finley.name.trim() === 'Chuck Finley');
    if (!houseStaff) return item('not-ready', 'Not available: an agent with id finley is registered, but it is not marked as factory house staff.');
    const state = typeof finley.state === 'string' ? finley.state : undefined;
    if (state === 'ERROR') return item('not-ready', 'Not available: Chuck Finley is registered as house staff but is in the ERROR state.');
    const retired = (finley.retiredAt !== undefined && finley.retiredAt !== null)
      || (state !== undefined && (state.startsWith('RETIRED') || state === 'PURGED'));
    if (retired) return item('not-ready', `Not available: Chuck Finley is registered as house staff but is retired${state ? ` (state ${state})` : ''}. A factory admin admits him again with the factory's one-action Chuck Finley admission.`);
    if (state === 'PAUSED' || state === 'ISOLATED') return item('not-ready', `Not available: Chuck Finley is registered as house staff but is ${state.toLowerCase()}. A factory admin resumes him.`);
    return item('ready', `Ready: Chuck Finley is available from the factory house staff${state ? ` (state ${state})` : ''}.`);
  }

  /** Shared with every other factory call of the session, so one refresh token is never sent twice. */
  private refresh(session: PortalSession, grant: FactoryGrant): Promise<FactoryGrant | null> {
    return refreshFactoryGrant({ sessions: this.sessions, fetch: this.fetchImpl, timeoutMs: this.timeoutMs, now: this.now }, session.id, grant);
  }

  /** A read that must be of now, as for a page that waits for a change: it is not shared with an earlier page. */
  async readNow(session: PortalSession, path: string): Promise<Answer | null> {
    const grant = this.sessions.get(session.id)?.factoryGrant ?? session.factoryGrant;
    if (!grant || this.deadline?.passed) return null;
    const read = this.ask(session, grant, path);
    return this.deadline ? this.deadline.within(read, null) : read;
  }

  private async call(session: PortalSession, grant: FactoryGrant, path: string, method: 'GET' | 'POST' | 'PUT' = 'GET', body?: unknown, timeoutMs?: number): Promise<Answer | null> {
    if (method !== 'GET') {
      try { return await this.ask(session, grant, path, method, body, timeoutMs); } finally { this.reads?.forget(session.id + ' '); }
    }
    const read = () => this.ask(session, grant, path);
    if (this.reads) return this.reads.get(`${session.id} ${path}`, read, (a) => a?.status === 200 || (a?.status === 404 && (path.endsWith('/action-grants') || path === '/api/v1/teams')), this.deadline);
    if (this.deadline?.passed) return null;
    return this.deadline ? this.deadline.within(read(), null) : read();
  }

  private async ask(session: PortalSession, grant: FactoryGrant, path: string, method: 'GET' | 'POST' | 'PUT' = 'GET', body?: unknown, timeoutMs = this.timeoutMs): Promise<Answer | null> {
    let g = this.sessions.get(session.id)?.factoryGrant ?? grant;
    if (g.expiresAt && g.expiresAt <= this.now() + 5_000) g = (await this.refresh(session, g)) ?? g;
    const send = (token: string) => this.fetchImpl(this.apiOrigin + path, {
      method,
      headers: { authorization: 'Bearer ' + token, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    try {
      let res = await send(g.accessToken);
      if (res.status === 401 && g.refreshToken) {
        const next = await this.refresh(session, g);
        if (next) res = await send(next.accessToken);
      }
      const text = await res.text();
      let parsed: unknown = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* not json */ }
      return { status: res.status, body: parsed };
    } catch {
      return null;
    }
  }
}
