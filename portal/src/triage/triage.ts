// Deterministic triage for ad hoc small work: find the product from the repo,
// record Archie's size check, then run Flo's start check before the work starts.

import { randomUUID } from 'node:crypto';
import type { ProductRegistry } from '../../../access/interface.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { checkSize, type SizeAssessment, type SizeCheck } from './size.ts';
import { runStartCheck, type ProductStartState, type StartCheckModule } from './start.ts';
import type { InMemorySmallWorkStore, SmallWorkRequest } from './store.ts';

export const DEFAULT_FALLBACK_PRODUCT_ID = 'fallback';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * The most requests one person may have that nobody has sized yet. Sized requests are not counted: there is no cap on how
 * many single-story requests may be in the backlog (process/small-work.md).
 */
export const MAX_UNSIZED_PER_PERSON = 200;
/** The same for the requests agents submitted for one product. */
export const MAX_UNSIZED_FROM_AGENTS = 1_000;

export interface SmallWorkInput {
  repo?: unknown;
  title?: unknown;
  body?: unknown;
}

export class SmallWorkError extends Error {
  readonly code: string;
  readonly errors: string[];
  constructor(code: string, errors: string[]) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
  }
}

export function validateSmallWorkInput(input: SmallWorkInput): string[] {
  const e: string[] = [];
  if (typeof input.repo !== 'string' || !REPO_RE.test(input.repo)) e.push('repo must be owner/name');
  if (typeof input.title !== 'string' || input.title.trim().length < 1) e.push('title is required');
  else if (input.title.trim().length > 200) e.push('title must be at most 200 characters');
  if (input.body !== undefined && typeof input.body !== 'string') e.push('body must be a string');
  else if (typeof input.body === 'string' && input.body.length > 8000) e.push('body must be at most 8000 characters');
  return e;
}

export interface TriageDeps {
  registry: ProductRegistry;
  store: InMemorySmallWorkStore;
  fallbackProductId?: string;
  newId?: () => string;
  /** The signed-in person submitting it, recorded on the request. */
  submittedBy?: string;
  /** Whether the caller may submit work for the product found. Default: yes. */
  mayUse?: (productId: string, source: 'registered' | 'fallback') => Promise<boolean>;
}

/** Look up the product for a repo. Throws SmallWorkError lookup_unavailable if the registry cannot be read. */
export async function resolveProductForRepo(
  registry: ProductRegistry,
  repo: string,
  fallbackProductId = DEFAULT_FALLBACK_PRODUCT_ID,
): Promise<{ productId: string; productSource: 'registered' | 'fallback' }> {
  let found: { productId: string } | null;
  try {
    found = await registry.productForRepo(repo);
  } catch {
    throw new SmallWorkError('lookup_unavailable', ['product registry lookup is unavailable']);
  }
  if (found) return { productId: found.productId, productSource: 'registered' };
  return { productId: fallbackProductId, productSource: 'fallback' };
}

export async function submitSmallWork(deps: TriageDeps, input: SmallWorkInput): Promise<SmallWorkRequest> {
  // Lengths first, so only text of an allowed length is scanned for secrets.
  const errors = validateSmallWorkInput(input);
  if (errors.length) throw new SmallWorkError('request_invalid', errors);
  assertNoSecrets(input);

  const repo = (input.repo as string).trim();
  const title = (input.title as string).trim();
  const body = typeof input.body === 'string' ? input.body : undefined;
  const fallbackProductId = deps.fallbackProductId ?? DEFAULT_FALLBACK_PRODUCT_ID;
  const resolved = await resolveProductForRepo(deps.registry, repo, fallbackProductId);

  if (deps.mayUse && !(await deps.mayUse(resolved.productId, resolved.productSource))) {
    throw new SmallWorkError('repo_not_registered', ['no product you can use claims that repo']);
  }

  const request: SmallWorkRequest = {
    id: (deps.newId ?? randomUUID)(),
    repo,
    title,
    productId: resolved.productId,
    productSource: resolved.productSource,
    status: 'triaged',
    inBacklog: true,
    createdAt: new Date().toISOString(),
  };
  if (body !== undefined) request.body = body;
  if (deps.submittedBy) request.submittedBy = deps.submittedBy;
  // Counted just before it is stored, so requests that arrive together are counted too.
  const unsized = deps.store.countUnsized((r) => (deps.submittedBy ? r.submittedBy === deps.submittedBy : !r.submittedBy && r.productId === resolved.productId));
  const most = deps.submittedBy ? MAX_UNSIZED_PER_PERSON : MAX_UNSIZED_FROM_AGENTS;
  if (unsized >= most) {
    throw new SmallWorkError('small_work_full', [`${deps.submittedBy ? 'You have' : 'This product has'} ${unsized} requests that Archie has not sized yet, the most there can be. Try again later, when he has sized some of them.`]);
  }
  return deps.store.put(request);
}

/**
 * Record Archie's size check on a triaged request.
 * A request that fits one story stays in the backlog as `sized`.
 * A request that is too big for one story is sent to grooming and stays in the backlog.
 * Idempotent: a request that already has a size check returns that record unchanged.
 * Does not start the work.
 */
export async function recordSizeCheck(
  store: InMemorySmallWorkStore,
  id: string,
  assessment: SizeAssessment,
): Promise<SmallWorkRequest> {
  assertNoSecrets(assessment);
  const existing = await store.get(id);
  if (!existing) throw new SmallWorkError('request_not_found', ['no request with that id']);
  if (existing.sizeCheck) return existing;

  let sizeCheck: SizeCheck;
  try {
    sizeCheck = checkSize(assessment);
  } catch (err) {
    const e = err as { code?: string; errors?: string[] };
    if (e.code === 'size_invalid') throw new SmallWorkError('size_invalid', e.errors ?? ['size assessment is invalid']);
    throw err;
  }

  const updated: SmallWorkRequest = {
    ...existing,
    sizeCheck,
    status: sizeCheck.fitsOneStory ? 'sized' : 'grooming',
    inBacklog: true,
  };
  delete updated.startCheck;
  return store.put(updated);
}

export interface StartDeps {
  store: InMemorySmallWorkStore;
  modules?: StartCheckModule[];
  productState?: ProductStartState;
}

/**
 * Flo runs the start check, then starts the work only when the check allows.
 * A refusal or a wait is recorded on the request and the work does not start.
 * Idempotent: a request that already started returns that record unchanged.
 * A waiting or refused request is checked again, so a lifted freeze or a later allow can start it.
 */
export async function startSmallWork(deps: StartDeps, id: string): Promise<SmallWorkRequest> {
  const existing = await deps.store.get(id);
  if (!existing) throw new SmallWorkError('request_not_found', ['no request with that id']);
  if (existing.status === 'started' && existing.startCheck?.verdict === 'allow') return existing;

  const startCheck = await runStartCheck(existing, {
    modules: deps.modules,
    productState: deps.productState,
  });

  if (startCheck.verdict === 'allow') {
    const started: SmallWorkRequest = {
      ...existing,
      startCheck,
      status: 'started',
      inBacklog: false,
      startedAt: startCheck.checkedAt,
    };
    return deps.store.put(started);
  }

  const held: SmallWorkRequest = {
    ...existing,
    startCheck,
    status: startCheck.verdict === 'wait' ? 'waiting' : 'refused',
    inBacklog: true,
  };
  delete held.startedAt;
  return deps.store.put(held);
}
