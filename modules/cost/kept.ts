// The cost module's own records in the portal's data folder, so billing approvals, cost approvals and estimates survive a
// restart. The charges themselves are the portal's run costs (portal/src/stories/run-costs.ts).

import { join } from 'node:path';
import { ChangeQueue, writeDataFile } from '../../portal/src/data-folder-write.ts';
import { KeptFileError, readKeptJson } from '../../portal/src/kept-file.ts';
import { assertNoSecrets } from '../../portal/src/secrets/detect.ts';
import { InMemoryBillingStore, type BillingRecord, type CostApproval, type ProductWorkState, type StartedWork } from './billing.ts';
import { InMemoryEstimateStore, type CostEstimate } from './estimates.ts';

/** Named lists of records in one file. A file that cannot be read stops the start and is left unchanged. */
class KeptLists<T extends Record<string, unknown>> {
  private readonly file: string;
  private readonly changes = new ChangeQueue();
  private lists: { [K in keyof T]: Map<string, T[K]> };

  constructor(file: string, names: Array<keyof T & string>) {
    this.file = file;
    const kept = readKeptJson(file);
    const lists: Record<string, Map<string, unknown>> = {};
    for (const name of names) {
      const entries = kept === undefined ? [] : (kept as Record<string, unknown> | null)?.[name];
      if (!Array.isArray(entries) || !entries.every((e) => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && e[1] && typeof e[1] === 'object')) {
        throw new KeptFileError(`${file} does not hold a list of ${name}`);
      }
      lists[name] = new Map(entries as Array<[string, unknown]>);
    }
    try {
      assertNoSecrets(kept);
    } catch (err) {
      throw new KeptFileError(file + ' holds something the portal would not have written: ' + (err as Error).message);
    }
    this.lists = lists as { [K in keyof T]: Map<string, T[K]> };
  }

  values<K extends keyof T>(name: K): Array<T[K]> { return structuredClone([...this.lists[name].values()]); }

  /** Writes the record, then calls `apply`, so nothing counts before it is saved. */
  put<K extends keyof T, R>(name: K, key: string, record: T[K], apply: () => Promise<R>): Promise<R> {
    return this.changes.run(async () => {
      assertNoSecrets(record);
      const lists = { ...this.lists, [name]: new Map(this.lists[name]).set(key, structuredClone(record)) };
      const out = Object.fromEntries(Object.entries(lists).map(([n, m]) => [n, [...(m as Map<string, unknown>)]]));
      await writeDataFile(this.file, JSON.stringify(out, null, 2) + '\n');
      this.lists = lists;
      return apply();
    });
  }
}

type BillingLists = { billing: BillingRecord; work: ProductWorkState; runs: StartedWork; costs: CostApproval };

/** Billing approvals, product activation, started runs and cost approvals in <dataDir>/billing.json. */
export class FileBillingStore extends InMemoryBillingStore {
  private readonly kept: KeptLists<BillingLists>;

  constructor(dir: string) {
    super();
    this.kept = new KeptLists<BillingLists>(join(dir, 'billing.json'), ['billing', 'work', 'runs', 'costs']);
    for (const r of this.kept.values('billing')) void super.putBilling(r);
    for (const r of this.kept.values('work')) void super.putWork(r);
    for (const r of this.kept.values('runs')) void super.putRun(r);
    for (const r of this.kept.values('costs')) void super.putCostApproval(r);
  }

  override putBilling(r: BillingRecord): Promise<BillingRecord> { return this.kept.put('billing', r.productId, r, () => super.putBilling(r)); }
  override putWork(r: ProductWorkState): Promise<ProductWorkState> { return this.kept.put('work', r.productId, r, () => super.putWork(r)); }
  override putRun(r: StartedWork): Promise<StartedWork> { return this.kept.put('runs', r.runId, r, () => super.putRun(r)); }
  override putCostApproval(r: CostApproval): Promise<CostApproval> { return this.kept.put('costs', r.runId, r, () => super.putCostApproval(r)); }
}

/** Every estimate asked for, in <dataDir>/estimates.json. */
export class FileEstimateStore extends InMemoryEstimateStore {
  private readonly kept: KeptLists<{ estimates: CostEstimate }>;

  constructor(dir: string) {
    super();
    this.kept = new KeptLists<{ estimates: CostEstimate }>(join(dir, 'estimates.json'), ['estimates']);
    for (const e of this.kept.values('estimates')) void super.put(e);
  }

  override put(e: CostEstimate): Promise<CostEstimate> { return this.kept.put('estimates', e.estimateId, e, () => super.put(e)); }
}
