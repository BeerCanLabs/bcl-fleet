// Start Flo in the factory for a saved product or for the owner's "go" on an approved map
// (docs/flow-handoff.md, #105, #29). The portal wakes Flo with the signed-in person's own factory
// authorization. It never creates repos or boards, never stores a token on a record, and never does Flo's work.

import { isDeepStrictEqual } from 'node:util';
import { RegistrationError, adminConnected, mainRepoWaited, repoProtected, type BoardSetupReport, type FlowOnboardingReport, type FlowRunRecord, type InMemoryProductRegistry, type AgentJobsReport, type Product } from '../registry/product.ts';
import type { SessionStore } from '../session.ts';
import { FactoryClient } from './factory-client.ts';
import { sameRun, sawMissing, sawState } from '../fleet/run-watch.ts';
import { findStartedRun, runLookupPath, StartAttempts, unknownStart } from './start-attempts.ts';
import type { FlowRunner, FlowRunAuthorization, MapHandoffInput, StartFlowRunInput } from './flow-run.ts';
import { FlowRunError, isOnboarded, repoExistsText, toOnboard } from './flow-run.ts';
export { isOnboarded } from './flow-run.ts';
import { RepoOwnership, provenCheck, sameRepo, type OwnershipCheck } from './repo-ownership.ts';
import { assertNoSecrets, findSecrets } from '../secrets/detect.ts';
import { keptText } from '../secrets/kept.ts';
import { companyFromHost } from '../../../fleet/company.ts';
import { COMPANY_SLUG } from '../../../fleet/ids.ts';
import { ambiguousMessage, pickInstalledAgent } from './installed-agent.ts';
import { keptAgent, type KnownFleetStore } from './known-fleet.ts';
import { planNewProduct, repoClaimedText, type NewProductDefaults } from './new-product.ts';
import { buildSdlcYaml } from './sdlc-yaml.ts';
import { TeamStart, type TeamSource } from './product-teams.ts';
import { stoppedBy } from '../fleet/awaited-runs.ts';
import { adoptedSkills, maybeOldSkills, skillsTooOld, skillsUnread } from './skill-versions.ts';
import { fitChat, wakeFits, wakeInput } from './wake-message.ts';
import { openedJsonBlocks, ranOutOfSteps, resultTexts } from '../intake/archie-result.ts';

/** Reads the approved map revision the owner approved, to hand to Flo. */
export type MapDataReader = (productId: string, mapId: string, revision: number) => unknown;

export interface FactoryFlowOptions {
  factoryUrl: string;
  flowAgentId: string;
  registry: InMemoryProductRegistry;
  sessions: SessionStore;
  mapData?: MapDataReader;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Look up the installed Flo on the factory agent list when no id or company was set. Default true. */
  findInstalled?: boolean;
  /** The agents' ids for a person who may not read the factory's list. */
  known?: KnownFleetStore;
  /** Starts with no certain outcome. Give it the portal data folder so they survive a restart. */
  startAttempts?: StartAttempts;
  /** Codes that prove a repo is the product team's, and the marks of repos Flo makes. */
  ownership?: RepoOwnership;
  /** The service token run checks read with, when one is configured (docs/flow-handoff.md, section 7). */
  serviceToken?: () => string | undefined;
  /** Each product's team on the factory (product-teams.ts). */
  teams?: TeamSource;
}

/** Flo's agent id on the factory: explicit, else <company>-flow with the installer's company rule. */
export function flowAgentIdFromEnv(env: Record<string, string | undefined>, factoryUrl: string): string {
  const explicit = env.PORTAL_FLOW_AGENT_ID?.trim();
  if (explicit) return explicit;
  const company = env.PORTAL_FLEET_COMPANY?.trim();
  if (company && COMPANY_SLUG.test(company)) return `${company}-flow`;
  return `${companyFromHost(new URL(factoryUrl).host)}-flow`;
}

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

function productContext(p: Product): Record<string, unknown> {
  return {
    id: p.productId,
    name: p.name,
    ...(p.kind ? { kind: p.kind } : {}),
    ...(p.purpose ? { purpose: p.purpose } : {}),
    repos: p.repos ?? [],
    ...(p.board ? { board: p.board } : {}),
  };
}

/**
 * Where the board goes in the sdlc.yaml the portal builds for Flo: the board does not exist yet when the portal
 * builds the file. The onboard-product skill's commit_sdlc_yaml puts the board (org/projects/N) there (#202).
 */
export const SDLC_BOARD_PLACEHOLDER = '__board__';

/**
 * What Flo's find_or_make_board needs for an existing product, each value as the tool takes it. The tool writes the file itself:
 * only the product's id, name and people come from here. Without `title` she makes no board and only reads what sdlc.yaml names: the backlog tool is Jira.
 */
export function boardSetupInput(p: Product, repo: string, defaults: NewProductDefaults): { repo: string; title?: string; columns?: string[]; template_project?: string; product?: { scope_id: string; name: string; pm: string; tech_lead: string } } {
  // The fleet configuration need not hold what only a new repo needs.
  const plan = planNewProduct({ ...defaults, github_org: repo.split('/')[0]!, repo_name_rule: '{scope_id}', board_title_rule: /\{scope_id\}|\{name\}/.test(defaults.board_title_rule ?? '') ? defaults.board_title_rule : '{name}' }, { name: p.name, scope_id: p.productId });
  if (!plan.configured) return { repo };
  return {
    repo, title: plan.boardTitle!, columns: plan.boardColumns ?? [], ...(plan.boardTemplate ? { template_project: plan.boardTemplate } : {}),
    product: { scope_id: p.productId, name: p.name, pm: p.pm, tech_lead: p.techLead },
  };
}

/**
 * What Flo needs to onboard a brand-new product with the onboard-product skill, computed from the fleet
 * configuration, so Flo invents nothing (#202). `ready: false` names the settings that are missing.
 */
export function onboardingInput(p: Product, defaults: NewProductDefaults):
  | { ready: false; missing: string[]; jiraNotBuilt?: true }
  | {
    ready: true; skill: 'onboard-product'; org: string; repoName: string; repo: string; visibility: string;
    template: string | null; description: string; boardTitle: string; boardColumns: string[]; boardTemplate: string | null;
    baseBranch: string; sdlcYaml: string; commitMessage: string; boardPlaceholder: string;
  } {
  // The repo the product has already is the one to go on with, whatever the settings would name it today.
  const [org, name] = p.repos[0]?.split('/') ?? [];
  const plan = planNewProduct({ ...defaults, ...(org ? { github_org: org } : {}) }, { name: p.name, scope_id: p.productId, repo_name: name ?? p.repoName });
  if (!plan.configured) return { ready: false, missing: plan.missing, ...(plan.jiraNotBuilt ? { jiraNotBuilt: true as const } : {}) };
  const baseBranch = plan.baseBranch || 'main';
  const sdlcYaml = buildSdlcYaml({
    repo: plan.repo!,
    baseBranch,
    requiredChecks: plan.requiredChecks,
    board: SDLC_BOARD_PLACEHOLDER,
    scopeId: p.productId,
    name: p.name,
    pm: p.pm,
    techLead: p.techLead,
    purpose: p.purpose,
  });
  return {
    ready: true,
    skill: 'onboard-product',
    org: plan.org!,
    repoName: plan.repoName!,
    repo: plan.repo!,
    visibility: plan.visibility!,
    template: plan.template ?? null,
    description: (p.purpose ?? p.name).slice(0, 300),
    boardTitle: plan.boardTitle!,
    boardColumns: plan.boardColumns ?? [],
    boardTemplate: plan.boardTemplate ?? null,
    baseBranch,
    sdlcYaml,
    commitMessage: `Add sdlc.yaml for ${p.name}`,
    boardPlaceholder: SDLC_BOARD_PLACEHOLDER,
  };
}

// The messages to Flo say what happened, and the data says what it is about. What she does with it, and how her answer ends, is in
// her skills: onboard-product, and rules (process/portal-wakes.md). Keep steps and answer formats out of here: a factory may
// check this text as a person's input, and steps in it read like an attempt to redirect the agent.
const savedMessage = (by: string, p: Product): string =>
  `${by} saved the ${p.kind === 'new' ? 'brand-new product' : 'product'} ${p.name} in the Product Portal. Please onboard it for the fleet with the onboard-product skill.`;
const addedReposMessage = (by: string, p: Product, repos: string[]): string =>
  `${by} added ${listOf(repos)} to the product ${p.name} in the Product Portal, where the product is already saved. Please look at ${repos.length > 1 ? 'them' : 'it'} with the onboard-product skill.`;
const checkRepoMessage = (by: string, p: Product): string =>
  `${by} asked about a repo of the product ${p.name} in the Product Portal, where the product is already saved. Please look at it with the onboard-product skill.`;

/** What the portal says about a product's default branch, from Flo's onboarding answer. */
export function branchProtectionText(isProtected: boolean | undefined): string {
  if (isProtected === undefined) return 'Warning: an agent may be able to merge its own work. Flo did not say whether the default branch is protected.';
  return isProtected ? 'The default branch is protected.' : "Warning: an agent may be able to merge its own work. The default branch is not protected; Flo's answer says why.";
}

/** Asks Flo for the two workflow files Tessa and Thanos start (docs/agent-ci-jobs.md) in the product's first repo. */
const jobsFor = (p: Product, repo: string, ownership?: OwnershipCheck) => ({ payload: { fleetWorkflows: { repo, ...(ownership ? { ownership } : { registered: true }) } }, mark: { jobsFor: p.productId } });

/** Asks Flo whether an agent could merge its own work in the product's repos. She only looks. */
function branchCheckFor(p: Product, only?: string[]): { payload: { branchCheck?: { repos: string[] }; fleetWorkflows?: { repo: string } }; mark: Pick<FlowRunRecord, 'onboarding'> } {
  if (!p.repos?.length) return { payload: {}, mark: {} };
  const repos = [...(only ?? p.repos)];
  // The job files are in the main repo, so a repo that is added needs none.
  const jobs = only && p.agentJobs?.state === 'ready' ? { payload: {}, mark: {} } : jobsFor(p, p.repos[0]!);
  return {
    payload: { branchCheck: { repos }, ...jobs.payload },
    mark: { onboarding: { branchCheck: { productId: p.productId, repos }, ...jobs.mark } },
  };
}

/** What Flo is told about an approved map: at a go, and when the portal wakes her again for it. */
function approvedMapInput(o: Omit<MapHandoffInput, 'authorization'> & { data: unknown; go: { by: string; at?: string; again?: true }; message: string }): Record<string, unknown> {
  const p = o.product;
  const repo = p.repos?.[0] ?? '';
  return {
    event: { type: 'phase-start', ...(repo ? { repo } : {}), product: p.productId },
    source: 'product-portal',
    go: o.go,
    product: productContext(p),
    map: {
      id: o.mapId,
      revision: o.revision,
      ...(o.approvedBy ? { approvedBy: o.approvedBy } : {}),
      ...(o.approvedRole ? { role: o.approvedRole } : {}),
      ...(o.lockedAt ? { lockedAt: o.lockedAt } : {}),
      ...(o.data !== undefined ? { data: o.data } : {}),
    },
    message: o.message,
  };
}

/** A map too large for one wake is named without its content: her tool reads the approved map from the portal. */
const fitted = (input: Record<string, unknown>): Record<string, unknown> =>
  (!wakeFits(input) && rec(input.map).data !== undefined ? { ...input, map: { ...rec(input.map), data: undefined } } : input);

/** The same as a go, for when the work stands still. It names who told Flo to go, and carries nobody's rights. `at` is when that person did, and never
 * now: a wake of the portal's own must not pass for a go, which starts a stopped story again. */
export function goAgainInput(o: Omit<MapHandoffInput, 'authorization'> & { data: unknown; by: string; at?: string; /** What somebody of the team wrote to her on the map's page. */ wrote?: { by: string; text: string } }): Record<string, unknown> {
  const { by, at, wrote, ...map } = o;
  const input = fitted(approvedMapInput({
    ...map, go: { by, ...(at ? { at } : {}), again: true },
    message: `${wrote ? `${wrote.by} wrote to you on the page of epic map ${o.mapId} revision ${o.revision} for ${o.product.name}: "${wrote.text}". It says that what waited for the team is settled, and it changes nothing that was approved.`
      : `Nothing has happened for a while on epic map ${o.mapId} revision ${o.revision} for ${o.product.name}, so the Product Portal wakes you again by itself.`} ${o.approvedBy} approved the map and ${by} told Flo to go. Please look at what is there and take the next step.`,
  }));
  assertNoSecrets(input);
  return input;
}

const NO_ACCESS_HELP = 'Either GitHub could not be asked, or no one who may write to the repo has posted the code in a new issue there. ' +
  "Flo's GitHub App must be installed on the repo, and its issues must be turned on. Check again, get a new code, or use another repo.";

const NOT_PROVEN_HELP = 'Either GitHub could not be asked, or no one with admin permission on the repo has posted the code in a new issue there. ' +
  "Flo's GitHub App must be installed on the repo, and its issues must be turned on. Check again, or get a new code.";

/** What Flo's tool said about the two workflow files. Its text is shown on pages and its branch goes into a policy, so each part is checked. */
function jobsReport(v: unknown): AgentJobsReport | undefined {
  const j = rec(v);
  if (typeof j.repo !== 'string' || !REPO_RE.test(j.repo) || typeof j.branch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(j.branch)) return undefined;
  const state = (['ready', 'pull-request', 'closed', 'failed'] as const).find((s) => s === j.state);
  if (!state) return undefined;
  const url = typeof j.url === 'string' && /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[0-9]+$/.test(j.url) ? j.url : undefined;
  return { repo: j.repo, branch: j.branch, state, ...(url ? { url } : {}) };
}

/** What Flo's tool said about the board, each part checked as in jobsReport. */
function boardReport(v: unknown): BoardSetupReport | undefined {
  const b = rec(v);
  const text = (k: string, is: RegExp) => (typeof b[k] === 'string' && is.test(b[k] as string) ? b[k] as string : undefined);
  const repo = text('repo', REPO_RE);
  const state = (['ready', 'pull-request', 'closed', 'failed'] as const).find((s) => s === b.state);
  if (!repo || !state) return undefined;
  const parts = {
    board: text('board', BOARD_RE), boardUrl: text('boardUrl', /^https:\/\/[^\s]{1,300}$/), commit: text('commit', COMMIT_RE),
    url: text('url', /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[0-9]+$/), waits: text('waits', /^(checks|person)$/), reason: text('reason', /\S/)?.replace(/\s+/g, ' ').trim().slice(0, 500),
  };
  return { repo, state, ...Object.fromEntries(Object.entries(parts).filter(([, x]) => x)), ...(state === 'closed' && b.merged === true ? { merged: true as const } : {}) };
}

/** What lets Flo's tool work on a repo of the product. She merges only where an admin of it connected the product and was told about the file before. */
const registered = (p: Product, repo: string) => ({ registered: true, ...(adminConnected(p, repo) ? { admin_connected: true } : {}) });

/** What wakes Flo to look again at her pull request with sdlc.yaml: the same as when the product was saved, and nothing else. */
export function boardLookInput(p: Product, by: string, defaults: NewProductDefaults): Record<string, unknown> {
  const repo = p.repos[0]!;
  return {
    event: { type: 'product-saved', product: p.productId }, source: 'product-portal', savedBy: by,
    product: { ...productContext(p), techLead: p.techLead, pm: p.pm },
    boardSetup: { ...boardSetupInput(p, repo, defaults), ...registered(p, repo) },
    message: `Your pull request ${p.boardPull?.url ?? ''} for the product ${p.name} ${p.boardPull?.removed ? 'was merged, and sdlc.yaml was removed later' : p.boardPull?.closed ? 'was closed by a person' : 'was still open'}. Please look again with the onboard-product skill which board ${repo} uses.`,
  };
}

export type OnboardingReport = FlowOnboardingReport;

/** Fields of the `onboarding` that Flo is given, which her answer never has. */
const GIVEN_ONLY = ['repoName', 'sdlcYaml', 'mark', 'commitMessage', 'visibility', 'baseBranch'];

/** Flo's onboarding answer: the last json object in its result that names onboarding (or repo/board/sdlcCommit). */
export function onboardingReport(result: unknown): OnboardingReport {
  const pick = (v: unknown): OnboardingReport | null => {
    const o = rec(v);
    const inner = rec(o.onboarding);
    const src = Object.keys(inner).length ? inner : o;
    // What she was given, quoted back: it names the repo she was to create, and is no answer.
    if (GIVEN_ONLY.some((k) => k in src)) return null;
    const str = (k: string) => typeof src[k] === 'string' && (src[k] as string).trim() ? (src[k] as string).trim() : undefined;
    // A tool's own answer copied in whole holds the same value one level down.
    const of = (k: string, field: string) => { const v = rec(src[k])[field]; return typeof v === 'string' && v.trim() ? v.trim() : undefined; };
    const r: OnboardingReport = { repo: str('repo') ?? of('repo', 'fullName'), board: str('board') ?? of('board', 'board'), boardUrl: str('boardUrl') ?? of('board', 'url'), sdlcCommit: str('sdlcCommit') };
    // That word is the factory's, about a run without an answer (ranOutOfSteps), and no reason of hers.
    const stopped = str('stopped') === 'step_limit' ? undefined : str('stopped');
    const branches = Array.isArray(src.branches) ? src.branches.slice(0, 50).map(rec).filter((b) => typeof b.repo === 'string' && REPO_RE.test(b.repo))
      .map((b) => ({ repo: b.repo as string, protected: typeof b.protected === 'boolean' ? b.protected : null })) : [];
    const jobs = jobsReport(src.jobs);
    const boardSetup = boardReport(src.boardSetup);
    // The repo alone is no answer: she was given its name, and may only be quoting it.
    if (!(r.board || r.sdlcCommit || stopped || branches.length || jobs || boardSetup || typeof src.repoExisted === 'boolean' || typeof src.branchProtected === 'boolean' || Object.keys(rec(src.ownership)).length)) return null;
    for (const k of Object.keys(r) as Array<keyof OnboardingReport>) if (r[k] === undefined) delete r[k];
    if (branches.length) r.branches = branches;
    if (jobs) r.jobs = jobs;
    if (boardSetup) r.boardSetup = boardSetup;
    if (typeof src.repoExisted === 'boolean') r.repoExisted = src.repoExisted;
    if (typeof src.branchProtected === 'boolean') r.branchProtected = src.branchProtected;
    if (stopped && /^[a-z_]{1,60}$/.test(stopped)) r.stopped = stopped;
    const o2 = rec(src.ownership);
    if (typeof o2.code === 'string' && typeof o2.login === 'string' && /^[A-Za-z0-9_-]{1,60}$/.test(o2.login) && Number.isInteger(o2.issue) && /^fleet-owner-[a-z0-9-]{1,120}$/.test(o2.code)) {
      r.ownership = { code: o2.code, login: o2.login, issue: o2.issue as number, ...(o2.permission === 'write' ? { permission: 'write' as const } : {}) };
    }
    return r;
  };
  const direct = result && typeof result === 'object' ? pick(result) : null;
  if (direct) return direct;
  // The factory keeps an agent's answer as `reply` in the run's result.
  const text = resultTexts(result).join('\n');
  return text.trim() ? reportIn(text, pick) : {};
}

/** The last json object in a text that `pick` takes. */
function reportIn(result: string, pick: (v: unknown) => OnboardingReport | null): OnboardingReport {
  const candidates: string[] = [result];
  for (const m of result.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)) candidates.push(m[1]!);
  candidates.push(...openedJsonBlocks(result));
  const lastBrace = result.lastIndexOf('{"onboarding"');
  if (lastBrace >= 0) candidates.push(result.slice(lastBrace));
  for (const text of candidates.reverse()) {
    let parsed: unknown;
    try { parsed = JSON.parse(text.trim()); } catch {
      // A trailing sentence after the object: cut at the last closing brace.
      const end = text.lastIndexOf('}');
      try { parsed = end > 0 ? JSON.parse(text.slice(0, end + 1).trim()) : undefined; } catch { parsed = undefined; }
    }
    const got = pick(parsed);
    if (got) return got;
  }
  return {};
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BOARD_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/projects\/([1-9][0-9]*)$/;
const COMMIT_RE = /^[0-9a-f]{7,40}$/i;

/**
 * #203: the product's recorded run is an onboarding run that says succeeded while the product is not onboarded, so it
 * is checked against what onboarding promised. A map-handoff run never is. A run recorded before runs had a purpose
 * is checked only on a brand-new product that has no repo yet.
 */
export function needsOnboardingCheck(p: Product): boolean {
  const r = p.flowRun;
  if (p.kind !== 'new' || !r?.runId || r.state !== 'succeeded' || isOnboarded(p) || r.onboarding?.checksRepo || r.onboarding?.branchCheck) return false;
  return r.purpose === 'onboarding' || (r.purpose === undefined && !(p.repos?.length));
}

function listOf(parts: string[]): string {
  return parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

const END_FAILED = new Set(['FAILED', 'TIMED_OUT', 'CANCELLED', 'PRE_FLIGHT_MISSING_SECRET', 'HEARTBEAT_LOST']);

/** Flo's report without a field that looks like a secret: the record that would hold it refuses one. */
const reportOf = (result: unknown): OnboardingReport =>
  Object.fromEntries(Object.entries(onboardingReport(result)).filter(([, v]) => !findSecrets(v).length));

/** Why a run of hers brought nothing when she had used all the steps the factory gives her. */
export const FLO_OUT_OF_STEPS = 'Flo ran out of steps before she finished.';

/** Map a factory run record onto the portal's Flo run record. */
export function applyRunState(current: FlowRunRecord, run: Record<string, unknown>, flow: string, now = Date.now()): FlowRunRecord {
  const state = String(run.state ?? '');
  if (!state) return current;
  const id = current.runId;
  const base = { ...current, watch: sawState(current, state, now) };
  // Still in the state it is stuck in.
  if (current.state === 'stuck' && current.watch?.factoryState === state) return { ...current, watch: base.watch };
  delete base.failure;
  delete base.result;
  if (END_FAILED.has(state)) delete base.skillsUnread;
  if (state === 'DONE') {
    const result = run.result;
    const text = resultTexts(result).join('\n') || (result && typeof result === 'object' ? JSON.stringify(result) : '');
    // An onboarding run's report is read from the whole result before it is cut: Flo's json block comes last.
    const onboarding = current.purpose === 'onboarding' || current.onboarding?.branchCheck ? { onboarding: { ...current.onboarding, report: reportOf(result) } } : {};
    if (ranOutOfSteps(result) && !Object.keys(onboarding.onboarding?.report ?? {}).length) {
      delete base.skillsUnread;
      return { ...base, state: 'failed', progress: `Flo's run ${id} in the factory ended before she was done.`, failure: FLO_OUT_OF_STEPS, ...onboarding };
    }
    // Only an answer that was asked for and cannot be read may come from older skills.
    if (Object.keys(onboarding.onboarding?.report ?? { none: 1 }).length) delete base.skillsUnread;
    return { ...base, state: 'succeeded', progress: `Flo's run ${id} in the factory finished.`, ...(text ? { result: keptText(text, 2000, 'What Flo answered') } : {}), ...onboarding };
  }
  if (END_FAILED.has(state)) {
    const err = typeof run.error === 'string' && run.error ? run.error : state;
    const by = state === 'CANCELLED' ? stoppedBy(run) : undefined;
    return { ...base, ...(by ? { watch: { ...base.watch!, stoppedBy: by } } : {}), state: 'failed', progress: `Flo's run ${id} in the factory ended ${state}.`, failure: keptText(err, 500, 'The reason the factory gave') };
  }
  if (state === 'QUEUED') return { ...base, state: 'queued', progress: `Flo is queued in the factory (run ${id}).` };
  if (state.startsWith('BLOCKED')) return { ...base, state: 'running', progress: `Flo's run ${id} in the factory is ${state}.` };
  return { ...base, state: 'running', progress: `Flo is running in the factory (run ${id}, ${state}) on ${flow}.` };
}

/** An ended run that still has the mark gave no answer the portal can read: say what may be the cause. */
function nameOldSkills(run: FlowRunRecord): FlowRunRecord {
  if (!run.skillsUnread || (run.state !== 'succeeded' && run.state !== 'failed')) return run;
  const { skillsUnread: _, ...rest } = run;
  const why = maybeOldSkills('flow', 'Flo');
  return rest.failure ? { ...rest, failure: rest.failure + why } : { ...rest, progress: rest.progress + why };
}

export class FactoryFlowRunner implements FlowRunner {
  readonly kind = 'factory';
  readonly flowAgentId: string;
  private readonly o: FactoryFlowOptions;
  private readonly factory: FactoryClient;
  private readonly attempts: StartAttempts;
  private readonly now: () => number;
  private readonly findInstalled: boolean;
  private readonly known?: KnownFleetStore;
  private readonly ownership: RepoOwnership;

  constructor(opts: FactoryFlowOptions) {
    this.findInstalled = opts.findInstalled ?? true;
    this.known = opts.known;
    this.o = opts;
    this.ownership = opts.ownership ?? new RepoOwnership(opts.now ? { now: opts.now } : {});
    this.flowAgentId = opts.flowAgentId;
    this.factory = new FactoryClient(opts);
    this.attempts = opts.startAttempts ?? new StartAttempts();
    this.now = opts.now ?? Date.now;
  }

  private failure(startedBy: string, progress: string, failure: string, runId = ''): FlowRunRecord {
    return { runId, state: 'failed', progress, failure, startedBy };
  }

  /** Wake Flo for one start. `scope` names what is started, so the same start is never sent twice at once. */
  private wake(auth: FlowRunAuthorization, input: Record<string, unknown>, what: 'start' | 'go' | 'tell' | 'chat', scope: string, extra: Partial<FlowRunRecord> = {}): Promise<FlowRunRecord> {
    return this.attempts.once(scope, () => this.wakeOnce(auth, input, what, scope, extra));
  }

  private async wakeOnce(auth: FlowRunAuthorization, input: Record<string, unknown>, what: 'start' | 'go' | 'tell' | 'chat', scope: string, extra: Partial<FlowRunRecord>): Promise<FlowRunRecord> {
    const by = auth.principal;
    let flow = this.flowAgentId;
    const again = { go: 'tell Flo to go', start: 'save the product again', tell: 'press "Tell Flo"', chat: 'press "Try again"' }[what];
    if (!auth.principal || !auth.sessionId)
      throw new FlowRunError('Starting a Flo run needs the signed-in person\'s factory authorization.');
    assertNoSecrets(input);
    input = fitted(input);
    if (!wakeFits(input)) return this.failure(by, 'Flo was not started.', 'What the portal has to tell Flo is more than the factory gives an agent at once (200,000 characters).');
    const grant = this.factory.grant(auth.sessionId);
    if (!grant) {
      return this.failure(by, 'Flo was not started.',
        `The portal has no factory authorization for you. Sign in with the Agent Factory, then ${again}.`);
    }
    if (this.findInstalled) {
      const list = await this.factory.read(auth.sessionId, grant, '/api/v1/registry/agents');
      const pick = pickInstalledAgent('flow', flow, list, await keptAgent(this.known, 'flow'));
      if (pick.kind === 'ambiguous') {
        return this.failure(by, 'Flo was not started.', ambiguousMessage('flow', flow, pick.candidates));
      }
      flow = pick.id;
    }
    const adopted = adoptedSkills(await this.factory.read(auth.sessionId, grant, `/api/v1/agents/${encodeURIComponent(flow)}/skills`));
    // On a go Flo's first step is often to wake Archie, and with old skills he would stop there unseen.
    const archie = what === 'go' && flow.endsWith('-flow') ? flow.replace(/-flow$/, '-archie') : null;
    const old = skillsTooOld('flow', 'Flo', adopted, again, what === 'chat' ? 'chat' : input.boardSetup ? 'board' : '')
      ?? (archie ? skillsTooOld('archie', 'Archie', adoptedSkills(await this.factory.read(auth.sessionId, grant, `/api/v1/agents/${encodeURIComponent(archie)}/skills`)), again) : undefined);
    if (old) return this.failure(by, 'Flo was not started.', old);
    if (skillsUnread('flow', adopted)) extra = { ...extra, skillsUnread: true };
    const product = String(rec(input.event).product ?? '');
    const team = await TeamStart.of(this.o.teams, auth, product);
    if (team.wait) return this.failure(by, 'Flo was not started.', team.wait);
    const outcome = await this.attempts.start({
      scope, agentId: flow, now: this.now(),
      find: async (attempt) => findStartedRun(await this.factory.read(auth.sessionId, grant, runLookupPath(attempt.agentId)), attempt.key),
      send: (key) => team.send((for_) => this.factory.send(auth.sessionId, grant, 'POST', `/api/v1/agents/${encodeURIComponent(flow)}/wake`,
        { input: wakeInput({ ...input, startKey: key }), ...for_ }, { 'idempotency-key': key })),
    });
    if (team.teamId) extra = { ...extra, teamId: team.teamId };
    if (outcome.kind === 'unknown') {
      return { runId: '', state: 'unknown', progress: unknownStart('Flo', again, outcome.again), startedBy: by, ...extra,
        watch: { since: new Date(this.attempts.get(scope)?.at ?? this.now()).toISOString(), scope } };
    }
    if (outcome.kind === 'found') {
      const found: FlowRunRecord = { runId: String(outcome.run.runId), state: 'running', progress: '', startedBy: by, ...extra };
      return applyRunState(found, { state: 'STARTING', ...outcome.run }, flow, this.now());
    }
    if (outcome.kind === 'not-sent') {
      return { ...this.failure(by, 'Flo was not started.',
        `The factory could not be reached, so Flo was not started.${{ go: '', start: ' Save again when it is back.', tell: ' Press "Tell Flo" when it is back.', chat: ' Press "Try again" when it is back.' }[what]}`), later: true };
    }
    const res = outcome.answer;
    const b = rec(res.body);
    if (res.status === 200 || res.status === 202) {
      const runId = typeof b.runId === 'string' ? b.runId : '';
      if (!runId) return this.failure(by, 'Flo was not started.', 'The factory accepted the start but returned no run id.');
      const state = String(b.state ?? '');
      const watch = sawState({ runId, state, progress: '' }, state || 'STARTING', this.now());
      const started: FlowRunRecord = state === 'QUEUED'
        ? { runId, state: 'queued', progress: `Flo is queued in the factory (run ${runId}).`, startedBy: by, ...extra, watch }
        : { runId, state: 'running', progress: `Flo started in the factory (run ${runId}).`, startedBy: by, ...extra, watch };
      return END_FAILED.has(state) || state === 'DONE' ? applyRunState(started, b, flow, this.now()) : started;
    }
    if (res.status === 412 && typeof b.runId === 'string') {
      return this.failure(by, 'Flo could not start.', 'Flo cannot start: a required secret is not bound on the factory.', b.runId);
    }
    const reasons: Record<number, string> = {
      401: `Your factory sign-in has expired. Sign in again, then ${again}.`,
      403: team.refusal(res.body, 'Flo', again) ?? `The factory refused: you are not allowed to start Flo (${flow}).`,
      404: `Flo (${flow}) is not installed on the factory.`,
      409: `Flo (${flow}) is paused or isolated on the factory.`,
      402: "The factory refused: Flo's budget is exceeded.",
      412: 'Flo cannot start: a required secret is not bound on the factory.',
    };
    // No refusal of this person: the portal can start her without them once that is over.
    const later = res.status === 402 || res.status === 408 || res.status === 409 || res.status === 429 || res.status >= 500;
    return { ...this.failure(by, 'Flo could not start.', reasons[res.status] ?? `The factory could not start Flo (HTTP ${res.status}).`), ...(later ? { later } : {}) };
  }

  async start(input: StartFlowRunInput): Promise<FlowRunRecord> {
    const p = input.product;
    const by = input.authorization.principal;
    const onboarding = toOnboard(p, input.proveOwnership) ? onboardingInput(p, input.defaults) : null;
    if (onboarding && !onboarding.ready) {
      // Flo would have nothing true to create: say what is missing instead of waking it.
      const failure = onboarding.jiraNotBuilt
        ? 'Jira is saved as the backlog tool, but creating a Jira project for a brand-new product is not built yet. Change the backlog tool to GitHub Projects in fleet configuration, then start Flo again.'
        : `Flo was not started, because fleet configuration is missing ${onboarding.missing.join(', ')}. Fill it in, then start Flo again.`;
      const run: FlowRunRecord = { runId: '', state: 'failed', progress: 'Flo was not started.', failure, startedBy: by, purpose: 'onboarding' };
      await this.o.registry.recordFlowRun(p.productId, run);
      return run;
    }
    // Checked before Flo is woken: whatever is proven about it, another product's repo is not used.
    const holder = onboarding?.ready ? await this.o.registry.productForRepo(onboarding.repo) : null;
    if (onboarding && holder && holder.productId !== p.productId) {
      const run: FlowRunRecord = {
        runId: '', state: 'failed', progress: 'Flo was not started.', failure: repoClaimedText(onboarding.repo), startedBy: by, purpose: 'onboarding',
        onboarding: { planned: { org: onboarding.org, repo: onboarding.repo, boardTitle: onboarding.boardTitle }, report: { stopped: 'repo_claimed' } },
      };
      await this.o.registry.recordFlowRun(p.productId, run);
      return run;
    }
    // An existing product's repo is shown to be the team's before anything else happens with it.
    // One that is still open does not hold up the repos the product has.
    const asked = onboarding || (p.repos.length && !input.proveOwnership) ? undefined : p.reposToProve?.[0];
    const repo = onboarding ? onboarding.repo : asked ?? p.branchProtectionYes?.repo ?? '';
    // A new code comes before an earlier proof, which may no longer hold on GitHub.
    const code = input.proveOwnership ? this.ownership.open(p.productId, repo, by) : undefined;
    const ownership: OwnershipCheck | undefined = code ?? (asked ? undefined : provenCheck(p, repo));
    if (asked && !ownership) throw new FlowRunError('There is no code to check for this repo, or it has expired. Get a new one.');
    if (input.proveOwnership && !ownership) throw new FlowRunError('There is no code to check for this repo, or it has expired. Get a new one.');
    const ownershipBy = code ? { ownershipBy: by } : {};
    const saidYes = p.branchProtectionYes && sameRepo(p.branchProtectionYes.repo, repo) && ownership ? p.branchProtectionYes : undefined;
    const yes = p.kind === 'existing' ? saidYes : undefined;
    // Flo knows the others: she is told of what was added since she looked.
    const added = onboarding || asked || !p.floToTell?.length || p.floToTell.length === p.repos.length ? undefined : p.floToTell;
    // A repo that is only now shown to be the team's is looked at in the same run, with the ones registered before.
    const look = onboarding || yes || !(p.kind || asked || p.floToTell?.length) ? undefined : asked ? branchCheckFor({ ...p, repos: [...p.repos, asked] }) : input.proveOwnership ? undefined : branchCheckFor(p, added);
    const main = mainRepoWaited(p) ?? p.repos[0] ?? repo;
    // The other runs that work on a registered repo, or on one that is shown to be the team's first.
    const jobs = yes || asked ? jobsFor(p, main, asked && sameRepo(main, asked) ? ownership : p.repos.length ? undefined : ownership) : undefined;
    // In the main repo, once it is the team's or is shown to be in this run.
    const askBoard = input.askBoard && !onboarding && p.kind !== 'new' && !p.board && main && (p.repos.some((r) => sameRepo(r, main)) || sameRepo(asked, main));
    const board = askBoard ? { payload: { boardSetup: { ...boardSetupInput(p, main, input.defaults), ...(p.repos.some((r) => sameRepo(r, main)) ? registered(p, main) : { ownership, ...(this.ownership.told(ownership) ? { admin_connected: true } : {}) }) } }, mark: { boardFor: p.productId } } : undefined;
    const payload = {
      event: { type: 'product-saved', product: p.productId },
      source: 'product-portal',
      savedBy: by,
      product: { ...productContext(p), techLead: p.techLead, pm: p.pm },
      // docs/guided-setup.md: a brand-new product is onboarded with the fleet configuration saved in the chat, and
      // the exact repo, board and sdlc.yaml Flo creates with the onboard-product skill (#202).
      ...(onboarding ? { fleetConfiguration: { ...input.defaults }, onboarding: {
        ...onboarding, mark: this.ownership.mark(p.productId), ...(ownership ? { ownership, protectExisting: Boolean(saidYes) } : {}),
      } } : {}),
      ...(yes ? { branchProtection: { ...yes, ownership } } : {}),
      ...(asked ? { repoAccess: { repo: asked, ownership } } : {}),
      ...look?.payload,
      ...jobs?.payload,
      ...board?.payload,
      message: !onboarding && input.proveOwnership ? checkRepoMessage(by, p) : added ? addedReposMessage(by, p, added) : p.kind === 'new' && !onboarding ? checkRepoMessage(by, p) : savedMessage(by, p),
    };
    const marks: Partial<FlowRunRecord> = onboarding
      ? { purpose: 'onboarding', onboarding: { planned: { org: onboarding.org, repo: onboarding.repo, boardTitle: onboarding.boardTitle }, jobsFor: p.productId, ...ownershipBy } }
      : asked ? { purpose: 'onboarding', onboarding: { checksRepo: asked, ...ownershipBy, ...look?.mark.onboarding, ...jobs!.mark } }
      : yes ? { purpose: 'onboarding', onboarding: { ...ownershipBy, ...jobs!.mark } }
        : look?.mark.onboarding ? { purpose: 'onboarding', ...look.mark } : {};
    if (board) Object.assign(marks, { purpose: 'onboarding', onboarding: { ...marks.onboarding, ...board.mark } });
    let run = await this.wake(input.authorization, payload, 'start', `save:${p.productId}`, marks);
    if (asked && run.state === 'succeeded') run = await this.finishRepoAccess(p, { ...marks, ...run });
    else if (yes && run.state === 'succeeded') run = await this.finishProtection(p, { ...marks, ...run });
    if (look && run.state === 'succeeded') run = await this.finishBranchCheck({ ...marks, ...run });
    if (onboarding) {
      run = { ...marks, ...run };
      if (run.state === 'succeeded') run = await this.finishOnboarding(p, run);
    }
    run = nameOldSkills(run);
    await this.noteTold(run, p);
    await this.noteJobs(run);
    run = await this.finishBoard(run);
    await this.o.registry.recordFlowRun(p.productId, run);
    return run;
  }

  /**
   * Flo was asked for the board of an existing product. It is recorded when she says which one sdlc.yaml names. Without it she would stop at the
   * first story, so a run that ended otherwise well has failed, with her reason, unless it waits for her pull request: then she looks again.
   */
  private async finishBoard(run: FlowRunRecord): Promise<FlowRunRecord> {
    const id = run.onboarding?.boardFor;
    const product = id && (run.state === 'succeeded' || run.state === 'failed') ? await this.o.registry.get(id) : null;
    const main = product && !mainRepoWaited(product) ? product.repos[0] : undefined;
    if (!product || !main || product.board) return run;
    const said = run.onboarding?.report?.boardSetup;
    const got = said && sameRepo(said.repo, main) ? said : undefined;
    if (got?.state === 'ready' && got.board && got.commit) {
      await this.o.registry.recordNewProductSetup(product.productId, {
        board: got.board, boardUrl: got.boardUrl ?? `https://github.com/orgs/${got.board}`, sdlcCommit: got.commit });
      return { ...run, progress: `${run.progress} Its board is ${got.board}.` };
    }
    if (run.state === 'failed') return run;
    if ((got?.state === 'pull-request' || got?.state === 'closed') && got.url) {
      // One that was closed or opened again since is looked at from the start.
      const before = product.boardPull?.url === got.url && Boolean(product.boardPull.closed) === (got.state === 'closed') ? product.boardPull : undefined;
      const why = got.reason ?? `Flo opened ${got.url}, which adds sdlc.yaml with the board.`;
      await this.o.registry.recordBoardPull(product.productId, { url: got.url, waits: got.waits as 'checks' | undefined ?? 'person', why, since: before?.since ?? new Date(this.now()).toISOString(), looks: before?.looks ?? 0, ...(got.state === 'closed' ? { closed: true as const, ...(got.merged ? { removed: true as const } : {}) } : {}) });
      return { ...run, progress: `${run.progress} ${why}` };
    }
    // An answer that says nothing about it leaves the pull request as it was.
    if (got && product.boardPull) await this.o.registry.recordBoardPull(product.productId, null);
    return { ...run, state: 'failed', progress: `${run.progress} ${product.name} has no board the fleet can use yet.`,
      failure: got?.reason ?? `Flo did not say which board ${main} uses; her answer may say why.` };
  }

  /** The repos she has now looked at or set up need no start of their own any more. */
  private async noteTold(run: FlowRunRecord, p?: Product): Promise<void> {
    const look = run.onboarding?.branchCheck;
    const product = run.state === 'succeeded' ? await this.o.registry.get(look?.productId ?? p?.productId ?? '') : null;
    if (!product?.floToTell?.length) return;
    const setUp = run.purpose === 'onboarding' && !run.onboarding?.checksRepo ? product.repos.slice(0, 1) : [];
    await this.o.registry.recordRepo(product.productId, { floTold: look?.repos ?? setUp });
  }

  /** Keeps what Flo said about the workflow files of Tessa and Thanos, when it is about the product's first repo. */
  private async noteJobs(run: FlowRunRecord): Promise<void> {
    const { jobsFor: id, report } = run.onboarding ?? {};
    const product = id && report?.jobs ? await this.o.registry.get(id) : null;
    if (product && sameRepo(report!.jobs!.repo, product.repos[0]) && !isDeepStrictEqual(product.agentJobs, report!.jobs)) await this.o.registry.recordAgentJobs(product.productId, report!.jobs!);
  }

  /**
   * Whether the repo is proven to be the product team's: before, or now by the code Flo's tool read on GitHub. Flo was
   * given only the code's hash, so she could not have made the code up.
   */
  private async checkOwnership(p: Product, repo: string, run: FlowRunRecord): Promise<boolean> {
    const seen = run.onboarding?.report?.ownership;
    const now = await this.o.registry.get(p.productId);
    if (now && (seen ? RepoOwnership.matches(now.repoOwnership, repo, seen.code) : provenCheck(now, repo))) return true;
    const by = run.onboarding?.ownershipBy;
    const record = seen && by ? this.ownership.accept(p.productId, repo, by, seen) : null;
    if (!record) return false;
    await this.o.registry.recordRepo(p.productId, { repoOwnership: record });
    this.ownership.spend(record);
    return true;
  }

  /** The run as it is kept: without the code, which has done its work. */
  private withoutCode(run: FlowRunRecord): FlowRunRecord {
    const report = run.onboarding?.report;
    if (!report?.ownership) return run;
    const { ownership, ...rest } = report;
    return { ...run, ...(run.result ? { result: run.result.replaceAll(ownership.code, '(code)') } : {}), onboarding: { ...run.onboarding, report: rest } };
  }

  private notProven(p: Product, repo: string, run: FlowRunRecord): FlowRunRecord {
    const report = { ...run.onboarding?.report, stopped: 'ownership_not_proven' };
    return { ...run, state: 'failed', progress: `Flo's run ${run.runId} in the factory changed nothing in ${repo}.`, onboarding: { ...run.onboarding, report },
      failure: `It is not proven that ${repo} belongs to the team of ${p.name}, so nothing in it was changed. ${p.kind === 'new' && p.repos.length ? 'Start Flo again; each step is safe to repeat.' : NOT_PROVEN_HELP}` };
  }

  /**
   * #203: Flo's onboarding run finished. It succeeded only when Flo's result names the repo, the board and the
   * sdlc.yaml commit; those are recorded on the product. Otherwise the run is failed and says plainly what is missing.
   * The portal cannot read GitHub on a factory, so it relies on Flo's structured answer, which holds only values the
   * onboard-product skill returned.
   */
  private async finishOnboarding(p: Product, finished: FlowRunRecord): Promise<FlowRunRecord> {
    const reported = finished.onboarding?.report;
    const proven = finished.onboarding?.planned && (reported?.repoExisted || reported?.ownership) ? await this.checkOwnership(p, finished.onboarding.planned.repo, finished) : false;
    const run = this.withoutCode(finished);
    // The report read from the whole result when the run finished; a run recorded before that keeps only its result.
    const got = run.onboarding?.report ?? onboardingReport(run.result);
    const planned = run.onboarding?.planned;
    const id = run.runId;
    const fail = (failure: string): FlowRunRecord =>
      ({ ...run, state: 'failed', progress: `Flo's run ${id} in the factory finished without onboarding ${p.name}.`, failure });
    const repo = got.repo && REPO_RE.test(got.repo) ? got.repo : '';
    if (repo && planned && repo.toLowerCase() !== planned.repo.toLowerCase()) {
      return fail(`Flo's run ${id} in the factory reported the repo ${repo}, but onboarding asked for ${planned.repo} for ${p.name}, so nothing was recorded. Start Flo again.`);
    }
    if (planned && got.stopped === 'repo_exists') return { ...fail(repoExistsText(planned.repo, p.name)), progress: `Flo's run ${id} in the factory changed nothing in ${planned.repo}.` };
    if (planned && (got.stopped === 'ownership_not_proven' || (got.repoExisted && !proven))) return this.notProven(p, planned.repo, run);
    if (got.stopped) {
      return fail(`Flo's run ${id} in the factory stopped before ${p.name} was onboarded (${got.stopped}); her answer says why. Start Flo again once it is put right; each step is safe to repeat.`);
    }
    const org = (planned?.org ?? (repo ? repo.split('/')[0]! : '')).toLowerCase();
    const boardOrg = got.board ? BOARD_RE.exec(got.board)?.[1]?.toLowerCase() : undefined;
    if (got.board && boardOrg && org && boardOrg !== org) {
      return fail(`Flo's run ${id} in the factory reported the board ${got.board}, but the board must be in ${planned?.org ?? org} for ${p.name}, so nothing was recorded. Start Flo again.`);
    }
    const board = got.board && boardOrg && org ? got.board : '';
    const sdlcCommit = got.sdlcCommit && COMMIT_RE.test(got.sdlcCommit) ? got.sdlcCommit : '';
    // Without this the portal cannot tell whether the repo is another team's, so it does not record it.
    if (repo && got.repoExisted === undefined) return fail(`Flo's run ${id} in the factory did not say whether ${repo} existed before, so nothing was recorded for ${p.name}. Start Flo again; each step is safe to repeat.`);
    if (repo) {
      try {
        await this.o.registry.claimRepo(p.productId, repo);
      } catch (e) {
        return fail(`Flo's run ${id} in the factory reported the repo ${repo}, but the portal could not record it for ${p.name}: ${e instanceof Error ? e.message : String(e)}.`);
      }
    }
    if (repo && board && sdlcCommit) {
      const n = BOARD_RE.exec(board)![2];
      const boardUrl = got.boardUrl && /^https:\/\/[^\s]+$/.test(got.boardUrl) ? got.boardUrl : `https://github.com/orgs/${board.split('/')[0]}/projects/${n}`;
      await this.o.registry.recordNewProductSetup(p.productId, { board, boardUrl, sdlcCommit, ...(got.branchProtected !== undefined ? { branchProtected: got.branchProtected } : {}) });
      return {
        ...run,
        state: 'succeeded',
        progress: `Flo's run ${id} in the factory onboarded ${p.name}: repo ${repo}${got.repoExisted ? ' (it already existed; Flo did not create it)' : ''}, board ${board}, sdlc.yaml commit ${sdlcCommit.slice(0, 12)}. ${branchProtectionText(got.branchProtected)}`,
      };
    }
    const missing = [
      ...(repo ? [] : ['no repo was created']),
      ...(board ? [] : ['no board was created']),
      ...(sdlcCommit ? [] : ['sdlc.yaml was not committed']),
    ];
    return fail(`Flo's run ${id} in the factory finished, but ${listOf(missing)} for ${p.name}.` +
      (repo ? ` The repo ${repo} is recorded.` : '') +
      ' Start Flo again to finish onboarding; each step is safe to repeat.');
  }

  /** The product's repo was changed: a start that was never confirmed is not looked for any more. */
  forgetStart(productId: string): void { this.attempts.close(`save:${productId}`); }

  /** Flo looked for the code in an existing product's repo: when it shows that the repo is the team's, it is registered. */
  private async finishRepoAccess(p: Product, finished: FlowRunRecord): Promise<FlowRunRecord> {
    const repo = finished.onboarding!.checksRepo!;
    const seen = finished.onboarding?.report?.ownership;
    const by = finished.onboarding?.ownershipBy;
    const run = this.withoutCode(finished);
    const report = run.onboarding?.report;
    const no = (stopped: string, failure: string): FlowRunRecord =>
      ({ ...run, state: 'failed', progress: `${repo} is not registered for ${p.name}.`, onboarding: { ...run.onboarding, report: { ...report, stopped } }, failure });
    const now = await this.o.registry.get(p.productId) ?? p;
    const yes = now.branchProtectionYes && sameRepo(now.branchProtectionYes.repo, repo);
    // Without an admin's proof her tool protects nothing, whatever the answer says.
    const said = yes && sameRepo(report?.repo, repo) && report?.branchProtected !== undefined ? report.branchProtected && seen?.permission !== 'write' : undefined;
    const done = { ...run, progress: `${repo} is shown to be the team's, so it is registered for ${p.name}.${yes ? ` ${branchProtectionText(said)}` : ''}` };
    // The person chose another repo while this one was looked at.
    const chosen = now.reposToProve?.some((r) => sameRepo(r, repo)) || now.repos.some((r) => sameRepo(r, repo));
    if (!chosen) return { ...run, state: 'failed', progress: `${repo} is not registered for ${p.name}.`, failure: `${p.name} asked for another repo meanwhile.`, onboarding: {} };
    // The same result read a second time, for example by two people at once.
    if (seen && now.repos.some((r) => sameRepo(r, repo)) && RepoOwnership.matches(now.repoOwnership, repo, seen.code)) {
      // The portal may have stopped between registering the repo and storing this.
      if (said !== undefined && now.branchProtected === undefined) await this.o.registry.recordBranchProtection(p.productId, said);
      return done;
    }
    const record = seen && by ? this.ownership.accept(p.productId, repo, by, seen) : null;
    if (!record) return no('ownership_not_proven', `It is not shown that ${repo} belongs to the team of ${p.name}, so it is not registered. ${NO_ACCESS_HELP}`);
    const holder = await this.o.registry.productForRepo(repo);
    if (holder && holder.productId !== p.productId) return no('repo_claimed', repoClaimedText(repo));
    try {
      await this.o.registry.claimProvenRepo(p.productId, repo, record);
    } catch (e) {
      if (e instanceof RegistrationError) return no('repo_claimed', repoClaimedText(repo)); // just now
      throw e;
    }
    if (said !== undefined) await this.o.registry.recordBranchProtection(p.productId, said);
    this.ownership.spend(record);
    return done;
  }

  /** An existing product whose owner said yes to branch protection: record and show what Flo reported about it. */
  private async finishProtection(p: Product, finished: FlowRunRecord): Promise<FlowRunRecord> {
    const repo = p.branchProtectionYes!.repo;
    const proven = await this.checkOwnership(p, repo, finished);
    const run = this.withoutCode(finished);
    const got = run.onboarding?.report ?? onboardingReport(run.result);
    // An answer about another repo says nothing about this one.
    if (got.stopped === 'ownership_not_proven' || !proven) return this.notProven(p, repo, run);
    const said = sameRepo(got.repo, repo) ? got.branchProtected : undefined;
    if (said !== undefined) await this.o.registry.recordBranchProtection(p.productId, said);
    return { ...run, progress: `${run.progress} ${branchProtectionText(said)}` };
  }

  /** Flo looked at the product's repos: record and show what she saw. Unprotected is a warning, never a failure. */
  private async finishBranchCheck(run: FlowRunRecord): Promise<FlowRunRecord> {
    const asked = run.onboarding?.branchCheck;
    const product = asked ? await this.o.registry.get(asked.productId) : null;
    if (!asked || !product?.repos.length) return run; // no repo is registered: nothing to say about one
    const seen = (run.onboarding?.report ?? onboardingReport(run.result)).branches ?? [];
    const of = (repo: string) => seen.find((b) => sameRepo(b.repo, repo))?.protected ?? null;
    // What is known about a repo she was not asked about stays. One that nobody looked at is not known.
    const now = (r: string) => (asked.repos.some((x) => sameRepo(x, r)) || of(r) !== null ? of(r) : repoProtected(product, r));
    const open = product.repos.filter((r) => now(r) === false);
    const unknown = product.repos.filter((r) => now(r) === null);
    await this.o.registry.recordBranchLook(product.productId, { protected: open.length ? false : unknown.length ? null : true, repos: [...product.repos], open, unknown, at: new Date(this.now()).toISOString() });
    const said = open.length ? `Warning: an agent could merge its own work. The default branch of ${listOf(open)} is not protected; Flo's answer says why.`
      : unknown.length ? `Warning: an agent may be able to merge its own work. Flo did not say whether the default branch of ${listOf(unknown)} is protected.`
        : `The default branch of ${listOf(product.repos)} is protected.`;
    return { ...run, progress: `${run.progress} ${said}` };
  }

  async takeOverApprovedMap(input: MapHandoffInput): Promise<FlowRunRecord> {
    const p = input.product;
    const data = this.o.mapData?.(p.productId, input.mapId, input.revision);
    // Rules on GitHub change, so she looks again at each go.
    const look = branchCheckFor(p);
    const payload = {
      ...look.payload,
      ...approvedMapInput({
        ...input, data, go: { by: input.authorization.principal, at: new Date(this.now()).toISOString() },
        message: `${input.authorization.principal} approved epic map ${input.mapId} revision ${input.revision} for ${p.name} in the Product Portal and told Flo to go. Please build and deploy the product from it.`,
      }),
    };
    const marks: Partial<FlowRunRecord> = { purpose: 'map-handoff', ...look.mark };
    const run = await this.wake(input.authorization, payload, 'go', `go:${p.productId}:${input.mapId}:r${input.revision}`, marks);
    if (run.state !== 'succeeded') return run;
    const done = nameOldSkills(await this.finishBranchCheck({ ...marks, ...run }));
    await this.noteTold(done);
    await this.noteJobs(done);
    return done;
  }

  async demoChanged({ product: p, change: { id, ...change }, authorization }: Parameters<NonNullable<FlowRunner['demoChanged']>>[0]): Promise<FlowRunRecord> {
    const repo = p.repos?.[0] ?? '';
    return this.wake(authorization, {
      event: { type: 'demo-changed', ...(repo ? { repo } : {}), product: p.productId },
      source: 'product-portal',
      product: productContext(p),
      demo: { ...change, by: authorization.principal },
      message: `The team of ${p.name} changed a demo of map ${change.map} in the Product Portal (${change.change}). Please see which stories may start now.`,
    }, 'tell', `demo:${p.productId}:${id}`, {});
  }

  /** Flo's next turn in the chat about an idea (intake/idea-chat.ts). She is given the whole conversation, or its first and latest messages when it got too long. */
  async answerIdea(o: { product: Product; chatId: string; messages: Array<{ from: 'person' | 'flo'; text: string }>; summary?: unknown; authorization: FlowRunAuthorization }): Promise<FlowRunRecord> {
    const p = o.product, by = o.authorization.principal;
    return this.wake(o.authorization, fitChat({
      event: { type: 'idea-chat', product: p.productId },
      source: 'product-portal',
      submittedBy: by,
      product: productContext(p),
      chat: o.messages.map(({ from, text }) => ({ from, text })),
      ...(o.summary ? { summary: o.summary } : {}),
      message: `${by} wrote to you in the chat about a new idea for ${p.name} in the Product Portal. Please answer in that chat.`,
    }, 1), 'chat', `idea:${o.chatId}:${o.messages.length}`);
  }

  /** Read a run whose answer goes to a chat. `finished`: it ended, with its result or with why there is none. */
  async watchAnswer(run: FlowRunRecord, auth: FlowRunAuthorization): Promise<{ run: FlowRunRecord; finished: boolean; result?: unknown; error?: string }> {
    const grant = this.factory.readerGrant(auth);
    if (!grant) return { run, finished: false };
    let current = run;
    if (run.state === 'unknown') {
      const found = await this.attempts.resolve(run.watch?.scope, async (attempt) =>
        findStartedRun(await this.factory.read(auth.sessionId, grant, runLookupPath(attempt.agentId)), attempt.key));
      if (!found) return { run, finished: false };
      current = applyRunState({ ...run, runId: String(found.runId) }, { state: 'STARTING' }, this.flowAgentId, this.now());
    }
    const res = await this.factory.read(auth.sessionId, grant, `/api/v1/runs/${encodeURIComponent(current.runId)}`);
    if (res?.status === 404) return { run: sawMissing(current, 'Flo', this.now()), finished: false };
    if (!res || res.status !== 200) return { run: current, finished: false };
    const read = rec(res.body);
    const next = applyRunState(current, read, this.flowAgentId, this.now());
    if (next.state === 'failed') return { run: next, finished: true, error: next.failure ?? '' };
    if (next.state !== 'succeeded') return { run: next, finished: false };
    const { result: _kept, ...ended } = next;
    return { run: ended, finished: true, result: read.result };
  }

  /** Refresh a recorded factory run. Returns the record unchanged when it cannot be read. */
  async refreshRun(record: FlowRunRecord, auth: FlowRunAuthorization, product?: Product): Promise<FlowRunRecord> {
    const next = nameOldSkills(await this.refreshed(record, auth, product));
    if (next !== record) {
      await this.noteTold(next, product);
      await this.noteJobs(next);
      return this.finishBoard(next);
    }
    return next;
  }

  private async refreshed(record: FlowRunRecord, auth: FlowRunAuthorization, product?: Product): Promise<FlowRunRecord> {
    // A brand-new product's onboarding run recorded as succeeded before #203, without the repo, board and commit, is
    // checked again from the result it recorded. A product that is onboarded is never re-checked.
    if (product && product.flowRun?.runId === record.runId && needsOnboardingCheck({ ...product, flowRun: record })) {
      return this.finishOnboarding(product, { ...record, purpose: 'onboarding' });
    }
    if (record.state === 'succeeded' || record.state === 'failed') return record;
    const grant = this.factory.readerGrant(auth);
    if (!grant) return record;
    const flow = this.flowAgentId;
    let run: Record<string, unknown>;
    if (record.state === 'unknown') {
      const found = await this.attempts.resolve(record.watch?.scope, async (attempt) =>
        findStartedRun(await this.factory.read(auth.sessionId, grant, runLookupPath(attempt.agentId)), attempt.key));
      if (!found) return record;
      run = { state: 'STARTING', ...found };
      record = { ...record, runId: String(found.runId) };
    } else {
      if (!record.runId) return record;
      const res = await this.factory.read(auth.sessionId, grant, `/api/v1/runs/${encodeURIComponent(record.runId)}`);
      if (res?.status === 404) {
        const missing = sawMissing(record, 'Flo', this.now());
        return sameRun(missing, record) ? record : missing;
      }
      if (!res || res.status !== 200) return record;
      run = rec(res.body);
    }
    const next = applyRunState(record, run, flow, this.now());
    if (sameRun(next, record)) return record; // nothing to store
    if (record.purpose === 'onboarding' && product?.kind === 'new' && !record.onboarding?.checksRepo && !record.onboarding?.branchCheck && next.state === 'succeeded') return this.finishOnboarding(product, next);
    if (record.purpose === 'onboarding' && product && record.onboarding?.checksRepo && next.state === 'succeeded') {
      const run = await this.finishRepoAccess(product, next);
      return run.state === 'succeeded' ? this.finishBranchCheck(run) : run;
    }
    if (record.onboarding?.branchCheck && next.state === 'succeeded') return this.withoutCode(await this.finishBranchCheck(next));
    // What she saw counts, however the rest of the run ended; without an answer the earlier one is no longer sure.
    // A run that was to check a repo first may have stopped there, so its silence says nothing.
    if (record.onboarding?.branchCheck && !record.onboarding.checksRepo && next.state === 'failed') {
      return this.withoutCode(await this.finishBranchCheck({ ...next, onboarding: { ...next.onboarding, report: reportOf(run.result) } }));
    }
    if (record.purpose === 'onboarding' && product?.branchProtectionYes && next.state === 'succeeded') return this.finishProtection(product, next);
    return this.withoutCode(next); // whatever became of the run, a code in its answer is not kept
  }
}

export function isFactoryFlowRunner(r: FlowRunner): r is FactoryFlowRunner {
  return (r as FactoryFlowRunner).kind === 'factory';
}
