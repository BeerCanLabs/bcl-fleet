// Start a review round from the product's resolved quality settings.
// Juror count, juror model tier and retry loop count come only from that product's
// configuration (portal overrides on shipped defaults). The round records the
// settings version it used. This module does not run jurors or synthesize findings.

import type { ModelTier } from './schema.ts';
import { type DiffStats, type ReviewPlan, reviewPlan } from './review-plan.ts';
import type { ConfigResolver } from './store.ts';

export interface QualitySettings {
  juror_count: number;
  juror_model_tier: ModelTier;
  max_retry_loops: number;
}

export interface ReviewRoundRecord {
  product_id: string;
  round: number;
  /** Portal settings version; 0 means the product still uses shipped defaults. */
  config_version: number;
  config_source: 'portal' | 'last-resolved';
  juror_count: number;
  juror_model_tier: ModelTier;
  max_retry_loops: number;
  plan: ReviewPlan;
}

export function qualitySettingsFrom(config: { review: QualitySettings }): QualitySettings {
  return {
    juror_count: config.review.juror_count,
    juror_model_tier: config.review.juror_model_tier,
    max_retry_loops: config.review.max_retry_loops,
  };
}

/** Resolve this product's settings now, plan the round from them, and record the version used. */
export async function startReviewRound(
  resolver: ConfigResolver,
  productId: string,
  diff: DiffStats,
  round = 1,
): Promise<ReviewRoundRecord> {
  const resolved = await resolver.resolve(productId);
  const settings = qualitySettingsFrom(resolved.config);
  return {
    product_id: productId,
    round,
    config_version: resolved.version,
    config_source: resolved.source,
    juror_count: settings.juror_count,
    juror_model_tier: settings.juror_model_tier,
    max_retry_loops: settings.max_retry_loops,
    plan: reviewPlan(resolved.config, diff),
  };
}
