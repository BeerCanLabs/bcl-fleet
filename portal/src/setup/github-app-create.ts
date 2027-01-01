// Guided setup creates each fleet agent's GitHub App (map demo d8; docs/guided-setup.md, "Guided setup creates each
// fleet agent's GitHub App"). The factory owns the manifest and the key: the portal asks the factory to start a
// setup as the signed-in fleet admin, passes the factory's manifest to GitHub unchanged except for the addresses GitHub
// returns people to (the portal's own pages), and hands GitHub's one-time code straight back to the factory, which converts it
// and stores the app id, private key and webhook secret in the Keymaster. The key never reaches the portal. The
// one-time code and the signed state are never logged, stored or shown; the portal keeps only a hash of the state, to
// match GitHub's return to the session that started it.

import { createHash } from 'node:crypto';
import type { PortalSession } from '../session.ts';
import type { FactoryReadiness } from './factory-readiness.ts';
import { githubInstallUrl, githubWebOrigin, isGitHubManifestAction } from './github-urls.ts';
import { REQUIRED_IDENTITIES, requiredPermissions } from '../github/identities.ts';
import { GITHUB_REPO_CALLBACK_PATH } from './github-repo-setup.ts';

export const GITHUB_APP_START_PATH = '/ui/setup/github-app/start';
export const GITHUB_APP_CALLBACK_PATH = '/ui/setup/github-app/callback';
/** Where each agent's app is created and installed. */
export const GITHUB_APPS_PAGE = '/ui/setup?apps=1';

/** How long a started setup waits for GitHub's return: the factory's signed state lasts ten minutes. */
export const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 200;

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};


export type StartResult =
  | { kind: 'post'; action: string; manifest: Record<string, unknown>; name: string }
  | { kind: 'install'; installUrl: string; name: string }
  | { kind: 'problem'; status: number; message: string };

export type FinishResult =
  | { kind: 'install'; installUrl: string; name: string }
  | { kind: 'problem'; status: number; message: string };

interface Pending { sessionId: string; agentId: string; name: string; org: string; at: number }

const hash = (v: string) => createHash('sha256').update(v).digest('hex');

export interface GitHubAppSetupOptions {
  readiness: FactoryReadiness;
  /** The portal's public URL with its base path, such as https://factory.example/fleet. */
  publicBase: string;
  /** GitHub's web origin. Default: https://github.com, or PORTAL_GITHUB_WEB_URL. */
  githubOrigin?: string;
  now?: () => number;
}

export class GitHubAppSetup {
  private readonly readiness: FactoryReadiness;
  private readonly publicBase: string;
  private readonly now: () => number;
  private readonly github: string;
  private readonly pending = new Map<string, Pending>();

  constructor(opts: GitHubAppSetupOptions) {
    this.readiness = opts.readiness;
    this.publicBase = opts.publicBase.replace(/\/+$/, '');
    this.now = opts.now ?? Date.now;
    this.github = opts.githubOrigin ?? githubWebOrigin();
  }

  /** Where GitHub sends the fleet admin back with the one-time code. */
  get redirectUrl(): string { return this.publicBase + GITHUB_APP_CALLBACK_PATH; }

  /** Start one fleet agent's GitHub App setup on the factory for the fleet's GitHub organization. */
  async start(session: PortalSession, role: string, org: string): Promise<StartResult> {
    const who = await this.readiness.agentIdFor(session, role);
    if ('problem' in who) return { kind: 'problem', status: 409, message: who.problem };
    const { id, name } = who;
    // Each agent's minimum permissions (the same ones readiness checks) go with the start; a factory that knows the
    // field builds the manifest with exactly these (metadata:read added), an older one ignores it.
    const permissions = (REQUIRED_IDENTITIES as readonly string[]).includes(role) ? requiredPermissions(role as never) : undefined;
    const res = await this.readiness.post(session, `/api/v1/keymaster/agents/${encodeURIComponent(id)}/github-app/start`, { org, ...(permissions ? { permissions } : {}) });
    if (!res) return { kind: 'problem', status: 503, message: `The factory did not answer, so ${name}'s GitHub App was not started. Try again in a moment.` };
    const b = rec(res.body);
    if (res.status === 409 && b.error === 'github_app_exists') {
      const installUrl = githubInstallUrl(b.installUrl, this.github);
      if (!installUrl) return { kind: 'problem', status: 409, message: `${name} already has a GitHub App, but the factory did not give its install page.` };
      await this.chooseOrg(session, id, org);
      return { kind: 'install', installUrl, name };
    }
    if (res.status === 200) {
      const action = typeof b.action === 'string' ? b.action : '';
      const manifest = rec(b.manifest);
      const state = typeof b.state === 'string' ? b.state : '';
      if (!isGitHubManifestAction(action, this.github, state) || !Object.keys(manifest).length) {
        return { kind: 'problem', status: 409, message: `The factory's answer for ${name}'s GitHub App was not understood, so nothing was sent to GitHub.` };
      }
      this.remember(state, { sessionId: session.id, agentId: id, name, org, at: this.now() });
      // The factory's manifest, unchanged, except for the addresses GitHub returns people to: the fleet admin to the portal,
      // after creating and after installing the app, and for Flo's app whoever signs in to set up a product's repos.
      return { kind: 'post', action, manifest: { ...manifest, redirect_url: this.redirectUrl, setup_url: this.publicBase + GITHUB_APPS_PAGE, ...(role === 'flow' ? { callback_urls: [this.publicBase + GITHUB_REPO_CALLBACK_PATH] } : {}) }, name };
    }
    const reasons: Record<number, string> = {
      401: 'Your factory sign-in has expired. Sign in again, then try again.',
      403: `The factory did not let you set up ${name}'s GitHub App. A factory admin can.`,
      404: `${name} (${id}) is not installed on the factory.`,
    };
    // A person has to set that up first. Any other 503 passes by itself.
    if (b.error === 'github_app_setup_unconfigured') return { kind: 'problem', status: 409, message: 'The factory is not set up to create GitHub Apps yet. A factory admin sets its public address and signing key.' };
    return { kind: 'problem', status: res.status >= 400 && res.status < 500 ? res.status : 503, message: reasons[res.status] ?? `The factory could not start ${name}'s GitHub App. Try again in a moment.` };
  }

  /** Hand GitHub's one-time code to the factory, which stores the app's key in the Keymaster. */
  async finish(session: PortalSession, code: string, state: string): Promise<FinishResult> {
    this.sweep();
    const key = state ? hash(state) : '';
    const p = key ? this.pending.get(key) : undefined;
    if (!p || p.sessionId !== session.id) {
      return { kind: 'problem', status: 400, message: 'This GitHub App setup was not started from your fleet setup here, or it took longer than ten minutes. Start it again from fleet setup.' };
    }
    if (!code) {
      this.pending.delete(key);
      return { kind: 'problem', status: 400, message: `GitHub did not finish creating ${p.name}'s GitHub App. Start it again from fleet setup.` };
    }
    // The code is single use: forget the setup before handing it over, so a reload cannot send it twice.
    this.pending.delete(key);
    const res = await this.readiness.post(session, '/api/v1/keymaster/github-app/conversions', { code, state });
    if (!res) return { kind: 'problem', status: 503, message: `The factory did not answer, so ${p.name}'s GitHub App may not be stored. Check again from fleet setup.` };
    const b = rec(res.body);
    if (res.status === 200) {
      const installUrl = githubInstallUrl(b.installUrl, this.github);
      if (!installUrl) return { kind: 'problem', status: 409, message: `${p.name}'s GitHub App was stored, but the factory did not give its install page. Install it from fleet setup.` };
      await this.chooseOrg(session, p.agentId, p.org);
      return { kind: 'install', installUrl, name: p.name };
    }
    const reasons: Record<number, string> = {
      401: 'Your factory sign-in has expired. Sign in again, then start the app again from fleet setup.',
      403: `The factory did not let you finish ${p.name}'s GitHub App. The person who started it finishes it.`,
      409: `GitHub created ${p.name}'s app somewhere the factory did not expect, so nothing was stored. Delete that app on GitHub and start again from fleet setup.`,
    };
    return { kind: 'problem', status: res.status >= 400 && res.status < 500 ? res.status : 503, message: reasons[res.status] ?? `The factory could not store ${p.name}'s GitHub App. Start it again from fleet setup.` };
  }

  /**
   * Record the fleet's organization as one the agent's app serves, so the factory reads and mints for it. Merged
   * with the organizations already chosen. A refusal here is not fatal: readiness then says the app is not installed.
   */
  private async chooseOrg(session: PortalSession, agentId: string, org: string): Promise<void> {
    await this.readiness.post(session, `/api/v1/keymaster/agents/${encodeURIComponent(agentId)}/github-app/installations`, { orgs: [org] });
  }

  private remember(state: string, p: Pending): void {
    this.sweep();
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value as string);
    this.pending.set(hash(state), p);
  }

  private sweep(): void {
    const now = this.now();
    for (const [k, v] of this.pending) if (now - v.at > PENDING_TTL_MS) this.pending.delete(k);
  }
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const STYLE = 'body{font-family:system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;line-height:1.5}'
  + 'button,a.button{font:inherit;padding:.5rem 1rem;border-radius:8px;border:1px solid #0b5cad;background:#0b5cad;color:#fff;cursor:pointer;text-decoration:none}';

/** The page that sends the factory's manifest to GitHub. The form submits itself; the button is for no script. */
export function manifestPostPage(r: { action: string; manifest: Record<string, unknown>; name: string }): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>Create ${esc(r.name)}'s GitHub App</title><style>${STYLE}</style></head><body>
<h1>Create ${esc(r.name)}'s GitHub App</h1>
<p>Taking you to GitHub to approve ${esc(r.name)}'s GitHub App with the permissions ${esc(r.name)} needs. When you approve it, GitHub sends you back here and the app's key goes straight to the factory's Keymaster.</p>
<form id="manifest-form" method="post" action="${esc(r.action)}"><input type="hidden" name="manifest" value="${esc(JSON.stringify(r.manifest))}"><button type="submit">Continue to GitHub</button></form>
<script>document.getElementById('manifest-form').submit();</script>
</body></html>`;
}

/** A plain page for a GitHub App setup that could not go on, with the way back to fleet setup. */
export function setupProblemPage(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>GitHub App setup</title><style>${STYLE}</style></head><body>
<h1>GitHub App setup</h1>
<p>${esc(message)}</p>
<p><a class="button" href="/ui/setup?apps=1">Back to fleet setup</a></p>
</body></html>`;
}
