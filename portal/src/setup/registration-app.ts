// The factory's registration app (docs/github-repo-setup.md, "Once for the factory"): the fleet's seventh GitHub App. It belongs to
// no agent, an organization owner installs it on all repositories, and the factory keeps its client id and secret and no key, so it
// acts only as a person who has just signed in. Fleet setup has the factory start it, passes the factory's manifest to GitHub
// unchanged, and hands GitHub's one-time code straight back. The portal keeps only a hash of the state.

import { createHash } from 'node:crypto';
import type { PortalSession } from '../session.ts';
import type { FactoryReadiness } from './factory-readiness.ts';
import { githubInstallUrl, githubWebOrigin, isGitHubManifestAction } from './github-urls.ts';
import { PENDING_TTL_MS } from './github-app-create.ts';
import { permissionWords } from './app-permissions.ts';
import { appNameField } from './app-names.ts';

export const REGISTRATION_APP_START_PATH = '/ui/setup/registration-app/start';
export const REGISTRATION_APP_CALLBACK_PATH = '/ui/setup/registration-app/callback';
const API = '/api/v1/keymaster/github-registration-app';
const MAX_PENDING = 50;
/** What the app needs (the factory's manifest asks for the same), so that a missing one can be said with its level. */
const NEEDS: Record<string, string> = { administration: 'write', contents: 'read', metadata: 'read', installation_repositories: 'write' };
const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const hash = (v: string) => createHash('sha256').update(v).digest('hex');

/** The seventh row of the GitHub Apps step. */
export interface RegistrationAppRow {
  /** no-app: create it; other-org: it belongs to another organization; created: an owner installs it on all repositories. */
  state: 'no-app' | 'other-org' | 'created' | 'unknown';
  detail: string;
  installUrl?: string;
  /** What GitHub left out of the app, and how an owner adds it. */
  missing?: { text: string; url: string };
}

export type RegistrationAppStart = { kind: 'post'; action: string; manifest: Record<string, unknown> } | { kind: 'problem'; status: number; message: string };
export type RegistrationAppFinish =
  | { kind: 'created'; org: string; installUrl: string; missing?: { text: string; url: string } }
  | { kind: 'problem'; status: number; message: string };

export class RegistrationApp {
  private readonly factory: FactoryReadiness;
  private readonly redirectUri: string;
  private readonly github: string;
  private readonly now: () => number;
  private readonly pending = new Map<string, { sessionId: string; at: number }>();
  /** By the app's name, what it lacked when it was created. The factory cannot look later: it holds no key of it. */
  private readonly lacking = new Map<string, string[]>();

  constructor(opts: { factory: FactoryReadiness; publicBase: string; githubOrigin?: string; now?: () => number }) {
    this.factory = opts.factory;
    this.redirectUri = opts.publicBase.replace(/\/+$/, '') + REGISTRATION_APP_CALLBACK_PATH;
    this.github = opts.githubOrigin ?? githubWebOrigin();
    this.now = opts.now ?? Date.now;
  }

  private missingOf(org: string, slug: string, names: string[]): { text: string; url: string } | undefined {
    const words = names.filter((k) => Object.hasOwn(NEEDS, k)).map((k) => permissionWords(`${k}:${NEEDS[k]}`));
    if (!words.length || !SLUG.test(org) || !SLUG.test(slug)) return undefined;
    return {
      url: `${this.github}/organizations/${org}/settings/apps/${slug}/permissions`,
      text: `GitHub created the registration app without ${words.join(', ')}. On its Permissions & events page set ${words.join(' and ')} and save. Then an owner of ${org} accepts the change on the installation.`,
    };
  }

  /** Null on a factory that has no registration app to offer. */
  async row(session: PortalSession, org: string): Promise<RegistrationAppRow | null> {
    const res = await this.factory.request(session, 'GET', API);
    if (res?.status === 404) return null;
    const b = rec(res?.body);
    if (res?.status !== 200) return { state: 'unknown', detail: res?.status === 403 ? 'The factory did not let you see it.' : 'The factory did not answer for it just now.' };
    if (b.configured !== true) return { state: 'no-app', detail: 'Not created yet. New products get their repo with it, through one GitHub sign-in.' };
    const its = typeof b.org === 'string' ? b.org : '';
    const slug = typeof b.slug === 'string' ? b.slug : '';
    const installUrl = githubInstallUrl(b.installUrl, this.github);
    if (its.toLowerCase() !== org.toLowerCase()) return { state: 'other-org', detail: `The factory has one of ${its || 'another organization'}, not of ${org}.` };
    const missing = this.missingOf(its, slug, this.lacking.get(slug) ?? []);
    return {
      state: 'created', ...(installUrl ? { installUrl } : {}), ...(missing ? { missing } : {}),
      detail: `Created on ${org}. An owner installs it on "All repositories". The portal cannot see whether that is done, or whether the app was deleted on GitHub since.`,
    };
  }

  async start(session: PortalSession, org: string, replace: boolean, prefix = ''): Promise<RegistrationAppStart> {
    const res = await this.factory.post(session, `${API}/start`, { org, redirectUri: this.redirectUri, ...(replace ? { replace: true } : {}), ...appNameField(prefix, 'registration') });
    const problem = (status: number, message: string): RegistrationAppStart => ({ kind: 'problem', status, message });
    if (!res) return problem(503, 'The factory did not answer, so the registration app was not started. Try again in a moment.');
    const b = rec(res.body);
    if (res.status === 200) {
      const action = typeof b.action === 'string' ? b.action : '';
      const manifest = rec(b.manifest);
      const state = typeof b.state === 'string' ? b.state : '';
      if (!isGitHubManifestAction(action, this.github, state) || !Object.keys(manifest).length) return problem(409, 'The factory\'s answer for the registration app was not understood, so nothing was sent to GitHub.');
      this.sweep();
      while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value as string);
      this.pending.set(hash(state), { sessionId: session.id, at: this.now() });
      return { kind: 'post', action, manifest };
    }
    const reasons: Record<string, string> = {
      sign_in_system_missing: 'The factory does not allow the GitHub sign-in yet. Press "Allow the GitHub sign-in in the factory" in fleet setup first.',
      registration_app_exists: 'The factory already has a registration app. Install it from fleet setup.',
      github_app_setup_unconfigured: 'The factory is not set up to create GitHub Apps yet. A factory admin sets its public address and signing key.',
    };
    const byStatus: Record<number, string> = {
      401: 'Your factory sign-in has expired. Sign in again, then try again.',
      403: 'The factory did not let you create the registration app. A factory admin can.',
      404: 'This factory cannot create a registration app yet. A factory admin upgrades it.',
    };
    return problem(res.status >= 400 && res.status < 500 ? res.status : 503,
      reasons[String(b.error ?? '')] ?? byStatus[res.status] ?? 'The factory could not start the registration app. Try again in a moment.');
  }

  async finish(session: PortalSession, code: string, state: string): Promise<RegistrationAppFinish> {
    this.sweep();
    const key = state ? hash(state) : '';
    const p = key ? this.pending.get(key) : undefined;
    const problem = (status: number, message: string): RegistrationAppFinish => ({ kind: 'problem', status, message });
    if (!p || p.sessionId !== session.id) return problem(400, 'This setup of the registration app was not started from your fleet setup here, or it took longer than ten minutes. Start it again from fleet setup.');
    // The code is single use.
    this.pending.delete(key);
    if (!code) return problem(400, 'GitHub did not finish creating the registration app. Start it again from fleet setup.');
    const res = await this.factory.post(session, `${API}/conversions`, { code, state });
    if (!res) return problem(503, 'The factory did not answer, so the registration app may not be stored. Check again from fleet setup.');
    const b = rec(res.body);
    if (res.status === 200) {
      const org = typeof b.org === 'string' ? b.org : '';
      const slug = typeof b.slug === 'string' ? b.slug : '';
      const installUrl = githubInstallUrl(b.installUrl, this.github);
      if (!installUrl) return problem(409, 'The registration app was stored, but the factory did not give its install page. Install it from fleet setup.');
      const names = Array.isArray(b.missingPermissions) ? b.missingPermissions.filter((x): x is string => typeof x === 'string') : [];
      this.lacking.set(slug, names);
      const missing = this.missingOf(org, slug, names);
      return { kind: 'created', org, installUrl, ...(missing ? { missing } : {}) };
    }
    const reasons: Record<string, string> = {
      owner_mismatch: 'GitHub did not create the app under the fleet\'s organization, so nothing was stored. Delete that app on GitHub and start again.',
      too_many_permissions: 'The app GitHub created may do more than the registration app may, so nothing was stored. Delete that app on GitHub and start again.',
    };
    return problem(res.status >= 400 && res.status < 500 ? res.status : 503, reasons[String(b.error ?? '')] ?? 'The factory could not store the registration app. Delete it on GitHub if it is there, and start again from fleet setup.');
  }

  private sweep(): void {
    for (const [k, v] of this.pending) if (this.now() - v.at > PENDING_TTL_MS) this.pending.delete(k);
  }
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const STYLE = 'body{font-family:system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;line-height:1.5}'
  + 'button,a.button{font:inherit;padding:.5rem 1rem;border-radius:8px;border:1px solid #0b5cad;background:#0b5cad;color:#fff;cursor:pointer;text-decoration:none}';
const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>${esc(title)}</title><style>${STYLE}</style></head><body>
<h1>${esc(title)}</h1>
${body}
</body></html>`;

/** Sends the factory's manifest to GitHub. The script is the one of the agents' apps, which the content security policy already allows. */
export function registrationPostPage(r: { action: string; manifest: Record<string, unknown> }): string {
  return page('Create the registration app', `<p>Taking you to GitHub to approve the registration app. It belongs to no agent: it creates a product's repo and adds the agents to it, only as the person who signs in. The factory keeps no key of it.</p>
<form id="manifest-form" method="post" action="${esc(r.action)}"><input type="hidden" name="manifest" value="${esc(JSON.stringify(r.manifest))}"><button type="submit">Continue to GitHub</button></form>
<script>document.getElementById('manifest-form').submit();</script>`);
}

/** After GitHub's return: what an organization owner does now. */
export function registrationCreatedPage(r: { org: string; installUrl: string; missing?: { text: string; url: string } }): string {
  return page('Install the registration app', `${r.missing ? `<p><strong>${esc(r.missing.text)}</strong></p><p><a href="${esc(r.missing.url)}">Open its permissions on GitHub</a></p>` : ''}
<p>The registration app is created. Install it on ${esc(r.org)} and choose <strong>All repositories</strong>, because it has to reach the repos that products get later.</p>
<p><a class="button" href="${esc(r.installUrl)}">Install it on GitHub</a></p>
<p><a href="/ui/setup?apps=1">Back to fleet setup</a></p>`);
}
