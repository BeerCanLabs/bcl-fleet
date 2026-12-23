// Guided setup readiness on a portal pointed at a factory: the six fleet agents running with LLM access,
// Chuck Finley available from the factory house staff, and each fleet agent's GitHub App with the permissions
// correct for that agent (GA gap 4), checked from the factory with the signed-in fleet admin's
// own factory authorization (docs/guided-setup.md, "Readiness checks the fleet agents and Chuck Finley from the
// factory"; GA gaps 3 and 7). The same rules as `factory fleet status` without --verify. Reads only: no agent is
// woken, resumed or changed. The authorization is never logged or returned.

import type { FactoryGrant, PortalSession, SessionStore } from '../session.ts';
import { agentListOf } from './installed-agent.ts';
import type { ReadinessItem } from './guided.ts';
import { companyFromHost } from '../../../fleet/company.ts';
import { REQUIRED_PERMISSIONS, missingPermissions } from '../github/identities.ts';
import type { GitHubPermissions } from '../../../access/interface.ts';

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
  ['flow', 'Flow'], ['archie', 'Archie'], ['cody', 'Cody'], ['rev', 'Rev'], ['tessa', 'Tessa'], ['thanos', 'Thanos'],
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
}

const notChecked = (id: 'agents' | 'finley' | 'github-apps', label: string, why: string, gap: string): ReadinessItem =>
  ({ id, label, state: 'not-checked', detail: `Not checked: ${why}`, gap });

export const AGENTS_LABEL = 'Fleet agents running with LLM access (Flow, Archie, Cody, Rev, Tessa, Thanos)';
export const FINLEY_LABEL = 'Chuck Finley available (factory house staff, budget governance)';
const AGENTS_GAP = 'GA gap: fleet agents running with access to LLMs';
const FINLEY_GAP = 'GA gap: Chuck Finley availability';
export const GITHUB_APPS_LABEL = 'One GitHub App per fleet agent';
const GITHUB_APPS_GAP = 'GA gap: GitHub Apps per agent';
const RANK: Record<string, number> = { read: 1, write: 2 };

type AppResult = 'meets' | 'missing' | 'not-configured' | 'unknown';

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

export class FactoryReadiness {
  private readonly apiOrigin: string;
  private readonly sessions: SessionStore;
  private readonly env: Record<string, string | undefined>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly hostCompany: string;

  constructor(opts: FactoryReadinessOptions) {
    this.apiOrigin = new URL(opts.factoryUrl).origin;
    this.sessions = opts.sessions;
    this.env = opts.env ?? process.env;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.now = opts.now ?? Date.now;
    this.hostCompany = companyFromHost(new URL(opts.factoryUrl).host);
  }

  /** The agents and Finley items for one signed-in fleet admin's portal session. */
  async itemsFor(session: PortalSession | null, configuredApps = ''): Promise<{ agents: ReadinessItem; finley: ReadinessItem; githubApps: ReadinessItem }> {
    const grant = session?.factoryGrant;
    if (!session || !grant) {
      const why = 'the portal has no factory authorization for you; sign in with the Agent Factory to check the factory.';
      return {
        agents: notChecked('agents', AGENTS_LABEL, why, AGENTS_GAP),
        finley: notChecked('finley', FINLEY_LABEL, why, FINLEY_GAP),
        githubApps: this.appsNotChecked(configuredApps, why),
      };
    }
    const call = (path: string) => this.call(session, grant, path);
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
      };
    }
    const rows = (agentListOf(list!.body) ?? []).map(rec);
    return { agents: await this.agents(rows, list!, call), finley: this.finley(rows), githubApps: await this.githubApps(rows, call) };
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
  private async githubApps(rows: Array<Record<string, unknown>>, call: (p: string) => Promise<Answer | null>): Promise<ReadinessItem> {
    const idOf = (x: Row) => String(x.id ?? x.agentId ?? '');
    const results: Array<{ name: string; id: string; result: AppResult; reason: string }> = [];
    for (const [role, name] of ROLES) {
      const p = this.pick(role, rows);
      if (p.ambiguous) {
        results.push({ name, id: '', result: 'unknown', reason: `the factory lists more than one agent that could be ${name} (${p.ambiguous.join(', ')})` });
        continue;
      }
      const id = p.id!;
      const listed = rows.some((x) => idOf(x) === id);
      const a = await call(`/api/v1/keymaster/agents/${encodeURIComponent(id)}/github-app/installations`);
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
        const owners = b.owners.map(rec).filter((o) => o.installed !== false);
        if (!owners.length) { results.push({ name, id, result: 'not-configured', reason: b.configured === true ? 'its GitHub App is not installed anywhere' : 'no GitHub App is configured' }); continue; }
        installs = owners.map((o) => permsOf(o.permissions));
      } else if (Array.isArray(b.repositories) || Array.isArray(b.installedRepos)) {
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
    const text = bad.map((r) => `${r.name}${r.id ? ` (${r.id})` : ''} ${r.result === 'missing' ? 'missing permissions' : r.result === 'not-configured' ? 'not configured' : 'unknown'}: ${r.reason}`).join('; ');
    const onlyUnknown = bad.every((r) => r.result === 'unknown');
    return {
      id: 'github-apps', label: GITHUB_APPS_LABEL,
      state: onlyUnknown ? 'not-checked' : 'not-ready',
      detail: `${onlyUnknown ? 'Not checked' : 'Not ready'}: ${text}.${meets.length ? ` The other ${meets.length} of six have their minimum permissions.` : ''}`,
      gap: GITHUB_APPS_GAP,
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

  private async agents(rows: Array<Record<string, unknown>>, list: Answer, call: (p: string) => Promise<Answer | null>): Promise<ReadinessItem> {
    const catalogAnswer = await call('/api/v1/models');
    let approved: string[] | undefined;
    let catalogProblem = '';
    if (catalogAnswer && catalogAnswer.status === 200) {
      approved = listOf(catalogAnswer.body).map(rec).filter((m) => m.approved !== false && !m.blocked).map((m) => String(m.id ?? m.name ?? '')).filter(Boolean);
    } else {
      catalogProblem = catalogAnswer ? `the factory model catalog could not be read (HTTP ${catalogAnswer.status})` : 'the factory model catalog could not be read (the factory did not answer)';
    }
    const results: Array<{ name: string; id: string; result: AgentResult; reason: string }> = [];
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
      else if (!RUNNABLE_STATES.includes(state)) { problems.push(`state ${state} stops it from running`); unknownOnly = false; }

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
      if (modelUnknown) problems.push(m ? `could not read its model (HTTP ${m.status})` : 'could not read its model (the factory did not answer)');
      else if (!model) { problems.push('no model'); unknownOnly = false; }
      else if (!approved) problems.push(`model ${model}, but ${catalogProblem}`);
      else if (!approved.includes(model)) { problems.push(`model ${model} is not an approved model in the factory catalog`); unknownOnly = false; }

      if (!problems.length) results.push({ name, id, result: 'ok', reason: `state ${state}, model ${model}` });
      else results.push({ name, id, result: unknownOnly ? 'unknown' : 'attention', reason: problems.join('; ') });
    }
    const ok = results.filter((r) => r.result === 'ok');
    if (ok.length === results.length) {
      return { id: 'agents', label: AGENTS_LABEL, state: 'ready', detail: `Ready: all six fleet agents are set up to run, each with an approved model (${results.map((r) => `${r.name} ${r.id}`).join(', ')}).`, gap: AGENTS_GAP };
    }
    const bad = results.filter((r) => r.result !== 'ok');
    const text = bad.map((r) => `${r.name}${r.id ? ` (${r.id})` : ''} ${r.result}: ${r.reason}`).join('; ');
    const onlyUnknown = bad.every((r) => r.result === 'unknown');
    return {
      id: 'agents', label: AGENTS_LABEL,
      state: onlyUnknown ? 'not-checked' : 'not-ready',
      detail: `${onlyUnknown ? 'Not checked' : 'Not ready'}: ${text}.${ok.length ? ` The other ${ok.length} of six are ok.` : ''}`,
      gap: AGENTS_GAP,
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

  private async refresh(session: PortalSession, grant: FactoryGrant): Promise<FactoryGrant | null> {
    if (!grant.refreshToken) return null;
    try {
      const res = await this.fetchImpl(grant.tokenEndpoint, {
        method: 'POST',
        redirect: 'manual', // never follow a redirect with a refresh token
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'refresh_token', refresh_token: grant.refreshToken, client_id: grant.clientId, resource: grant.resource,
        }).toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const b = rec(await res.json().catch(() => null));
      if (res.status !== 200 || typeof b.access_token !== 'string') return null;
      const next: FactoryGrant = {
        ...grant,
        accessToken: b.access_token,
        ...(typeof b.refresh_token === 'string' ? { refreshToken: b.refresh_token } : {}),
        ...(typeof b.expires_in === 'number' ? { expiresAt: this.now() + b.expires_in * 1000 } : {}),
      };
      const s = this.sessions.get(session.id);
      if (s) s.factoryGrant = next;
      return next;
    } catch {
      return null;
    }
  }

  private async call(session: PortalSession, grant: FactoryGrant, path: string): Promise<Answer | null> {
    let g = this.sessions.get(session.id)?.factoryGrant ?? grant;
    if (g.expiresAt && g.expiresAt <= this.now() + 5_000) g = (await this.refresh(session, g)) ?? g;
    const send = (token: string) => this.fetchImpl(this.apiOrigin + path, {
      method: 'GET',
      headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(this.timeoutMs),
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
