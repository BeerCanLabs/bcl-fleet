// A product's repo is created, and the fleet's GitHub Apps are added to it, with the authorization of the person who asks
// for it (docs/github-repo-setup.md). The factory does one repo for each authorization. For several repos the portal goes
// from one to the next by itself: GitHub asks the person only the first time, and sends them straight back after that. GitHub
// decides whether that person may. The sign-in is the factory's registration app's. The factory keeps its client secret, so it does the whole exchange: it uses the
// person's token at once for these repos and these apps, and drops it. The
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
import type { RepoFile, RepoRuleset } from './repo-files.ts';

export const GITHUB_REPO_CALLBACK_PATH = '/ui/setup/github-repo/callback';
const MAX_PENDING = 500;
/** GitHub sends the person back and forth for each repo. After this many they press a button, because a browser gives up after some twenty redirects. */
export const REPOS_AT_ONCE = 5;
/** The factory makes up to some twenty calls to GitHub before it answers. */
export const FINISH_TIMEOUT_MS = 60_000;
/** While the factory works on the repo for someone else, the same code is sent again after this pause, up to so many times. */
export const BUSY_PAUSE_MS = 3_000;
export const BUSY_TRIES = 6;
/** How long the person who came back from GitHub can read what came of it. */
export const RESULT_TTL_MS = 5 * 60_000;
/** The longest a product is held for one authorization. After an answer that never came, the factory may still be working. */
export const HOLD_MS = 5 * 60_000;

/** The page of one product where its repo is created and the fleet's apps are added to it. */
export const repoSetupPath = (productId: string): string => `/ui/products/${encodeURIComponent(productId)}/github`;

/** Shown after the team chose another name for a repo that is not there yet. */
export const REPO_RENAMED = 'The repo has a new name and is not created yet.';

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const hash = (v: string) => createHash('sha256').update(v).digest('hex');

/** The repo to create. Left out when the repo is there already. The factory writes the files as Flo's app, then sets the rules. */
export interface RepoToCreate { visibility: string; description: string; template: string | null; topics: string[]; ruleset?: RepoRuleset; files?: RepoFile[] }

/**
 * Whether the one GitHub sign-in can be used for an organization. `registration_app` and `org`: the factory says that it has no
 * registration app, or that it is another organization's. `not_allowed`: the factory does not allow it. `unknown`: it did not say.
 */
export type SignInOffer = 'ready' | 'registration_app' | 'org' | 'not_allowed' | 'unknown';

/** Why the sign-in cannot be used, and what is done about it. */
export function noSignInText(offer: Exclude<SignInOffer, 'ready'>, org: string): string {
  const why = {
    registration_app: 'The factory has no registration app yet. A fleet admin creates it in fleet setup, under GitHub Apps.',
    org: `The factory's registration app belongs to another organization than ${org}. A fleet admin creates one for ${org} in fleet setup, under GitHub Apps.`,
    not_allowed: 'The factory does not allow the GitHub sign-in yet. A fleet admin allows it in fleet setup.',
    unknown: 'The factory did not say that it offers the GitHub sign-in. A fleet admin looks at fleet setup.',
  }[offer];
  return `The one GitHub sign-in cannot be used for ${org} now, and this step needs it. ${why}`;
}

export interface AppResult { name: string; result: 'added' | 'already' | 'not-installed' | 'refused' | 'unknown' }

/** What the factory says about the apps on one repo now, each by the agent's name. */
export interface AppsNow { on: Record<string, boolean>; /** Where each is added, by the app's name on GitHub now. */ links: Record<string, string> }

export type RepoSetupStart = { kind: 'go'; url: string } | { kind: 'problem'; status: number; message: string };
/** What was done for one repo. */
export interface RepoResult {
  repo: string; createdNow: boolean; madeEarlier: boolean;
  /** GitHub said that the person is an admin of the repo. */
  admin: boolean;
  apps: AppResult[];
  /** Why nothing, or not all, was done for this one: what is said, and the code that is kept. */
  problem?: string; refused?: string;
  /** The GitHub account it was done with. */
  login?: string;
}

/** A repo that nothing was done for. */
export const notDone = (repo: string, problem = `Nothing was done for ${repo} yet.`, refused?: string): RepoResult =>
  ({ repo, createdNow: false, madeEarlier: false, admin: false, apps: [], problem, ...(refused ? { refused } : {}) });

export type RepoSetupFinish =
  | { kind: 'done'; login?: string; repos: RepoResult[] }
  | {
    kind: 'problem'; message: string; repoExists?: true; ssoUrl?: string; login?: string; createdNow?: boolean;
    /** The authorization was used, and this is what came of it. Left out when nothing was done with it. */
    used?: string;
    /** No answer came, so the factory may still be working. */
    unanswered?: true;
  };

/** What came of it, for the page the person lands on. */
export interface RepoSetupOutcome {
  /** The repos it is about. It says nothing about another one. */
  repos: string[];
  finish: RepoSetupFinish;
  /** Flo was started after it: empty, or why she did not start. */
  flo?: string;
  /** Her app is not on the repo yet. */
  floWaits?: true;
  /** The repos that are still to be done with the next press of the button. */
  goOn?: string[];
  /** The product's record could not be written. */
  notKept?: true;
}

export interface Pending {
  sessionId: string; productId: string;
  /** The repo this authorization is for, and then those that follow. */
  repos: string[];
  /** What came of the repos before it. */
  before: RepoResult[];
  create: boolean; apps: Array<{ id: string; name: string }>; at: number;
  /** Why it cannot be finished any more: its code is used already, or the product's repo was changed. */
  over?: 'taken' | RepoChanged;
}
type RepoChanged = 'renamed' | 'other-repo';

/** What is said for the factory's error codes. The factory's own text is not shown. */
function problemText(error: string, repo: string): string | undefined {
  const org = repo.split('/')[0]!;
  const texts: Record<string, string> = {
    may_not_create: `GitHub does not let you create a repo in ${org}, so nothing was created. Someone who may create repos in ${org} does this step: add them to the product's team first.`,
    not_repo_admin: `You are not an admin of ${repo} on GitHub, so it was not added. One of its admins does this step: add them to the product's team first, then they open this page.`,
    sso_required: `${org} asks for single sign-on. Authorize it for ${org} on GitHub, then try again.`,
    repo_exists: `A repo named ${repo} already exists and was not made for this product, so nothing in it was changed.`,
    repo_not_marked: `${repo} was created, but it could not be marked as this product's yet. Do this step again: it goes on with the same repo and adds the agents that are missing.`,
    busy: `Someone else is doing this step for ${repo} right now, so nothing was done for you. Try again in a few minutes.`,
    repo_missing: `GitHub shows no repo ${repo} to you, so nothing was done. Check the name, and that you signed in with the GitHub account that has access to it.`,
    registration_app_not_installed: `The factory's registration app is not installed on ${org}, or GitHub shows you nothing of ${org}, so nothing was done. An owner of ${org} installs it on "All repositories"; fleet setup has the link.`,
    registration_app_not_all_repos: `The factory's registration app is not on all repositories of ${org}, so nothing was done. An owner of ${org} opens its installation on GitHub and chooses "All repositories".`,
    registration_app_permission: `The factory's registration app lacks a permission on ${org}, so nothing was done. An owner of ${org} accepts the change on GitHub; fleet setup says which permissions it needs.`,
    ruleset_needs_plan: `${repo} is set up, but the GitHub plan of ${org} does not allow branch rules on this repo, so its default branch is not protected and an agent could merge its own work.`,
    ruleset_refused: `${repo} was created, but GitHub refused the rules for its default branch, so it is not protected yet. Do this step again: it goes on with the same repo.`,
    files_refused: `${repo} was created, but its first files could not be added, so the rules for its default branch are not set yet. Do this step again. If it stays like this, a file there differs, or Flo is not installed on ${org}.`,
    template_failed: `${repo} could not be made from the company's template repo. A fleet admin checks the template, and that you may read it.`,
    github_unavailable: 'GitHub is not answering or asks to wait. What is done already is kept. Try again in a few minutes.',
    state_invalid: 'This step took too long or was used already, so nothing was done. Start again.',
    not_ready: 'The factory is not ready for this step, so nothing was done. A fleet admin looks at the factory.',
    state_file_damaged: 'The factory can\'t read its own notes about this step, so nothing was done. A factory admin looks at the factory.',
    repo_record_not_written: 'The factory could not write down that this repo is being set up, so nothing was done. Try again in a few minutes. If it stays like this, a factory admin looks at the factory.',
    unauthorized: 'Your factory sign-in has ended, so nothing was done. Sign in to this portal again, then start this step again.',
    forbidden: 'The factory does not let you do this step, so nothing was done. Ask a fleet admin.',
    bad_input: 'The factory did not accept this step, so nothing was done. Tell a fleet admin.',
    code_refused: 'GitHub did not accept the authorization, or it took too long. Start again.',
    client_secret_refused: 'GitHub does not accept the client secret of the registration app that the factory has, so nothing was done. A fleet admin creates the registration app again in fleet setup.',
  };
  return Object.hasOwn(texts, error) ? texts[error] : undefined;
}

/** Refusals that come before anything is done with the person's authorization. */
const NOT_USED = new Set(['busy', 'state_invalid', 'unauthorized', 'forbidden', 'bad_input', 'code_refused', 'client_secret_refused', 'not_ready', 'state_file_damaged', 'repo_record_not_written']);
/** What a refusal without a code of the contract means. */
const BY_STATUS: Record<number, string> = { 400: 'bad_input', 401: 'unauthorized', 403: 'forbidden', 409: 'busy' };

export class GitHubRepoSetup {
  private readonly factory: FactoryReadiness;
  private readonly redirectUri: string;
  private readonly github: string;
  private readonly now: () => number;
  private readonly finishTimeoutMs: number;
  private readonly busyPauseMs: number;
  private readonly pending = new Map<string, Pending>();
  private readonly held = new Map<string, { until: number; unanswered: boolean }>();
  private readonly outcomes = new Map<string, { at: number; productId: string; outcome: RepoSetupOutcome }>();

  constructor(opts: { factory: FactoryReadiness; publicBase: string; githubOrigin?: string; now?: () => number; finishTimeoutMs?: number; busyPauseMs?: number }) {
    this.busyPauseMs = opts.busyPauseMs ?? BUSY_PAUSE_MS;
    this.finishTimeoutMs = opts.finishTimeoutMs ?? FINISH_TIMEOUT_MS;
    this.factory = opts.factory;
    this.redirectUri = opts.publicBase.replace(/\/+$/, '') + GITHUB_REPO_CALLBACK_PATH;
    this.github = opts.githubOrigin ?? githubWebOrigin();
    this.now = opts.now ?? Date.now;
  }

  /** Whether the factory can do this for the organization now. Anything but a clear yes is not `ready`. */
  async offered(session: PortalSession, org: string): Promise<SignInOffer> {
    const fleet = await this.factory.fleetIds(session);
    const flo = 'agents' in fleet ? fleet.agents.find((a) => a.role === 'flow') : undefined;
    if (!flo) return 'unknown';
    const res = await this.factory.request(session, 'GET', `/api/v1/keymaster/agents/${encodeURIComponent(flo.id)}/github-app/repo-setup?org=${encodeURIComponent(org)}`);
    if (res?.status === 403) return 'not_allowed';
    const b = rec(res?.body);
    if (res?.status !== 200) return 'unknown';
    if (b.ready === true) return 'ready';
    const missing = Array.isArray(b.missing) ? b.missing : [];
    return missing.includes('registration_app') ? 'registration_app' : missing.includes('org') ? 'org' : 'unknown';
  }

  /**
   * Which of the apps are on the repo, as the factory tells it to the person who may connect it, by the agent's name. A name
   * is left out of `on` when GitHub did not answer for it. Empty when the factory has no such call or did not answer it.
   */
  async appsOn(session: PortalSession, repo: string): Promise<AppsNow> {
    const none: AppsNow = { on: {}, links: {} };
    const fleet = await this.factory.fleetIds(session);
    const flo = 'agents' in fleet ? fleet.agents.find((a) => a.role === 'flow') : undefined;
    if (!('agents' in fleet) || !flo) return none;
    const res = await this.factory.readNow(session, `/api/v1/keymaster/agents/${encodeURIComponent(flo.id)}/github-app/repo-setup/apps?repo=${encodeURIComponent(repo)}`);
    const b = rec(res?.body);
    if (res?.status !== 200 || !sameRepo(typeof b.repo === 'string' ? b.repo : '', repo)) return none;
    const rows = (Array.isArray(b.apps) ? b.apps : []).map(rec);
    for (const { id, name } of fleet.agents) {
      const row = rows.find((r) => r.agentId === id);
      if (typeof row?.installed === 'boolean') none.on[name] = row.installed;
      const link = githubInstallUrl(row?.installUrl, this.github);
      if (link) none.links[name] = link;
    }
    return none;
  }

  async start(session: PortalSession, ask: { productId: string; repos: string[]; create?: RepoToCreate; before?: RepoResult[] }): Promise<RepoSetupStart> {
    const fleet = await this.factory.fleetIds(session);
    if ('problem' in fleet) return { kind: 'problem', status: 409, message: fleet.problem };
    const apps = fleet.agents.map(({ id, name }) => ({ id, name }));
    const flo = fleet.agents.find((a) => a.role === 'flow')!;
    const res = await this.factory.post(session, `/api/v1/keymaster/agents/${encodeURIComponent(flo.id)}/github-app/repo-setup/start`, {
      repo: ask.repos[0], ...(ask.create ? { create: { ...ask.create, ...(ask.create.files ? { filesBy: flo.id } : {}) } } : {}), apps: apps.map((a) => a.id), redirectUri: this.redirectUri,
    });
    const b = rec(res?.body);
    if (res?.status !== 200) {
      return { kind: 'problem', status: res && res.status < 500 ? 409 : 503, message: problemText(String(b.error ?? ''), ask.repos[0]!) ?? 'The factory could not start this step, so nothing was changed. Try again in a moment.' };
    }
    const state = typeof b.state === 'string' ? b.state : '';
    const url = githubAuthorizeUrl(b.authorizeUrl, this.github, { state, redirectUri: this.redirectUri });
    if (!url) return { kind: 'problem', status: 409, message: 'The factory\'s answer was not understood, so you were not sent to GitHub.' };
    this.sweep();
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value as string);
    this.pending.set(hash(state), { sessionId: session.id, productId: ask.productId, repos: ask.repos, before: ask.before ?? [], create: Boolean(ask.create), apps, at: this.now() });
    return { kind: 'go', url };
  }

  /** What this session started with this state, while it can still be finished. */
  waiting(session: PortalSession, state: string): Pending | null {
    this.sweep();
    const p = state ? this.pending.get(hash(state)) : undefined;
    return p && !p.over && p.sessionId === session.id ? p : null;
  }

  /** Why this session's step with this state cannot be finished any more, while that is known. */
  over(session: PortalSession, state: string): { productId: string; why: 'working' | RepoChanged } | null {
    this.sweep();
    const p = state ? this.pending.get(hash(state)) : undefined;
    if (!p?.over || p.sessionId !== session.id) return null;
    if (p.over !== 'taken') return { productId: p.productId, why: p.over };
    return this.busy(p.productId) ? { productId: p.productId, why: 'working' } : null;
  }

  /** The state is used up. Nothing is asked of the factory. */
  drop(state: string): void { this.pending.delete(hash(state)); }

  /** The product's repo was changed: who is at GitHub for it now starts again, and what came of the old one is not shown. */
  forget(productId: string, why: RepoChanged): void {
    for (const p of this.pending.values()) if (p.productId === productId && !p.over) p.over = why;
    for (const [k, v] of this.outcomes) if (v.productId === productId) this.outcomes.delete(k);
  }

  /** Whether someone's authorization is being used for the product, as far as is known. Ends by itself. */
  busy(productId: string): boolean { return this.holds(productId) !== null; }

  /** What holds the product: a call that is running, or one whose answer never came. */
  holds(productId: string): { unanswered: boolean; msLeft: number } | null {
    this.sweep();
    const h = this.held.get(productId);
    return h ? { unanswered: h.unanswered, msLeft: h.until - this.now() } : null;
  }

  /**
   * Takes the started step, once, and holds the product until `release`. Call it under the product's lock, after
   * everything about the product was checked again. Null when it is gone or the product is held.
   */
  take(session: PortalSession, state: string): Pending | null {
    const p = this.waiting(session, state);
    if (!p || this.busy(p.productId)) return null;
    p.over = 'taken';
    this.held.set(p.productId, { until: this.now() + HOLD_MS, unanswered: false });
    return p;
  }

  release(productId: string): void { this.held.delete(productId); }

  /** No answer came. The product stays held for the rest of its time, because the factory may still be working. */
  leaveHeld(productId: string): void {
    const h = this.held.get(productId);
    if (h) h.unanswered = true;
  }

  /** Hands the code to the factory, which does what was asked for with it. */
  async finish(session: PortalSession, p: Pending, back: { code: string; state: string }): Promise<RepoSetupFinish> {
    // Without the person's factory sign-in nothing is sent, so nothing can be going on there.
    if (!this.factory.signedIn(session)) return { kind: 'problem', message: 'Your factory sign-in has ended, so nothing was done. Sign in again, then start this step again.' };
    const send = () => this.factory.post(session, '/api/v1/keymaster/github-app/repo-setup/finish', { code: back.code, state: back.state }, this.finishTimeoutMs).catch(() => null);
    let res = await send();
    // Busy does not use the code up.
    for (let n = 1; res?.status === 409 && (rec(res.body).error ?? 'busy') === 'busy' && n < BUSY_TRIES; n++) {
      await new Promise((done) => setTimeout(done, this.busyPauseMs));
      res = await send();
    }
    const b = rec(res?.body);
    const said = typeof b.code === 'string' ? b.code : typeof b.error === 'string' ? b.error : '';
    const repo = p.repos[0]!;
    const known = problemText(said, repo) !== undefined;
    // An answer of something in between, such as a gateway that gave up, says nothing about the factory's work.
    if (!res || (res.status >= 500 && !said)) {
      return { kind: 'problem', used: 'no_answer', unanswered: true, message: `The factory's answer did not arrive, so it is not known what was done for ${repo}. The factory may still be working on it.` };
    }
    const login = typeof b.login === 'string' && /^[A-Za-z0-9_-]{1,60}$/.test(b.login) ? b.login : undefined;
    const who = login ? { login } : {};
    // A plan without branch rules does not undo the rest: it is done, with a warning, and Flo goes on.
    const noRules = res.status === 200 && said === 'ruleset_needs_plan';
    if (res.status !== 200 || (said && !noRules)) {
      const code = known ? said : said ? 'unknown' : BY_STATUS[res.status] ?? 'unknown';
      const ssoUrl = code === 'sso_required' ? githubSsoUrl(b.ssoUrl, this.github, repo.split('/')[0]!) : '';
      return {
        kind: 'problem', message: problemText(code, repo) ?? `The factory could not finish this step for ${repo}. Try again: what is done already is kept.`, ...who,
        ...(NOT_USED.has(code) ? {} : { used: code, createdNow: b.createdNow === true }),
        ...(code === 'repo_exists' && p.create ? { repoExists: true as const } : {}), ...(ssoUrl ? { ssoUrl } : {}),
      };
    }
    if (!sameRepo(typeof b.repo === 'string' ? b.repo : '', repo)) {
      return { kind: 'problem', used: 'answer_unclear', message: `The factory answered about another repo, so it is not known what was done for ${repo}. Try again: what is done already is kept.` };
    }
    const rows = (Array.isArray(b.apps) ? b.apps : []).map(rec);
    const apps = p.apps.map(({ id, name }): AppResult => {
      const result = rows.find((r) => r.agentId === id)?.result;
      return { name, result: (['added', 'already', 'not-installed', 'refused'] as const).find((r) => r === result) ?? 'unknown' };
    });
    const warning = noRules ? { problem: problemText(said, repo)!, refused: said } : {};
    return { kind: 'done', ...who, repos: [{ repo, createdNow: b.createdNow === true, madeEarlier: b.createdNow !== true && b.madeEarlier === true, admin: b.admin === true, apps, ...warning }] };
  }

  /** Kept for the session that did it, so that the address with GitHub's code in it is left at once. */
  keep(session: PortalSession, productId: string, outcome: RepoSetupOutcome): void {
    this.sweep();
    while (this.outcomes.size >= MAX_PENDING) this.outcomes.delete(this.outcomes.keys().next().value as string);
    this.outcomes.set(`${session.id} ${productId}`, { at: this.now(), productId, outcome });
  }

  outcome(session: PortalSession, productId: string): RepoSetupOutcome | undefined {
    this.sweep();
    return this.outcomes.get(`${session.id} ${productId}`)?.outcome;
  }

  /** The person goes on from it. */
  clear(session: PortalSession, productId: string): void { this.outcomes.delete(`${session.id} ${productId}`); }

  private sweep(): void {
    for (const [k, v] of this.pending) if (this.now() - v.at > PENDING_TTL_MS) this.pending.delete(k);
    for (const [k, v] of this.outcomes) if (this.now() - v.at > RESULT_TTL_MS) this.outcomes.delete(k);
    for (const [k, v] of this.held) if (this.now() >= v.until) this.held.delete(k);
  }
}

export interface AppOnRepo { name: string; state: 'on' | 'missing' | 'not-installed' | 'unknown'; url?: string; /** From the last sign-in: the factory did not show it now. */ fromSignIn?: true }

/** One repo of the product as it stands on GitHub now. */
export interface RepoOnPage {
  repo: string;
  /** The product has it. Otherwise nobody has shown yet that it is the team's. */
  registered: boolean;
  /** The GitHub account that created it through the portal. */
  createdBy?: string;
  agents: AppOnRepo[];
  /** Why it cannot be connected. */
  problem?: string;
}

/** Everything the product's GitHub page says. The page is drawn from it, and it is what the JSON address answers. */
export interface RepoSetupState {
  product?: { id: string; name: string; kind: 'new' | 'existing' };
  /** The repo that is still to be created. */
  create?: { repo: string; visibility: string };
  /** The first one is the main repo. */
  repos: RepoOnPage[];
  /** The repos one GitHub sign-in connects now. Left out when the factory does not offer it. */
  signIn?: { repos: string[] };
  /** Why the sign-in is needed here and cannot be used. */
  noSignIn?: string;
  /** Another repo can be added to the product here. */
  mayAddRepo: boolean;
  /** Flo is working on the product. */
  floWorking: boolean;
  /** A repo is connected, and Flo did not start on it yet. */
  floCanStart?: boolean;
  /** The main repo, when others are connected and it is not. Flo starts once it is connected or left out. */
  floWaitsFor?: string;
  /** Someone's authorization is being used for the product now, or its answer never came. Nothing can be started meanwhile. */
  working?: { unanswered: boolean; msLeft: number };
  /** What Flo set up on the main repo, as she last reported it. */
  setUp?: { sdlcCommit?: string; protected?: boolean | null; jobs?: { state: string; url?: string } };
  /** What came of the authorization this person gave a moment ago. */
  result?: RepoSetupOutcome;
  /** What Flo does in the main repo of a product that was there before, while its sdlc.yaml is not known. Connecting it is the yes for that. */
  sdlc?: string;
  problem?: string;
}

/** What one GitHub sign-in can do. A repo is left out when it is complete or cannot be connected. */
export function connectable(repos: RepoOnPage[], offered: boolean): Pick<RepoSetupState, 'signIn'> {
  const can = repos.filter((r) => !r.problem && (!r.registered || r.agents.some((a) => a.state === 'missing')));
  // One sign-in is for one organization. The next one shows up when this one is done.
  const org = (r: string) => r.split('/')[0]!.toLowerCase();
  const signIn = can.filter((r) => org(r.repo) === org(can[0]!.repo)).map((r) => r.repo);
  return offered && signIn.length ? { signIn: { repos: signIn } } : {};
}

export const listOf = (parts: string[]): string => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

/** An agent's name, as the results of a sign-in have it. */
export const appName = (role: string): string => (role === 'flow' ? 'Flo' : role[0]!.toUpperCase() + role.slice(1));

/** What is known of the apps where the factory does not show them to this person. */
export interface KnownApps {
  links?: Record<string, string>;
  results?: ReadonlyArray<{ name: string; result: string }>;
  /** What the factory says now about this repo (`appsOn`). It comes before every other source, and so do its links. */
  now?: AppsNow;
}

/**
 * Each fleet app on the repo as the factory reads it from GitHub now, with the page where a missing one is added. `known.now`
 * is what the factory told the person about this repo, and it decides. A product's team may not read the apps: then `own`, the portal's own read identity, is asked, where it is allowed to. It is asked about
 * this one repo, and its answer names no other. Without an answer, what the last sign-in did counts.
 */
export async function appsOnRepo(inspector: InstallationInspector, repo: string, known: KnownApps = {}, github = githubWebOrigin(), own?: InstallationInspector, roles: readonly string[] = FLEET_ROLES): Promise<AppOnRepo[]> {
  const read = async (by: InstallationInspector, role: FleetIdentity, name: string): Promise<AppOnRepo> => {
    if ((await by.installation(role, repo)).installed) return { name, state: 'on' };
    const app = await by.appOn?.(role, repo.split('/')[0]!);
    const url = githubInstallUrl(app?.installUrl, github);
    return { name, state: app?.installed === true ? 'missing' : 'not-installed', ...(url ? { url } : {}) };
  };
  const one = async (role: string): Promise<AppOnRepo> => {
    const name = appName(role);
    const now = known.now?.on[name];
    if (now === true) return { name, state: 'on' };
    const link = githubInstallUrl(known.links?.[role], github);
    for (const by of own ? [inspector, own] : [inspector]) {
      try {
        const seen = await read(by, role as FleetIdentity, name);
        // An app that is known not to be on the organization stays so: an owner installs it before anyone adds a repo.
        if (now === false && seen.state === 'on') return { name, state: 'missing', ...(seen.url ?? link ? { url: seen.url ?? link } : {}) };
        return seen;
      } catch { /* the next one, or what is known */ }
    }
    if (now === false) return { name, state: 'missing', ...(link ? { url: link } : {}) };
    const last = known.results?.find((x) => x.name === name)?.result;
    const url = githubInstallUrl(known.links?.[role], github);
    // An app that was not installed then may be by now, so the sign-in is offered again for it.
    const state = last === 'added' || last === 'already' ? 'on' : last && last !== 'unknown' ? 'missing' : 'unknown';
    return { name, state, ...(state === 'on' ? { fromSignIn: true as const } : url ? { url } : {}) };
  };
  return Promise.all(roles.map(async (role) => {
    const seen = await one(role);
    const live = githubInstallUrl(known.now?.links[seen.name], github);
    return live && seen.state !== 'on' ? { ...seen, url: live } : seen;
  }));
}
