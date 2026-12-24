// Start a Flow run for a saved product. The portal asks a harness to start the run with the
// signed-in person's authorization. It never creates repos or boards itself, and it stores no secret.

import { randomUUID } from 'node:crypto';
import type { BoardCreator, FirstCommitWriter, RepoCreator, RepoVisibilityChecker } from '../../../access/interface.ts';
import type { FlowRunRecord, InMemoryProductRegistry, Product } from '../registry/product.ts';
import type { NewProductDefaults } from './new-product.ts';
import { onboardSavedNewProduct } from './new-product.ts';
import { assertNoSecrets } from '../secrets/detect.ts';

export interface FlowRunAuthorization {
  /** Signed-in person. A factory deployment forwards that person's session; no new secret is added. */
  principal: string;
  sessionId: string;
}

export interface StartFlowRunInput {
  product: Product;
  authorization: FlowRunAuthorization;
  defaults: NewProductDefaults;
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
  /** After the owner tells Flow to go on a locked map, Flow takes over that map revision. */
  /**
   * Refresh a recorded run from the harness, when the runner can. `product` is the product whose own run this is
   * (Save's run), so an onboarding run that finished can be checked against what it promised.
   */
  refreshRun?(record: FlowRunRecord, authorization: FlowRunAuthorization, product?: Product): Promise<FlowRunRecord>;
  takeOverApprovedMap?(input: MapHandoffInput): Promise<FlowRunRecord>;
}

export class FlowRunError extends Error {
  readonly code = 'flow_run_failed';
  constructor(message: string) {
    super(message);
  }
}

function requireAuthorization(auth: FlowRunAuthorization): void {
  if (!auth.principal || !auth.sessionId)
    throw new FlowRunError('Starting a Flow run needs the signed-in person\'s factory authorization.');
}

/** Test double and local harness: records the start and, for a brand-new product, lets Flow create the repo and board. */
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
      runId, state: 'running', progress: 'Local stand-in: Flow is onboarding this product.', startedBy,
    });

    if (this.failWith) {
      const failed: FlowRunRecord = {
        runId, state: 'failed', progress: 'Flow could not finish onboarding.', failure: this.failWith, startedBy,
      };
      await this.registry.recordFlowRun(input.product.productId, failed);
      return failed;
    }

    try {
      if (input.product.kind === 'new') {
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
          progress: 'Local stand-in: Flow finished onboarding.',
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
        progress: 'Local stand-in: Flow finished onboarding.',
        result: repo ? `Flow onboarded ${input.product.name} on ${repo}.` : `Flow onboarded ${input.product.name}.`,
        startedBy,
      };
      await this.registry.recordFlowRun(input.product.productId, done);
      return done;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Flow run failed';
      const failed: FlowRunRecord = {
        runId, state: 'failed', progress: 'Flow could not finish onboarding.', failure: message, startedBy,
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
        progress: 'Flow could not take over the approved map.',
        failure: this.failWith,
        startedBy,
      };
    }
    return {
      runId,
      state: 'succeeded',
      progress: 'Local stand-in: Flow has taken over the approved epic map.',
      result: `Flow is running ${input.product.name} from epic map ${input.mapId} revision ${input.revision}.`,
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
      progress: 'Flow could not start.',
      failure: 'No harness is configured to start a Flow run.',
      startedBy: input.authorization.principal,
    };
  },
  async takeOverApprovedMap(input) {
    requireAuthorization(input.authorization);
    return {
      runId: '',
      state: 'failed',
      progress: 'Flow could not take over the approved map.',
      failure: 'No harness is configured to start a Flow run.',
      startedBy: input.authorization.principal,
    };
  },
};
