// Rev's reviews of epics, as Rev recorded them in the portal with its own service credential. A Ready check reads the
// review from here, not from the request, so nobody can hand in a review in Rev's name.

import { join } from 'node:path';
import { assertNoSecrets } from '../secrets/detect.ts';
import { KeptFileError, readKeptJson, writeKeptJson } from '../kept-file.ts';

export const EPIC_REVIEW_OUTCOMES = ['pass_to_approval', 'send_back', 'review_error', 'needs_human', 'not_ready'] as const;

export interface EpicReviewRecord {
  outcome: string;
  /** SHA-256 of the epic text that was reviewed, as skills/review computes it. */
  text_sha256: string;
  author: 'rev';
  recordedAt: string;
}

export class EpicReviewError extends Error {
  readonly code = 'epic_review_invalid';
  readonly errors: string[];
  constructor(errors: string[]) { super(`epic_review_invalid: ${errors.join('; ')}`); this.errors = errors; }
}

export class EpicReviewStore {
  private reviews = new Map<string, EpicReviewRecord>();
  private readonly file: string | null;

  /** With a folder, reviews are kept in <dir>/epic-reviews.json and survive a restart. */
  constructor(dir?: string) {
    this.file = dir ? join(dir, 'epic-reviews.json') : null;
    if (!this.file) return;
    const parsed = readKeptJson(this.file);
    if (parsed === undefined) return;
    const reviews = (parsed as { reviews?: unknown })?.reviews;
    if (!reviews || typeof reviews !== 'object' || Array.isArray(reviews)) throw new KeptFileError(this.file + ' does not hold a reviews object');
    for (const [key, r] of Object.entries(reviews as Record<string, EpicReviewRecord>)) {
      if (!r || typeof r.outcome !== 'string' || typeof r.text_sha256 !== 'string') throw new KeptFileError(this.file + ' holds an entry that is not an epic review');
      this.reviews.set(key, { ...r, author: 'rev' });
    }
  }

  get(productId: string, epicNumber: number): EpicReviewRecord | null {
    const r = this.reviews.get(`${productId}/${epicNumber}`);
    return r ? { ...r } : null;
  }

  put(productId: string, epicNumber: number, input: { outcome?: unknown; text_sha256?: unknown }): EpicReviewRecord {
    assertNoSecrets(input);
    const errors: string[] = [];
    if (!Number.isInteger(epicNumber) || epicNumber < 1) errors.push('the epic number must be a positive integer');
    if (!(EPIC_REVIEW_OUTCOMES as readonly unknown[]).includes(input.outcome)) errors.push(`outcome must be one of ${EPIC_REVIEW_OUTCOMES.join(', ')}`);
    if (typeof input.text_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.text_sha256)) errors.push('text_sha256 must be the SHA-256 of the reviewed epic text');
    if (errors.length) throw new EpicReviewError(errors);
    const record: EpicReviewRecord = {
      outcome: input.outcome as string, text_sha256: input.text_sha256 as string, author: 'rev', recordedAt: new Date().toISOString(),
    };
    const key = `${productId}/${epicNumber}`;
    const before = this.reviews.get(key);
    this.reviews.set(key, record);
    try {
      if (this.file) writeKeptJson(this.file, { reviews: Object.fromEntries(this.reviews) });
    } catch (err) {
      if (before) this.reviews.set(key, before); else this.reviews.delete(key);
      throw err;
    }
    return { ...record };
  }
}
