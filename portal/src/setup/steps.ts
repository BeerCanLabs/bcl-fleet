// What is left before the fleet works, and before a product does: one list with the state of each step, who does it, and
// the exact call or link for it (docs/whats-left.md). The portal's own pages and a person's AI read the same list. These
// functions only judge what they are given; server.ts reads it. What could not be seen is said, never guessed.

import type { AiMay } from '../access-policy.ts';
import { FLEET_TEST_PRODUCT_ID } from '../registry/product.ts';
import { FLEET_APPROVALS_PAGE } from '../ui/fleet-approvals.ts';
import { nothingToApprove, waitText } from '../../../installer/src/approvals.ts';
import type { FleetApprovalsView } from './fleet-approvals.ts';
import { ONLY_SELECTED } from './app-permissions.ts';
import type { FleetAppRow } from './factory-readiness.ts';
import { boardConsent, nextLookText, type BoardLook } from './board-looks.ts';
import type { Onboarding } from './flow-run.ts';
import { listOf, repoSetupPath, type RepoSetupState } from './github-repo-setup.ts';
import type { ReadinessItem } from './guided.ts';
import type { SetupApprovalView } from './product-teams.ts';
import type { RepoQuestion } from './repo-ownership.ts';
import type { CloudPrefill } from './thanos-env.ts';

export type Who = 'product team' | 'repo admin' | 'fleet admin' | 'GitHub owner';

export interface Step {
  id: string;
  title: string;
  /**
   * later: an earlier step is open. working: an agent or the portal is at it, so nobody has to do anything; `why` says what
   * is going on. blocked: something outside the list has to change first; `why` says what and who.
   */
  state: 'done' | 'next' | 'later' | 'working' | 'blocked';
  who: Who;
  /** The path is below the portal's own address. `<...>` in the body is for the caller to fill in. */
  call?: { method: string; path: string; body: Record<string, unknown> };
  link?: string;
  click?: string;
  ai: AiMay;
  why?: string;
  /** Only when working: how long to wait before asking again. */
  waitSeconds?: number;
}

/** A step before it is known whether its turn has come. `after`: steps that have to be done first. */
interface Draft extends Omit<Step, 'state'> { state: 'done' | 'open' | 'working' | 'blocked'; after?: string[] }

/** The first open step whose own needs are met is next; every other open one is later. */
function inTurn(drafts: Draft[]): Step[] {
  const done = (id: string) => drafts.find((d) => d.id === id)?.state === 'done';
  const next = drafts.find((d) => d.state === 'open' && (d.after ?? []).every(done));
  // What is done, or what an agent is at, is nobody's to do: no call and nothing to click that reads as if it were.
  const nothingToDo = ({ call: _call, link: _link, click: _click, ...d }: Omit<Draft, 'after'>): Omit<Draft, 'after'> => d;
  // What is blocked and has no call is for a person: an AI could only look at it.
  return drafts.map(({ after: _after, ...d }) => ({ ...(d.state === 'done' || d.state === 'working' ? nothingToDo(d) : d), ...(d.state === 'blocked' && !d.call && d.link ? { ai: 'person only' as const } : {}), state: d.state === 'open' ? (d.id === next?.id ? 'next' as const : 'later' as const) : d.state }));
}

const blocked = (why: string) => ({ state: 'blocked' as const, why });
const working = (why: string, waitSeconds: number) => ({ state: 'working' as const, why, waitSeconds });
/** Flo and Archie take minutes, GitHub's answers seconds. */
const AGENT_WAIT = 60, GITHUB_WAIT = 15, CLOUD_WAIT = 120;

/** What an AI puts into a call for something its person has to decide. */
const TOLD = { toldByPerson: '<what the person told you to approve, in their words>' };
const url = (base: string, path: string): string => base + path;
const names = (rows: readonly { name: string }[]): string => listOf(rows.map((r) => r.name));
const HELD_CLICK = 'This page shows how far Flo is.';
const rename = (product: string) => ({ method: 'POST', path: `/portal-api/products/${product}/repo`, body: { action: 'rename', repoName: '<another name for the repo>' } });
const INSTALL_GUIDE = 'https://github.com/BeerCanLabs/bcl-fleet/blob/main/docs/it/install.md';

export interface FleetFacts {
  /** The portal's address, without a slash at its end. */
  base: string;
  /** Why nothing about the factory is known, such as a portal without one. */
  noFactory?: string;
  /** The six agents, or why they could not be read. `missing`: one is not on the factory. */
  agents: { problem: string; missing?: true } | 'there';
  /** What the agents still have to be approved for. Null: not read. */
  toApprove: FleetApprovalsView | null;
  org: string;
  /** Each agent's GitHub App. Null: not read, because no organization is saved. */
  apps: { problem: string } | { rows: FleetAppRow[] } | null;
  /** The portal can send a person to GitHub to create an app. */
  canCreateApps: boolean;
  readiness: ReadinessItem[];
  /** As they count now: a setting nobody chose has the fleet's default, never an empty value. */
  settings: Record<string, unknown>;
  /** What the fleet configuration still misses, by its key. */
  missing: Array<{ key: string; label: string }>;
  /** Why no model can be chosen now: the factory offers none, or its list could not be read. Only asked when an agent waits for one. */
  noModels?: string;
  /** The fleet's test product, which Thanos's cloud account is checked with. */
  testProduct: {
    /** What is recorded about its environment. Null: nothing yet. */
    environment: Record<string, unknown> | null;
    /** What the record still misses before Thanos may create it, by the field of the call. */
    needs?: { text: string; fields: Record<string, unknown> };
    /** Why Thanos may not create or deploy for it. */
    off?: string;
    /** How Flo's setup of it goes, while it is not set up. */
    setup?: Onboarding;
    /** What she asks about its repo, such as a name that is taken. */
    question?: RepoQuestion;
  } | null;
  prefill: CloudPrefill | null;
  /** The factory's page where a person writes to Thanos. */
  thanosChat?: string;
  approval: SetupApprovalView | null;
}

/** The settings as they are, the fleet's defaults among them, so that sending them changes nothing else. With a mark at each one that is missing: the body that saves them. */
export function settingsBody(settings: Record<string, unknown>, missing: FleetFacts['missing']): Record<string, unknown> {
  const { updated: _updated, ...body } = structuredClone(settings);
  for (const { key, label } of missing) {
    const [a, b] = key.split('.') as [string, string?];
    if (!b) body[a] = `<${label}>`;
    else body[a] = { ...(body[a] as Record<string, unknown> | undefined), [b]: `<${label}>` };
  }
  return body;
}

export function fleetSteps(f: FleetFacts): Step[] {
  const item = (id: string) => f.readiness.find((r) => r.id === id);
  const agents = item('agents');
  const setupPage = url(f.base, '/ui/setup');
  const appsPage = url(f.base, '/ui/setup?apps=1');
  const unseen = f.noFactory ?? (typeof f.agents === 'object' ? f.agents.problem : '');

  const install = (): Draft => {
    const step = { id: 'install-fleet', title: 'Install the fleet', who: 'fleet admin' as const, ai: 'when told' as const, link: INSTALL_GUIDE, click: 'Follow its steps, with your factory\'s address: write the answers, plan, install, approve.' };
    if (f.noFactory) return { ...step, ...blocked(f.noFactory) };
    if (typeof f.agents === 'object') return f.agents.missing ? { ...step, state: 'open' } : { ...step, ...blocked(f.agents.problem) };
    const a = f.toApprove;
    if (a && 'problem' in a) return { ...step, ...blocked(a.problem) };
    const waits = (kind: string) => a?.list.waits.filter((w) => w.kind === kind) ?? [];
    const first = waits('upgrade');
    const texts = (list: typeof first) => `${list.slice(0, 3).map(waitText).join(' ')}${list.length > 3 ? ` There are ${list.length - 3} more.` : ''}`;
    if (a && !nothingToApprove(a.list)) {
      const page = url(f.base, FLEET_APPROVALS_PAGE);
      return { ...step, title: 'Install the fleet: approve what its agents may do', state: 'open', call: { method: 'POST', path: '/portal-api/fleet-approvals', body: { list: a.list.id, ...TOLD } }, link: page,
        click: 'Read the list, then press Approve. It takes a factory admin who may set policy and decide on skills. An AI reads the same list with GET on the address of the call.' };
    }
    if (first.length) return { ...step, title: 'Install the fleet: it is not all on the factory', state: 'open', click: texts(first) };
    const other = [...waits('later'), ...waits('look')];
    if (other.length) return { ...step, ...blocked(texts(other)) };
    if (agents?.actions) return { ...step, ...blocked(`An agent may not do everything it needs. A factory admin decides on it in the agent's rules. ${agents.detail}`) };
    // Budget and model are a step of their own.
    if (agents?.state === 'not-ready' && !agents.needs?.length) return { ...step, ...blocked(`An agent is installed, but can't run. A factory admin looks at it. ${agents.detail}`) };
    return { ...step, state: 'done' };
  };

  const create = (): Draft => {
    const step = { id: 'create-github-apps', title: 'Create the GitHub App of each agent', who: 'GitHub owner' as const, ai: 'person only' as const, link: appsPage, click: 'Press "Create GitHub App for ..." for each agent, and confirm on GitHub.', after: ['install-fleet'] };
    if (unseen) return typeof f.agents === 'object' && f.agents.missing ? { ...step, state: 'open' } : { ...step, ...blocked(unseen) };
    if (!f.org) return { ...step, state: 'open', after: ['install-fleet', 'choose-defaults'] };
    if (!f.apps || 'problem' in f.apps) return { ...step, ...blocked(f.apps?.problem ?? 'The GitHub Apps were not read.') };
    const none = f.apps.rows.filter((r) => r.state === 'no-app');
    if (none.length) {
      if (!f.canCreateApps) return { ...step, ...blocked('This portal does not know its own public address, so GitHub could not send you back here. A factory admin sets it.') };
      return { ...step, state: 'open', click: `Press "Create GitHub App for ..." for ${names(none)}, and confirm on GitHub each time. You have to be an owner of ${f.org} and a fleet admin.` };
    }
    const unknown = f.apps.rows.filter((r) => r.state === 'unknown');
    if (unknown.length) return { ...step, ...blocked(`The portal can't see the GitHub App of ${names(unknown)}. ${unknown[0]!.detail} A factory admin can look.`) };
    return { ...step, state: 'done' };
  };

  const installApps = (): Draft => {
    const step = { id: 'install-github-apps', title: 'Install the GitHub Apps on the organization', who: 'GitHub owner' as const, ai: 'person only' as const, link: appsPage, click: 'Press "Install ..." for each agent, and confirm on GitHub. ' + ONLY_SELECTED, after: ['create-github-apps'] };
    const rows = f.apps && 'rows' in f.apps ? f.apps.rows : [];
    if (!rows.length || rows.some((r) => r.state === 'no-app')) return { ...step, state: 'open' };
    const off = rows.filter((r) => r.state === 'not-installed');
    if (off.length) {
      const first = off.find((r) => r.installUrl);
      const rest = off.filter((r) => r !== first);
      return { ...step, state: 'open', ...(first ? { link: first.installUrl!, click: `Choose ${f.org}. ${ONLY_SELECTED} Then press Install. This is ${first.name}'s app.${rest.length ? ` Then do the same for ${names(rest)}; ${appsPage} has each link.` : ''} It can take up to a minute until this list shows it.` } : { click: `Install the app of ${names(off)} on ${f.org}. ${ONLY_SELECTED}` }) };
    }
    const short = rows.filter((r) => r.state === 'missing-permissions');
    if (short.length) {
      const help = short.map((r) => r.permission).find((p) => p?.links.length);
      return { ...step, state: 'open', title: 'Install the GitHub Apps on the organization: permissions are missing', ...(help ? { link: help.links[0]!.url } : {}), click: short.map((r) => r.permission?.text ?? r.detail).join(' ') };
    }
    const unknown = rows.filter((r) => r.state === 'unknown');
    if (unknown.length) return { ...step, ...blocked(`The portal can't see whether the app of ${names(unknown)} is installed. ${unknown[0]!.detail} A factory admin can look.`) };
    return { ...step, state: 'done' };
  };

  const models = (): Draft => {
    const step = { id: 'choose-models', title: 'Choose the agents\' models', who: 'fleet admin' as const, ai: 'when told' as const, call: { method: 'POST', path: '/portal-api/fleet-models', body: { models: { all: '<a model that GET on the same address offers>' }, ...TOLD } }, after: ['install-fleet'] };
    if (unseen) return typeof f.agents === 'object' && f.agents.missing ? { ...step, state: 'open' } : { ...step, ...blocked(unseen) };
    if (agents?.needs?.includes('budget')) return { ...step, state: 'open', title: 'Choose the agents\' models: first the fleet\'s monthly budget', call: { method: 'POST', path: '/portal-api/fleet-budget', body: { monthlyUsd: '<an amount that GET on the same address offers, as a number>', ...TOLD } } };
    if (agents?.needs?.includes('model')) return f.noModels ? { ...step, ...blocked(f.noModels) } : { ...step, state: 'open' };
    if (!agents || agents.state === 'not-checked') return { ...step, ...blocked(`The portal can't see the agents' models. ${agents?.detail ?? ''} A factory admin can look.`.replace(/  /g, ' ')) };
    return { ...step, state: 'done' };
  };

  const cloud = (): Draft => {
    const step = { id: 'connect-cloud', title: 'Connect the cloud account for Thanos', who: 'fleet admin' as const, ai: 'when told' as const, after: ['install-fleet', 'choose-defaults'] };
    const make = { call: { method: 'POST', path: '/portal-api/fleet-test-product', body: { ...TOLD } } };
    const put = (body: Record<string, unknown>) => ({ call: { method: 'PUT', path: `/portal-api/thanos-environments/${FLEET_TEST_PRODUCT_ID}`, body: { ...body, ...TOLD } } });
    const record = { ...put({
      cloud: f.prefill?.cloud ?? '<aws or gcp>', account: '<the cloud account or project>', region: f.prefill?.region ?? '<region>', environment: f.prefill?.environment ?? '<environment>',
      credentialRef: '<where the credential is kept, such as keymaster:thanos/name; never the credential>',
      ...(f.prefill?.cloud === 'gcp' ? {} : { allowedFrom: ['<only for aws: an address or range that may open the app, such as 203.0.113.7>'] }),
    }), click: 'Whoever runs the cloud account knows the account and the credential. On Google Cloud leave allowedFrom out.' };
    if (f.noFactory) return { ...step, ...make, ...blocked(f.noFactory) };
    const thanos = item('thanos');
    const t = f.testProduct;
    // The record of its environment can be made while Flo works, so only then it is waited for.
    const s = t?.setup;
    const page = { link: url(f.base, '/ui/setup/product?repo=' + FLEET_TEST_PRODUCT_ID) };
    const q = t?.question;
    if (s?.state === 'failed' && q) return { ...step, ...page, ai: 'may', state: 'open', title: `Connect the cloud account for Thanos: first another name for the test product's repo, because ${q.repo} is taken`, call: rename(FLEET_TEST_PRODUCT_ID), click: `${s.why} Choose another name${q.kind === 'claimed' ? '' : ', or show on that page that the repo is yours'}. Flo then starts again.` };
    if (s?.state === 'failed') return { ...step, ...make, state: 'open', title: 'Connect the cloud account for Thanos: start Flo again on the fleet\'s test product', ...page, click: `Flo did not finish setting the test product up: ${s.why} Press "Start Flo again".` };
    if (s?.state === 'held') return { ...step, ...page, click: HELD_CLICK, ...blocked(`Flo did not finish setting the fleet's test product up: ${s.why}`) };
    if (s && t?.environment) return { ...step, ...make, ...working(s.why, AGENT_WAIT) };
    if (thanos?.state === 'ready') return { ...step, ...record, state: 'done' };
    if (!t) return { ...step, ...make, state: 'open', title: 'Connect the cloud account for Thanos: first the fleet\'s test product, which it is checked with' };
    if (!t.environment) return { ...step, ...record, state: 'open' };
    const again = put(t.environment);
    if (t.needs) return { ...step, ...put({ ...t.environment, ...t.needs.fields }), state: 'open', title: `Connect the cloud account for Thanos: ${Object.keys(t.needs.fields).join(' and ')} is missing`, click: t.needs.text };
    if (t.off) {
      const thanosSetting = f.settings.thanos as { deploys?: unknown } | undefined;
      const say = { call: { method: 'PUT', path: '/portal-api/fleet-settings', body: { ...settingsBody(f.settings, f.missing), thanos: { ...thanosSetting, deploys: '<yes or no: may Thanos create cloud infrastructure and deploy, which costs money in the cloud account>' }, ...TOLD } } };
      // Somebody's no is not asked again, but the call that changes it is given. With a yes, the product's own deploys are off.
      if (thanosSetting?.deploys) return { ...step, ...(thanosSetting.deploys === 'no' ? say : again), ...blocked(`Thanos may not create anything for the test product: ${t.off}`) };
      return { ...step, ...say, state: 'open', title: 'Connect the cloud account for Thanos: say whether he may create and deploy' };
    }
    if (thanos?.cloudReport === 'working') return { ...step, ...again, ...working(thanos.detail, CLOUD_WAIT) };
    // Nobody asked him yet, and only a person writes to an agent on the factory. The record is there, so there is nothing to send.
    if (thanos?.cloudReport === 'none' && f.thanosChat) return { ...step, ai: 'person only', link: f.thanosChat, click: `Write to Thanos there: "Create the environment ${t.environment.environment} of ${FLEET_TEST_PRODUCT_ID}."`, ...blocked(thanos.detail) };
    if (thanos?.cloudReport) return { ...step, ...again, ...(f.thanosChat ? { link: f.thanosChat, click: `Write to Thanos there: "Create the environment ${t.environment.environment} of ${FLEET_TEST_PRODUCT_ID}." The call is for another account, region or credential.` } : {}), ...blocked(thanos.detail) };
    return { ...step, ...again, ...blocked(thanos?.state === 'not-reachable' ? `Thanos can't use the cloud account yet. Whoever runs the cloud account puts it right, or a fleet admin sends the call with what is right. ${thanos.detail}` : `It is not known whether Thanos can use the cloud account. ${thanos?.detail ?? ''} Ask again in a moment.`) };
  };

  const defaults = (): Draft => {
    const step = { id: 'choose-defaults', title: 'Choose the defaults for new products and where they deploy', who: 'fleet admin' as const, ai: 'when told' as const };
    return { ...step, state: f.missing.length ? 'open' : 'done', call: { method: 'PUT', path: '/portal-api/fleet-settings', body: { ...settingsBody(f.settings, f.missing), ...TOLD } } };
  };

  const approve = (): Draft => {
    const v = f.approval;
    const step = { id: 'approve-setup', title: 'Approve setup for later products', who: 'fleet admin' as const, ai: 'when told' as const, call: { method: 'PUT', path: '/portal-api/setup-approval', body: { perDay: v?.perDay ?? 20, ...TOLD } }, link: `${setupPage}?teams=1`, click: 'Read what is approved, then press Approve.', after: ['install-fleet'] };
    if (f.noFactory) return { ...step, ...blocked(f.noFactory) };
    if (!v || v.state === 'unread') return { ...step, ...blocked(v?.message || 'The factory did not say whether setup is approved. Ask again in a moment.') };
    if (v.state === 'too-old' || v.state === 'not-an-addon') return { ...step, ...blocked(v.message) };
    if (v.pausedSince) return { ...step, state: 'open', title: 'Switch new products on again', call: { method: 'POST', path: '/portal-api/setup-approval/resume', body: { ...TOLD } }, click: `New products are paused since ${v.pausedSince}, because more were added in a day than is normal. Look at them, then press Switch on again.` };
    if (v.state === 'none') return { ...step, state: 'open' };
    if (v.missing.length && !v.going && !v.later) return { ...step, state: 'open', title: 'Approve setup once more, to finish what is left', click: `${v.missing.join('. ')}. Press Approve once more.` };
    return { ...step, state: 'done' };
  };
  /** Flo's webhook, with which the portal wakes her when work stands still. Her webhook itself comes with the install. */
  const wake = (): Draft[] => {
    const i = item('flow-hook');
    if (!i) return [];
    const step = { id: 'let-portal-wake-flo', title: 'Let the portal wake Flo when work stands still', who: 'fleet admin' as const, ai: 'when told' as const, call: { method: 'POST', path: '/portal-api/flow-hook', body: { ...TOLD } }, after: ['install-fleet'] };
    return [{ ...step, ...(i.state === 'ready' ? { state: 'done' as const } : i.canAllow ? { state: 'open' as const, click: i.detail } : blocked(i.detail)) }];
  };
  /** A fleet works with apps that may use every repo, so this is on the list only then, as the last of all, and holds up nothing. */
  const limit = (): Draft[] => {
    const wide = f.apps && 'rows' in f.apps ? f.apps.rows.filter((r) => r.selection === 'all') : [];
    if (!wide.length) return [];
    const more = wide.slice(1).map((r) => (r.settingsUrl ? `${r.name}: ${r.settingsUrl}` : r.name));
    return [{ id: 'limit-github-apps', title: `Limit the GitHub Apps to the fleet's repos: ${names(wide)} may use all repositories of ${f.org}`, who: 'GitHub owner', ai: 'person only', state: 'open', link: wide[0]!.settingsUrl ?? appsPage,
      click: [`Under "Repository access" of ${wide[0]!.name}'s app: ${ONLY_SELECTED} Keep every repo that a product of this fleet has. Press Save.`, ...(more.length ? [`Then the same for ${more.join('\n')}`] : [])].join('\n') }];
  };
  // After the others, because a fleet works without it: it holds up no other step.
  const signIn = (): Draft[] => {
    const i = item('github-sign-in');
    if (!i) return [];
    const step = { id: 'github-sign-in', title: 'Let product teams set up repos with one GitHub sign-in', who: 'fleet admin' as const, ai: 'when told' as const, call: { method: 'POST', path: '/portal-api/github-sign-in', body: { ...TOLD } }, after: ['install-github-apps'] };
    if (i.state === 'ready') return [{ ...step, state: 'done' }];
    if (i.state === 'not-checked') return [{ ...step, ...blocked(i.detail) }];
    if (i.canAllow) return [{ ...step, state: 'open', click: 'This allows the sign-in in the factory. What is left after it is for a person, on GitHub and in the factory.' }];
    const { call: _call, ...byPerson } = step;
    const first = i.steps?.find((s) => s.links?.length);
    const help = i.permissions?.find((p) => p.links.length);
    const open = first ? { link: first.links![0]!.url, click: [first.text, `You have to be an owner of ${f.org} on GitHub for the secret, and a factory admin for "Set client".`, ...first.links!.slice(1).map((l) => `${l.label}: ${l.url}`)].join('\n') }
      : help ? { link: help.links[0]!.url, click: help.text }
      : { link: setupPage, click: i.steps?.map((s) => s.text).join(' ') || i.detail };
    return [{ ...byPerson, title: `${step.title}: ${first ? 'the client secret of Flo\'s app' : 'what is left on GitHub'}`, who: first ? 'fleet admin' : 'GitHub owner', ai: 'person only', state: 'open', ...open }];
  };
  return inTurn([install(), create(), installApps(), models(), cloud(), defaults(), approve(), ...wake(), ...signIn(), ...limit()]);
}

/** `missing`: what a fleet admin has to do first. `failed`: why Thanos could not create it. `waits`: he creates it with the first story. */
export type ProductCloud = { state: 'missing'; why: string } | { state: 'failed'; why: string } | { state: 'waits' } | { state: 'there' } | { state: 'removed' };

export interface ProductFacts {
  base: string;
  product: { productId: string; name: string; kind?: string; repos: readonly string[]; reposToProve?: readonly string[] };
  /** What the product's GitHub page says. */
  github: RepoSetupState;
  /** The question Flo has where the one GitHub sign-in is not offered. */
  question: RepoQuestion | null;
  /** The last PRD or idea sent to Archie: none, he works on it, it did not work out, or its map is there. */
  idea: { state: 'none' | 'working' | 'failed'; /** What went wrong, or that this is a later try. */ detail?: string } | { state: 'drawn' };
  /** The epic maps as they are now, in order. `go`: Flo was told to go on it. */
  /** A PRD that the portal keeps until it can send it to Archie (intake/waiting-prd.ts). `problem`: sending it did not work. */
  kept?: { by: string; problem?: string };
  maps: ReadonlyArray<{ mapId: string; title: string; revision: number; approved: boolean; go: boolean; /** The repo it names, when that is none of the product's. */ strangeRepo?: string; /** Archie answers a message about it or revises it now: what he is at. */ archie?: string }>;
  /** How Flo's setup of a brand-new product goes, while it is not set up. */
  setup?: Onboarding;
  /** When Flo looks next at the pull request the setup waits for. */
  boardLook?: BoardLook;
  /** The main repo of a product that was there before and has no known board yet. */
  boardFor?: string;
  /** Why Flo's run, whatever it is about, gets no further by itself. */
  held?: string;
  /** The sign-in created its repo, which is the product's only once Flo reported it. */
  repoMade?: true;
  /** Why this person may not start her again, such as the company's rule on who creates repos. */
  mayNotStart?: string;
  /** Where Thanos deploys it. Left out when the fleet does not deploy the product. */
  cloud?: ProductCloud;
  /** Whoever asks is not on the team, such as a fleet admin: who is on it. */
  outside?: readonly string[];
}

export function productSteps(f: ProductFacts): Step[] {
  const { product: p, github: g } = f;
  const id = encodeURIComponent(p.productId);
  const githubPage = url(f.base, repoSetupPath(p.productId));
  const productPage = url(f.base, `/ui/products/${id}`);
  const repos = g.repos.filter((r) => !r.problem);
  const waiting = p.reposToProve ?? [];
  const connected = p.repos.length > 0 && !waiting.length;
  /** Connecting the product is the yes for it, so it is said where that is done. */
  const consent = f.boardFor ? ` ${boardConsent(f.boardFor)}` : '';

  /** Flo did not finish setting a brand-new product up: her reason, and the call that starts her again. Null when that is not so. */
  const startAgain = (step: Draft): Draft | null => {
    const s = f.setup;
    if (!s || s.state === 'working') return null;
    const { call: _call, ...page } = { ...step, title: `Start Flo again on ${p.repos[0] ?? g.create?.repo ?? p.name}`, who: 'product team' as const, ai: 'may' as const, link: url(f.base, `/ui/setup/product?repo=${id}`) };
    const why = `Flo did not finish setting the product up: ${s.why}`;
    // No call here: it would be refused.
    if (s.state === 'held' || f.mayNotStart) return { ...page, click: HELD_CLICK, ...blocked(`${why}${s.state === 'failed' ? ` To start her again: ${f.mayNotStart}` : ''}`) };
    return { ...page, call: { method: 'POST', path: `/portal-api/products/${id}/repo`, body: { action: 'retry' } }, state: 'open', click: `${why} Press "Start Flo again".${s.board ? ` ${boardConsent(s.board)}` : ''}` };
  };

  /** Flo's pull request with sdlc.yaml is open: she waits for its checks, or a person merges it. */
  const boardPull = (step: Draft): Draft | null => {
    const pull = f.setup?.state === 'failed' ? f.setup.pull : undefined;
    if (!pull) return null;
    const look = f.boardLook ?? { off: true as const };
    const text = `${pull.why} ${nextLookText(pull, look)}`;
    const now = { call: { method: 'POST', path: `/portal-api/products/${id}/repo`, body: { action: 'retry' } } };
    if (pull.waits === 'checks' && look.at !== undefined && !pull.trouble) return { ...step, title: `Flo waits for the checks of ${pull.url}`, ...working(text, Math.min(300, Math.max(AGENT_WAIT, Math.ceil((look.at - (look.now ?? 0)) / 1000)))) };
    if (pull.waits === 'checks') return { ...step, ...now, title: 'Look now whether Flo can merge her pull request', who: 'product team', ai: 'may', link: pull.url, state: 'open', click: text };
    if (pull.removed) return { ...step, ...now, title: `Add sdlc.yaml to ${p.repos[0]} again`, link: pull.url, state: 'open', click: text };
    if (pull.closed) return { ...step, ...now, title: `Reopen and merge Flo's pull request in ${p.repos[0]}`, link: pull.url, state: 'open', click: `Press "Reopen pull request" there, then "Merge pull request". ${text}` };
    return { ...step, ...now, title: `Merge Flo's pull request in ${p.repos[0]}`, link: pull.url, state: 'open', click: `Press "Merge pull request" there, or give it the approval it asks for. ${text}` };
  };


  /** Flo's run is held up, so nobody can go on with the repo until that is put right. */
  const heldUp = (step: Draft): Draft | null => (f.setup?.state === 'held' ? startAgain(step)
    : f.held && g.floWorking ? { ...step, ...blocked(`Flo is not getting on, and nothing can be changed here meanwhile: ${f.held}`) } : null);

  const connect = (): Draft => {
    const step = { id: 'connect-github', title: 'Connect GitHub', who: 'repo admin' as const, ai: 'person only' as const, link: githubPage, click: 'Press "Sign in with GitHub".' };
    if (connected) return { ...step, state: 'done' };
    const stuck = heldUp({ ...step, state: 'open' });
    if (stuck) return stuck;
    if (g.floWorking) return { ...step, ...working('Flo is working on the product\'s repo now.', AGENT_WAIT) };
    if (g.working) return { ...step, ...working('The product\'s repo is being set up on GitHub now.', GITHUB_WAIT) };
    const again = f.repoMade && !f.question ? startAgain({ ...step, state: 'open' }) : null;
    if (again) return again;
    if (g.create) {
      const made = { ...step, title: `Connect GitHub: create the repo ${g.create.repo}`, who: 'product team' as const };
      const before = f.setup?.state === 'failed' ? `Flo did not create it: ${f.setup.why} ` : '';
      if (f.question) return { ...made, state: 'open', ai: 'may', call: rename(id), link: url(f.base, `/ui/setup/product?repo=${id}`), click: `${before}Choose another name${f.question.kind === 'claimed' ? '' : ', or show on that page that the repo is yours'}.` };
      return g.signIn ? { ...made, state: 'open', click: 'Press "Continue to GitHub". Your GitHub account must be allowed to create repos there.' }
        : { ...made, state: 'open', ai: 'may', call: { method: 'POST', path: `/portal-api/products/${id}/github`, body: { action: 'flo' } }, click: `${before}Press "Let Flo create it".` };
    }
    const taken = g.repos.filter((r) => r.problem && !p.repos.includes(r.repo));
    if (!repos.length) return { ...step, ...blocked(`${g.problem ?? taken.map((r) => r.problem).join(' ')} ${g.problem ? '' : 'The product team chooses another repo.'}`.trim() || 'The portal can\'t see the product\'s repo.') };
    const off = repos.filter((r) => r.agents.some((a) => a.name === 'Flo' && a.state === 'not-installed'));
    if (off.length && !g.signIn && !g.addFlo) {
      const orgs = [...new Set(off.map((r) => r.repo.split('/')[0]!))];
      return { ...step, ...blocked(`Flo's GitHub App is not installed on ${listOf(orgs)}. A GitHub owner of ${listOf(orgs)} installs it. That is part of fleet setup.`) };
    }
    const add = g.addFlo?.[0];
    // The repos that the sign-in connects now, without waiting for those that still need Flo.
    const ready = g.signIn?.repos.filter((r) => !g.addFlo?.some((x) => x.repos.includes(r))) ?? [];
    if (add && ready.length) {
      return { ...step, state: 'open', click: `Press "Sign in with GitHub" for ${listOf(ready)}; you have to be an admin of ${ready.length > 1 ? 'them' : 'it'}. Then ${listOf(add.repos)}, which still ${add.repos.length > 1 ? 'wait' : 'waits'} for Flo: ${add.click}${add.link ? ` Her page: ${add.link}` : ''}${consent}` };
    }
    if (add) {
      const more = g.addFlo!.length > 1 ? ` Then the same for ${listOf(g.addFlo!.slice(1).flatMap((x) => x.repos))}; ${githubPage} has the link.` : '';
      const refused = add.refused ? `Flo is not on ${listOf(add.refused)} yet, so nothing was done. ` : '';
      const after = add.unsure ? `Then open ${githubPage}, press "I have added Flo, go on" and "Sign in with GitHub". You can skip adding her if Flo is on it already.` : `${githubPage} then shows "Sign in with GitHub" by itself: press it.`;
      return { ...step, state: 'open', title: `Connect GitHub: add Flo to ${listOf(add.repos)}`, link: add.link ?? githubPage, click: `${refused}${add.click}${more} ${after}${consent}` };
    }
    if (g.signIn) return { ...step, state: 'open', click: `Press "Sign in with GitHub". You have to be an admin of ${listOf(g.signIn.repos)}. The missing agents are added at the same time.${consent}` };
    // The factory has no GitHub sign-in: Flo asks for a one-time code in an issue.
    return { ...step, state: 'open', link: url(f.base, `/ui/setup/product?repo=${id}`), click: `Show Flo that ${listOf([...waiting])} is your team's: she gives a code, and an admin of the repo opens an issue with it.${consent}` };
  };

  const add = (): Draft => {
    const step = { id: 'add-agents', title: `Add the agents to ${p.repos.length + waiting.length > 1 ? 'the repos' : 'the repo'}`, who: 'repo admin' as const, ai: 'person only' as const, link: githubPage, click: 'Press "Sign in with GitHub". The missing agents are added as you.', after: ['connect-github'] };
    const on = (state: string) => repos.filter((r) => r.agents.some((a) => a.state === state));
    const each = (state: string) => on(state).map((r) => `${r.repo}: ${names(r.agents.filter((a) => a.state === state))}`).join('; ');
    if (!connected) return { ...step, state: 'open' };
    const stuck = f.setup?.state === 'held' || on('missing').length ? heldUp({ ...step, state: 'open' }) : null;
    if (stuck) return stuck;
    if (on('missing').length) {
      const title = `${step.title} (missing on ${each('missing')})`;
      const first = on('missing')[0]!.agents.find((a) => a.state === 'missing' && a.url);
      if (g.floWorking) return { ...step, title, ...working('Flo is working on the product now.', AGENT_WAIT) };
      if (g.signIn) return { ...step, title, state: 'open' };
      return { ...step, title, state: 'open', ...(first?.url ? { link: first.url } : {}), click: `Choose "Only select repositories", pick the repo and press Save, for each: ${each('missing')}. ${githubPage} has each link.` };
    }
    if (on('not-installed').length) return { ...step, ...blocked(`Not installed on the organization: ${each('not-installed')}. A GitHub owner installs them. That is part of fleet setup.`) };
    // The repo is connected and the agents are on it, and yet the product has no board or no sdlc.yaml.
    if (f.setup?.state === 'working') return { ...step, ...working(f.setup.why, AGENT_WAIT) };
    const again = boardPull({ ...step, state: 'open' }) ?? startAgain({ ...step, state: 'open' });
    if (again) return again;
    if (on('unknown').length) return { ...step, ...blocked(`The portal can't see whether these are on the repo: ${each('unknown')}. A fleet admin can look.`) };
    if (g.problem || !repos.length) return { ...step, ...blocked(g.problem ?? 'The portal can\'t see the agents on the repo.') };
    if (g.floCanStart) return { ...step, title: 'Start Flo on the connected repo', who: 'product team', ai: 'may', state: 'open', call: { method: 'POST', path: `/portal-api/products/${id}/github`, body: { action: 'flo' } }, click: `Press "Start Flo".${consent}` };
    return { ...step, title: `${step.title}: ${listOf(repos.map((r) => r.repo))}`, state: 'done' };
  };

  const open = f.maps.find((m) => !m.approved);
  const approved = f.maps.filter((m) => m.approved);
  /** Approved, and Flo was not told to go on it: that comes before another map is approved. */
  const waitsForGo = approved.find((m) => !m.go);
  const idea = (): Draft => {
    const step = { id: 'send-prd', title: 'Upload a PRD or describe the product', who: 'product team' as const, ai: 'may' as const, call: { method: 'POST', path: `/portal-api/products/${id}/prd`, body: { prd: '<the PRD as text>' } }, click: 'This need not wait for the steps before it: Archie only draws the map from it, and nothing is built before Flo is told to go. A Word, PowerPoint or PDF file can be sent as it is: in a call as "file" with its name and contentBase64, in place of "prd".' };
    // The kept PRD is the newest one: what was drawn or failed before does not count for it.
    if (f.kept) {
      return f.kept.problem
        ? { ...step, title: `Send the PRD again: ${f.kept.problem}`, link: productPage, click: 'The PRD is kept. "Send it now" on the product\'s page sends it again, or send another one.', state: 'open' }
        : { ...step, ...working(`The PRD is kept. It goes to Archie by itself when the repo is ready, while ${f.kept.by} is signed in to the portal.`, AGENT_WAIT) };
    }
    const why = f.idea.state === 'failed' ? f.idea.detail || 'Archie could not draw a map from it' : '';
    // The maps are from an earlier PRD. That is said, and what was approved on them still goes on first. One that names a foreign repo cannot be approved, so the PRD comes before it.
    if (why && f.maps.length) return { ...step, title: `The newest PRD did not become a map: ${why}`, click: 'Send the PRD again. The map you see is from an earlier PRD.', state: 'open', ...(waitsForGo ? { after: ['tell-flo-to-go'] } : open && !open.archie && !open.strangeRepo ? { after: ['approve-map'] } : {}) };
    if (f.idea.state === 'working' || f.idea.state === 'drawn' || f.maps.length) return { ...step, state: 'done' };
    return { ...step, ...(why ? { title: `Send the PRD again: ${why}` } : {}), state: 'open' };
  };

  const mapLink = (mapId: string) => `${productPage}/maps/${mapId}`;
  const approve = (): Draft => {
    const step = { id: 'approve-map', title: 'Approve the intent map', who: 'product team' as const, ai: 'when told' as const, after: open && waitsForGo ? ['tell-flo-to-go'] : open && f.idea.state === 'failed' ? [] : ['send-prd'] };
    const last = open ?? approved[0];
    const call = last ? { call: { method: 'POST', path: `/api/products/${id}/maps/${last.mapId}/approve`, body: { revision: last.revision, ...TOLD } }, link: mapLink(last.mapId), click: 'Read the map, then press "Approve and start building".' }
      : { link: `${productPage}/maps`, click: 'Open the map, read it, then press "Approve and start building".' };
    // Before anything else: what he brings can be another revision, and nobody sends him the same again meanwhile.
    if (open?.archie) return { ...step, title: `Approve the intent map: ${open.title}`, link: mapLink(open.mapId), ...working(open.archie, AGENT_WAIT) };
    if (open?.strangeRepo) {
      const of = listOf([...p.repos, ...waiting]);
      return { ...step, state: 'open', title: `Have Archie correct the intent map: ${open.title}`, ai: 'may', link: mapLink(open.mapId), call: { method: 'POST', path: `/api/products/${id}/maps/${open.mapId}/talk`, body: { action: 'say', message: `The map names the repo ${open.strangeRepo}, but this product's is ${of}. Correct it.` } },
        click: `The map names the repo ${open.strangeRepo}, which is not this product's, so it cannot be approved. Tell Archie there that it is ${of}.` };
    }
    if (open && f.idea.state === 'failed') return { ...step, ...call, title: `Approve the map of an earlier PRD: ${open.title}`, click: 'The newest PRD did not become a map. This one is from an earlier PRD. To use it, read it and press "Approve and start building", or else send the PRD again.', state: 'open' };
    if (open) return { ...step, ...call, title: `Approve the intent map: ${open.title}`, state: 'open' };
    if (approved.length) return { ...step, ...call, state: 'done' };
    if (f.idea.state === 'working') return { ...step, ...call, ...working(`Archie is drawing the map. That takes some minutes.${f.idea.detail ? ` ${f.idea.detail}` : ''}`, AGENT_WAIT) };
    return { ...step, ...call, state: 'open' };
  };
  const go = (): Draft => {
    const shown = waitsForGo ?? approved[0] ?? open;
    return {
      id: 'tell-flo-to-go', title: 'Tell Flo to go', who: 'product team', ai: 'when told', after: ['connect-github', 'add-agents', ...(approved.length ? [] : ['approve-map'])],
      state: approved.length && !waitsForGo ? 'done' : 'open',
      ...(shown ? { call: { method: 'POST', path: `/api/products/${id}/maps/${shown.mapId}/go`, body: { ...TOLD } }, link: mapLink(shown.mapId) } : { link: `${productPage}/maps` }), click: 'Press "Tell Flo to go" on the approved map.',
    };
  };
  const register: Draft = { id: 'register-product', title: 'Register the product and its team', state: 'done', who: 'product team', ai: 'may' };
  /** Nothing here is the product team's to do, and it holds up no other step: stories can be built meanwhile. */
  const cloud = (): Draft[] => {
    const c = f.cloud;
    if (!c) return [];
    const step = { id: 'have-a-cloud', title: 'Have a place to deploy', who: 'fleet admin' as const, ai: 'person only' as const };
    if (c.state === 'there') return [{ ...step, state: 'done' }];
    if (c.state === 'waits') return [{ ...step, title: `${step.title}: Thanos creates it himself while the first story is built`, state: 'done' }];
    if (c.state === 'removed') return [{ ...step, title: `${step.title}: it was removed`, link: productPage, click: 'The product owner turns deploys off in the product\'s settings, or a fleet admin asks Thanos to create it again.', ...blocked('Someone had this product\'s environment removed, so Thanos does not create it again by himself.') }];
    if (c.state === 'failed') return [{ ...step, link: productPage, click: 'When that is put right, nothing has to be pressed: Flo asks Thanos again by herself, and he goes on where he stopped.', ...blocked(`Thanos could not finish creating it: ${c.why}`) }];
    return [{ ...step, link: url(f.base, '/ui/setup'), click: 'A fleet admin opens fleet setup. This is done once, not for each product. When the fleet is not to deploy this product, the product owner turns deploys off in its settings instead.', ...blocked(c.why) }];
  };
  const steps = inTurn([register, connect(), add(), ...cloud(), idea(), approve(), go()]);
  if (!f.outside) return steps;
  const team = f.outside.length ? ` On the team: ${listOf([...f.outside])}.` : '';
  return steps.map((s) => (s.state === 'next' ? { ...s, ...blocked(`Only the product's team can do this, and you are not on it.${team} One of them does it, or adds you to the team.`) } : s));
}

/** Who does a step, for a page. */
export const whoText = (s: Step): string => {
  const who = { 'product team': 'you or your team', 'repo admin': 'an admin of the repo', 'fleet admin': 'a fleet admin', 'GitHub owner': 'an owner of the GitHub organization' }[s.who];
  return `${who}${s.ai === 'may' ? ', or your AI' : s.ai === 'when told' ? ', or their AI when told to' : ''}`;
};
