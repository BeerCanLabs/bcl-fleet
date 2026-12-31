// Flo looks at one approved map with one run at a time. On a factory where each product has its own team, two of her runs for the
// same map can be going at once, and between looking and writing down whom she wakes the other one would find the same step.
// Other maps and other products do not wait. Kept in memory: after a restart the first one to ask has the turn.

/** Longer than her tool works on one step (WAIT_SECONDS in skills/flow-ops/flow_next.py), for a run that ended without a word. */
const HELD_MS = 20 * 60_000;

export interface LastWake { step: string; at: string }

export class FlowTurns {
  private readonly held = new Map<string, { run: string; until: number }>();
  private readonly woke = new Map<string, LastWake>();

  /** `run` may look now, or another one is looking. `last`: whom Flo was last told to wake, also when GitHub has no place yet to write it on. */
  take(map: string, run: string | undefined, now: number): { turn: boolean; last?: LastWake } {
    const other = this.held.get(map);
    if (run && other && other.run !== run && other.until > now) return { turn: false };
    if (run) this.held.set(map, { run, until: now + HELD_MS });
    const last = this.woke.get(map);
    return { turn: true, ...(last ? { last } : {}) };
  }

  end(map: string, run: string | undefined): void {
    if (this.held.get(map)?.run === run) this.held.delete(map);
  }

  /** The step was found, so the next one may look. */
  found(map: string, run: string | undefined, step: { step: string; do: string }, now: number): void {
    if (step.do === 'wake') this.woke.set(map, { step: step.step, at: new Date(now).toISOString() });
    this.end(map, run);
  }
}
