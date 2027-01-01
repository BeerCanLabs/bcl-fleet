// Whether Flo missed what an agent told her: her run ended without looking at the map, or Cody's run ended and she was never
// woken. Read from the factory's runs (docs/flow-handoff.md, "Lost wakes").
//
// Her tool tells the portal which run of hers found a step, so a run that said nothing did not look. Which map such a run was for
// follows from the runs themselves: a run of hers that looked at this map woke an agent, and that agent's run, or one after it, woke her.

import type { FactoryAnswer } from '../setup/factory-client.ts';
import { causedBy, goesOn, rows, type Row } from './awaited-runs.ts';

/** `empty`: Flo's run ended without looking at the map. `unsaid`: Cody's run ended and did not wake her. `at`: when that run ended. */
export interface Missed { kind: 'empty' | 'unsaid'; at: string }

/** A run that a person stopped, or that needs a person to start at all, is no reason to wake anybody. */
const CAME_TO_NOTHING: ReadonlySet<string> = new Set(['DONE', 'FAILED', 'TIMED_OUT']);

const time = (at: unknown): number => Date.parse(String(at ?? '')) || 0;

export interface MissedOptions {
  map: string;
  /** The run the portal started last for this map. */
  flowRun: string;
  /** The product's team on the factory, when it has one. */
  teamId?: string | undefined;
  /** When Flo's tool last found a step for the map. */
  stepAt?: string | undefined;
  /** The runs of Flo's that found a step, for each map. */
  looked: Readonly<Record<string, readonly string[]>>;
  agentId: (role: string) => string;
  /** A read of the factory, which a check round makes once for each path. */
  read: (path: string) => Promise<FactoryAnswer | null>;
}

/** The latest one. Null when there is none, when somebody is still at it, and when the factory cannot be read. */
export async function lookForMissed(o: MissedOptions): Promise<Missed | null> {
  const [flow, cody] = [o.agentId('flow'), o.agentId('cody')], step = time(o.stepAt);
  const listOf = async (id: string) => rows(await o.read(`/api/v1/runs?agent=${encodeURIComponent(id)}`));
  const active = rows(await o.read('/api/v1/runs?active=true'))?.filter(goesOn);
  // A live run of Flo's may be about to look. Only one for another product's team surely is not.
  if (!active || active.some((r) => r.agentId === flow && !(o.teamId && r.teamId && r.teamId !== o.teamId))) return null;
  const all = new Map<unknown, Row>();
  const add = (list: Row[]) => { for (const r of list) if (typeof r.runId === 'string') all.set(r.runId, r); };
  const [flows, codys] = [await listOf(flow), await listOf(cody)];
  if (!flows || !codys) return null;
  const everLooked = new Set(Object.values(o.looked).flat());
  // A step that was found after the run began covers it: her tool looks at the whole map.
  const open = (r: Row) => !goesOn(r) && !everLooked.has(String(r.runId)) && time(r.createdAt) > step;
  if (!flows.some(open) && !codys.some((r) => !goesOn(r) && time(r.updatedAt) > step)) return null;
  add(flows); add(codys);
  for (const role of ['rev', 'archie', 'tessa', 'thanos']) {
    const list = await listOf(o.agentId(role));
    if (!list) return null;
    add(list);
  }
  add(active);

  const runs = [...all.values()], found: Missed[] = [];
  const note = (kind: Missed['kind'], at: number) => { if (at) found.push({ kind, at: new Date(at).toISOString() }); };
  const own = all.get(o.flowRun);
  if (own && open(own) && CAME_TO_NOTHING.has(String(own.state)) && !runs.some((r) => causedBy(r, o.flowRun))) note('empty', time(own.updatedAt));

  // A run of hers that looked at two maps does not say for which of them it woke somebody.
  const others = new Set(Object.entries(o.looked).flatMap(([map, ids]) => (map === o.map ? [] : ids)));
  const ours = [...new Set([...(o.looked[o.map] ?? []), o.flowRun])].filter((id) => !others.has(id));
  for (const root of runs.filter((r) => r.agentId !== flow && ours.some((id) => causedBy(r, id)))) {
    // What that agent's run led to: its helpers, whom it woke and whom those woke, up to Flo.
    const work = new Set([root]), told: Row[] = [];
    for (const at of work) for (const r of runs) if (causedBy(r, String(at.runId))) { if (r.agentId === flow) told.push(r); else work.add(r); }
    // The factory wakes an agent again when its helper ended, and does not say here for which run.
    if ([...work, ...told].some(goesOn) || active.some((r) => r.trigger === 'helper-run-ended' && [...work].some((w) => w.agentId === r.agentId))) continue;
    const last = told.sort((a, b) => time(a.createdAt) - time(b.createdAt)).at(-1);
    if (last) { if (open(last) && CAME_TO_NOTHING.has(String(last.state))) note('empty', time(last.updatedAt)); continue; }
    // The other agents are in what her tool says she waits for (awaited-runs.ts).
    const ended = Math.max(...[...work].map((r) => time(r.updatedAt)));
    if (root.agentId === cody && CAME_TO_NOTHING.has(String(root.state)) && ended > step) note('unsaid', ended);
  }
  return found.sort((a, b) => time(a.at) - time(b.at)).at(-1) ?? null;
}
