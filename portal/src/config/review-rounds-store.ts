// Review rounds started for a product, kept in memory, or in the portal data folder so they survive a restart
// (docs/guided-setup.md, "Deploy freezes, small-work requests and review rounds survive a portal restart").

import { join } from 'node:path';
import { assertNoSecrets } from '../secrets/detect.ts';
import { KeptFileError, readKeptJson, writeKeptJson } from '../kept-file.ts';
import type { ReviewRoundRecord } from './review-round.ts';

export class InMemoryReviewRoundStore {
  protected rounds = new Map<string, ReviewRoundRecord[]>();

  history(productId: string): ReviewRoundRecord[] {
    return [...(this.rounds.get(productId) ?? [])];
  }

  add(productId: string, record: ReviewRoundRecord): void {
    const history = this.rounds.get(productId) ?? [];
    history.push(record);
    this.rounds.set(productId, history);
  }
}

/**
 * Review rounds kept in <dataDir>/review-rounds.json, so they survive a portal restart. A round counts only when it is
 * written; if the write fails, it is removed again and the error is thrown.
 */
export class FileReviewRoundStore extends InMemoryReviewRoundStore {
  private readonly file: string;

  constructor(dir: string) {
    super();
    this.file = join(dir, 'review-rounds.json');
    const parsed = readKeptJson(this.file);
    if (parsed === undefined) return;
    const products = (parsed as { products?: unknown })?.products;
    if (!products || typeof products !== 'object' || Array.isArray(products)) {
      throw new KeptFileError(this.file + ' does not hold a products object');
    }
    for (const [productId, list] of Object.entries(products as Record<string, unknown>)) {
      if (!Array.isArray(list) || !list.every((r) => r && typeof r === 'object' && typeof (r as ReviewRoundRecord).round === 'number')) {
        throw new KeptFileError(this.file + ' holds an entry for ' + productId + ' that is not a list of review rounds');
      }
      this.rounds.set(productId, [...(list as ReviewRoundRecord[])]);
    }
    try {
      assertNoSecrets(parsed);
    } catch (err) {
      throw new KeptFileError(this.file + ' holds something the portal would not have written: ' + (err as Error).message);
    }
  }

  override add(productId: string, record: ReviewRoundRecord): void {
    const before = new Map([...this.rounds].map(([k, v]) => [k, [...v]]));
    super.add(productId, record);
    try {
      const products: Record<string, ReviewRoundRecord[]> = {};
      for (const id of [...this.rounds.keys()].sort()) products[id] = this.rounds.get(id)!;
      writeKeptJson(this.file, { products });
    } catch (err) {
      this.rounds = before;
      throw err;
    }
  }
}
