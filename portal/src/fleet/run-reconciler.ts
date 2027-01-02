// Keeps the portal's record of factory runs true when nobody has a page open, and raises an alert when a run is
// stuck, lost or was never confirmed (docs/flow-handoff.md, section 7).
//
// Reading the factory needs an identity that does not depend on anyone being signed in: a service token the
// deployment configures. Without one the reconciler reads nothing and judges by the stored times alone.

import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { waitsForStart } from '../intake/again.ts';
import type { ArchieRevisionRecord, ArchieRevisionStore } from '../intake/archie-revisions.ts';
import type { IdeaChat, IdeaChatStore } from '../intake/idea-chat.ts';
import type { ArchieRunStore } from '../intake/archie-runs.ts';
import type { ArchieRunRecord, FactoryArchieRunner } from '../intake/factory-archie.ts';
import type { MapLockStore } from '../maps/lock.ts';
import type { FlowRunRecord, InMemoryProductRegistry } from '../registry/product.ts';
import type { FactoryFlowRunner } from '../setup/factory-flow.ts';
import { SERVICE_READER } from '../setup/flow-run.ts';
import { isUnfinished, judgeRun, runLimits, sameRun, type RunAlert, type WatchedRun } from './run-watch.ts';

export interface RaisedAlert extends RunAlert {
  productId: string;
  runId: string;
  agent: 'Flo' | 'Archie';
  /** What the run is for, for example `epic map epic-7`. */
  about: string;
  at: string;
}

/** One run the reconciler looks after, whatever store it is in. */
export interface TrackedRun {
  productId: string;
  agent: 'Flo' | 'Archie';
  about: string;
  run: WatchedRun;
  /** Read the factory with the service identity and return the record as it is now. Stores a finished run itself. */
  read(): Promise<WatchedRun>;
  /** The record as stored now, to notice a change made while the factory was read. */
  current(): Promise<WatchedRun | null>;
  save(run: WatchedRun): Promise<void>;
}

/** The time source, replaced in tests. */
export interface ReconcilerClock {
  now(): number;
  /** Runs `job` once after `ms`; returns how to cancel it. */
  after(ms: number, job: () => void): () => void;
}

export const systemClock: ReconcilerClock = {
  now: Date.now,
  after(ms, job) {
    const timer = setTimeout(job, ms);
    timer.unref(); // the reconciler never keeps the process alive
    return () => clearTimeout(timer);
  },
};

export interface RunReconcilerOptions {
  runs: () => Promise<TrackedRun[]>;
  /** Whether a service credential is configured. */
  canRead: () => boolean;
  /** Stores what page views noted about runs since the last check. */
  saveNoted?: () => Promise<void>;
  /** Reads what runs cost, at the end of each check. */
  costs?: () => Promise<void>;
  /** Starts Archie again where his run ended without what was asked for, after the runs were read. */
  archie?: () => Promise<void>;
  /** Sends the PRDs that wait for their product's repo. */
  prds?: () => Promise<void>;
  /** Finishes what a fleet admin approved for the products' teams. */
  teams?: () => Promise<void>;
  /** Wakes Flo again for an approved map whose work stands still, after the runs were read. */
  lostWork?: () => Promise<void>;
  /** Wakes Flo to look again at her pull requests with a product's sdlc.yaml. */
  sdlcPulls?: () => Promise<void>;
  onAlert?: (alert: RaisedAlert) => void | Promise<void>;
  log?: (line: string) => void;
  clock?: ReconcilerClock;
  intervalMs?: number;
  limits?: Record<string, number>;
}

/** Runs still worth reading: unfinished, unconfirmed, or lost within the last day (a factory can come back). */
function watched(run: WatchedRun, now: number): boolean {
  return isUnfinished(run.state) || run.state === 'unknown'
    || (run.state === 'lost' && now - Date.parse(run.watch?.since ?? '') < 24 * 60 * 60_000);
}

export class RunReconciler {
  private readonly o: RunReconcilerOptions;
  private readonly clock: ReconcilerClock;
  private readonly log: (line: string) => void;
  readonly intervalMs: number;
  private readonly limits: Record<string, number>;
  private cancel?: () => void;
  private going?: Promise<void>;
  private started = false;

  constructor(o: RunReconcilerOptions) {
    this.o = o;
    this.clock = o.clock ?? systemClock;
    this.log = o.log ?? ((line) => console.log(line));
    this.intervalMs = o.intervalMs ?? 90_000;
    this.limits = o.limits ?? runLimits(undefined);
  }

  /** Check now, then again each interval after the last check finished. Calling it twice changes nothing. */
  start(): void {
    if (this.started || this.intervalMs <= 0) return;
    this.started = true;
    this.log(`Run checks: every ${Math.round(this.intervalMs / 1000)} seconds, ${this.o.canRead() ? 'reading runs with the service credential' : 'by age only (no service credential is configured)'}`);
    this.next(0);
  }

  /** Stop, and wait for a check in progress. It can be started again. */
  async stop(): Promise<void> {
    this.started = false;
    this.cancel?.();
    this.cancel = undefined;
    await this.going;
  }

  private next(ms: number): void {
    this.cancel = this.clock.after(ms, () => {
      void this.check().finally(() => { if (this.started) this.next(this.intervalMs); });
    });
  }

  /** One check of every unfinished run. A check in progress is shared, never doubled. Never throws. */
  check(): Promise<void> {
    this.going ??= this.checkAll()
      .catch((e) => this.log(`Run checks: stopped (${e instanceof Error ? e.message : String(e)})`))
      .finally(() => { this.going = undefined; });
    return this.going;
  }

  private async checkAll(): Promise<void> {
    const listed = await this.o.runs().catch((e: unknown) => { this.log(`Run checks: could not list runs (${e instanceof Error ? e.message : String(e)})`); return []; });
    const todo = listed.filter((t) => watched(t.run, this.clock.now()));
    // A few at a time, so one slow answer does not hold up the rest and the factory is not flooded.
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let t = todo.shift(); t; t = todo.shift()) {
        try {
          await this.checkOne(t);
        } catch (e) {
          this.log(`Run checks: ${t.agent}'s run ${t.run.runId || '(unconfirmed)'} for ${t.productId} could not be checked (${e instanceof Error ? e.message : String(e)})`);
        }
      }
    }));
    try {
      await this.o.saveNoted?.();
    } catch (e) {
      this.log(`Run checks: what pages learnt about runs could not be stored (${e instanceof Error ? e.message : String(e)})`);
    }
    try {
      await this.o.teams?.();
    } catch (e) {
      this.log(`Teams: what was approved could not be finished (${e instanceof Error ? e.message : String(e)})`);
    }
    try {
      await this.o.prds?.();
    } catch (e) {
      this.log(`PRDs: what waits to be sent could not be looked at (${e instanceof Error ? e.message : String(e)})`);
    }
    try {
      await this.o.archie?.();
    } catch (e) {
      this.log(`Archie: what he has to do again could not be looked at (${e instanceof Error ? e.message : String(e)})`);
    }
    try {
      await this.o.costs?.();
    } catch (e) {
      this.log(`Run costs: could not be stored (${e instanceof Error ? e.message : String(e)})`);
    }
    try {
      await this.o.lostWork?.();
    } catch (e) {
      this.log(`Lost work: could not be looked for (${e instanceof Error ? e.message : String(e)})`);
    }
    try {
      await this.o.sdlcPulls?.();
    } catch (e) {
      this.log(`sdlc.yaml pull requests: could not be looked at (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  private async checkOne(t: TrackedRun): Promise<void> {
    const read = this.o.canRead() ? await t.read() : t.run;
    const now = this.clock.now();
    const judged = watched(read, now) ? judgeRun(read, t.agent, now, this.limits) : { run: read };
    if (sameRun(judged.run, t.run)) return;
    // Someone else changed the record meanwhile, for example a page view stored the result: leave theirs.
    if (!isDeepStrictEqual(await t.current(), t.run)) return;
    await t.save(judged.run);
    if (!judged.alert) return;
    const alert: RaisedAlert = { ...judged.alert, productId: t.productId, runId: judged.run.runId, agent: t.agent, about: t.about, at: new Date(now).toISOString() };
    this.log(`ALERT ${alert.kind}: ${alert.productId}, ${alert.about}: ${alert.message}`);
    await this.o.onAlert?.(alert);
  }
}

/** Every Flo and Archie run the portal has stored. */
export function portalRuns(d: {
  registry: InMemoryProductRegistry;
  locks: MapLockStore;
  archieRuns: ArchieRunStore;
  archieRevisions: ArchieRevisionStore;
  flow?: FactoryFlowRunner | null;
  archie?: FactoryArchieRunner | null;
  /** Store a finished Archie run's maps, reading it as SERVICE_READER: the same functions a page view calls. */
  finishRun?: (run: ArchieRunRecord) => Promise<ArchieRunRecord>;
  finishRevision?: (record: ArchieRevisionRecord) => Promise<ArchieRevisionRecord>;
  /** The chats about an idea, and how one is read and its answer kept (intake/idea-chat.ts). */
  ideas?: { store: IdeaChatStore; read: (productId: string) => Promise<IdeaChat | null> };
  log?: (line: string) => void;
}): () => Promise<TrackedRun[]> {
  return async () => {
    const out: TrackedRun[] = [];
    for (const productId of await d.registry.listIds()) {
      // A product whose records cannot be read does not keep the others from being checked.
      try { await add(productId, out); } catch (e) { (d.log ?? console.log)(`Run checks: the runs of ${productId} could not be listed (${e instanceof Error ? e.message : String(e)})`); }
    }
    return out;
  };
  async function add(productId: string, out: TrackedRun[]): Promise<void> {
    const product = await d.registry.get(productId);
    if (!product) return;
    const locks = d.locks.list(productId);
    const own = product.flowRun;
    const shared = (run: FlowRunRecord) => own && own.runId === run.runId && own.purpose === run.purpose;
    const maps = locks.filter((l) => l.flow.runId || l.flow.state === 'unknown');
    if (own && !maps.some((l) => shared(l.flow))) {
      out.push({
        productId, agent: 'Flo', about: own.purpose === 'map-handoff' ? 'an approved map' : 'onboarding the product', run: own,
        read: async () => d.flow ? d.flow.refreshRun(own, SERVICE_READER, await d.registry.get(productId) ?? product) : own,
        current: async () => (await d.registry.get(productId))?.flowRun ?? null,
        save: async (run) => { await d.registry.recordFlowRun(productId, run as FlowRunRecord); },
      });
    }
    for (const lock of maps) {
      out.push({
        productId, agent: 'Flo', about: `epic map ${lock.mapId}`, run: lock.flow,
        read: async () => d.flow ? d.flow.refreshRun(lock.flow, SERVICE_READER) : lock.flow,
        current: async () => d.locks.get(productId, lock.mapId)?.flow ?? null,
        save: async (run) => {
          d.locks.setFlow(productId, lock.mapId, run as FlowRunRecord);
          // The go is recorded on the product too; keep the two alike.
          const now = (await d.registry.get(productId))?.flowRun;
          if (now && now.purpose === lock.flow.purpose && now.runId === lock.flow.runId) await d.registry.recordFlowRun(productId, run as FlowRunRecord);
        },
      });
    }
    const chat = d.ideas?.store.current(productId);
    if (chat?.run) {
      const run = chat.run;
      out.push({
        productId, agent: 'Flo', about: 'the chat about an idea', run,
        read: async () => (await d.ideas!.read(productId))?.run ?? run,
        current: async () => d.ideas!.store.get(chat.id)?.run ?? null,
        save: async (next) => { const now = d.ideas!.store.get(chat.id); if (now) d.ideas!.store.put({ ...now, run: next as FlowRunRecord }); },
      });
    }
    for (const run of d.archieRuns.listForProduct(productId)) {
      if (run.runner !== 'factory' || waitsForStart(run)) continue;
      const withStart = run.watch ? run : { ...run, watch: { since: run.submittedAt } };
      out.push({
        productId, agent: 'Archie', about: 'a submitted PRD', run: withStart,
        read: async () => readArchie(d.archie, withStart, (next) => { d.archieRuns.put(next); }, d.finishRun),
        current: async () => { const now = d.archieRuns.get(run.sessionId); return now && !now.watch ? { ...now, watch: withStart.watch } : now; },
        save: async (next) => { d.archieRuns.put(next as ArchieRunRecord); },
      });
    }
    for (const record of d.archieRevisions.listForProduct(productId)) {
      if (waitsForStart(record)) continue;
      const withStart = record.watch ? record : { ...record, watch: { since: record.sentAt } };
      out.push({
        productId, agent: 'Archie', about: `${record.said === undefined ? 'comments' : 'a message'} on ${record.mapId}`, run: withStart,
        read: async () => readArchie(d.archie, withStart, (next) => { d.archieRevisions.put(next); }, d.finishRevision),
        current: async () => { const now = d.archieRevisions.get(record.id); return now && !now.watch ? { ...now, watch: withStart.watch } : now; },
        save: async (next) => { d.archieRevisions.put(next as ArchieRevisionRecord); },
      });
    }
  }
}

async function readArchie<T extends WatchedRun>(runner: FactoryArchieRunner | null | undefined, run: T, store: (run: T) => void, finish?: (run: T) => Promise<T>): Promise<T> {
  if (!runner) return run;
  const seen = await runner.watchRun(run, SERVICE_READER);
  if (!seen.finished || !finish) return seen.run;
  // An unconfirmed start may have just been found: store its run id first, because finish reads the stored record.
  store(seen.run);
  return finish(seen.run);
}

export interface ReconcilerSettings { intervalMs: number; limits: Record<string, number>; serviceToken: () => string | undefined }

/**
 * PORTAL_RUN_CHECK_SECONDS (default 90; 0 turns the checks off), PORTAL_RUN_LIMIT_MINUTES, and the service token from
 * PORTAL_FACTORY_SERVICE_TOKEN_FILE (read each time, so it can be replaced while the portal runs) or
 * PORTAL_FACTORY_SERVICE_TOKEN.
 */
export function reconcilerSettings(env: Record<string, string | undefined>): ReconcilerSettings {
  const raw = env.PORTAL_RUN_CHECK_SECONDS?.trim();
  const seconds = raw ? Number(raw) : 90;
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error('PORTAL_RUN_CHECK_SECONDS must be a number of seconds, or 0 to turn run checks off');
  const file = env.PORTAL_FACTORY_SERVICE_TOKEN_FILE?.trim();
  return {
    intervalMs: seconds * 1000,
    limits: runLimits(env.PORTAL_RUN_LIMIT_MINUTES),
    serviceToken: () => {
      if (!file) return env.PORTAL_FACTORY_SERVICE_TOKEN?.trim() || undefined;
      try { return readFileSync(file, 'utf8').trim() || undefined; } catch { return undefined; }
    },
  };
}
