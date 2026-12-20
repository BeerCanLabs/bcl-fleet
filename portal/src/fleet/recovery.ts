// Recovery after un-pause: one bounded, resumable pass. Each run touches at most
// recovery.products_per_run products and lists open PRs only in those products' repos.

import type { ProductConfig } from '../config/schema.ts';
import type { InMemoryProductRegistry } from '../registry/product.ts';
import type { FleetGitHub, PullSummary } from './github.ts';

export interface RecoveryCursor {
  /** Last product id finished; empty or omitted starts at the beginning. */
  after?: string;
}

export interface RecoveryRunResult {
  productsTouched: string[];
  reposTouched: string[];
  pulls: Array<{ repo: string; pulls: PullSummary[] }>;
  nextCursor: string | null;
  done: boolean;
}

export async function recoveryScan(
  registry: InMemoryProductRegistry,
  github: FleetGitHub,
  config: Pick<ProductConfig, 'recovery'>,
  cursor: RecoveryCursor = {},
): Promise<RecoveryRunResult> {
  const ids = await registry.listIds();
  const start = cursor.after ? ids.indexOf(cursor.after) + 1 : 0;
  const from = start < 0 ? 0 : start;
  const slice = ids.slice(from, from + config.recovery.products_per_run);
  const productsTouched: string[] = [];
  const reposTouched: string[] = [];
  const pulls: Array<{ repo: string; pulls: PullSummary[] }> = [];

  for (const productId of slice) {
    const product = await registry.get(productId);
    if (!product) continue;
    productsTouched.push(productId);
    for (const repo of product.repos) {
      reposTouched.push(repo);
      pulls.push({ repo, pulls: await github.listOpenPulls(repo, config.recovery.prs_per_repo) });
    }
  }

  const last = productsTouched.at(-1) ?? cursor.after ?? null;
  const done = from + slice.length >= ids.length;
  return {
    productsTouched,
    reposTouched,
    pulls,
    nextCursor: done ? null : last,
    done,
  };
}

/** Drive recovery to completion by resuming from the returned cursor. Used by tests, not by a single wake. */
export async function recoveryScanAll(
  registry: InMemoryProductRegistry,
  github: FleetGitHub,
  config: Pick<ProductConfig, 'recovery'>,
): Promise<RecoveryRunResult[]> {
  const runs: RecoveryRunResult[] = [];
  let cursor: RecoveryCursor = {};
  for (;;) {
    const run = await recoveryScan(registry, github, config, cursor);
    runs.push(run);
    if (run.done) return runs;
    cursor = { after: run.nextCursor ?? undefined };
  }
}
