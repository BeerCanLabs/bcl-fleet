// Per-product start state used by Flow's start check. A deploy freeze holds new small work.

import { join } from 'node:path';
import { assertNoSecrets } from '../secrets/detect.ts';
import { KeptFileError, readKeptJson, writeKeptJson } from '../kept-file.ts';

export class InMemoryProductStartState {
  protected frozen = new Set<string>();

  setDeployFreeze(productId: string, frozen: boolean): { productId: string; deployFreeze: boolean } {
    const id = productId.trim();
    if (frozen) this.frozen.add(id);
    else this.frozen.delete(id);
    return { productId: id, deployFreeze: frozen };
  }

  isDeployFrozen(productId: string): boolean {
    return this.frozen.has(productId);
  }

  get(productId: string): { productId: string; deployFreeze: boolean } {
    return { productId, deployFreeze: this.isDeployFrozen(productId) };
  }
}

/**
 * Deploy freezes kept in <dataDir>/deploy-freezes.json, so they survive a portal restart. A change counts only when it
 * is written; if the write fails, the change is undone in memory and the error is thrown.
 */
export class FileProductStartState extends InMemoryProductStartState {
  private readonly file: string;

  constructor(dir: string) {
    super();
    this.file = join(dir, 'deploy-freezes.json');
    const parsed = readKeptJson(this.file);
    if (parsed === undefined) return;
    const frozen = (parsed as { frozen?: unknown })?.frozen;
    if (!Array.isArray(frozen) || !frozen.every((id) => typeof id === 'string' && id.length > 0)) {
      throw new KeptFileError(this.file + ' does not hold a list of frozen product ids');
    }
    try {
      assertNoSecrets(parsed);
    } catch (err) {
      throw new KeptFileError(this.file + ' holds something the portal would not have written: ' + (err as Error).message);
    }
    for (const id of frozen as string[]) this.frozen.add(id);
  }

  override setDeployFreeze(productId: string, frozen: boolean): { productId: string; deployFreeze: boolean } {
    const before = new Set(this.frozen);
    const result = super.setDeployFreeze(productId, frozen);
    try {
      writeKeptJson(this.file, { frozen: [...this.frozen].sort() });
    } catch (err) {
      this.frozen = before;
      throw err;
    }
    return result;
  }
}
