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
import type { ReadinessItem } from '../setup/guided.ts';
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
  /** Its cost may have changed since it was last read. Absent when nothing new was seen. */
  changed?: true;
}

export type RunPlace = Pick<OpenRun, 'productId' | 'story' | 'phase' | 'round'>;

/** `story`, `phase` and `round` are what somebody said about this run itself. */
export interface MeasuredRun extends RunPlace {
  runId: string;
  productId: string;
  /** What it has from the run it helps or that woke it. It gives way to what somebody says. */
  inherited: RunPlace;
  /** The run it helps, or whose helper's end woke it: the same work. */
  parent?: string;
  agent: CostAgent;
  costUsd: number;
  /** The run has ended and its last call is in: this is what it cost. */
  final: boolean;
}

export interface FactoryCostsOptions {
  /** Reads one factory address, with the portal's own token or the sign-in of someone of a team; null when the factory did not answer. */
  read: (path: string) => Promise<FactoryAnswer | null>;
  canRead: () => boolean;
  /** Set when the portal has no token of its own: whether someone is signed in now whose sign-in can read. */
  signedIn?: () => Promise<boolean>;
  /** The installed fleet agents' ids and what each is. */
  agents: ReadonlyMap<string, CostAgent>;
  /** The product and phase of a run that is known elsewhere: started by the portal, or recorded before. */
  known: (runId: string) => Promise<(RunPlace & { guessed?: string[] }) | null>;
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

/** The setup item on where run costs come from (docs/it/install-path.md, "Budgets need the runs' costs"). `onFactory`: the portal runs as a factory add-on. */
export function runCostsItem(costs: Pick<FactoryCosts, 'on' | 'problem'> | null, onFactory: boolean): ReadinessItem {
  const item = (state: ReadinessItem['state'], detail: string): ReadinessItem => ({ id: 'run-costs', label: 'Run costs: read from the factory', state, detail });
  const instead = 'Until then a budget counts only the costs Flo reports, so a phase or round cap can be passed unnoticed; the hard stop is each agent\'s monthly budget on the factory';
  if (!costs?.on) {
    return item('not-ready', onFactory
      ? `Not ready: the factory does not yet let a Portal that runs on it hold the token it needs to read what runs cost. ${instead}.`
      : `Not ready: the portal has no factory token to read what runs cost with, or does not know the fleet's company. Set PORTAL_FACTORY_SERVICE_TOKEN_FILE to a token with runs.read and ledger.read, and PORTAL_FLEET_COMPANY. ${instead}.`);
  }
  if (costs.problem === null) return item('not-checked', 'Not checked yet: the portal reads what runs cost at its next run check.');
  return costs.problem ? item('not-ready', `Not ready: ${costs.problem.replace(/^Run costs: /, '')}.`) : item('ready', 'Ready: the portal reads what each run cost from the factory\'s ledger.');
}

/** Why the costs of a product's stories are not known, for its team; '' when nothing is wrong. It names no run, which can be another product's. */
export function whyNoCosts(costs: Pick<FactoryCosts, 'on' | 'unread'> | null): string {
  if (!costs) return 'This portal does not know the factory or the fleet\'s company, so it cannot read what runs cost. IT has to set PORTAL_FLEET_COMPANY.';
  if (!costs.on) return 'This portal has nothing to read what runs cost with. IT has to turn its run checks on (PORTAL_RUN_CHECK_SECONDS), or give it a factory token with runs.read and ledger.read (PORTAL_FACTORY_SERVICE_TOKEN_FILE).';
  return costs.unread;
}

export const ENDED: ReadonlySet<string> = new Set(['DONE', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'PRE_FLIGHT_MISSING_SECRET']);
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
  /** When each run was settled, so only a model call that arrives later opens it again. */
  private readonly settled = new Map<string, number>();
  private readonly measuring = new Map<string, Promise<unknown>>();
  private since: number;
  private said = '';
  /** Why no cost at all could be read at the last check, or ''. */
  unread = '';
  private checked = false;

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
    this.open = new Map((runs as OpenRun[]).map((r) => [r.runId, { ...r, changed: true }]));
    // What is older than a week is not read again.
    this.since = Math.max(since, this.now() - 7 * 24 * 60 * 60_000);
  }

  /** Whether costs are to be read from the factory. */
  get on(): boolean { return this.o.canRead(); }

  /** A run asked the portal about a product; the factory signed that it was this run. The first product stays. */
  async seen(runId: string, productId: string): Promise<void> {
    if (!this.on || !RUN.test(runId) || this.settled.has(runId) || this.open.get(runId)?.productId) return;
    this.note(runId, { productId });
    await this.save();
  }

  /** What the last check found: null before the first one, '' when all was read. */
  get problem(): string | null { return this.checked ? this.said : null; }

  /**
   * An agent says what a run was for. Answers false, and keeps nothing, when the run is another product's. Its cost is
   * read at once where that works, so that the next decision about a budget counts it.
   */
  async report(runId: string, place: RunPlace & { productId: string }): Promise<boolean> {
    if (!RUN.test(runId)) return false;
    const owner = await this.ownerOf(runId);
    if (owner && owner !== place.productId) return false;
    this.settled.delete(runId);
    this.note(runId, { ...place, changed: true });
    try {
      await this.measure(runId);
    } catch (e) {
      if (!(e instanceof Unreadable)) throw e; // the next check reads it
    }
    await this.save();
    return true;
  }

  /** One read of what the fleet's runs cost since the last one. Says once when it cannot be read. */
  async check(): Promise<void> {
    if (!this.on) return;
    const from = this.now();
    let problem = '';
    let works = true;
    this.unread = '';
    try {
      if (this.o.signedIn && !(await this.o.signedIn())) throw new Unreadable('nobody of a product\'s team is signed in, and this portal has no token of its own to read the ledger with');
      await this.readNewRows();
      this.since = from;
    } catch (e) {
      if (!(e instanceof Unreadable)) throw e;
      works = false;
      this.unread = `${e.message[0]!.toUpperCase()}${e.message.slice(1)}. The portal tries again by itself.`;
      problem = `Run costs: ${e.message}, so budgets count only what Flo reports`;
    }
    if (works) {
      // One run that cannot be read does not keep the others from being counted.
      for (const runId of [...this.open.keys()]) {
        try { await this.measure(runId); } catch (e) {
          problem = e instanceof Unreadable ? `Run costs: ${e.message}, so the cost of run ${runId} is not known yet`
            : `Run costs: the cost of run ${runId} could not be stored or charged (${(e as { code?: string }).code ?? (e as Error).name}); it is tried again`;
        }
      }
      // With no run to read, a token that may not read runs would go unnoticed.
      if (!this.open.size) {
        const a = await this.o.read('/api/v1/runs?limit=1');
        if (a?.status !== 200) problem = `Run costs: ${this.unreadable('the list of runs', a).message}, so budgets count only what Flo reports`;
      }
    }
    this.say(problem);
    this.checked = true;
    for (const [runId, at] of this.settled) if (at < from - FORGET_MS) this.settled.delete(runId);
    await this.save();
  }

  private note(runId: string, more: Partial<OpenRun>): void {
    this.open.set(runId, { runId, at: new Date(this.now()).toISOString(), ...this.open.get(runId), ...more });
  }

  /** Notes each run of the fleet that made a model call, or was woken when a helper ended, since the last read. */
  private async readNewRows(): Promise<void> {
    const from = new Date(this.since - OVERLAP_MS).toISOString();
    for await (const row of this.rows(`from=${encodeURIComponent(from)}`)) {
      const { runId, agentId, parentRunId, timestamp } = row;
      const woken = row.action === 'HELPER_RUN_ENDED_WAKE';
      if ((row.type !== 'llm' && !woken) || typeof runId !== 'string' || typeof agentId !== 'string' || !this.agentOf(row)) continue;
      const settledAt = this.settled.get(runId);
      if (settledAt !== undefined && Date.parse(String(timestamp)) <= settledAt) continue;
      this.settled.delete(runId);
      if (!this.open.has(runId)) this.note(runId, { at: String(timestamp) });
      this.note(runId, { agentId, changed: true, ...(typeof parentRunId === 'string' ? { parentRunId } : {}) });
    }
  }

  /** Which fleet agent a ledger row is for. A juror is a helper of Rev's; any other helper counts as the agent it helps. */
  private agentOf(row: Record<string, unknown>): CostAgent | undefined {
    const own = this.o.agents.get(String(row.agentId));
    if (own || typeof row.parentAgentId !== 'string') return own;
    const parent = this.o.agents.get(row.parentAgentId);
    return parent === 'rev' && String(row.agentId).startsWith(row.parentAgentId.replace(/rev$/, 'juror') + '.') ? 'juror' : parent;
  }

  /** One reading of a run at a time; who asks while one is going on gets a fresh one after it. */
  private measure(runId: string): Promise<void> {
    const next = (this.measuring.get(runId) ?? Promise.resolve()).catch(() => {}).then(() => this.measureNow(runId));
    this.measuring.set(runId, next);
    return next.finally(() => { if (this.measuring.get(runId) === next) this.measuring.delete(runId); });
  }

  private async measureNow(runId: string): Promise<void> {
    const run = this.open.get(runId);
    if (!run) return;
    const settle = () => { this.open.delete(runId); this.settled.set(runId, readAt); };
    const readAt = this.now();
    const live = await this.runOf(runId);
    if (!live) {
      if (readAt - Date.parse(run.at) > FORGET_MS) settle();
      return;
    }
    const ended = ENDED.has(String(live.state));
    const idle = readAt - Date.parse(String(live.updatedAt ?? run.at));
    const final = ended && idle >= SETTLE_MS;
    const unplaced = ended && idle >= UNPLACED_MS;
    if (!run.changed && !final) return;
    if (run.changed) this.open.set(runId, (({ changed: _changed, ...rest }) => rest)(run));
    try {
      const found = await this.placeOf(runId, live);
      // Its calls are read once it is known where they count.
      if (!found && !unplaced) return this.note(runId, { changed: true });
      const agentId = run.agentId ?? String(live.agentId ?? '');
      let costUsd = 0;
      let agent = this.o.agents.get(agentId);
      let calls = 0;
      for await (const row of this.rows(`agent=${encodeURIComponent(agentId)}&from=${encodeURIComponent(String(live.createdAt ?? run.at))}`)) {
        if (row.runId !== runId || row.type !== 'llm') continue;
        calls += 1;
        agent ??= this.agentOf(row);
        if (typeof row.costUsd === 'number' && row.costUsd > 0) costUsd += row.costUsd;
      }
      costUsd = Math.round(costUsd * 1e6) / 1e6;
      // What was said about the run while this was read counts too.
      const { story, phase, round, productId = found?.productId, parentRunId: parent } = this.open.get(runId) ?? run;
      if (productId && agent) {
        const said = { ...(story ? { story } : {}), ...(phase ? { phase } : {}), ...(round ? { round } : {}) };
        const inherited = found && found.from !== runId && found.productId === productId ? found.place : {};
        if (calls || final) await this.o.record({ ...said, productId, runId, agent, costUsd, final, inherited, ...(parent ? { parent } : {}) });
        if (final && !this.open.get(runId)?.changed) settle();
      } else if (unplaced) {
        if (costUsd > 0) this.o.log?.(`Run costs: run ${runId} of ${agentId} cost $${costUsd.toFixed(2)} and nothing says which product it was for, so it counts toward no budget`);
        settle();
      } else {
        this.note(runId, { changed: true });
      }
    } catch (e) {
      if (this.open.has(runId)) this.note(runId, { changed: true });
      throw e;
    }
  }

  /** The product a run is known to be for, or null. */
  private async ownerOf(runId: string): Promise<string | null> {
    try {
      const at = this.open.get(runId)?.productId ?? (await this.o.known(runId))?.productId;
      return at ?? (await this.placeOf(runId))?.productId ?? null;
    } catch (e) {
      if (e instanceof Unreadable) return null;
      throw e;
    }
  }

  /** The product of a run: what it asked about, else that of the run it helps, or whose helper's end woke it, else that of the run that woke it. */
  private async placeOf(runId: string, first?: Record<string, unknown>): Promise<{ from: string; productId: string; place: RunPlace } | null> {
    let at = runId;
    let live = first;
    let sameStory = true;
    // A product that was itself only taken over is worked out again, because the run it came from may be known better now.
    let guess: { from: string; productId: string; place: RunPlace } | null = null;
    for (let hops = 0; hops < 8; hops++) {
      const open = this.open.get(at);
      const known = open?.productId ? open : await this.o.known(at);
      const guessed = known && 'guessed' in known ? known.guessed : undefined;
      if (known?.productId) {
        // A run that was only woken may be for another story.
        const { productId, story, phase, round } = known;
        const found = { from: at, productId, place: { productId, ...(phase ? { phase } : {}), ...(sameStory && story ? { story } : {}), ...(sameStory && round ? { round } : {}) } };
        if (!guessed?.includes('productId')) return found;
        guess ??= found;
      }
      live ??= await this.runOf(at) ?? {};
      const helped = open?.parentRunId ?? live.parentRunId;
      const before = helped ?? /^run:[^:]+:(.+)$/.exec(String(live.actor ?? ''))?.[1];
      if (typeof before !== 'string' || !RUN.test(before)) return guess;
      sameStory &&= helped !== undefined;
      at = before;
      live = undefined;
    }
    return guess;
  }

  /** A run as the factory shows it; null when it knows no such run. */
  private async runOf(runId: string): Promise<Record<string, unknown> | null> {
    const a = await this.o.read(`/api/v1/runs/${encodeURIComponent(runId)}`);
    if (a?.status === 404) return null;
    if (a?.status !== 200) throw this.unreadable('a run', a);
    return rec(a.body);
  }

  /** Ledger rows, a page at a time. */
  private async *rows(query: string): AsyncGenerator<Record<string, unknown>> {
    for (let offset = 0; ; offset += PAGE) {
      const a = await this.o.read(`/api/v1/ledger?${query}&limit=${PAGE}&offset=${offset}`);
      if (a?.status !== 200 || !Array.isArray(a.body)) throw this.unreadable('the ledger', a);
      yield* a.body.map(rec);
      if (a.body.length < PAGE) return;
    }
  }

  private unreadable(what: string, a: FactoryAnswer | null): Unreadable {
    const why = a ? `HTTP ${a.status}${a.status === 401 || a.status === 403 ? `; ${this.o.signedIn ? 'whoever it is read for' : 'its token'} needs runs.read and ledger.read` : ''}` : 'it did not answer';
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
