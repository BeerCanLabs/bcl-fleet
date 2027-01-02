// Flo looks at one approved map with one run at a time. On a factory where each product has its own team, two of her runs for the
// same map can be going at once, and between looking and writing down whom she wakes the other one would find the same step.
// Other maps and other products do not wait. Kept in <dataDir>/flow-turns.json, so a restart does not give a turn away that is in use.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeDataFileSync } from '../data-folder-write.ts';
import { fileLock } from '../file-lock.ts';
import { parseDataFile } from '../kept-file.ts';

/** For a run that ended without a word. One that works says so every few minutes (RENEW_SECONDS in skills/flow-ops/flow_next.py). */
const HELD_MS = 20 * 60_000;
/** Flo never asks for longer than this whom she woke last. */
const WOKE_MS = 7 * 24 * 60 * 60_000;
/** Runs of hers kept for one map. */
const MOST_LOOKED = 300;

/** Longer than Flo waits for an agent whose run is looked at, so a wait that is older changes nothing. A run that was seen in this time counts as there, however
 * long it waits for its budget or a person: the portal sees it every few minutes, and nobody is woken a second time for the same work. When the portal cannot
 * read the factory for longer than this, it no longer knows, and Flo asks again as usual. */
const AWAITED_MS = 2 * 60 * 60_000;
/** That a person stopped the run holds until that agent is woken for it again. */
const STOPPED_MS = 30 * 24 * 60 * 60_000;
/** When a run was last seen is written down this seldom. */
const SEEN_MS = 3 * 60_000;

/** `times`: how often this step was found one after the other since a person's last go, from 2. */
export interface LastWake { step: string; at: string; times?: number }
/** An agent Flo woke and waits for. `ref` is her tool's own name for this wait, `run` the run of hers that woke it. */
export interface Awaited {
  agent: string;
  ref: string;
  run: string;
  at: string;
  /** When the factory last said that its run goes on, or what that run led to, and in which state the run was. */
  seen?: string;
  state?: string;
  /** When the agent's run ended, once the factory said so. */
  ended?: string;
  /** It ended because it had used all the steps it is allowed. */
  outOfSteps?: true;
  /** Somebody stopped its run in the factory, so nobody starts it again until a person says so. `by`: who, when the factory says it. */
  cancelled?: { at: string; by?: string };
  /** Flo found something else since, so the work does not stand still for it. */
  passed?: true;
}
/** What Flo's tool says with a step: whom it waits for, and whether she wakes that one now. */
export interface Waits { agent: string; ref: string; woken: boolean }
/** `looked`: the runs of Flo's whose tool looked at each map. `asked`: it has found no step yet. */
interface Kept { looked: Record<string, Array<{ run: string; at: string; asked?: true }>>; held: Record<string, { run: string; until: number }>; woke: Record<string, LastWake>; awaited: Record<string, Awaited[]> }

/** What a step says about everybody it waits for; what cannot be used is left out. */
export function waitsIn(said: unknown): Waits[] {
  return Array.isArray(said) ? said.slice(0, 100).flatMap((one) => waitIn(one) ?? []) : [];
}
function waitIn(said: unknown): Waits | undefined {
  const w = (said ?? {}) as Partial<Record<keyof Waits, unknown>>;
  return typeof w.agent === 'string' && /^[a-z]{1,20}$/.test(w.agent) && typeof w.ref === 'string' && /^[\w:-]{1,200}$/.test(w.ref) ? { agent: w.agent, ref: w.ref, woken: w.woken === true } : undefined;
}

const atOf = (at: string | undefined): number => Date.parse(at ?? '') || 0;
/** Its run was there when the factory was last read, and that was within `ms`. */
const isThere = (w: Awaited, now: number, ms = AWAITED_MS): boolean => Boolean(w.seen && !w.ended && !w.cancelled) && atOf(w.seen) >= now - ms;

/** A person told Flo to go after that. */
const after = (go: string | undefined, at: string): boolean => Date.parse(go ?? '') > Date.parse(at);

export class FlowTurns {
  private readonly file: string | null;
  private kept: Kept = { looked: {}, held: {}, woke: {}, awaited: {} };

  constructor(o: { dataDir?: string } = {}) { this.file = o.dataDir ? join(o.dataDir, 'flow-turns.json') : null; }

  /** `run` may look now, or another one is looking. The same run asks again to keep its turn. `last`: whom Flo was last told to wake, also when GitHub has no place yet to write it on.
   * `stopped`: those whose run a person stopped, each with when. `ended`: the waits of hers that are over, each with when, because the agent's run has ended, `out_of_steps` those of them whose run had no steps left. `live`: those whose run was there in the last two hours, each with its state. `go`: a person's last go, which starts the count anew. */
  take(map: string, run: string | undefined, now: number, go?: string): { turn: boolean; last?: LastWake; ended?: Record<string, string>; out_of_steps?: string[]; stopped?: Record<string, string>; live?: Record<string, string> } {
    return this.change(now, (k) => {
      const other = k.held[map];
      if (run && !k.looked[map]?.some((l) => l.run === run)) k.looked[map] = [...(k.looked[map] ?? []), { run, at: new Date(now).toISOString(), asked: true as const }].slice(-MOST_LOOKED);
      if (run && other && other.run !== run && other.until > now) return { turn: false };
      if (run) k.held[map] = { run, until: now + HELD_MS };
      const woke = k.woke[map], { times, ...last } = woke ?? {};
      const over = (k.awaited[map] ?? []).filter((w) => w.ended), steps = over.filter((w) => w.outOfSteps).map((w) => w.ref), stopped = (k.awaited[map] ?? []).filter((w) => w.cancelled), live = (k.awaited[map] ?? []).filter((w) => isThere(w, now));
      return { turn: true, ...(woke ? { last: { ...last as LastWake, ...(times && !after(go, woke.at) ? { times } : {}) } } : {}), ...(over.length ? { ended: Object.fromEntries(over.map((w) => [w.ref, w.ended!])) } : {}), ...(steps.length ? { out_of_steps: steps } : {}), ...(stopped.length ? { stopped: Object.fromEntries(stopped.map((w) => [w.ref, w.cancelled!.at])) } : {}), ...(live.length ? { live: Object.fromEntries(live.map((w) => [w.ref, w.state ?? ''])) } : {}) };
    }) ?? { turn: false }; // another portal is writing: Flo asks again in a few seconds
  }

  end(map: string, run: string | undefined, now: number): void {
    this.change(now, (k) => { if (k.held[map]?.run === run) delete k.held[map]; });
  }

  /** The step was found, so the next one may look. */
  found(map: string, run: string | undefined, step: { step: string; do: string; waits?: Waits[] }, now: number, go?: string): void {
    this.change(now, (k) => {
      const at = new Date(now).toISOString(), was = k.woke[map], waits = new Map((step.waits ?? []).map((w) => [w.ref, w]));
      if (run) k.looked[map] = [...(k.looked[map] ?? []).filter((l) => l.run !== run), { run, at }].slice(-MOST_LOOKED);
      if (step.do === 'wake') k.woke[map] = { step: step.step, at, ...(was?.step === step.step && !after(go, was.at) ? { times: (was.times ?? 1) + 1 } : {}) };
      // Who is woken now has a new run, so what was known of the one before is over.
      const before = (k.awaited[map] ?? []).filter((w) => !waits.get(w.ref)?.woken).map(({ passed: _passed, ...w }) => (waits.has(w.ref) ? w : { ...w, passed: true as const }));
      k.awaited[map] = [...before, ...(run ? [...waits.values()].flatMap((w) => (w.woken ? [{ agent: w.agent, ref: w.ref, run, at }] : [])) : [])];
      if (k.held[map]?.run === run) delete k.held[map];
    });
  }

  /** The runs of Flo's in the last days that found a step, for each map, and those that only asked for one. Null when it cannot be read now. */
  looked(now: number): { looked: Record<string, string[]>; asked: string[] } | null {
    return this.change(now, (k) => ({
      looked: Object.fromEntries(Object.entries(k.looked).map(([map, all]) => [map, all.filter((l) => !l.asked).map((l) => l.run)])),
      asked: Object.values(k.looked).flat().filter((l) => l.asked).map((l) => l.run),
    }));
  }

  /** The agents Flo waits for on this map. */
  awaited(map: string, now: number): Awaited[] { return this.change(now, (k) => structuredClone(k.awaited[map] ?? [])) ?? []; }

  /** The run of the agent she waits for goes on. */
  seen(map: string, wait: Awaited, state: string, now: number): void {
    if (wait.seen && wait.state === state && now - Date.parse(wait.seen) < SEEN_MS) return;
    this.change(now, (k) => {
      const mine = k.awaited[map]?.find((w) => w.ref === wait.ref && w.at === wait.at);
      if (mine) Object.assign(mine, { seen: new Date(now).toISOString(), state });
    });
  }

  /** A run of hers has the turn now, so it is at work. */
  looking(map: string, now: number): boolean { return this.change(now, (k) => Boolean(k.held[map])) ?? true; }

  /** When the last run ended that she still waits for and has not gone past. */
  endedAt(map: string, now: number): string | undefined {
    return this.awaited(map, now).flatMap((w) => (w.ended && !w.passed ? [w.ended] : [])).sort().at(-1);
  }

  /** Somebody stopped the run she waits for. */
  cancelled(map: string, wait: Awaited, at: number, by: string | undefined, now: number): void {
    this.change(now, (k) => {
      const mine = k.awaited[map]?.find((w) => w.ref === wait.ref && w.at === wait.at);
      if (mine && !mine.cancelled) mine.cancelled = { at: new Date(Math.min(Math.max(at, Date.parse(mine.at)), now)).toISOString(), ...(by ? { by } : {}) };
    });
  }

  /** The run Flo waits for has ended at `at`, unless she has woken that agent again since. */
  ended(map: string, wait: Awaited, at: number, now: number, outOfSteps = false): void {
    this.change(now, (k) => {
      const mine = k.awaited[map]?.find((w) => w.ref === wait.ref && w.at === wait.at);
      if (mine) Object.assign(mine, { ended: new Date(Math.min(Math.max(at, Date.parse(mine.at)), now)).toISOString(), ...(outOfSteps ? { outOfSteps } : {}) });
    });
  }

  /** Changes the turns while no other portal on this data folder can. Null when one holds them for too long. */
  private change<T>(now: number, work: (k: Kept) => T): T | null {
    const release = this.file ? fileLock(`${this.file}.lock`, 500) : () => {};
    if (!release) return null;
    try {
      if (this.file) this.kept = this.load(this.file);
      const before = JSON.stringify(this.kept);
      for (const [map, h] of Object.entries(this.kept.held)) if (h.until <= now) delete this.kept.held[map];
      for (const [map, w] of Object.entries(this.kept.woke)) if (Date.parse(w.at) < now - WOKE_MS) delete this.kept.woke[map];
      for (const [map, all] of Object.entries(this.kept.awaited)) {
        // One that was seen is looked for a while longer, so it counts again when the factory can be read again.
        const still = all.filter((w) => isThere(w, now, WOKE_MS) || atOf(w.cancelled?.at) >= now - STOPPED_MS || Math.max(atOf(w.at), atOf(w.seen), atOf(w.ended)) >= now - AWAITED_MS);
        if (still.length) this.kept.awaited[map] = still; else delete this.kept.awaited[map];
      }
      for (const [map, all] of Object.entries(this.kept.looked)) {
        const still = all.filter((l) => Date.parse(l.at) >= now - WOKE_MS);
        if (still.length) this.kept.looked[map] = still; else delete this.kept.looked[map];
      }
      const done = work(this.kept);
      if (this.file && JSON.stringify(this.kept) !== before) writeDataFileSync(this.file, JSON.stringify(this.kept, null, 2));
      return done;
    } finally { release(); }
  }

  private load(file: string): Kept {
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { looked: {}, held: {}, woke: {}, awaited: {} };
      throw err;
    }
    // It only orders runs that go at the same time. A file that cannot be read must not stop Flo.
    try {
      const k = parseDataFile(text, file) as Partial<Kept>;
      return { looked: { ...k.looked }, held: { ...k.held }, woke: { ...k.woke }, awaited: { ...k.awaited } };
    } catch { return { looked: {}, held: {}, woke: {}, awaited: {} }; }
  }
}
