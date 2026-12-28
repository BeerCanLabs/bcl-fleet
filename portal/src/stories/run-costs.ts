// What each finished run cost: one row per run, whether or not the optional cost module is on. The budgets are counted
// from these rows (budget.ts), and with the cost module on the same rows are its charges (modules/cost/charges.ts).
// Kept in memory, or in <dataDir>/run-costs.json so a portal restart keeps them.

import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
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
  /** The run it helped, or whose helper's end woke it: the same work. */
  parent?: string;
  /** What the portal took from the run it belongs to or the work in progress, because nobody said it. */
  guessed?: Guessed[];
}

const WHAT_FOR = ['story', 'phase', 'round'] as const;
type Guessed = 'productId' | (typeof WHAT_FOR)[number];
export type RunGuess = Pick<RunCost, 'story' | 'phase' | 'round'> & { productId?: boolean };

function withGuessed({ guessed: _was, ...row }: RunCost, guessed: ReadonlySet<Guessed>): RunCost {
  return guessed.size ? { ...row, guessed: [...guessed].sort() } : row;
}

/** The row with what is given in the place of gaps and guesses. `asGuess`: it is itself a guess. */
function fill(row: RunCost, place: Pick<RunCost, 'story' | 'phase' | 'round'>, asGuess: boolean): RunCost {
  const guessed = new Set(row.guessed);
  const next = { ...row };
  for (const field of WHAT_FOR) {
    if (place[field] === undefined || (row[field] !== undefined && !guessed.has(field))) continue;
    Object.assign(next, { [field]: place[field] });
    if (asGuess) guessed.add(field); else guessed.delete(field);
  }
  if (!asGuess) guessed.delete('productId');
  return withGuessed(next, guessed);
}

export class RunCostStore {
  private rows = new Map<string, RunCost>();
  private readonly changes = new ChangeQueue();

  /**
   * Sets what the factory says a run cost so far, in the run's one row, also when it was reported or charged before. The
   * amount is never refused. What somebody said the run was for stays; `guess` fills what nobody said. A row whose product
   * was only a guess moves to the product the run turned out to be for, until it is charged.
   */
  async measure(row: RunCost, guess: RunGuess = {}): Promise<RunCost> {
    const before = this.rows.get(row.runId)?.productId;
    const now = await this.change(row.runId, (known) => {
      const moved = known && known.productId !== row.productId && known.guessed?.includes('productId') && !known.costCenter;
      const { chargedAt: _at, ...fresh } = row;
      const next: RunCost = known && !moved ? { ...fresh, ...known, costUsd: row.costUsd, factory: row.factory } : { ...row };
      const guessed = new Set(next.guessed);
      if ((!known || moved) && guess.productId) guessed.add('productId');
      if (next.productId === row.productId) {
        for (const field of WHAT_FOR) {
          if (next[field] !== undefined || guess[field] === undefined) continue;
          Object.assign(next, { [field]: guess[field] });
          guessed.add(field);
        }
      }
      return withGuessed(next, guessed);
    });
    if (before !== undefined && before !== now.productId) await this.follow(now);
    return now;
  }

  /**
   * What an agent says a recorded run was for: it fills gaps and replaces guesses, and never changes the cost. The runs that
   * did the same work, such as the jurors of a run of Rev, follow it where nobody said otherwise.
   */
  async describe(runId: string, place: Pick<RunCost, 'story' | 'phase' | 'round'>): Promise<RunCost | null> {
    if (!this.rows.has(runId)) return null;
    const said = await this.change(runId, (known) => fill(known!, place, false));
    await this.follow(said);
    return said;
  }

  /** The runs that did the same work as `run` take over its product and what it was for, where that was only a guess and not charged. */
  private async follow(run: RunCost): Promise<void> {
    const todo = [run];
    for (let of = todo.shift(); of; of = todo.shift()) {
      const { story, phase, round, productId } = of;
      for (const row of [...this.rows.values()].filter((r) => r.parent === of!.runId)) {
        const next = await this.change(row.runId, (known) => {
          if (known!.productId === productId) return fill(known!, { story, phase, round }, true);
          if (!known!.guessed?.includes('productId') || known!.costCenter) return known!;
          const { story: _s, phase: _p, round: _r, guessed: _g, ...rest } = known!;
          return fill({ ...rest, productId, guessed: ['productId'] }, { story, phase, round }, true);
        });
        if (!isDeepStrictEqual(next, row)) todo.push(next);
      }
    }
  }

  private change(runId: string, make: (known: RunCost | undefined) => RunCost): Promise<RunCost> {
    return this.changes.run(async () => {
      const known = this.rows.get(runId);
      const next = make(known);
      assertNoSecrets(next);
      if (known && isDeepStrictEqual(next, known)) return structuredClone(known);
      const rows = new Map(this.rows).set(runId, structuredClone(next));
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
        if (next.costCenter === known.costCenter && next.phase === known.phase) return structuredClone(known) as T;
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
