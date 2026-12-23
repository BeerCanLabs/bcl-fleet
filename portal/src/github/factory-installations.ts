// On a portal pointed at a factory, the repo check and the product's green checks read each fleet agent's
// GitHub App from the factory (docs/guided-setup.md, "The repo check reads each fleet agent's GitHub App from the
// factory"; GA gap 4). The factory's GET /api/v1/keymaster/agents/<id>/github-app/installations answers names only,
// never a key, and is asked with the signed-in person's own factory authorization, which is never logged or returned.

import type { FleetIdentity, GitHubPermissions } from '../../../access/interface.ts';
import type { FactoryGrant, PortalSession, SessionStore } from '../session.ts';
import type { InstallationInfo, InstallationInspector } from './validate.ts';
import { agentListOf, pickInstalledAgent } from '../setup/installed-agent.ts';
import { companyFromHost } from '../../../fleet/company.ts';

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

const COMPANY_SLUG = /^[a-z0-9][a-z0-9-]{0,40}$/;

export const FLEET_ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'] as const;

/** Thrown when the factory's answer does not let the check say whether the app is installed. */
export class UnconfirmedInstallation extends Error {}

export interface FactoryGitHubAppsOptions {
  factoryUrl: string;
  sessions: SessionStore;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

interface Answer { status: number; body: unknown }

type AgentPick = { kind: 'id'; id: string; guessed: boolean } | { kind: 'ambiguous'; candidates: string[] };

export class FactoryGitHubApps {
  private readonly apiOrigin: string;
  private readonly sessions: SessionStore;
  private readonly env: Record<string, string | undefined>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly hostCompany: string;

  constructor(opts: FactoryGitHubAppsOptions) {
    this.apiOrigin = new URL(opts.factoryUrl).origin;
    this.sessions = opts.sessions;
    this.env = opts.env ?? process.env;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.now = opts.now ?? Date.now;
    this.hostCompany = companyFromHost(new URL(opts.factoryUrl).host);
  }

  /** An inspector for one signed-in person's portal session. */
  inspectorFor(session: PortalSession | null): InstallationInspector {
    // One agent list read and one installations read per agent, shared by every repo and identity of this request.
    const cache = new Map<string, Promise<unknown>>();
    const memo = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
      if (!cache.has(key)) cache.set(key, fn());
      return cache.get(key) as Promise<T>;
    };
    const read = async (identity: FleetIdentity): Promise<AppRead> => {
      if (!(FLEET_ROLES as readonly string[]).includes(identity)) {
        throw new UnconfirmedInstallation(`the factory check does not cover ${identity}`);
      }
      if (!session) throw new UnconfirmedInstallation('sign in required');
      const grant = session.factoryGrant;
      if (!grant) throw new UnconfirmedInstallation("the portal has no factory authorization for you; sign in with the Agent Factory");
      const id = await memo('agent:' + identity, async (): Promise<AgentPick> => {
        const company = this.env.PORTAL_FLEET_COMPANY?.trim();
        if (company && COMPANY_SLUG.test(company)) return { kind: 'id', id: `${company}-${identity}`, guessed: false };
        const list = await memo('list', () => this.call(session, grant, '/api/v1/registry/agents'));
        return this.pick(identity, list);
      });
      if (id.kind === 'ambiguous') throw new UnconfirmedInstallation(`more than one agent could be ${identity}: ${id.candidates.join(', ')}`);
      const agentId = id.id;
      const answer = await memo('app:' + agentId, () => this.call(session, this.sessions.get(session.id)?.factoryGrant ?? grant,
        `/api/v1/keymaster/agents/${encodeURIComponent(agentId)}/github-app/installations`));
      // The factory answers 404 on this read when the agent does not exist. A 404 is 'not installed' only when the
      // factory's agent list shows the agent; otherwise the agent could not be found, so the check could not confirm it.
      let listed = false;
      if (answer?.status === 404) {
        const list = await memo('list', () => this.call(session, this.sessions.get(session.id)?.factoryGrant ?? grant, '/api/v1/registry/agents'));
        listed = agentListed(list, agentId);
      }
      return { agentId, guessed: !listed, answer };
    };
    return {
      installation: async (identity, repo) => installationFrom(await read(identity), repo),
      installUrl: async (identity) => installUrlFrom(await read(identity)),
      // The factory read the installation from GitHub itself (it lists the repositories the installation covers).
      probe: async () => ({ ok: true as const }),
    };
  }

  private pick(role: string, list: Answer | null): AgentPick {
    const guess = `${this.hostCompany}-${role}`;
    if (!list || list.status !== 200 || !agentListOf(list.body)) return { kind: 'id', id: guess, guessed: true };
    const pick = pickInstalledAgent(role as 'flow', guess, list);
    if (pick.kind === 'ambiguous') return pick;
    return { kind: 'id', id: pick.id, guessed: pick.how === 'fallback' };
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

interface AppRead { agentId: string; /** True unless the factory's agent list shows this agent. */ guessed: boolean; answer: Answer | null }

/** Whether the factory's agent list (read successfully) shows this agent id, retired or not. */
function agentListed(list: Answer | null, id: string): boolean {
  if (!list || list.status !== 200) return false;
  const rows = agentListOf(list.body);
  if (!rows) return false;
  return rows.some((r) => (typeof r === 'string' ? r : String(rec(r).id ?? rec(r).agentId ?? '')) === id);
}

function ownersOf(read: AppRead): Record<string, unknown>[] {
  const a = read.answer;
  if (!a) throw new UnconfirmedInstallation('the factory could not be reached');
  if (a.status === 401 || a.status === 403) throw new UnconfirmedInstallation(`the factory refused to show ${read.agentId}'s GitHub App (HTTP ${a.status})`);
  if (a.status === 404) {
    if (read.guessed) throw new UnconfirmedInstallation(`the factory has no agent ${read.agentId}`);
    return [];
  }
  if (a.status !== 200) throw new UnconfirmedInstallation(`the factory answered HTTP ${a.status} for ${read.agentId}'s GitHub App`);
  const b = rec(a.body);
  if (Array.isArray(b.owners)) {
    if (b.configured === false) return [];
    return b.owners.map(rec);
  }
  // Older shape: { repositories, permissions }.
  if (Array.isArray(b.repositories) || Array.isArray(b.installedRepos)) {
    return [{ installed: true, repositories: b.repositories ?? b.installedRepos, permissions: b.permissions }];
  }
  throw new UnconfirmedInstallation(`the factory's answer for ${read.agentId}'s GitHub App was not understood`);
}

function repoNames(o: Record<string, unknown>): string[] {
  return (Array.isArray(o.repositories) ? o.repositories : [])
    .map((x) => (typeof x === 'string' ? x : String(rec(x).full_name ?? rec(x).name ?? '')))
    .filter(Boolean);
}

function permissionsOf(o: Record<string, unknown>): GitHubPermissions | undefined {
  if (!o.permissions || typeof o.permissions !== 'object' || Array.isArray(o.permissions)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.permissions as Record<string, unknown>)) if (typeof v === 'string') out[k] = v;
  return out as GitHubPermissions;
}

function installationFrom(read: AppRead, repo: string): InstallationInfo {
  const owners = ownersOf(read);
  const want = repo.toLowerCase();
  const owner = want.split('/')[0] ?? '';
  let unconfirmed: string | undefined;
  let notOnRepo: Record<string, unknown> | undefined;
  for (const o of owners) {
    if (o.installed === false) { notOnRepo ??= o; continue; }
    const listed = repoNames(o).some((r) => r.toLowerCase() === want);
    const all = o.repositorySelection === 'all' && String(o.org ?? '').toLowerCase() === owner;
    if (typeof o.error === 'string' && !listed) { unconfirmed ??= `the factory could not read ${read.agentId}'s installed repositories (${o.error})`; continue; }
    if (listed || (all && o.truncated !== true)) {
      const permissions = permissionsOf(o);
      if (!permissions) throw new UnconfirmedInstallation(`the factory did not report ${read.agentId}'s GitHub App permissions`);
      return { installed: true, permissions };
    }
    if (all && o.truncated === true) { unconfirmed ??= `the factory's list of ${read.agentId}'s installed repositories is incomplete`; continue; }
    notOnRepo ??= o;
  }
  if (unconfirmed) throw new UnconfirmedInstallation(unconfirmed);
  return { installed: false };
}

function installUrlFrom(read: AppRead): string | undefined {
  let owners: Record<string, unknown>[];
  try { owners = ownersOf(read); } catch { return undefined; }
  for (const o of owners) {
    const u = typeof o.installUrl === 'string' ? o.installUrl : '';
    if (/^https:\/\/[^\s]+\/apps\/[a-z0-9-]+\/installations\/new$/.test(u)) return u;
  }
  return undefined;
}
