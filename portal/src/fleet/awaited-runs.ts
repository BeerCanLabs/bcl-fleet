// Whether the run of an agent that Flo woke has ended, read from the factory's runs (docs/flow-handoff.md, "Lost wakes").
// The factory writes the run that woke another one into `actor`, so the run is found without anybody reporting it.

import type { FactoryAnswer } from '../setup/factory-client.ts';
import { ENDED } from '../stories/factory-costs.ts';
import type { FlowTurns } from '../stories/flow-turns.ts';

/** A run is looked for this long after Flo found the step: her wake comes a little later. */
const LOOK_MS = 2 * 60_000;

type Row = Record<string, unknown>;
const rows = (a: FactoryAnswer | null): Row[] | null => (a?.status === 200 && Array.isArray(a.body) ? a.body as Row[] : null);
const wokenBy = (r: Row, run: string): boolean => String(r.actor ?? '').startsWith('run:') && String(r.actor).endsWith(`:${run}`);
const goesOn = (r: Row): boolean => !ENDED.has(String(r.state));

/**
 * Notes for one map which awaited runs have ended. `read` is a read of the factory; `agentId` is an agent's id there. What
 * cannot be read or found changes nothing: Flo then waits as long as before.
 */
export async function lookAtAwaited(o: { turns: FlowTurns; map: string; now: number; agentId: (role: string) => string; read: (path: string) => Promise<FactoryAnswer | null> }): Promise<void> {
  const waits = o.turns.awaited(o.map, o.now).filter((w) => !w.ended && o.now - Date.parse(w.at) >= LOOK_MS);
  if (!waits.length) return;
  const active = rows(await o.read('/api/v1/runs?active=true'))?.filter(goesOn);
  if (!active) return;
  for (const w of waits) {
    const id = o.agentId(w.agent);
    const mine = (r: Row) => r.agentId === id && wokenBy(r, w.run) && typeof r.runId === 'string';
    if (active.some(mine)) continue;
    const run = rows(await o.read(`/api/v1/runs?agent=${encodeURIComponent(id)}`))?.findLast(mine);
    // Its helpers still work, the factory has just woken the agent again for one of them, or whom it woke at its end is at it.
    if (!run || goesOn(run) || active.some((r) => r.parentRunId === run.runId || wokenBy(r, String(run.runId)) || (r.agentId === id && r.trigger === 'helper-run-ended'))) continue;
    o.turns.ended(o.map, w, Date.parse(String(run.updatedAt)) || o.now, o.now, (run.result as Row | null | undefined)?.stopped === 'step_limit');
  }
}
