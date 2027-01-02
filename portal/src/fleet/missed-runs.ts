// Whether Flo missed what an agent told her: her run ended without looking at the map, or Cody's run ended and she was never
// woken. Read from the factory's runs (docs/flow-handoff.md, "Lost wakes").
//
// Her tool tells the portal which run of hers found a step, so a run that said nothing did not look. Which map such a run was for
// follows from the runs themselves: a run of hers that looked at this map woke an agent, and that agent's run, or one after it, woke her.

import type { FactoryAnswer } from '../setup/factory-client.ts';
import { causesOf, goesOn, rows, stoppedBy, type Row } from './awaited-runs.ts';

/** `empty`: Flo's run ended without a step for the map. `unsaid`: Cody's run ended and did not wake her. `silent`: Flo was started and her tool was never heard of.
 * `stopped`: a person stopped a run of Flo's for this map, also one that an agent had woken. It comes before all others, because nobody starts her after that.
 * `later`: the factory could not start her when a person told her to go. `at`: when that run ended, or the start. */
export interface Missed {
  kind: 'empty' | 'unsaid' | 'silent' | 'later' | 'stopped';
  /** Who stopped her run, when the factory says so. */
  by?: string;
  at: string;
  /** How Flo's run ended, when not by itself. */
  state?: 'FAILED' | 'TIMED_OUT' | 'LOST';
  /** Her tool was called in it, and had found no step yet. */
  asked?: true;
}

/** A run that a person stopped, or that needs a person to start at all, is no reason to wake anybody. */
const CAME_TO_NOTHING: ReadonlySet<string> = new Set(['DONE', 'FAILED', 'TIMED_OUT']);

/** An agent that wakes Flo at the end of its run ends within this time. One that went on for longer told her something before its end. */
const LAST_WORD_MS = 3 * 60_000;

const time = (at: unknown): number => Date.parse(String(at ?? '')) || 0;

export interface MissedOptions {
  map: string;
  /** The run the portal started last for this map. */
  flowRun: string;
  /** The product's team on the factory, when it has one. */
  teamId?: string | undefined;
  /** When Flo's tool last found a step for the map. */
  stepAt?: string | undefined;
  /** When a person last did something on the map: a stop from before then is over. */
  actedAt?: string | undefined;
  /** The runs of Flo's that found a step, for each map. */
  looked: Readonly<Record<string, readonly string[]>>;
  /** The runs of Flo's in which her tool was called and has found no step. */
  asked?: readonly string[];
  agentId: (role: string) => string;
  /** A read of the factory, which a check round makes once for each path. */
  read: (path: string) => Promise<FactoryAnswer | null>;
}

/** The latest one. Null when there is none, when somebody is still at it, and when the factory cannot be read. */
export async function lookForMissed(o: MissedOptions): Promise<Missed | null> {
  const [flow, cody] = [o.agentId('flow'), o.agentId('cody')], step = time(o.stepAt), held = Math.max(step, time(o.actedAt));
  const cut = (r: Row) => r.state === 'CANCELLED' && time(r.updatedAt) > held;
  const listOf = async (id: string) => rows(await o.read(`/api/v1/runs?agent=${encodeURIComponent(id)}`));
  const active = rows(await o.read('/api/v1/runs?active=true'))?.filter(goesOn);
  // A live run of Flo's may be about to look. Only one for another product's team surely is not.
  const floWorks = (list: Row[]) => list.some((r) => r.agentId === flow && goesOn(r) && !(o.teamId && r.teamId && r.teamId !== o.teamId));
  if (!active || floWorks(active)) return null;
  const all = new Map<unknown, Row>();
  const add = (list: Row[]) => { for (const r of list) if (typeof r.runId === 'string') all.set(r.runId, r); };
  const [flows, codys] = [await listOf(flow), await listOf(cody)];
  if (!flows || !codys || floWorks(flows)) return null;
  const everLooked = new Set(Object.values(o.looked).flat());
  // A step that was found after the run began covers it: her tool looks at the whole map.
  const open = (r: Row) => !goesOn(r) && !everLooked.has(String(r.runId)) && time(r.createdAt) > step;
  if (!flows.some((r) => open(r) || cut(r)) && !codys.some((r) => !goesOn(r) && time(r.updatedAt) > step)) return null;
  add(flows); add(codys);
  for (const role of ['rev', 'archie', 'tessa', 'thanos']) {
    const list = await listOf(o.agentId(role));
    if (!list) return null;
    add(list);
  }
  add(active);

  const runs = [...all.values()], found: Missed[] = [];
  // Gone through once, so that thousands of runs are not gone through again for each one: what each run caused, and when each agent was last woken for a helper.
  const caused = new Map<string, Row[]>(), helped = new Map<unknown, number>();
  for (const r of runs) {
    for (const by of causesOf(r)) { const list = caused.get(by); if (list) list.push(r); else caused.set(by, [r]); }
    if (r.trigger === 'helper-run-ended') helped.set(r.agentId, Math.max(helped.get(r.agentId) ?? 0, time(r.createdAt)));
  }
  const by = (run: unknown): Row[] => caused.get(String(run)) ?? [];
  const note = (at: number, more: Omit<Missed, 'at'>) => { if (at) found.push({ ...more, at: new Date(at).toISOString() }); };
  // A run of hers that woke somebody did take a step, also when the portal did not keep that.
  const wokeSomebody = (r: Row) => by(r.runId).some((x) => x.agentId !== flow);
  const noteEmpty = (r: Row) => {
    if (!open(r) || !CAME_TO_NOTHING.has(String(r.state)) || wokeSomebody(r)) return;
    note(time(r.updatedAt), { kind: 'empty', ...(r.state === 'FAILED' || r.state === 'TIMED_OUT' ? { state: r.state } : {}), ...(o.asked?.includes(String(r.runId)) ? { asked: true } : {}) });
  };
  const noteStop = (r: Row) => { const who = stoppedBy(r); if (cut(r)) note(time(r.updatedAt), { kind: 'stopped', ...(who ? { by: who } : {}) }); };
  const own = all.get(o.flowRun);
  if (own) { noteEmpty(own); noteStop(own); }

  // A run of hers that looked at two maps does not say for which of them it woke somebody.
  const others = new Set(Object.entries(o.looked).flatMap(([map, ids]) => (map === o.map ? [] : ids)));
  const ours = new Set([...(o.looked[o.map] ?? []), o.flowRun].filter((id) => !others.has(id)));
  // Grows while it is gone through: a run of hers further on that woke somebody is the map's too. What was kept of her runs can be lost, or older than this check.
  for (const id of ours) for (const root of by(id).filter((r) => r.agentId !== flow)) {
    // What that agent's run led to: its helpers, whom it woke and whom those woke, up to Flo.
    const work = new Set([root]), told: Row[] = [];
    for (const at of work) for (const r of by(at.runId)) { if (r.agentId === flow) told.push(r); else work.add(r); }
    for (const r of told) if (!others.has(String(r.runId)) && wokeSomebody(r)) ours.add(String(r.runId));
    for (const r of told) if (!others.has(String(r.runId))) noteStop(r);
    // The factory wakes an agent again when its helper ended, and does not say here for which run.
    if ([...work, ...told].some(goesOn) || active.some((r) => r.trigger === 'helper-run-ended' && [...work].some((w) => w.agentId === r.agentId))) continue;
    const last = told.sort((a, b) => time(a.createdAt) - time(b.createdAt)).at(-1);
    if (last) noteEmpty(last);
    if (last && time(root.updatedAt) - time(last.createdAt) <= LAST_WORD_MS) continue;
    // A later run of the same agent after its helper ended can be this one going on, and is not linked to it.
    if ([...work].some((w) => (helped.get(w.agentId) ?? 0) > time(root.createdAt))) continue;
    // The other agents are in what her tool says she waits for (awaited-runs.ts).
    // Whoever Cody woke, such as Rev, may have told her after his end.
    const ended = last ? time(root.updatedAt) : Math.max(...[...work].map((r) => time(r.updatedAt)));
    if (root.agentId === cody && CAME_TO_NOTHING.has(String(root.state)) && ended > step) note(ended, { kind: 'unsaid' });
  }
  found.sort((a, b) => time(a.at) - time(b.at));
  return found.findLast((x) => x.kind === 'stopped') ?? found.at(-1) ?? null;
}
