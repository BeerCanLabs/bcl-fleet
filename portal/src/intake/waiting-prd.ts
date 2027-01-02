// A PRD given when a product is made, kept until the product's repo is ready. The portal then sends it to Archie by itself,
// once, as the person who gave it (docs/guided-setup.md, "One page makes a product").

import { join } from 'node:path';
import { readKeptJson, writeKeptJson } from '../kept-file.ts';
import type { PrdFileNote } from './prd-file.ts';

export interface WaitingPrd {
  productId: string;
  /** The text that Archie gets. A file is read when it is given, so that what is wrong with it is said then. */
  prd: string;
  file?: PrdFileNote;
  by: string;
  at: string;
  /** Why sending it did not work. Then it waits for a person to press Send. */
  problem?: string;
}

export class WaitingPrdStore {
  private readonly kept = new Map<string, WaitingPrd>();
  private readonly file?: string;

  constructor(opts: { dataDir?: string | undefined } = {}) {
    if (!opts.dataDir) return;
    this.file = join(opts.dataDir, 'waiting-prds.json');
    for (const w of (readKeptJson(this.file) as { waiting?: WaitingPrd[] } | undefined)?.waiting ?? []) this.kept.set(w.productId, w);
  }

  private save(): void {
    if (this.file) writeKeptJson(this.file, { waiting: [...this.kept.values()] });
  }

  get(productId: string): WaitingPrd | null { return this.kept.get(productId) ?? null; }
  list(): WaitingPrd[] { return [...this.kept.values()]; }
  put(w: WaitingPrd): void { this.kept.set(w.productId, w); this.save(); }
  remove(productId: string): void { if (this.kept.delete(productId)) this.save(); }
}
