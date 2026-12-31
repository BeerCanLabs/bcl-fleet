// Route one harness event to the single-repo path it names.
// fleet-resumed starts a bounded recovery-scan; it does not walk the whole fleet in one wake.

import { DEFAULTS, type ProductConfig } from '../config/schema.ts';
import type { InMemoryProductRegistry } from '../registry/product.ts';
import type { FleetGitHub } from './github.ts';
import { reviewRound, storyStart, EventScopeError } from './paths.ts';
import { recoveryScan, type RecoveryRunResult } from './recovery.ts';
import type { RepoSettingsResolver } from './settings.ts';

export interface FleetEvent {
  type: string;
  product?: string;
  repo?: string;
  pr?: number;
  issue?: number;
  cursor?: string;
  limit?: number;
}

export interface DispatchResult {
  handled: string;
  recovery?: RecoveryRunResult;
}

const SINGLE_REPO_EVENTS = new Set([
  'story-ready',
  'pr-opened',
  'pr-updated',
  'review-requested',
  'check-completed',
  'review-outcome',
  'pr-comment',
  'helper-ended',
  'coder-ended',
  'deploy-completed',
  'deploy-failed',
  'checks-failed',
  'epic-map-changed',
  'epic-map-approved',
  'phase-start',
  'phase-end',
]);

export async function dispatchEvent(
  deps: {
    registry: InMemoryProductRegistry;
    settings: RepoSettingsResolver;
    github: FleetGitHub;
    recoveryConfig?: Pick<ProductConfig, 'recovery'>;
  },
  event: FleetEvent,
): Promise<DispatchResult> {
  if (event.type === 'fleet-paused') return { handled: 'fleet-paused' };
  if (event.type === 'fleet-resumed' || event.type === 'recovery-scan') {
    const base = deps.recoveryConfig ?? DEFAULTS;
    const products = event.limit
      ? Math.min(base.recovery.products_per_run, event.limit)
      : base.recovery.products_per_run;
    const recovery = await recoveryScan(
      deps.registry,
      deps.github,
      { recovery: { ...base.recovery, products_per_run: products } },
      { after: event.cursor },
    );
    return { handled: event.type, recovery };
  }
  if (!SINGLE_REPO_EVENTS.has(event.type)) throw new EventScopeError(`unknown event ${event.type}`);
  if (!event.repo) throw new EventScopeError(`${event.type} must name one repo`);

  if (event.type === 'story-ready') {
    await storyStart(deps.settings, deps.github, event);
    return { handled: 'story-ready' };
  }
  if (event.type === 'review-requested' || event.type === 'pr-opened' || event.type === 'pr-updated') {
    await reviewRound(deps.settings, deps.github, event);
    return { handled: event.type };
  }
  // Other single-repo events still resolve settings for the named repo only.
  const resolved = await deps.settings.settingsForRepo(event.repo);
  if (!resolved) throw new EventScopeError(`repo_not_registered: ${event.repo}`);
  return { handled: event.type };
}
