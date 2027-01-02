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
/** Who stopped a run, when the factory says so. */
export const stoppedBy = (r: Row): string | undefined => {
  const by = r.cancelledBy ?? r.canceledBy ?? r.cancelled_by;
  return typeof by === 'string' && /^[\w.:@+ -]{1,100}$/.test(by) ? by : undefined;
};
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
  const all = o.turns.awaited(o.map, o.now), waits = all.filter((w) => !w.ended && !w.cancelled && !w.passed && o.now - Date.parse(w.at) >= LOOK_MS);
  if (!waits.length) return;
  const active = rows(await o.read('/api/v1/runs?active=true'))?.filter(goesOn);
  if (!active) return;
  for (const w of waits) {
    const id = o.agentId(w.agent);
    const mine = (r: Row) => r.agentId === id && wokenBy(r, w.run) && typeof r.runId === 'string';
    const live = active.find(mine);
    if (live) { o.turns.seen(o.map, w, String(live.state), o.now); continue; }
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
    if (runs.some((run) => goesOn(run) || active.some((r) => r.parentRunId === run.runId || wokenBy(r, String(run.runId)))) || active.some((r) => r.agentId === id && r.trigger === 'helper-run-ended')) { o.turns.seen(o.map, w, 'WORKING', o.now); continue; }
    const last = runs.reduce((a, b) => (Date.parse(String(b.updatedAt)) >= Date.parse(String(a.updatedAt)) ? b : a));
    if (last.state === 'CANCELLED') { o.turns.cancelled(o.map, w, Date.parse(String(last.updatedAt)) || o.now, stoppedBy(last), o.now); continue; }
    o.turns.ended(o.map, w, Math.max(...runs.map((r) => Date.parse(String(r.updatedAt)) || o.now)), o.now, (runs.at(-1)!.result as Row | null | undefined)?.stopped === 'step_limit');
  }
}

/**
 * Since when nothing is going to come of a wake of `agent` that Flo's run did not send: the latest of her run's end and the ends of the agent's runs
 * for this product, because the wake may have gone into one of those, which then told her. Undefined while her run is not over by itself, while she or
 * the agent is live for this product, and until a while after that latest end.
 */
async function unsentSince(o: { now: number; teamId?: string | undefined; agentId: (role: string) => string; read: (path: string) => Promise<FactoryAnswer | null> }, run: string, agent: string, active: Row[]): Promise<number | undefined> {
  const ours = (r: Row) => !(o.teamId && r.teamId && r.teamId !== o.teamId);
  const flow = o.agentId('flow'), listOf = async (id: string) => rows(await o.read(`/api/v1/runs?agent=${encodeURIComponent(id)}`))?.filter((r) => r.agentId === id);
  const hers = await listOf(flow), its = (await listOf(agent))?.filter(ours);
  if (!hers || !its || [...active, ...hers, ...its].some((r) => (r.agentId === flow || r.agentId === agent) && goesOn(r) && ours(r))) return undefined;
  // A helper of one of its runs still works, so it is woken again.
  if (its.some((run) => active.some((r) => causedBy(r, String(run.runId))))) return undefined;
  // One that a person stopped is no reason to wake anybody.
  const mine = hers.find((r) => r.runId === run);
  if (!mine || !['DONE', 'FAILED', 'TIMED_OUT'].includes(String(mine.state))) return undefined;
  const ended = Date.parse(String(mine.updatedAt));
  if (!ended) return undefined;
  const latest = Math.max(ended, ...its.map((r) => Date.parse(String(r.updatedAt)) || 0));
  return o.now - latest >= LOOK_MS ? latest : undefined;
}
