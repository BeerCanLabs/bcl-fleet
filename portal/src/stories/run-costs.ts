// What each finished run cost: one row per run, whether or not the optional cost module is on. The budgets are counted
// from these rows (budget.ts), and with the cost module on the same rows are its charges (modules/cost/charges.ts).
// Kept in memory, or in <dataDir>/run-costs.json so a portal restart keeps them.

import { join } from 'node:path';
import { ChangeQueue, writeDataFile } from '../data-folder-write.ts';
import { KeptFileError, readKeptJson } from '../kept-file.ts';
import { assertNoSecrets } from '../secrets/detect.ts';

export const COST_AGENTS = ['flow', 'archie', 'cody', 'rev', 'juror', 'tessa', 'thanos', 'finley'] as const;
export type CostAgent = (typeof COST_AGENTS)[number];

export interface RunCost {
  runId: string;
  productId: string;
  costUsd: number;
  chargedAt: string;
  /** Set when the cost module charged the run to a cost center. */
  costCenter?: string;
  biller?: string;
  agent?: CostAgent;
  /** The phase issue's number. */
  phase?: number;
  story?: string;
  round?: number;
  /** Set when the cost was read from the factory's ledger: `so-far` while the run may still spend. */
  factory?: 'so-far' | 'final';
}

export class RunCostStore {
  private rows = new Map<string, RunCost>();
  private readonly changes = new ChangeQueue();

  /**
   * Sets what the factory says a run cost so far, in the run's one row. A charge that was made stays as it was made. What
   * the row says about the run's phase, story and round stays; gaps are filled.
   */
  measure(row: RunCost): Promise<RunCost> {
    assertNoSecrets(row);
    return this.changes.run(async () => {
      const known = this.rows.get(row.runId);
      if (known && known.productId !== row.productId) return structuredClone(known);
      const next: RunCost = known ? { ...row, ...known, ...(known.costCenter ? {} : { costUsd: row.costUsd }), factory: row.factory } : structuredClone(row);
      if (known && JSON.stringify(next) === JSON.stringify(known)) return structuredClone(known);
      const rows = new Map(this.rows).set(row.runId, next);
      await this.save(rows);
      this.rows = rows;
      return structuredClone(next);
    });
  }

  /**
   * Records a run once: a run already recorded keeps its row. Only a phase, or a cost center and its biller, that it did
   * not have yet are added. A row counts once it is saved.
   */
  record<T extends RunCost>(row: T): Promise<T> {
    assertNoSecrets(row);
    return this.changes.run(async () => {
      const known = this.rows.get(row.runId);
      const next: RunCost = known ? { ...known } : structuredClone(row);
      if (known) {
        if (known.productId !== row.productId) return structuredClone(known) as T;
        if (!known.costCenter && row.costCenter) Object.assign(next, { costCenter: row.costCenter, biller: row.biller });
        if (known.phase === undefined && row.phase !== undefined) next.phase = row.phase;
        // The factory knows what a run cost, and an agent knows what it was for.
        if (known.factory) for (const field of ['story', 'round'] as const) if (known[field] === undefined && row[field] !== undefined) Object.assign(next, { [field]: row[field] });
        if (next.costCenter === known.costCenter && next.phase === known.phase && next.story === known.story && next.round === known.round) return structuredClone(known) as T;
      }
      const rows = new Map(this.rows).set(row.runId, next);
      await this.save(rows);
      this.rows = rows;
      return structuredClone(next) as T;
    });
  }

  async getByRunId<T extends RunCost = RunCost>(runId: string): Promise<T | null> {
    const row = this.rows.get(runId);
    return row ? structuredClone(row) as T : null;
  }

  async listByCostCenter<T extends RunCost = RunCost>(costCenter: string): Promise<T[]> {
    return this.pick((r) => r.costCenter === costCenter) as T[];
  }

  listByProduct(productId: string): RunCost[] {
    return this.pick((r) => r.productId === productId);
  }

  private pick(keep: (r: RunCost) => boolean): RunCost[] {
    return structuredClone([...this.rows.values()].filter(keep));
  }

  protected load(rows: RunCost[]): void { this.rows = new Map(rows.map((r) => [r.runId, r])); }
  protected async save(_rows: Map<string, RunCost>): Promise<void> { /* in memory only */ }
}

const isRow = (v: unknown): v is RunCost => {
  const r = v as RunCost | null;
  return Boolean(r) && typeof r === 'object' && typeof r!.runId === 'string' && typeof r!.productId === 'string'
    && typeof r!.chargedAt === 'string' && Number.isFinite(r!.costUsd) && r!.costUsd >= 0;
};

/** A file the portal cannot read stops the start and is left unchanged, so a spent budget never looks unspent. */
export class FileRunCostStore extends RunCostStore {
  private readonly file: string;

  constructor(dir: string) {
    super();
    this.file = join(dir, 'run-costs.json');
    const kept = readKeptJson(this.file);
    if (kept === undefined) return;
    const runs = (kept as { runs?: unknown } | null)?.runs;
    if (!Array.isArray(runs) || !runs.every(isRow)) throw new KeptFileError(this.file + ' does not hold a list of run costs');
    this.load(runs);
  }

  protected override async save(rows: Map<string, RunCost>): Promise<void> {
    // One row per line: small on disk, and still readable.
    await writeDataFile(this.file, `{"runs":[\n${[...rows.values()].map((r) => JSON.stringify(r)).join(',\n')}\n]}\n`);
  }
}
