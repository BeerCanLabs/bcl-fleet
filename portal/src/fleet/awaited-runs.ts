// Whether the run of an agent that Flo woke has ended, read from the factory's runs (docs/flow-handoff.md, "Lost wakes").
// The factory writes the run that woke another one into `actor`, so the run is found without anybody reporting it.

import type { FactoryAnswer } from '../setup/factory-client.ts';
import { ENDED } from '../stories/factory-costs.ts';
import type { FlowTurns } from '../stories/flow-turns.ts';

/** A run is looked for this long after Flo found the step: her wake comes a little later. */
const LOOK_MS = 2 * 60_000;

export type Row = Record<string, unknown>;
export const rows = (a: FactoryAnswer | null): Row[] | null => (a?.status === 200 && Array.isArray(a.body) ? a.body as Row[] : null);
const wokenBy = (r: Row, run: string): boolean => String(r.actor ?? '').startsWith('run:') && String(r.actor).endsWith(`:${run}`);
export const goesOn = (r: Row): boolean => !ENDED.has(String(r.state));
/** It helps that run, or was woken by it. */
export const causedBy = (r: Row, run: string): boolean => r.parentRunId === run || wokenBy(r, run);
/** Every run that `causedBy` answers yes for with this one, to index many runs at once. */
export function causesOf(r: Row): Set<string> {
  const out = new Set<string>(typeof r.parentRunId === 'string' ? [r.parentRunId] : []), actor = String(r.actor ?? '');
  if (actor.startsWith('run:')) for (let at = actor.indexOf(':'); at >= 0; at = actor.indexOf(':', at + 1)) out.add(actor.slice(at + 1));
  return out;
}

/**
 * Notes for one map which awaited runs have ended, or were never started because Flo's run ended before she sent the wake. `read` is a read of the factory, which a check round makes once for each path; `agentId` is an agent's id there.
 * `teamId`: the product's team on the factory, when it has one. What cannot be read or found changes nothing: Flo then waits as long as before.
 */
export async function lookAtAwaited(o: { turns: FlowTurns; map: string; now: number; teamId?: string | undefined; agentId: (role: string) => string; read: (path: string) => Promise<FactoryAnswer | null> }): Promise<void> {
  const all = o.turns.awaited(o.map, o.now), waits = all.filter((w) => !w.ended && !w.passed && o.now - Date.parse(w.at) >= LOOK_MS);
  if (!waits.length) return;
  const active = rows(await o.read('/api/v1/runs?active=true'))?.filter(goesOn);
  if (!active) return;
  for (const w of waits) {
    const id = o.agentId(w.agent);
    const mine = (r: Row) => r.agentId === id && wokenBy(r, w.run) && typeof r.runId === 'string';
    if (active.some(mine)) continue;
    // One run of Flo's can wake the same agent for two stories. The factory does not say which is which, so all of them have to be over.
    const runs = rows(await o.read(`/api/v1/runs?agent=${encodeURIComponent(id)}`))?.filter(mine) ?? [];
    if (runs.length < all.filter((x) => x.agent === w.agent && x.run === w.run).length) {
      // Fewer runs than wakes. Once her run is over, no wake can come from it any more.
      const over = await unsentSince(o, w.run, id, active);
      if (over === undefined || runs.some((run) => goesOn(run) || active.some((r) => causedBy(r, String(run.runId))))) continue;
      o.turns.ended(o.map, w, over, o.now);
      continue;
    }
    // Its helpers still work, the factory has just woken the agent again for one of them, or whom it woke at its end is at it.
    if (runs.some((run) => goesOn(run) || active.some((r) => r.parentRunId === run.runId || wokenBy(r, String(run.runId)))) || active.some((r) => r.agentId === id && r.trigger === 'helper-run-ended')) continue;
    o.turns.ended(o.map, w, Math.max(...runs.map((r) => Date.parse(String(r.updatedAt)) || o.now)), o.now, (runs.at(-1)!.result as Row | null | undefined)?.stopped === 'step_limit');
  }
}

/**
 * When Flo's run ended, if a wake of `agent` that it did not send is surely not there: her own list says that the run is over, by itself and a while ago,
 * and the agent has no live run for this product that the wake could have gone into. Else undefined.
 */
async function unsentSince(o: { now: number; teamId?: string | undefined; agentId: (role: string) => string; read: (path: string) => Promise<FactoryAnswer | null> }, run: string, agent: string, active: Row[]): Promise<number | undefined> {
  if (active.some((r) => r.agentId === agent && !(o.teamId && r.teamId && r.teamId !== o.teamId))) return undefined;
  const flow = o.agentId('flow'), hers = rows(await o.read(`/api/v1/runs?agent=${encodeURIComponent(flow)}`))?.find((r) => r.agentId === flow && r.runId === run);
  // One that a person stopped is no reason to wake anybody.
  if (!hers || !['DONE', 'FAILED', 'TIMED_OUT'].includes(String(hers.state))) return undefined;
  const at = Date.parse(String(hers.updatedAt));
  return o.now - at >= LOOK_MS ? at : undefined;
}
