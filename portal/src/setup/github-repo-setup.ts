// A product's repo is created, and the fleet's GitHub Apps are added to it, with the authorization of the person who asks
// for it (docs/github-repo-setup.md). GitHub decides whether that person may. The factory keeps the app's client secret,
// so it does the whole exchange: it uses the person's token at once for this one repo and these apps, and drops it. The
// portal never sees the token. It sends the person to GitHub, hands GitHub's one-time code to the factory, and keeps only a
// hash of the state, to match the return to the session that started it. A factory that does not offer this answers 404;
// then nothing here is used, and the page shows one link per app.

import { createHash } from 'node:crypto';
import type { FleetIdentity } from '../../../access/interface.ts';
import type { InstallationInspector } from '../github/validate.ts';
import { FLEET_ROLES } from '../github/factory-installations.ts';
import type { PortalSession } from '../session.ts';
import type { FactoryReadiness } from './factory-readiness.ts';
import { githubAuthorizeUrl, githubInstallUrl, githubSsoUrl, githubWebOrigin } from './github-urls.ts';
import { PENDING_TTL_MS } from './github-app-create.ts';
import { sameRepo } from './repo-ownership.ts';

export const GITHUB_REPO_CALLBACK_PATH = '/ui/setup/github-repo/callback';
const MAX_PENDING = 500;

/** The page of one product where its repo is created and the fleet's apps are added to it. */
export const repoSetupPath = (productId: string): string => `/ui/products/${encodeURIComponent(productId)}/github`;

/** Shown after the team chose another name for a repo that is not there yet. */
export const REPO_RENAMED = 'The repo has a new name and is not created yet.';

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const hash = (v: string) => createHash('sha256').update(v).digest('hex');

/** The repo to create. Left out when the repo is there already. */
export interface RepoToCreate { visibility: string; description: string; template: string | null; topics: string[] }

export interface AppResult { name: string; result: 'added' | 'already' | 'not-installed' | 'refused' | 'unknown' }

export type RepoSetupStart = { kind: 'go'; url: string } | { kind: 'problem'; status: number; message: string };
export type RepoSetupFinish =
  | { kind: 'done'; productId: string; repo: string; created: boolean; apps: AppResult[] }
  | { kind: 'problem'; status: number; message: string; productId?: string; repoExists?: true; ssoUrl?: string };

interface Pending { sessionId: string; productId: string; repo: string; create: boolean; apps: Array<{ id: string; name: string }>; at: number }

/** What is said for the factory's error codes. The factory's own text is not shown. */
function problemText(error: string, repo: string): string | undefined {
  const org = repo.split('/')[0]!;
  const texts: Record<string, string> = {
    may_not_create: `GitHub does not let you create a repo in ${org}, so nothing was created. Ask someone who may, or let Flo create it.`,
    not_repo_admin: `You are not an admin of ${repo} on GitHub, so no app was added. Ask an admin of the repo to do this step.`,
    sso_required: `${org} asks for single sign-on. Authorize it for ${org} on GitHub, then try again.`,
    repo_exists: `A repo named ${repo} already exists and was not made for this product, so nothing in it was changed.`,
    repo_not_marked: `${repo} was created, but it could not be marked as this product's. Try again.`,
    app_lacks_permission: 'Flo\'s GitHub App does not have the permissions for this step yet. A fleet admin adds them on GitHub.',
    code_refused: 'GitHub did not accept the authorization, or it took too long. Start again.',
  };
  return Object.hasOwn(texts, error) ? texts[error] : undefined;
}

export class GitHubRepoSetup {
  private readonly factory: FactoryReadiness;
  private readonly redirectUri: string;
  private readonly github: string;
  private readonly now: () => number;
  private readonly pending = new Map<string, Pending>();

  constructor(opts: { factory: FactoryReadiness; publicBase: string; githubOrigin?: string; now?: () => number }) {
    this.factory = opts.factory;
    this.redirectUri = opts.publicBase.replace(/\/+$/, '') + GITHUB_REPO_CALLBACK_PATH;
    this.github = opts.githubOrigin ?? githubWebOrigin();
    this.now = opts.now ?? Date.now;
  }

  /** Whether the factory can do this for the organization now. Anything but a clear yes is a no. */
  async offered(session: PortalSession, org: string): Promise<boolean> {
    const flo = await this.factory.agentIdFor(session, 'flow');
    if ('problem' in flo) return false;
    const res = await this.factory.request(session, 'GET', `/api/v1/keymaster/agents/${encodeURIComponent(flo.id)}/github-app/repo-setup?org=${encodeURIComponent(org)}`);
    return res?.status === 200 && rec(res.body).ready === true;
  }

  async start(session: PortalSession, ask: { productId: string; repo: string; create?: RepoToCreate }): Promise<RepoSetupStart> {
    const fleet = await this.factory.fleetAgents(session);
    if ('problem' in fleet) return { kind: 'problem', status: 409, message: fleet.problem };
    const apps = fleet.agents.map(({ id, name }) => ({ id, name }));
    const flo = fleet.agents.find((a) => a.role === 'flow')!;
    const res = await this.factory.post(session, `/api/v1/keymaster/agents/${encodeURIComponent(flo.id)}/github-app/repo-setup/start`, {
      repo: ask.repo, ...(ask.create ? { create: ask.create } : {}), apps: apps.map((a) => a.id), redirectUri: this.redirectUri,
    });
    const b = rec(res?.body);
    if (res?.status !== 200) {
      return { kind: 'problem', status: 502, message: problemText(String(b.error ?? ''), ask.repo) ?? 'The factory could not start this step, so nothing was changed. Try again in a moment.' };
    }
    const state = typeof b.state === 'string' ? b.state : '';
    const url = githubAuthorizeUrl(b.authorizeUrl, this.github, { state, redirectUri: this.redirectUri });
    if (!url) return { kind: 'problem', status: 502, message: 'The factory\'s answer was not understood, so you were not sent to GitHub.' };
    this.sweep();
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value as string);
    this.pending.set(hash(state), { sessionId: session.id, productId: ask.productId, repo: ask.repo, create: Boolean(ask.create), apps, at: this.now() });
    return { kind: 'go', url };
  }

  /** GitHub sent the person back. Only the session that started this can finish it, once. */
  async finish(session: PortalSession, back: { code: string; state: string }): Promise<RepoSetupFinish> {
    this.sweep();
    const key = hash(back.state);
    const p = back.state ? this.pending.get(key) : undefined;
    if (!p || p.sessionId !== session.id) {
      return { kind: 'problem', status: 400, message: 'This step was not started from your portal page, or it took longer than ten minutes. Start it again from the product.' };
    }
    this.pending.delete(key);
    const no = (status: number, message: string, more: { repoExists?: true; ssoUrl?: string } = {}): RepoSetupFinish => ({ kind: 'problem', status, message, productId: p.productId, ...more });
    if (!back.code) return no(400, 'GitHub was not given your authorization, so nothing was changed.');
    const res = await this.factory.post(session, '/api/v1/keymaster/github-app/repo-setup/finish', { code: back.code, state: back.state });
    if (!res) return no(502, `The factory did not answer, so it is not known what was done for ${p.repo}. Try again: what is done already is kept.`);
    const b = rec(res.body);
    if (res.status !== 200) {
      const error = String(b.error ?? '');
      const ssoUrl = error === 'sso_required' ? githubSsoUrl(b.ssoUrl, this.github, p.repo.split('/')[0]!) : '';
      return no(res.status === 403 ? 403 : 409, problemText(error, p.repo) ?? `The factory could not finish this step for ${p.repo}. Try again: what is done already is kept.`,
        { ...(error === 'repo_exists' && p.create ? { repoExists: true as const } : {}), ...(ssoUrl ? { ssoUrl } : {}) });
    }
    if (!sameRepo(typeof b.repo === 'string' ? b.repo : '', p.repo)) return no(502, 'The factory answered about another repo, so nothing was recorded.');
    const rows = (Array.isArray(b.apps) ? b.apps : []).map(rec);
    const apps = p.apps.map(({ id, name }): AppResult => {
      const said = rows.find((r) => r.agentId === id)?.result;
      return { name, result: (['added', 'already', 'not-installed', 'refused'] as const).find((r) => r === said) ?? 'unknown' };
    });
    return { kind: 'done', productId: p.productId, repo: p.repo, created: b.created === true, apps };
  }

  private sweep(): void {
    for (const [k, v] of this.pending) if (this.now() - v.at > PENDING_TTL_MS) this.pending.delete(k);
  }
}

export interface AppOnRepo { name: string; state: 'on' | 'missing' | 'not-installed' | 'unknown'; url?: string }

/** Each fleet app on the repo as the factory reads it from GitHub now, with the page where a missing one is added. */
export async function appsOnRepo(inspector: InstallationInspector, repo: string, github = githubWebOrigin()): Promise<AppOnRepo[]> {
  return Promise.all(FLEET_ROLES.map(async (role): Promise<AppOnRepo> => {
    const name = role === 'flow' ? 'Flo' : role[0]!.toUpperCase() + role.slice(1);
    try {
      if ((await inspector.installation(role as FleetIdentity, repo)).installed) return { name, state: 'on' };
      const app = await inspector.appOn?.(role as FleetIdentity, repo.split('/')[0]!);
      const url = githubInstallUrl(app?.installUrl, github);
      return { name, state: app?.installed === true ? 'missing' : 'not-installed', ...(url ? { url } : {}) };
    } catch {
      return { name, state: 'unknown' };
    }
  }));
}
