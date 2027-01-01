// Start Archie in the factory when a product member submits a PRD, and read Archie's run
// (docs/archie-intent-map.md, gap 11). The portal wakes Archie with the signed-in person's own factory
// authorization. It never drafts the map itself on this path and never stores a token on a record.

import { createHash } from 'node:crypto';
import { againText, MOST_TRIES, type Again } from './again.ts';
import type { IntentMapUpdater } from './intent-map-updater.ts';
import type { FlowRunState, Product } from '../registry/product.ts';
import { sawMissing, sawState, type RunWatch, type WatchedRun } from '../fleet/run-watch.ts';
import type { SessionStore } from '../session.ts';
import { FactoryClient } from '../setup/factory-client.ts';
import { findStartedRun, runLookupPath, StartAttempts, unknownStart, type StartOutcome } from '../setup/start-attempts.ts';
import type { FlowRunAuthorization } from '../setup/flow-run.ts';
import { TeamStart, type TeamSource } from '../setup/product-teams.ts';
import { adoptedSkills, adoptedVersion, olderVersion, skillsTooOld, skillsUnread } from '../setup/skill-versions.ts';
import { fitChat, wakeFits, wakeInput } from '../setup/wake-message.ts';
import { companyFromHost } from '../../../fleet/company.ts';
import { COMPANY_SLUG } from '../../../fleet/ids.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { keptText } from '../secrets/kept.ts';
import { resolveIntentMap, type IntentMapResolution } from '../../../fleet/intent-map-source.ts';
import { ambiguousMessage, pickInstalledAgent } from '../setup/installed-agent.ts';
import { keptAgent, type KnownFleetStore } from '../setup/known-fleet.ts';

/** The same states as a Flo run (registry/product.ts). */
export type ArchieRunState = FlowRunState;

/** The intent map skill Archie had for a run. */
export interface IntentMapUsed {
  /** What the factory says he adopted. Not there when it does not say. */
  version?: string;
  commit?: string;
  /** Whether that was the latest. Not there when that is not known. */
  upToDate?: boolean;
  /** The newest one the portal knew, when his is older or not known. */
  newest?: { version: string; commit: string };
  /** On runs from before December 31, 2026: the portal sent Archie this copy of the skill. */
  copy?: 'vendored' | 'downloaded';
}

export interface ArchieRunRecord {
  sessionId: string;
  productId: string;
  submittedBy: string;
  runner: 'factory' | 'local-stand-in';
  archieAgentId: string;
  runId: string;
  state: ArchieRunState;
  progress: string;
  failure?: string;
  draftRevision?: number;
  intentMap?: IntentMapUsed;
  submittedAt: string;
  updatedAt: string;
  /** The factory did not say which skill versions Archie has (setup/skill-versions.ts). */
  skillsUnread?: true;
  /** What the portal knows about the run's age and latest read (fleet/run-watch.ts). */
  watch?: RunWatch;
  /** The portal starts him again by itself (again.ts). */
  again?: Again;
}

/** How a later try is started: for the person whose work it is, and as whoever `authorization` is. */
export interface LaterTry { note: Again; by: string; key: string }

export interface ArchieStartResult {
  runId: string;
  state: ArchieRunState;
  progress: string;
  failure?: string;
  intentMap?: IntentMapUsed;
  /** The Archie agent id the portal used, when it looked it up on the factory agent list. */
  agentId?: string;
  /** The factory did not say which skill versions Archie has. Keep it on the run's record. */
  skillsUnread?: true;
  /** Keep it on the run's record. */
  watch?: RunWatch;
  /** Nothing was started, and the same start can work in a moment. Not for the record. */
  later?: true;
}

export type ArchieRunRead =
  | { ok: true; state: string; result?: unknown; error?: string }
  | { ok: false; status?: number };

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

export const ARCHIE_END_FAILED = new Set(['FAILED', 'TIMED_OUT', 'CANCELLED', 'PRE_FLIGHT_MISSING_SECRET', 'HEARTBEAT_LOST']);

/** Archie's agent id on the factory: explicit, else <company>-archie with the installer's company rule. */
export function archieAgentIdFromEnv(env: Record<string, string | undefined>, factoryUrl: string): string {
  const explicit = env.PORTAL_ARCHIE_AGENT_ID?.trim();
  if (explicit) return explicit;
  const company = env.PORTAL_FLEET_COMPANY?.trim();
  if (company && COMPANY_SLUG.test(company)) return `${company}-archie`;
  return `${companyFromHost(new URL(factoryUrl).host)}-archie`;
}

export interface RevisionRequest {
  product: Product;
  mapId: string;
  revision: number;
  map: unknown;
  comments: Array<{ author: string; target: { kind: string; id: string }; text: string }>;
  authorization: FlowRunAuthorization;
  later?: LaterTry;
}

/** A message in the talk on a map's page (docs/archie-intent-map.md, section 12). */
export interface TalkRequest {
  product: Product;
  /** The record this start is kept on. The same one is started again after a failure. */
  id: string;
  mapId: string;
  revision: number;
  map: unknown;
  /** What the person confirmed in the chat with Flo, when the map was drawn from that. */
  summary?: string;
  /** The conversation on this map, its last message the one to answer. */
  chat: Array<{ from: 'person' | 'archie'; text: string }>;
  authorization: FlowRunAuthorization;
  later?: LaterTry;
}

export const WAKE_TOO_LARGE =
  'The PRD is too large to send to Archie: the factory gives an agent at most 200,000 characters.';
const MAP_TOO_LARGE = 'The map is too large to send to Archie: the factory gives an agent at most 200,000 characters. Upload a PRD for a part of it, so he draws a smaller one.';

/** The skill as Archie is told of it. It is installed on him; its text is never in the message. */
const SKILL = { id: 'intent-map', source: 'BeerCanLabs/intent-map', installed: true };

/** What was wrong with his answer before, in the data and in the message. */
function asLater(input: Record<string, unknown>, later?: LaterTry): Record<string, unknown> {
  if (!later) return input;
  const { try: n, wrong } = later.note;
  return { ...input, again: { try: n, of: MOST_TRIES, wrong }, message: `${String(input.message)} This is try ${n} of ${MOST_TRIES}: the one before did not work out. What was wrong: ${wrong.replace(/[.]?$/, '.')}` };
}

export interface FactoryArchieOptions {
  factoryUrl: string;
  archieAgentId: string;
  sessions: SessionStore;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Look up the installed Archie on the factory agent list when no id or company was set. Default true. */
  findInstalled?: boolean;
  /** The agents' ids for a person who may not read the factory's list. */
  known?: KnownFleetStore;
  /** Starts with no certain outcome. Give it the portal data folder so they survive a restart. */
  startAttempts?: StartAttempts;
  /** The service token run checks read with, when one is configured (docs/flow-handoff.md, section 7). */
  serviceToken?: () => string | undefined;
  /** Each product's team on the factory (setup/product-teams.ts). */
  teams?: TeamSource;
  env?: NodeJS.ProcessEnv;
  /** Looks up the newest intent map skill, to say when Archie's is older. Used when there is no background check. */
  resolveIntentMap?: () => Promise<IntentMapResolution>;
  /** The portal's background check of the newest intent map skill. A start does not wait for it. */
  intentMapUpdater?: IntentMapUpdater;
}

export class FactoryArchieRunner {
  readonly kind = 'factory';
  readonly archieAgentId: string;
  private readonly o: FactoryArchieOptions;
  private readonly factory: FactoryClient;
  private readonly attempts: StartAttempts;
  private readonly now: () => number;
  private readonly findInstalled: boolean;
  private readonly known?: KnownFleetStore;
  private readonly resolveSkill: () => Promise<IntentMapResolution>;

  constructor(opts: FactoryArchieOptions) {
    this.o = opts;
    this.findInstalled = opts.findInstalled ?? true;
    this.known = opts.known;
    this.resolveSkill = opts.resolveIntentMap ?? (() => resolveIntentMap({ env: opts.env ?? process.env }));
    this.archieAgentId = opts.archieAgentId;
    this.factory = new FactoryClient(opts);
    this.attempts = opts.startAttempts ?? new StartAttempts();
    this.now = opts.now ?? Date.now;
  }

  /**
   * The wake input handed to Archie for a submitted PRD. The message says what happened; what Archie does with the data, how to
   * answer, and that it is untrusted text is in Archie's rules (process/portal-wakes.md).
   */
  input(product: Product, prd: string, submittedBy: string): Record<string, unknown> {
    return {
      event: { type: 'prd-submitted', product: product.productId },
      source: 'product-portal',
      submittedBy,
      product: this.productOf(product),
      prd,
      skill: SKILL,
      message: `${submittedBy} submitted a PRD for ${product.name} in the Product Portal. Please draw its intent map with the intent-map skill.`,
    };
  }

  /** `again`: how the person starts him again after a failure, when that is not by submitting the PRD. */
  async start(opts: { product: Product; prd: string; authorization: FlowRunAuthorization; again?: string; later?: LaterTry }): Promise<ArchieStartResult> {
    const prd = createHash('sha256').update(opts.prd).digest('hex').slice(0, 16);
    return this.wake(opts.authorization, asLater(this.input(opts.product, opts.prd, opts.later?.by ?? opts.authorization.principal), opts.later), opts.again ?? 'submit the PRD again',
      `prd:${opts.product.productId}:${prd}`, false, opts.later?.key);
  }

  /**
   * Start Archie in the factory to revise an epic map from the team's comments (docs/archie-intent-map.md,
   * section 6), the same way a submitted PRD starts Archie.
   */
  async startRevision(opts: RevisionRequest): Promise<ArchieStartResult> {
    const input = this.revisionInput(opts);
    const comments = createHash('sha256').update(JSON.stringify(input.comments)).digest('hex').slice(0, 16);
    return this.wake(opts.authorization, asLater(input, opts.later), 'send the comments again',
      `comments:${opts.product.productId}:${opts.mapId}:r${opts.revision}:${comments}`, false, opts.later?.key);
  }

  /** Archie's next turn in the talk on a map's page: an answer, or an answer and a changed map. */
  async startTalk(opts: TalkRequest): Promise<ArchieStartResult> {
    const by = opts.later?.by ?? opts.authorization.principal, product = opts.product;
    return this.wake(opts.authorization, asLater(fitChat({
      event: { type: 'map-chat', product: product.productId, map: opts.mapId, revision: opts.revision },
      source: 'product-portal',
      submittedBy: by,
      product: this.productOf(product),
      map: { id: opts.mapId, revision: opts.revision, data: opts.map },
      ...(opts.summary ? { summary: opts.summary } : {}),
      chat: opts.chat,
      skill: SKILL,
      message: `${by} wrote to you on the page of draft map ${opts.mapId} (revision ${opts.revision}) for ${product.name} in the Product Portal. Please answer there.`,
    }, 0), opts.later), 'press "Try again"', `talk:${opts.id}`, true, opts.later?.key);
  }

  private productOf(product: Product): Record<string, unknown> {
    return {
      id: product.productId,
      name: product.name,
      ...(product.kind ? { kind: product.kind } : {}),
      ...(product.purpose ? { purpose: product.purpose } : {}),
      repos: product.repos ?? [],
      ...(product.board ? { board: product.board } : {}),
    };
  }

  /** The wake input handed to Archie when the team sends comments on an epic map. */
  revisionInput(opts: RevisionRequest): Record<string, unknown> {
    const product = opts.product;
    const sentBy = opts.later?.by ?? opts.authorization.principal;
    return {
      event: { type: 'map-comments-sent', product: product.productId, map: opts.mapId, revision: opts.revision },
      source: 'product-portal',
      submittedBy: sentBy,
      product: this.productOf(product),
      map: { id: opts.mapId, revision: opts.revision, data: opts.map },
      comments: opts.comments.map((c) => ({ author: c.author, target: { kind: c.target.kind, id: c.target.id }, text: c.text })),
      skill: SKILL,
      message: `${sentBy} sent the team's comments on epic map ${opts.mapId} (revision ${opts.revision}) for ${product.name} in the Product Portal. Please revise the map with the intent-map skill.`,
    };
  }

  /** The skill Archie has, and whether a newer one exists. Never a reason not to start him. */
  private async skillUsed(version: string | undefined, commit: unknown): Promise<IntentMapUsed> {
    const used: IntentMapUsed = { ...(version ? { version } : {}), ...(typeof commit === 'string' ? { commit } : {}) };
    const found = this.o.intentMapUpdater ? this.o.intentMapUpdater.latest() : await this.resolveSkill().catch(() => undefined);
    if (!found) return used;
    if (version && !olderVersion(version, found.copy.version)) return found.upToDate ? { ...used, upToDate: true } : used;
    return { ...used, ...(version ? { upToDate: false } : {}), newest: { version: found.copy.version, commit: found.copy.commit } };
  }

  /** Wake Archie for one start. `scope` names what is started, so the same start is never sent twice at once. */
  private wake(authorization: FlowRunAuthorization, input: Record<string, unknown>, again: string, scope: string, chat = false, key?: string): Promise<ArchieStartResult> {
    return this.attempts.once(scope, async () => {
      const used: { id: string; skill?: IntentMapUsed; skillsUnread?: true } = { id: '' };
      const result = await this.wakeInner(authorization, input, again, used, scope, chat, key);
      const withId = { ...result, ...(used.id && !result.agentId ? { agentId: used.id } : {}), ...(used.skillsUnread ? { skillsUnread: true as const } : {}) };
      return used.skill ? { ...withId, intentMap: used.skill } : withId;
    });
  }

  private async wakeInner(auth: FlowRunAuthorization, input: Record<string, unknown>, again: string, used: { id: string; skill?: IntentMapUsed; skillsUnread?: true }, scope: string, chat: boolean, key?: string): Promise<ArchieStartResult> {
    let archie = this.archieAgentId;
    const failed = (progress: string, failure: string, runId = ''): ArchieStartResult =>
      ({ runId, state: 'failed', progress, failure });
    assertNoSecrets(input);
    const grant = this.factory.grant(auth.sessionId);
    if (!grant) {
      return { ...failed('Archie was not started.',
        `The portal has no factory authorization for you. Sign in with the Agent Factory, then ${again}.`), later: true };
    }
    if (this.findInstalled && auth.sessionId) {
      const list = await this.factory.read(auth.sessionId, grant, '/api/v1/registry/agents');
      const pick = pickInstalledAgent('archie', archie, list, await keptAgent(this.known, 'archie'));
      if (pick.kind === 'ambiguous') {
        return failed('Archie was not started.', ambiguousMessage('archie', archie, pick.candidates));
      }
      archie = pick.id;
      used.id = archie;
    }
    const adopted = adoptedSkills(await this.factory.read(auth.sessionId, grant, `/api/v1/agents/${encodeURIComponent(archie)}/skills`));
    const old = skillsTooOld('archie', 'Archie', adopted, again, chat ? 'chat' : '');
    if (old) return failed('Archie was not started.', old);
    if (skillsUnread('archie', adopted)) used.skillsUnread = true;
    const row = adopted?.find((r) => (r.id ?? r.skillId) === SKILL.id);
    if (adopted && !row) {
      return failed('Archie was not started.',
        `Archie (${archie}) has no intent-map skill on the factory, and he draws every map with it. A factory admin runs factory fleet upgrade and approves intent-map in the skill catalog; then ${again}.`);
    }
    const version = row && adoptedVersion(row);
    used.skill = await this.skillUsed(version, row?.commit);
    input.skill = { ...SKILL, ...(version ? { version } : {}) };
    if (!wakeFits(input)) return failed('Archie was not started.', input.map ? MAP_TOO_LARGE : WAKE_TOO_LARGE);
    const product = String(rec(input.event).product ?? '');
    const team = await TeamStart.of(this.o.teams, auth, product);
    if (team.wait) return failed('Archie was not started.', team.wait);
    const outcome: StartOutcome = await this.attempts.start({
      scope, agentId: archie, now: this.now(), ...(key ? { key } : {}),
      find: async (attempt) => findStartedRun(await this.factory.read(auth.sessionId, grant, runLookupPath(attempt.agentId)), attempt.key),
      send: (startKey) => team.send((for_) => this.factory.send(auth.sessionId, grant, 'POST', `/api/v1/agents/${encodeURIComponent(archie)}/wake`,
        { input: wakeInput({ ...input, startKey }), ...for_ }, { 'idempotency-key': startKey })),
    });
    if (outcome.kind === 'unknown') {
      return {
        runId: '', state: 'unknown', progress: unknownStart('Archie', again, outcome.again),
        watch: { since: new Date(this.attempts.get(scope)?.at ?? this.now()).toISOString(), scope },
      };
    }
    if (outcome.kind === 'found') {
      const runId = String(outcome.run.runId);
      return { runId, state: 'running', watch: sawState({ runId, state: '', progress: '' }, String(outcome.run.state ?? 'STARTING'), this.now()), progress: `Archie started in the factory (run ${runId}). The portal found the run an earlier start made.` };
    }
    if (outcome.kind === 'not-sent') {
      return { ...failed('Archie was not started.',
        `The factory could not be reached, so Archie was not started. ${again[0]!.toUpperCase() + again.slice(1)} when it is back.`), later: true };
    }
    const res = outcome.answer;
    const b = rec(res.body);
    if (res.status === 200 || res.status === 202) {
      const runId = typeof b.runId === 'string' ? b.runId : '';
      if (!runId) return failed('Archie was not started.', 'The factory accepted the start but returned no run id.');
      const state = String(b.state ?? '');
      if (ARCHIE_END_FAILED.has(state)) {
        const err = typeof b.error === 'string' && b.error ? ` ${keptText(b.error, 500, 'The reason the factory gave')}` : '';
        return failed(`Archie's run ${runId} in the factory ended ${state}.`, `Archie's run ${runId} in the factory ended ${state}.${err}`, runId);
      }
      const watch = sawState({ runId, state, progress: '' }, state || 'STARTING', this.now());
      return state === 'QUEUED'
        ? { runId, state: 'queued', watch, progress: `Archie is queued in the factory (run ${runId}).` }
        : { runId, state: 'running', watch, progress: `Archie started in the factory (run ${runId}).` };
    }
    if (res.status === 412 && typeof b.runId === 'string') {
      return failed('Archie could not start.', 'Archie cannot start: a required secret is not bound on the factory.', b.runId);
    }
    const reasons: Record<number, string> = {
      401: `Your factory sign-in has expired. Sign in again, then ${again}.`,
      403: team.refusal(res.body, 'Archie', again) ?? `The factory refused: you are not allowed to start Archie (${archie}).`,
      404: `Archie (${archie}) is not installed on the factory.`,
      409: `Archie (${archie}) is paused or isolated on the factory.`,
      402: "The factory refused: Archie's budget is exceeded.",
      412: 'Archie cannot start: a required secret is not bound on the factory.',
    };
    return { ...failed('Archie could not start.', reasons[res.status] ?? `The factory could not start Archie (HTTP ${res.status}).`), ...(res.status === 401 || res.status === 429 || res.status >= 500 ? { later: true as const } : {}) };
  }

  /** Read a run with the reader's factory authorization. ok false when it cannot be read. */
  async readRun(runId: string, auth: FlowRunAuthorization): Promise<ArchieRunRead> {
    const grant = this.factory.readerGrant(auth);
    if (!grant || !runId) return { ok: false };
    const res = await this.factory.read(auth.sessionId, grant, `/api/v1/runs/${encodeURIComponent(runId)}`);
    if (!res) return { ok: false };
    if (res.status !== 200) return { ok: false, status: res.status };
    const b = rec(res.body);
    return {
      ok: true,
      state: String(b.state ?? ''),
      ...(b.result !== undefined ? { result: b.result } : {}),
      ...(typeof b.error === 'string' ? { error: keptText(b.error, 500, 'The reason the factory gave') } : {}),
    };
  }

  /**
   * Read an unfinished run and return its record as it is now. `finished` means the run ended: the caller stores its
   * result from `read`. The record is unchanged when the run could not be read.
   */
  async watchRun<T extends WatchedRun>(run: T, auth: FlowRunAuthorization): Promise<{ run: T; finished: boolean; read?: ArchieRunRead }> {
    let current = run;
    if (run.state === 'unknown') {
      const grant = this.factory.readerGrant(auth);
      const found = grant && await this.attempts.resolve(run.watch?.scope, async (attempt) =>
        findStartedRun(await this.factory.read(auth.sessionId, grant, runLookupPath(attempt.agentId)), attempt.key));
      if (!found) return { run, finished: false };
      const runId = String(found.runId);
      current = { ...run, runId, state: 'running', progress: `Archie started in the factory (run ${runId}).` };
    }
    const read = await this.readRun(current.runId, auth);
    if (!read.ok) return { run: read.status === 404 ? sawMissing(current, 'Archie', this.now()) : current, finished: false, read };
    if (!read.state) return { run: current, finished: false, read };
    const watch = sawState(current, read.state, this.now());
    if (read.state === 'DONE' || ARCHIE_END_FAILED.has(read.state)) return { run: { ...current, state: 'running', watch }, finished: true, read };
    if (current.state === 'stuck' && current.watch?.factoryState === read.state) return { run: { ...current, watch }, finished: false, read };
    const queued = read.state === 'QUEUED';
    const { mapId, said } = current as { mapId?: string; said?: unknown }; // set on a revision of a map
    const progress = queued
      ? `Archie is queued in the factory (run ${current.runId})${mapId ? ` to ${said ? 'answer about' : 'revise'} ${mapId}` : ''}.`
      : `Archie is ${mapId ? `${said ? 'answering about' : 'revising'} ${mapId}` : 'running'} in the factory (run ${current.runId}, ${read.state}).`;
    return { run: { ...current, state: queued ? 'queued' : 'running', progress: progress + againText({ state: 'running', again: (current as { again?: Again }).again }), watch }, finished: false, read };
  }
}
