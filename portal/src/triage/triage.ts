// Deterministic triage for ad hoc small work: find the product from the repo and record it.
// Size check and start check are later slices and are not performed here.

import { randomUUID } from 'node:crypto';
import type { ProductRegistry } from '../../../access/interface.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import type { InMemorySmallWorkStore, SmallWorkRequest } from './store.ts';

export const DEFAULT_FALLBACK_PRODUCT_ID = 'fallback';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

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
  assertNoSecrets(input);
  const errors = validateSmallWorkInput(input);
  if (errors.length) throw new SmallWorkError('request_invalid', errors);

  const repo = (input.repo as string).trim();
  const title = (input.title as string).trim();
  const body = typeof input.body === 'string' ? input.body : undefined;
  const fallbackProductId = deps.fallbackProductId ?? DEFAULT_FALLBACK_PRODUCT_ID;
  const resolved = await resolveProductForRepo(deps.registry, repo, fallbackProductId);

  const request: SmallWorkRequest = {
    id: (deps.newId ?? randomUUID)(),
    repo,
    title,
    productId: resolved.productId,
    productSource: resolved.productSource,
    status: 'triaged',
    createdAt: new Date().toISOString(),
  };
  if (body !== undefined) request.body = body;
  return deps.store.put(request);
}
