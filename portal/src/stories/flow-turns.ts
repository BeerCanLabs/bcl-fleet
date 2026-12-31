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

export interface LastWake { step: string; at: string }
interface Kept { held: Record<string, { run: string; until: number }>; woke: Record<string, LastWake> }

export class FlowTurns {
  private readonly file: string | null;
  private kept: Kept = { held: {}, woke: {} };

  constructor(o: { dataDir?: string } = {}) { this.file = o.dataDir ? join(o.dataDir, 'flow-turns.json') : null; }

  /** `run` may look now, or another one is looking. The same run asks again to keep its turn. `last`: whom Flo was last told to wake, also when GitHub has no place yet to write it on. */
  take(map: string, run: string | undefined, now: number): { turn: boolean; last?: LastWake } {
    return this.change(now, (k) => {
      const other = k.held[map];
      if (run && other && other.run !== run && other.until > now) return { turn: false };
      if (run) k.held[map] = { run, until: now + HELD_MS };
      const last = k.woke[map];
      return { turn: true, ...(last ? { last } : {}) };
    }) ?? { turn: false }; // another portal is writing: Flo asks again in a few seconds
  }

  end(map: string, run: string | undefined, now: number): void {
    this.change(now, (k) => { if (k.held[map]?.run === run) delete k.held[map]; });
  }

  /** The step was found, so the next one may look. */
  found(map: string, run: string | undefined, step: { step: string; do: string }, now: number): void {
    this.change(now, (k) => {
      if (step.do === 'wake') k.woke[map] = { step: step.step, at: new Date(now).toISOString() };
      if (k.held[map]?.run === run) delete k.held[map];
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
      const done = work(this.kept);
      if (this.file && JSON.stringify(this.kept) !== before) writeDataFileSync(this.file, JSON.stringify(this.kept, null, 2));
      return done;
    } finally { release(); }
  }

  private load(file: string): Kept {
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { held: {}, woke: {} };
      throw err;
    }
    // It only orders runs that go at the same time. A file that cannot be read must not stop Flo.
    try {
      const k = parseDataFile(text, file) as Partial<Kept>;
      return { held: { ...k.held }, woke: { ...k.woke } };
    } catch { return { held: {}, woke: {} }; }
  }
}
