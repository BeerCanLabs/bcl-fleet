// The factory lets a product's team create its repo, or connect one, with one GitHub sign-in (docs/github-repo-setup.md).
// A fleet admin sets that up once. Fleet setup shows what is missing with the exact values, and allows the sign-in in the
// factory with the admin's own rights. The client secret goes from GitHub to the factory's console, never through the portal.

import type { ReadinessItem } from './guided.ts';
import { appPages, flowAppOn, permissionHelp, type PermissionLink } from './app-permissions.ts';

type Answer = { status: number; body: unknown } | null;
type Ask = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<Answer>;

export interface SignInSetup {
  /** The portal's add-on name on the factory. */
  addon: string;
  /** The six agents' ids. Flo's comes first. */
  agents: string[];
  org: string;
  /** The portal's page GitHub sends the person back to. */
  callback: string;
  /** Where the factory's console lists its systems. */
  systemsPage: string;
  github: string;
}

const ID = 'github-sign-in';
const NAME = 'GitHub sign-in of a person';
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** The system as the factory has to hold it. */
export const signInSystem = (o: Pick<SignInSetup, 'addon' | 'agents'>) => ({
  id: ID, name: NAME, kind: 'http', upstream: 'https://github.com',
  oauth: { kind: 'oauth-user', authUrl: 'https://github.com/login/oauth/authorize', tokenUrl: 'https://github.com/login/oauth/access_token', forAddon: { name: o.addon, agents: o.agents } },
});

/** Whether the approved system is the one this portal needs. */
function allowed(answer: Answer, o: SignInSetup): boolean {
  const active = rec(rec(answer?.body).active);
  const oauth = rec(active.oauth);
  const want = signInSystem(o);
  const { name, agents } = rec(oauth.forAddon);
  return answer?.status === 200 && active.status === 'approved' && active.upstream === want.upstream && oauth.authUrl === want.oauth.authUrl && oauth.tokenUrl === want.oauth.tokenUrl
    && name === o.addon && Array.isArray(agents) && o.agents.every((a) => agents.includes(a));
}

/** Left out on a factory that does not offer it. */
export async function signInItem(ask: Ask, o: SignInSetup): Promise<ReadinessItem | undefined> {
  const flo = encodeURIComponent(o.agents[0]!);
  const now = await ask('GET', `/api/v1/keymaster/agents/${flo}/github-app/repo-setup?org=${encodeURIComponent(o.org)}`);
  if (now?.status !== 200 && now?.status !== 403) return undefined;
  const item = (state: ReadinessItem['state'], detail: string, more: Partial<ReadinessItem> = {}): ReadinessItem =>
    ({ id: ID, label: 'Product teams set up repos with one GitHub sign-in', state, detail, ...more });
  if (now.status === 200 && rec(now.body).ready === true) return item('ready', `Ready on ${o.org}.`);
  const inFactory = now.status === 200 || allowed(await ask('GET', `/api/v1/systems/${ID}`), o);
  if (now.status === 403 && inFactory) return item('not-checked', 'Not checked: the factory allows the sign-in, but did not let you look at it. Sign in to this portal again.');
  // Before the factory allows it, it does not say what else is missing. The client secret is kept with the system, so that is;
  // whether Flo's app has the permissions is not known, and not said.
  const said = rec(now.body).missing;
  const missing = now.status === 200 ? (Array.isArray(said) ? said : []) : ['client_secret'];
  const app = flowAppOn(await ask('GET', `/api/v1/keymaster/agents/${flo}/github-app/installations`), o.org);
  const pages = appPages(app?.owner ?? {}, o.org, o.github);
  const steps: NonNullable<ReadinessItem['steps']> = [];
  const parts: string[] = [];
  if (!inFactory) {
    parts.push('the factory does not allow it');
    steps.push({ text: `Allow it in the factory with the button below. It adds this system:\n${JSON.stringify(signInSystem(o))}` });
  }
  if (missing.includes('client_secret')) {
    parts.push('the factory needs the client secret of Flo\'s app');
    const links: PermissionLink[] = [
      ...(pages ? [{ label: pages.current ? `Open ${pages.app} on GitHub` : `Open the GitHub Apps of ${o.org}`, url: pages.permissions.replace(/\/permissions$/, '') }] : []),
      { label: 'Open Systems in the factory', url: o.systemsPage }];
    steps.push({ text: `In the settings of Flo's GitHub App, generate a client secret. The app needs this callback URL; an app created in fleet setup has it, so add it only when it is missing:\n${o.callback}\nIn the factory, under Systems, "${NAME}", choose "Set client" and paste the app's client ID and that secret. Do not paste it in this chat.`, links });
  }
  if (missing.includes('org')) {
    parts.push(`Flo's app is not on ${o.org}`);
    steps.push({ text: `Install Flo's GitHub App on ${o.org} in the GitHub Apps step.` });
  }
  const help = missing.includes('permission') ? permissionHelp('add', 'Flo', app?.owner ?? {}, o.org, ['administration:write', 'installation_repositories:write'], o.github) : null;
  if (missing.includes('permission')) parts.push('Flo\'s app needs two permissions');
  return item('not-ready', `Not ready: ${parts.join(', ') || 'the factory does not say why'}. Until then Flo creates each new repo, and people add the agents to a repo one by one.`,
    { steps, ...(inFactory ? {} : { canAllow: true as const }), ...(help ? { permissions: [help] } : {}) });
}

/** Adds and approves the system as the signed-in admin. Null when it is there, else why not. */
export async function allowSignIn(ask: Ask, o: SignInSetup): Promise<string | null> {
  if (allowed(await ask('GET', `/api/v1/systems/${ID}`), o)) return null;
  const why = (a: Answer) => (!a ? 'the factory did not answer' : a.status === 401 || a.status === 403 ? 'the factory did not let you do it' : `the factory answered HTTP ${a.status}`);
  const added = await ask('POST', '/api/v1/systems', signInSystem(o));
  const version = rec(rec(added?.body).system).version;
  if (added?.status !== 201 || typeof version !== 'number') return why(added);
  const done = await ask('POST', `/api/v1/systems/${ID}/approve`, { version, reason: 'Product teams set up repos with one GitHub sign-in' });
  return done?.status === 200 ? null : why(done);
}
