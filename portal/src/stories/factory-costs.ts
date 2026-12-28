// What each run of the fleet cost, read from the factory's own ledger, so a budget does not depend on what Flo reports
// (process/cost.md, docs/flow-handoff.md, section 7). The ledger has a row for each model call with its run and its
// price. A run's cost is the sum of its rows, read again and set, never added to what is stored, so nothing counts twice.
//
// The factory does not know products. A run belongs to the product it asked the portal about (the factory signs which run
// is calling), else to the product of the run that woke it or that it helps. A run with neither is logged, not guessed.

import { join } from 'node:path';
import { ChangeQueue, writeDataFile } from '../data-folder-write.ts';
import { KeptFileError, readKeptJson } from '../kept-file.ts';
import { rec, type FactoryAnswer } from '../setup/factory-client.ts';
import { roleAgentsFrom } from '../setup/factory-prices.ts';
import type { CostAgent } from './run-costs.ts';

/** What is known about a run that is not settled yet. */
export interface OpenRun {
  runId: string;
  /** The first time it was seen, by the portal's clock. */
  at: string;
  /** Its agent on the factory, once a ledger row named it. */
  agentId?: string;
  parentRunId?: string;
  productId?: string;
  story?: string;
  phase?: number;
  round?: number;
}

export type RunPlace = Pick<OpenRun, 'productId' | 'story' | 'phase' | 'round'>;

export interface MeasuredRun extends RunPlace {
  runId: string;
  productId: string;
  agent: CostAgent;
  costUsd: number;
  /** The run has ended and its last call is in: this is what it cost. */
  final: boolean;
}

export interface FactoryCostsOptions {
  /** Reads one factory address with the portal's own token; null when the factory did not answer. */
  read: (path: string) => Promise<FactoryAnswer | null>;
  canRead: () => boolean;
  /** The installed fleet agents' ids and what each is. */
  agents: ReadonlyMap<string, CostAgent>;
  /** The product and phase of a run that is known elsewhere: started by the portal, or recorded before. */
  known: (runId: string) => Promise<RunPlace | null>;
  /** Stores a run's cost so far. Called again with the same amount changes nothing. */
  record: (run: MeasuredRun) => Promise<void>;
  log?: (line: string) => void;
  now?: () => number;
  /** Keeps the open runs in <dir>/open-runs.json. In memory without it. */
  dir?: string;
}

/** The installed fleet agents, from the company the install names. Finley works for the whole factory, so his runs are not read. */
export function costAgentsFrom(env: Record<string, string | undefined>): Map<string, CostAgent> {
  const r = roleAgentsFrom(env);
  return new Map(r ? [[r.conductor!, 'flow'], [r.chiefArchitect!, 'archie'], [r.coder!, 'cody'], [r.reviewer!, 'rev'], [r.qa!, 'tessa'], [r.opsLeader!, 'thanos']] : []);
}

const ENDED = new Set(['DONE', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'PRE_FLIGHT_MISSING_SECRET']);
/** A run's last model calls can reach the ledger just after it ended. */
export const SETTLE_MS = 2 * 60_000;
/** How long a run that ended is kept while nothing says which product it was for. */
const UNPLACED_MS = 60 * 60_000;
/** Runs the factory never named again. */
const FORGET_MS = 3 * 24 * 60 * 60_000;
/** Each read starts a little before the last one ended, so a row written meanwhile is not missed. */
const OVERLAP_MS = 5 * 60_000;
const PAGE = 1_000;
const RUN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

class Unreadable extends Error {}

export class FactoryCosts {
  private readonly o: FactoryCostsOptions;
  private readonly now: () => number;
  private readonly file?: string;
  private readonly changes = new ChangeQueue();
  private open = new Map<string, OpenRun>();
  /** Runs settled since the start, so the overlap does not open them again. */
  private readonly settled = new Set<string>();
  private since: number;
  private said = '';
  private works = false;

  constructor(o: FactoryCostsOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.since = this.now();
    if (!o.dir) return;
    this.file = join(o.dir, 'open-runs.json');
    const kept = readKeptJson(this.file);
    if (kept === undefined) return;
    const { since, runs } = rec(kept);
    if (typeof since !== 'number' || !Array.isArray(runs) || !runs.every((r) => typeof rec(r).runId === 'string' && typeof rec(r).at === 'string')) throw new KeptFileError(this.file + ' does not hold a list of open runs');
    this.open = new Map((runs as OpenRun[]).map((r) => [r.runId, r]));
    // The factory does not answer for a range without end, and what is older than the open runs was read before.
    this.since = Math.max(since, this.now() - 7 * 24 * 60 * 60_000);
  }

  /** Whether the last read worked, so what an agent reports about a cost is not needed. */
  get reading(): boolean { return this.works && this.o.canRead(); }

  /**
   * A run asked about a product, or an agent said what a run was for. What is known already stays; only gaps are filled.
   * False: its cost is not read any more.
   */
  async seen(runId: string, place: RunPlace): Promise<boolean> {
    if (!RUN.test(runId) || this.settled.has(runId)) return false;
    const was = this.open.get(runId);
    const next: OpenRun = { ...place, ...(was ?? { runId, at: new Date(this.now()).toISOString() }) };
    if (was && Object.keys(next).length === Object.keys(was).length) return true;
    this.open.set(runId, next);
    await this.save();
    return true;
  }

  /** One read of what the fleet's runs cost since the last one. Says once when it cannot be read. */
  async check(): Promise<void> {
    if (!this.o.canRead()) return;
    const from = this.now();
    try {
      await this.readNewCalls();
      for (const run of [...this.open.values()]) await this.measure(run);
      this.since = from;
      this.works = true;
      this.say('');
      await this.save();
    } catch (e) {
      if (!(e instanceof Unreadable)) throw e;
      this.works = false;
      this.say(`Run costs: ${e.message}, so budgets count only what Flo reports`);
    }
  }

  /** Notes each run of the fleet that made a model call since the last read. */
  private async readNewCalls(): Promise<void> {
    const from = new Date(this.since - OVERLAP_MS).toISOString();
    for (let offset = 0; ; offset += PAGE) {
      const rows = await this.list(`/api/v1/ledger?from=${encodeURIComponent(from)}&limit=${PAGE}&offset=${offset}`, 'the ledger');
      for (const row of rows) {
        const { runId, agentId, parentRunId } = row;
        if (row.type !== 'llm' || typeof runId !== 'string' || typeof agentId !== 'string' || !this.agentOf(row) || this.settled.has(runId)) continue;
        const was = this.open.get(runId) ?? { runId, at: String(row.timestamp ?? new Date(this.now()).toISOString()) };
        this.open.set(runId, { ...was, agentId, ...(typeof parentRunId === 'string' ? { parentRunId } : {}) });
        // The run that was helped is known by its own calls, or by its id alone.
        if (typeof parentRunId === 'string' && !this.settled.has(parentRunId) && !this.open.has(parentRunId)) this.open.set(parentRunId, { runId: parentRunId, at: was.at });
      }
      if (rows.length < PAGE) return;
    }
  }

  /** Which fleet agent a ledger row is for. A juror is a helper of Rev's; any other helper counts as the agent it helps. */
  private agentOf(row: Record<string, unknown>): CostAgent | undefined {
    const own = this.o.agents.get(String(row.agentId));
    if (own || typeof row.parentAgentId !== 'string') return own;
    const parent = this.o.agents.get(row.parentAgentId);
    return parent === 'rev' && String(row.agentId).startsWith(row.parentAgentId.replace(/rev$/, 'juror') + '.') ? 'juror' : parent;
  }

  private async measure(run: OpenRun): Promise<void> {
    const forget = () => { this.open.delete(run.runId); this.settled.add(run.runId); };
    const answer = await this.o.read(`/api/v1/runs/${encodeURIComponent(run.runId)}`);
    if (answer?.status === 404) {
      if (this.now() - Date.parse(run.at) > FORGET_MS) forget();
      return;
    }
    if (answer?.status !== 200) throw this.unreadable('a run', answer);
    const live = rec(answer.body);
    const ended = ENDED.has(String(live.state));
    const idle = this.now() - Date.parse(String(live.updatedAt ?? run.at));
    const agentId = run.agentId ?? String(live.agentId ?? '');
    const rows = (await this.list(`/api/v1/ledger?agent=${encodeURIComponent(agentId)}&from=${encodeURIComponent(String(live.createdAt ?? run.at))}`, 'the ledger'))
      .filter((r) => r.runId === run.runId && r.type === 'llm');
    const costUsd = Math.round(rows.reduce((n, r) => n + (typeof r.costUsd === 'number' && r.costUsd > 0 ? r.costUsd : 0), 0) * 1e6) / 1e6;
    const place = await this.placeOf(run, live);
    const agent = rows[0] ? this.agentOf(rows[0]) : this.o.agents.get(agentId);
    if (place?.productId && agent) {
      const final = ended && idle >= SETTLE_MS;
      if (rows.length || final) await this.o.record({ ...place, productId: place.productId, runId: run.runId, agent, costUsd, final });
      if (final) forget();
    } else if (ended && idle >= UNPLACED_MS) {
      if (costUsd > 0) this.o.log?.(`Run costs: run ${run.runId} of ${agentId} cost $${costUsd.toFixed(2)} and nothing says which product it was for, so it counts toward no budget`);
      forget();
    }
  }

  /** The product of a run: what it asked about, else that of the run it helps, else that of the run that woke it. */
  private async placeOf(run: OpenRun, live: Record<string, unknown>): Promise<RunPlace | null> {
    let at: { runId: string; open?: OpenRun; live?: Record<string, unknown> } = { runId: run.runId, open: run, live };
    const mine: RunPlace = { ...(run.story ? { story: run.story } : {}), ...(run.phase ? { phase: run.phase } : {}), ...(run.round ? { round: run.round } : {}) };
    const passed = new Set<string>();
    while (!passed.has(at.runId) && passed.size < 8) {
      passed.add(at.runId);
      const place = at.open?.productId ? at.open : await this.o.known(at.runId);
      if (place?.productId) {
        // A helper works on the same story; a run that was only woken may be for another one.
        const helped = passed.size > 1 && run.parentRunId === at.runId ? { ...(place.story ? { story: place.story } : {}), ...(place.round ? { round: place.round } : {}) } : {};
        return { productId: place.productId, ...(place.phase ? { phase: place.phase } : {}), ...helped, ...mine };
      }
      at.live ??= rec((await this.o.read(`/api/v1/runs/${encodeURIComponent(at.runId)}`))?.body);
      const before = at.open?.parentRunId ?? at.live.parentRunId ?? /^run:[^:]+:(.+)$/.exec(String(at.live.actor ?? ''))?.[1];
      if (typeof before !== 'string' || !RUN.test(before)) return null;
      at = { runId: before, open: this.open.get(before) };
    }
    return null;
  }

  private async list(path: string, what: string): Promise<Array<Record<string, unknown>>> {
    const a = await this.o.read(path);
    if (a?.status !== 200 || !Array.isArray(a.body)) throw this.unreadable(what, a);
    return a.body.map(rec);
  }

  private unreadable(what: string, a: FactoryAnswer | null): Unreadable {
    const why = a ? `HTTP ${a.status}${a.status === 401 || a.status === 403 ? '; its token needs runs.read and ledger.read' : ''}` : 'it did not answer';
    return new Unreadable(`${what} could not be read from the factory (${why})`);
  }

  private say(line: string): void {
    if (line && line !== this.said) this.o.log?.(line);
    this.said = line;
  }

  private save(): Promise<void> {
    if (!this.file) return Promise.resolve();
    return this.changes.run(() => writeDataFile(this.file!, JSON.stringify({ since: this.since, runs: [...this.open.values()] }) + '\n'));
  }
}
