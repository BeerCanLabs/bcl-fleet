// The factory lets a product's team create its repo, or connect one, with one GitHub sign-in (docs/github-repo-setup.md).
// The sign-in is the factory's registration app's, which belongs to no agent (setup/registration-app.ts). A fleet admin sets
// both up once: fleet setup allows the sign-in in the factory with the admin's own rights, then creates the app.

import type { ReadinessItem } from './guided.ts';

type Answer = { status: number; body: unknown } | null;
type Ask = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<Answer>;

export interface SignInSetup {
  /** The portal's add-on name on the factory. */
  addon: string;
  /** The six agents' ids. Flo's comes first. */
  agents: string[];
  org: string;
  /** Fleet setup's GitHub Apps step, where the registration app is created. */
  appsPage: string;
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
  if (now.status === 200 && rec(now.body).ready === true) return item('ready', `Ready on ${o.org}. The factory cannot see whether the registration app is installed: an owner of ${o.org} installs it on "All repositories".`);
  const inFactory = now.status === 200 || allowed(await ask('GET', `/api/v1/systems/${ID}`), o);
  if (now.status === 403 && inFactory) return item('not-checked', 'Not checked: the factory allows the sign-in, but did not let you look at it. Sign in to this portal again.');
  const until = 'Until then a new product\'s repo cannot be created, and people add the agents to a repo one by one.';
  // Before the factory allows it, it does not say what else is missing.
  if (!inFactory) {
    return item('not-ready', `Not ready: the factory does not allow it. ${until}`,
      { steps: [{ text: `Allow it in the factory with the button below. It adds this system:\n${JSON.stringify(signInSystem(o))}` }], canAllow: true as const });
  }
  const said = rec(now.body).missing;
  const missing = Array.isArray(said) ? said : [];
  const what = missing.includes('registration_app') ? 'the factory has no registration app'
    : missing.includes('org') ? `the factory's registration app belongs to another organization than ${o.org}` : '';
  const steps = what ? [{
    text: `In the GitHub Apps step, press "Create the registration app" and confirm on GitHub. Then install it on ${o.org} and choose "All repositories". You have to be an owner of ${o.org} on GitHub and a fleet admin.`,
    links: [{ label: 'Open the GitHub Apps step', url: o.appsPage }],
  }] : [];
  return item('not-ready', `Not ready: ${what || 'the factory does not say why'}. ${until}`, { steps });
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
