// Start Archie in the factory when a product member submits a PRD, and read Archie's run
// (docs/archie-intent-map.md, gap 11). The portal wakes Archie with the signed-in person's own factory
// authorization. It never drafts the map itself on this path and never stores a token on a record.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import type { IntentMapUpdater } from './intent-map-updater.ts';
import type { FlowRunState, Product } from '../registry/product.ts';
import { sawMissing, sawState, type RunWatch, type WatchedRun } from '../fleet/run-watch.ts';
import type { SessionStore } from '../session.ts';
import { FactoryClient } from '../setup/factory-client.ts';
import { findStartedRun, runLookupPath, StartAttempts, unknownStart, type StartOutcome } from '../setup/start-attempts.ts';
import type { FlowRunAuthorization } from '../setup/flow-run.ts';
import { adoptedSkills, skillsTooOld, skillsUnread } from '../setup/skill-versions.ts';
import { wakeFits, wakeInput } from '../setup/wake-message.ts';
import { companyFromHost } from '../../../fleet/company.ts';
import { COMPANY_SLUG } from '../../../fleet/ids.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { keptText } from '../secrets/kept.ts';
import { resolveIntentMap, sameCommit, skillVersion, VENDORED_DIR, vendoredCommit, type IntentMapResolution } from '../../../fleet/intent-map-source.ts';
import { ambiguousMessage, pickInstalledAgent } from '../setup/installed-agent.ts';

/** The same states as a Flo run (registry/product.ts). */
export type ArchieRunState = FlowRunState;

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
  /** The intent map skill sent to Archie: its commit on BeerCanLabs/intent-map and version. */
  intentMap?: { commit: string; version: string; copy: 'vendored' | 'downloaded'; upToDate: boolean };
  submittedAt: string;
  updatedAt: string;
  /** The factory did not say which skill versions Archie has (setup/skill-versions.ts). */
  skillsUnread?: true;
  /** What the portal knows about the run's age and latest read (fleet/run-watch.ts). */
  watch?: RunWatch;
}

export interface ArchieStartResult {
  runId: string;
  state: ArchieRunState;
  progress: string;
  failure?: string;
  /** The intent map skill sent to Archie. */
  intentMap?: { commit: string; version: string; copy: 'vendored' | 'downloaded'; upToDate: boolean };
  /** The Archie agent id the portal used, when it looked it up on the factory agent list. */
  agentId?: string;
  /** The factory did not say which skill versions Archie has. Keep it on the run's record. */
  skillsUnread?: true;
  /** Keep it on the run's record. */
  watch?: RunWatch;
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

let skillText: string | undefined;
/** The intent map skill's SKILL.md, vendored from BeerCanLabs/intent-map (skills/intent-map). */
export function intentMapSkillText(): string {
  skillText ??= readFileSync(new URL('../../../skills/intent-map/SKILL.md', import.meta.url), 'utf8');
  return skillText;
}

export interface RevisionRequest {
  product: Product;
  mapId: string;
  revision: number;
  map: unknown;
  comments: Array<{ author: string; target: { kind: string; id: string }; text: string }>;
  authorization: FlowRunAuthorization;
}

function textFilesUnder(dir: string, root: string, out: Record<string, string>): void {
  for (const name of readdirSync(dir).sort()) {
    if (name === '__pycache__' || name === '.DS_Store' || name.endsWith('.pyc')) continue;
    const f = join(dir, name);
    if (statSync(f).isDirectory()) textFilesUnder(f, root, out);
    else out[relative(root, f).split('\\').join('/')] = readFileSync(f, 'utf8');
  }
}

/** The skill's references, unchanged. Its programs are not sent: a model cannot run a file it is given as text. */
export function intentMapSkillFiles(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  try { textFilesUnder(join(dir, 'references'), dir, out); } catch { /* a copy without this folder sends what it has */ }
  return out;
}

/** The skill one wake uses. */
interface WakeSkill { text: string; dir: string; info: NonNullable<ArchieStartResult['intentMap']> }

export const WAKE_TOO_LARGE =
  'The PRD and the intent map skill are too large to send to Archie: the factory gives an agent at most 200,000 characters.';

export interface FactoryArchieOptions {
  factoryUrl: string;
  archieAgentId: string;
  sessions: SessionStore;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Look up the installed Archie on the factory agent list when no id or company was set. Default true. */
  findInstalled?: boolean;
  /** Starts with no certain outcome. Give it the portal data folder so they survive a restart. */
  startAttempts?: StartAttempts;
  /** The service token run checks read with, when one is configured (docs/flow-handoff.md, section 7). */
  serviceToken?: () => string | undefined;
  env?: NodeJS.ProcessEnv;
  /** Resolves the intent map skill sent to Archie; defaults to the latest BeerCanLabs/intent-map main. */
  resolveIntentMap?: () => Promise<IntentMapResolution>;
  /** The portal's background updater; its latest check is used when the lookup for this run fails. */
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
  /** Intent map resolution; defaults to the latest BeerCanLabs/intent-map main (fleet/intent-map-source.ts). */
  private readonly resolveSkill: () => Promise<IntentMapResolution>;

  constructor(opts: FactoryArchieOptions) {
    this.o = opts;
    this.findInstalled = opts.findInstalled ?? true;
    this.resolveSkill = opts.resolveIntentMap ?? (() => resolveIntentMap({ env: opts.env ?? process.env, maxAgeMs: 0 }));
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
      product: {
        id: product.productId,
        name: product.name,
        ...(product.kind ? { kind: product.kind } : {}),
        ...(product.purpose ? { purpose: product.purpose } : {}),
        repos: product.repos ?? [],
        ...(product.board ? { board: product.board } : {}),
      },
      prd,
      skill: { id: 'intent-map', source: 'BeerCanLabs/intent-map', instructions: intentMapSkillText() },
      message: `${submittedBy} submitted a PRD for ${product.name} in the Product Portal. Please draw its intent map with the intent-map skill.`,
    };
  }

  async start(opts: { product: Product; prd: string; authorization: FlowRunAuthorization }): Promise<ArchieStartResult> {
    const prd = createHash('sha256').update(opts.prd).digest('hex').slice(0, 16);
    return this.wake(opts.authorization, this.input(opts.product, opts.prd, opts.authorization.principal), 'submit the PRD again',
      `prd:${opts.product.productId}:${prd}`);
  }

  /**
   * Start Archie in the factory to revise an epic map from the team's comments (docs/archie-intent-map.md,
   * section 6), the same way a submitted PRD starts Archie.
   */
  async startRevision(opts: RevisionRequest): Promise<ArchieStartResult> {
    const input = this.revisionInput(opts);
    const comments = createHash('sha256').update(JSON.stringify(input.comments)).digest('hex').slice(0, 16);
    return this.wake(opts.authorization, input, 'send the comments again',
      `comments:${opts.product.productId}:${opts.mapId}:r${opts.revision}:${comments}`);
  }

  /** The wake input handed to Archie when the team sends comments on an epic map. */
  revisionInput(opts: RevisionRequest): Record<string, unknown> {
    const product = opts.product;
    const sentBy = opts.authorization.principal;
    return {
      event: { type: 'map-comments-sent', product: product.productId, map: opts.mapId, revision: opts.revision },
      source: 'product-portal',
      submittedBy: sentBy,
      product: {
        id: product.productId,
        name: product.name,
        ...(product.kind ? { kind: product.kind } : {}),
        ...(product.purpose ? { purpose: product.purpose } : {}),
        repos: product.repos ?? [],
        ...(product.board ? { board: product.board } : {}),
      },
      map: { id: opts.mapId, revision: opts.revision, data: opts.map },
      comments: opts.comments.map((c) => ({ author: c.author, target: { kind: c.target.kind, id: c.target.id }, text: c.text })),
      skill: { id: 'intent-map', source: 'BeerCanLabs/intent-map', instructions: intentMapSkillText() },
      message: `${sentBy} sent the team's comments on epic map ${opts.mapId} (revision ${opts.revision}) for ${product.name} in the Product Portal. Please revise the map with the intent-map skill.`,
    };
  }

  /** The intent map skill for one wake: the latest main, else the newest copy held, else the vendored copy. */
  private async resolveForWake(): Promise<WakeSkill> {
    let resolved: IntentMapResolution | undefined;
    try {
      resolved = await this.resolveSkill();
    } catch {
      const held = this.o.intentMapUpdater?.latest();
      resolved = held && { ...held, upToDate: false }; // the latest could not be checked now
    }
    try {
      if (!resolved) throw new Error('no resolution');
      const { version, dir, origin } = resolved.copy;
      // The vendored copy records a short commit; when it is the latest, the full one is known.
      const commit = resolved.upToDate && resolved.latest ? resolved.latest : resolved.copy.commit;
      return { text: readFileSync(join(dir, 'SKILL.md'), 'utf8'), dir, info: { commit, version, copy: origin, upToDate: resolved.upToDate } };
    } catch {
      return { text: intentMapSkillText(), dir: VENDORED_DIR, info: { commit: vendoredCommit(), version: skillVersion(VENDORED_DIR), copy: 'vendored', upToDate: false } };
    }
  }

  /**
   * Whether Archie has the latest skill: the factory says this version is adopted, and it was built from this commit. Two
   * commits can share a version, so the version alone is not enough: the commit comes from the factory's answer, or
   * from PORTAL_ARCHIE_SKILL_COMMIT, which the deployment sets to the commit it installed.
   */
  private skillInstalled(adopted: Array<Record<string, unknown>> | undefined, skill: WakeSkill): boolean {
    if (!skill.info.upToDate) return false; // a small wake never means an older skill
    if (!adopted) return false;
    const row = adopted.find((r) => (r.id ?? r.skillId) === 'intent-map' && r.version === skill.info.version);
    if (!row) return false;
    const commit = typeof row.commit === 'string' ? row.commit : (this.o.env ?? process.env).PORTAL_ARCHIE_SKILL_COMMIT?.trim() ?? '';
    return sameCommit(commit, skill.info.commit);
  }

  /**
   * Adds the skill's references to input.skill.files, unchanged. When that is too much for one wake, leaves them out and names
   * them in skill.filesOmitted. Returns false when even SKILL.md and the PRD do not fit.
   */
  private fitSkillFiles(input: Record<string, unknown>, dir: string): boolean {
    const skill = input.skill as Record<string, unknown>;
    const files = intentMapSkillFiles(dir);
    skill.files = files;
    if (wakeFits(input)) return true;
    skill.files = {};
    skill.filesOmitted = Object.keys(files).sort();
    return wakeFits(input);
  }

  /** Wake Archie for one start. `scope` names what is started, so the same start is never sent twice at once. */
  private wake(authorization: FlowRunAuthorization, input: Record<string, unknown>, again: string, scope: string): Promise<ArchieStartResult> {
    return this.attempts.once(scope, async () => {
      const used: { id: string; skill?: WakeSkill; skillsUnread?: true } = { id: '' };
      const result = await this.wakeInner(authorization, input, again, used, scope);
      const withId = { ...result, ...(used.id && !result.agentId ? { agentId: used.id } : {}), ...(used.skillsUnread ? { skillsUnread: true as const } : {}) };
      return used.skill && !withId.intentMap ? { ...withId, intentMap: used.skill.info } : withId;
    });
  }

  private async wakeInner(auth: FlowRunAuthorization, input: Record<string, unknown>, again: string, used: { id: string; skill?: WakeSkill; skillsUnread?: true }, scope: string): Promise<ArchieStartResult> {
    let archie = this.archieAgentId;
    const failed = (progress: string, failure: string, runId = ''): ArchieStartResult =>
      ({ runId, state: 'failed', progress, failure });
    const skill = used.skill = await this.resolveForWake();
    assertNoSecrets({ ...input, skill: undefined });
    const grant = this.factory.grant(auth.sessionId);
    if (!grant) {
      return failed('Archie was not started.',
        `The portal has no factory authorization for you. Sign in with the Agent Factory, then ${again}.`);
    }
    if (this.findInstalled && auth.sessionId) {
      const list = await this.factory.read(auth.sessionId, grant, '/api/v1/registry/agents');
      const pick = pickInstalledAgent('archie', archie, list);
      if (pick.kind === 'ambiguous') {
        return failed('Archie was not started.', ambiguousMessage('archie', archie, pick.candidates));
      }
      archie = pick.id;
      used.id = archie;
    }
    const adopted = adoptedSkills(await this.factory.read(auth.sessionId, grant, `/api/v1/agents/${encodeURIComponent(archie)}/skills`));
    const old = skillsTooOld('archie', 'Archie', adopted, again);
    if (old) return failed('Archie was not started.', old);
    if (skillsUnread('archie', adopted)) used.skillsUnread = true;
    if (this.skillInstalled(adopted, skill)) {
      input.skill = { id: 'intent-map', source: 'BeerCanLabs/intent-map', commit: skill.info.commit, version: skill.info.version, installed: true };
      if (!wakeFits(input)) return failed('Archie was not started.', WAKE_TOO_LARGE);
    } else {
      input.skill = { id: 'intent-map', source: 'BeerCanLabs/intent-map', commit: skill.info.commit, instructions: skill.text };
      if (!this.fitSkillFiles(input, skill.dir)) return failed('Archie was not started.', WAKE_TOO_LARGE);
    }
    const outcome: StartOutcome = await this.attempts.start({
      scope, agentId: archie, now: this.now(),
      find: async (attempt) => findStartedRun(await this.factory.read(auth.sessionId, grant, runLookupPath(attempt.agentId)), attempt.key),
      send: (key) => this.factory.send(auth.sessionId, grant, 'POST', `/api/v1/agents/${encodeURIComponent(archie)}/wake`,
        { input: wakeInput({ ...input, startKey: key }) }, { 'idempotency-key': key }),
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
      return failed('Archie was not started.',
        `The factory could not be reached, so Archie was not started. ${again[0]!.toUpperCase() + again.slice(1)} when it is back.`);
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
      403: `The factory refused: you are not allowed to start Archie (${archie}).`,
      404: `Archie (${archie}) is not installed on the factory.`,
      409: `Archie (${archie}) is paused or isolated on the factory.`,
      402: "The factory refused: Archie's budget is exceeded.",
      412: 'Archie cannot start: a required secret is not bound on the factory.',
    };
    return failed('Archie could not start.', reasons[res.status] ?? `The factory could not start Archie (HTTP ${res.status}).`);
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
    const mapId = (current as { mapId?: string }).mapId; // set on a revision of a map
    const progress = queued
      ? `Archie is queued in the factory (run ${current.runId})${mapId ? ` to revise ${mapId}` : ''}.`
      : `Archie is ${mapId ? `revising ${mapId}` : 'running'} in the factory (run ${current.runId}, ${read.state}).`;
    return { run: { ...current, state: queued ? 'queued' : 'running', progress, watch }, finished: false, read };
  }
}
