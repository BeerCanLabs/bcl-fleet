// Start a Flo run for a saved product. The portal asks a harness to start the run with the
// signed-in person's authorization. It never creates repos or boards itself, and it stores no secret.

import { randomUUID } from 'node:crypto';
import { heldUpText, isHeldUp, isUnfinished } from '../fleet/run-watch.ts';
import { START_WAIT_MS } from './start-attempts.ts';
import type { BoardCreator, FirstCommitWriter, RepoCreator, RepoVisibilityChecker } from '../../../access/interface.ts';
import { mainRepoWaited, type BoardPull, type FlowRunRecord, type InMemoryProductRegistry, type Product } from '../registry/product.ts';
import type { NewProductDefaults } from './new-product.ts';
import { onboardSavedNewProduct, planNewProduct } from './new-product.ts';
import { AccessLayerError } from '../../../access/errors.ts';
import { assertNoSecrets } from '../secrets/detect.ts';

export interface FlowRunAuthorization {
  /** Signed-in person. A factory deployment forwards that person's session; no new secret is added. */
  principal: string;
  sessionId: string;
  /** Read as the portal's own service identity instead of a person. Only SERVICE_READER sets it, and only reads accept it. */
  service?: true;
}

/** The run reconciler's identity (docs/flow-handoff.md, section 7). It has no session, so it can never start a run. */
export const SERVICE_READER: FlowRunAuthorization = Object.freeze({ principal: '', sessionId: '', service: true });

export interface StartFlowRunInput {
  product: Product;
  authorization: FlowRunAuthorization;
  defaults: NewProductDefaults;
  /** Check the one-time code the signed-in person holds for the product's repo (setup/repo-ownership.ts). */
  proveOwnership?: true;
  /** The product has its own repos and no board is known: Flo finds the one sdlc.yaml names, or makes one. */
  askBoard?: true;
}

/** A brand-new product is onboarded when its repo is claimed, its board recorded and sdlc.yaml committed. */
export function isOnboarded(p: Product): boolean {
  return Boolean(p.repos?.length && p.board && p.sdlcCommit);
}

/** Whether a start sets up a brand-new product. Once it is set up, or when it is about a repo that was added, it is started like an existing one. */
export function toOnboard(p: Product, prove = false): boolean {
  return p.kind === 'new' && !(p.repos.length && (isOnboarded(p) || (prove && p.reposToProve?.length)));
}

/** The factory never confirmed this start, and the time in which it is not sent again is over. */
export const neverConfirmed = (r: { state: string; watch?: { since?: string } }, now = Date.now()): boolean =>
  r.state === 'unknown' && !(now - Date.parse(r.watch?.since ?? '') < START_WAIT_MS);

/** `unsure`: nobody saw her setup fail. It is missing in what the portal recorded, as it can be for a product from long ago. */
export interface Onboarding {
  state: 'working' | 'held' | 'failed';
  why: string;
  unsure?: true;
  /** All it waits for is this pull request of hers. Nobody has to start her again. */
  pull?: BoardPull;
  /** Starting her again is the yes to a board and sdlc.yaml in the product's main repo. */
  board?: string;
}

/**
 * How Flo's setup of a product goes that is not set up yet, or null when nothing is known against it. `held`: nothing comes
 * of it by itself. A brand-new one is set up when its repo, board and sdlc.yaml are recorded, whatever her last run was
 * about: a run on a map says nothing about that. One with its own repos is set up when her run on them ended well, and `boardWanted`
 * when its board is recorded too.
 * `begun`: the work on it goes on already, so neither what is missing in the record nor a later start of her that came to
 * nothing holds the product up. That she is at it now is still said.
 */
export function onboardingOf(p: Product, begun = false, boardWanted = false): Onboarding | null {
  const r = p.flowRun;
  // She was never started on it. When a start is still due, that is what is offered.
  if (!r) return boardWanted && p.repos.length && !p.floToTell?.length && !mainRepoWaited(p) ? { state: 'failed', why: `The portal knows of no board for it.`, unsure: true, board: p.repos[0]! } : null;
  const isNew = p.kind === 'new';
  if (isNew ? !toOnboard(p) : boardWanted ? !p.repos.length || mainRepoWaited(p) : !p.repos.length || p.reposToProve?.length || r.onboarding?.checksRepo || r.purpose === 'map-handoff') return null;
  const going = isHeldUp(r) || isUnfinished(r.state) || (r.state === 'unknown' && !neverConfirmed(r));
  // Whatever came of her last look, the pull request is still there as far as anybody knows.
  if (boardWanted && p.boardPull && !going) return { state: 'failed', why: p.boardPull.why, unsure: true, pull: p.boardPull };
  if (r.purpose === 'map-handoff' || r.state === 'succeeded') {
    if ((!isNew && !boardWanted) || going || begun) return null;
    const missing = [...(p.repos.length ? [] : ['repo']), ...(p.board ? [] : ['board']), ...(p.sdlcCommit ? [] : ['sdlc.yaml'])];
    return { state: 'failed', why: `The portal knows of no ${missing.join(' and no ')} for it.`, unsure: true, ...(boardWanted ? { board: p.repos[0]! } : {}) };
  }
  if (isNew && begun && p.repos.length && (!going || isHeldUp(r))) return null;
  const unsure = isNew ? {} : { unsure: true as const, ...(boardWanted ? { board: p.repos[0]! } : {}) };
  if (isHeldUp(r)) return { state: 'held', why: heldUpText(r, 'Flo'), ...unsure };
  if (going) return { state: 'working', why: `Flo is setting up ${p.name} now.`, ...unsure };
  if (!isNew && begun) return null;
  if (neverConfirmed(r)) return { state: 'failed', why: r.progress || 'The factory never confirmed that she started.', ...unsure };
  return { state: 'failed', why: r.failure || r.progress || 'Flo did not finish.', ...unsure };
}

export interface MapHandoffInput {
  product: Product;
  mapId: string;
  revision: number;
  authorization: FlowRunAuthorization;
  /** Who approved the locked revision, their role, and when it was locked (docs/flow-handoff.md). */
  approvedBy?: string;
  approvedRole?: string;
  lockedAt?: string;
}

export interface FlowRunner {
  start(input: StartFlowRunInput): Promise<FlowRunRecord>;
  /** After the owner tells Flo to go on a locked map, Flo takes over that map revision. */
  /**
   * Refresh a recorded run from the harness, when the runner can. `product` is the product whose own run this is
   * (Save's run), so an onboarding run that finished can be checked against what it promised.
   */
  refreshRun?(record: FlowRunRecord, authorization: FlowRunAuthorization, product?: Product): Promise<FlowRunRecord>;
  takeOverApprovedMap?(input: MapHandoffInput): Promise<FlowRunRecord>;
  /** Tells Flo that a demo was signed off, taken back or given to an agent (docs/map-progress.md). */
  demoChanged?(input: { product: Product; change: { id: string; map: string; demo?: string; change: string; note: string }; authorization: FlowRunAuthorization }): Promise<FlowRunRecord>;
}

export class FlowRunError extends Error {
  readonly code = 'flow_run_failed';
  constructor(message: string) {
    super(message);
  }
}

function requireAuthorization(auth: FlowRunAuthorization): void {
  if (!auth.principal || !auth.sessionId)
    throw new FlowRunError('Starting a Flo run needs the signed-in person\'s factory authorization.');
}

/** Said when the planned repo is there and Flo did not make it for this product. It says nothing else about the repo. */
export function repoExistsText(repo: string, name: string): string {
  return `A repo named ${repo} already exists, and Flo did not make it for ${name}, so nothing in it was changed. If it is yours, prove it. Otherwise use another repo name.`;
}

/** Test double and local harness: records the start and, for a brand-new product, lets Flo create the repo and board. */
export class LocalFlowRunner implements FlowRunner {
  readonly starts: StartFlowRunInput[] = [];
  private readonly registry: InMemoryProductRegistry;
  private readonly repoCreator: RepoCreator;
  private readonly boardCreator: BoardCreator;
  private readonly firstCommit: FirstCommitWriter;
  private readonly visibility: RepoVisibilityChecker;
  private readonly failWith?: string;

  constructor(opts: {
    registry: InMemoryProductRegistry;
    repoCreator: RepoCreator;
    boardCreator: BoardCreator;
    firstCommit: FirstCommitWriter;
    visibility: RepoVisibilityChecker;
    failWith?: string;
  }) {
    this.registry = opts.registry;
    this.repoCreator = opts.repoCreator;
    this.boardCreator = opts.boardCreator;
    this.firstCommit = opts.firstCommit;
    this.visibility = opts.visibility;
    this.failWith = opts.failWith;
  }

  async start(input: StartFlowRunInput): Promise<FlowRunRecord> {
    requireAuthorization(input.authorization);
    assertNoSecrets(input);
    this.starts.push(structuredClone(input));
    const runId = randomUUID();
    const startedBy = input.authorization.principal;
    await this.registry.recordFlowRun(input.product.productId, {
      runId, state: 'running', progress: 'Local stand-in: Flo is onboarding this product.', startedBy,
    });

    if (this.failWith) {
      const failed: FlowRunRecord = {
        runId, state: 'failed', progress: 'Flo could not finish onboarding.', failure: this.failWith, startedBy,
      };
      await this.registry.recordFlowRun(input.product.productId, failed);
      return failed;
    }

    // The stand-in cannot read GitHub, so nothing is proven and nothing is changed.
    const plan = toOnboard(input.product, input.proveOwnership)
      ? planNewProduct(input.defaults, { name: input.product.name, scope_id: input.product.productId, repo_name: input.product.repoName }) : null;
    const planned = plan?.configured ? { planned: { org: plan.org!, repo: plan.repo!, boardTitle: plan.boardTitle! } } : {};
    const stop = async (stopped: string, failure: string): Promise<FlowRunRecord> => {
      const failed: FlowRunRecord = {
        runId, state: 'failed', progress: 'Flo could not finish onboarding.', failure, startedBy, purpose: 'onboarding', onboarding: { ...planned, report: { stopped } },
      };
      await this.registry.recordFlowRun(input.product.productId, failed);
      return failed;
    };
    if (input.proveOwnership) {
      return stop('ownership_not_proven', 'This portal is not pointed at a factory, so Flo cannot ask GitHub who owns the repo. It is not proven, and nothing was changed.');
    }

    try {
      if (toOnboard(input.product, input.proveOwnership)) {
        const out = await onboardSavedNewProduct({
          registry: this.registry,
          repoCreator: this.repoCreator,
          boardCreator: this.boardCreator,
          firstCommit: this.firstCommit,
          visibility: this.visibility,
          defaults: input.defaults,
          productId: input.product.productId,
        });
        const done: FlowRunRecord = {
          runId,
          state: 'succeeded',
          progress: 'Local stand-in: Flo finished onboarding.',
          result: `Created ${out.repo} and board ${out.board}. sdlc.yaml is commit ${out.sdlcCommit}.`,
          startedBy,
        };
        await this.registry.recordFlowRun(input.product.productId, done);
        return done;
      }

      const repo = input.product.repos[0] ?? '';
      const done: FlowRunRecord = {
        runId,
        state: 'succeeded',
        progress: 'Local stand-in: Flo finished onboarding.',
        result: repo ? `Flo onboarded ${input.product.name} on ${repo}.` : `Flo onboarded ${input.product.name}.`,
        startedBy,
      };
      await this.registry.recordFlowRun(input.product.productId, done);
      return done;
    } catch (err) {
      if (err instanceof AccessLayerError && err.code === 'repo_exists' && plan?.repo) return stop('repo_exists', repoExistsText(plan.repo, input.product.name));
      if (err instanceof AccessLayerError && err.code === 'repo_claimed') return stop('repo_claimed', err.message);
      const message = err instanceof Error ? err.message : 'Flo run failed';
      const failed: FlowRunRecord = {
        runId, state: 'failed', progress: 'Flo could not finish onboarding.', failure: message, startedBy,
      };
      await this.registry.recordFlowRun(input.product.productId, failed);
      return failed;
    }
  }

  async takeOverApprovedMap(input: MapHandoffInput): Promise<FlowRunRecord> {
    requireAuthorization(input.authorization);
    assertNoSecrets(input);
    const runId = randomUUID();
    const startedBy = input.authorization.principal;
    if (this.failWith) {
      return {
        runId,
        state: 'failed',
        progress: 'Flo could not take over the approved map.',
        failure: this.failWith,
        startedBy,
      };
    }
    return {
      runId,
      state: 'succeeded',
      progress: 'Local stand-in: Flo has taken over the approved epic map.',
      result: `Flo is running ${input.product.name} from epic map ${input.mapId} revision ${input.revision}.`,
      startedBy,
    };
  }
}

/** Used when no harness is configured: Save stores the product and the missing run is shown plainly. */
export const unconfiguredFlowRunner: FlowRunner = {
  async start(input) {
    requireAuthorization(input.authorization);
    return {
      runId: '',
      state: 'failed',
      progress: 'Flo could not start.',
      failure: 'No harness is configured to start a Flo run.',
      startedBy: input.authorization.principal,
    };
  },
  async takeOverApprovedMap(input) {
    requireAuthorization(input.authorization);
    return {
      runId: '',
      state: 'failed',
      progress: 'Flo could not take over the approved map.',
      failure: 'No harness is configured to start a Flo run.',
      startedBy: input.authorization.principal,
    };
  },
};
