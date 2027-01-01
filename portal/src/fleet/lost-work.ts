// Work on an approved map that stands still because a run of an agent was lost, or ended without waking Flo: the run checks
// find it and wake Flo again (docs/flow-handoff.md, "Lost wakes"). What to do next is found by Flo's own tool, so a wake
// too many only makes her look. Bounded, and kept in the data folder, so a restart or a second portal does not wake more.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { YOUR_TEAM, type DemoProgress } from '../maps/progress.ts';
import { parseDataFile } from '../kept-file.ts';
import { fileLock } from '../file-lock.ts';
import { writeDataFileSync } from '../data-folder-write.ts';
import type { FlowRunRecord } from '../registry/product.ts';
import type { StoryRecord } from '../stories/board.ts';
import type { Missed } from './missed-runs.ts';
import { isUnfinished } from './run-watch.ts';

/**
 * How long nothing may happen, and how often there is a wake without progress. The time is what flow_next.py gives Rev and
 * Archie (LONGER), and MOST_WAKES is its own: a wake before that would only make Flo wait for them.
 */
export const QUIET_MS = 60 * 60_000;
export const MOST_WAKES = 3;
/** After the run that Flo waits for has ended, this long is enough for its answer to reach her. */
export const ENDED_MS = 3 * 60_000;
/** When Flo missed what she was told, each further wake waits this many times longer: her model may need a while to answer again. */
export const MISSED_TIMES = 4;
/** A map on which nothing has happened for this long is a person's to take up again. */
export const OLD_MS = 7 * 24 * 60 * 60_000;
/** After this many refusals in a row the portal asks this seldom. */
const MANY_REFUSALS = 3;
const SLOW_MS = 6 * 60 * 60_000;
/** A read of a run this old says nothing about now. The run checks store one at least every five minutes. */
const FRESH_MS = 10 * 60_000;
/** A wake without an answer this young is still being sent, maybe by another portal. The call itself ends sooner. */
const SENDING_MS = 60_000;

export interface MapPlace { productId: string; mapId: string }

/** What the portal knows about an approved map for which Flo was told to go. */
export interface MapFacts extends MapPlace {
  flow: FlowRunRecord;
  /** Flo's latest run for the product, which can be about something else. */
  productRun?: FlowRunRecord;
  demos: DemoProgress[];
  /** The demos each demo needs. */
  needs: ReadonlyMap<string, readonly string[]>;
  /** The stories of the map. */
  stories: StoryRecord[];
  /** When the work moved on. */
  progress: string[];
  /** When something was heard that is no progress. */
  heard: string[];
  /** When the run of the agent Flo waits for ended. Absent while it goes on, and when the portal cannot tell. */
  ended?: string | undefined;
  /** Flo's run ended without looking at the map, or Cody's ended without waking her, and nobody is at it. */
  missed?: Missed | undefined;
  /** The fleet's agents, by every name they go by, in lower case. Somebody else whom a story waits for is a person. */
  agents: ReadonlySet<string>;
  /** After how many minutes a story that is being built is looked at again. */
  checkAfterMinutes: number;
}

/** The step Flo's tool found last. */
export interface StepNote { step: string; do: string; why: string; at: string }

interface Wake {
  at: string;
  /** No answer yet: the same call is sent again. */
  open?: true;
  /** The factory has this call, and has not said which run it started. */
  taken?: true;
}

export interface MapWatch {
  wakes: Wake[];
  progressAt?: string;
  heardAt?: string;
  /** Every step found so far. A new one is progress; there are only so many. */
  steps?: string[];
  step?: StepNote;
  /** The factory took no wake. It does not count as one, and is over when something happens. */
  refused?: { at: string; why: string; times: number };
}

export interface Standing {
  /** `old`: nothing has happened for so long that nobody is woken by the portal. `stopped`: it woke her as often as it may. */
  state: 'finished' | 'moving' | 'due' | 'person' | 'stopped' | 'old';
  /** When the work last moved on. What Flo says again after a wake by the portal, or an agent's call, is no such time. */
  since: string;
  /** Nothing has happened since for longer than it may take. */
  still: boolean;
  wakes: number;
  /** What Flo's tool found last, when nothing has moved since. */
  said?: StepNote;
  refused?: MapWatch['refused'];
  /** Why nothing moves, when Flo missed what she was told. */
  missed?: Missed;
  /** A wake without an answer: Flo may be starting. `long`: for so long that a person may start her all the same. */
  asked?: { at: string; long: boolean };
}

const time = (at: string | undefined): number => Date.parse(at ?? '') || 0;
const iso = (ms: number): string => new Date(ms).toISOString();

/** The factory said a short while ago that this run goes on. False says only that the portal does not know of it. */
export const isLive = (run: FlowRunRecord | undefined, now: number): boolean =>
  Boolean(run?.runId) && isUnfinished(run!.state) && now - time(run!.watch?.readAt) < FRESH_MS;

const progressOf = (f: MapFacts, w: MapWatch): number =>
  Math.max(time(w.progressAt), ...f.progress.map(time), time(f.flow.goAt));

/** Only a person can bring it on: somebody was named who is no agent, or its run was lost twice. */
function waitsForPerson(d: DemoProgress, stories: ReadonlyMap<string, StoryRecord>, agents: ReadonlySet<string>): boolean {
  const open = d.stories.filter((s) => s.state !== 'done');
  if (open.some((s) => s.state === 'running')) return false;
  if (open.length && open.every((s) => s.state === 'released' && stories.get(s.story)?.retried)) return true;
  if (d.state !== 'waiting') return false;
  const on = (d.waiting_on ?? YOUR_TEAM).trim().toLowerCase();
  return on !== 'other work' && !agents.has(on);
}

/** Whether something of the map can go on without a person. */
function canMove(f: MapFacts): boolean {
  const stories = new Map(f.stories.map((s) => [s.story, s]));
  const demos = new Map(f.demos.map((d) => [d.demo, d]));
  const held = (id: string, seen: Set<string>): boolean => {
    const d = demos.get(id);
    if (!d || d.state === 'done' || seen.has(id)) return false;
    seen.add(id);
    return waitsForPerson(d, stories, f.agents) || (f.needs.get(id) ?? []).some((n) => held(n, seen));
  };
  return f.demos.some((d) => d.state !== 'done' && (d.stories.some((s) => s.state === 'running') || !held(d.demo, new Set())));
}

export function standing(f: MapFacts, w: MapWatch, now: number): Standing {
  const progressAt = progressOf(f, w);
  const wakes = w.wakes.filter((x) => time(x.at) > progressAt);
  // A run that is lost is so since the portal noticed it, which is no event.
  const run = f.flow.state === 'lost' ? 0 : time(f.flow.watch?.since);
  const event = Math.max(progressAt, time(w.heardAt), time(w.step?.at), ...f.heard.map(time), f.flow.again ? 0 : run);
  const building = f.stories.some((s) => s.state === 'running');
  const quiet = building ? Math.max(QUIET_MS, f.checkAfterMinutes * 60_000) : QUIET_MS;
  const idle = now - Math.max(event, run, ...wakes.map((x) => time(x.at)));
  const latest = wakes.at(-1);
  const asked = latest?.open ? { at: latest.at, long: now - time(latest.at) >= QUIET_MS } : undefined;
  let said: StepNote | undefined;
  const refused = w.refused && time(w.refused.at) > event ? w.refused : undefined;
  let missed: Missed | undefined;
  const as = (state: Standing['state'], still = idle >= quiet): Standing =>
    ({ state, since: iso(progressAt || event), still, wakes: wakes.length, ...(said ? { said } : {}), ...(refused ? { refused } : {}), ...(missed ? { missed } : {}), ...(asked ? { asked } : {}) });

  if (f.demos.length && f.demos.every((d) => d.state === 'done')) return as('finished', false);
  if (isLive(f.flow, now) || isLive(f.productRun, now)) return as('moving', false);
  if (w.step && time(w.step.at) >= progressAt) said = w.step;
  // A story that is being built goes on without that person, and its run can be lost all the same.
  if (said?.do === 'tell_team' && !building) return as('person', true);
  if (f.demos.length && !canMove(f)) return as('person');
  if (now - event > OLD_MS) return as('old');
  // Over once her tool has found a step, or a person told her to go.
  if (f.missed && time(f.missed.at) > Math.max(time(w.step?.at), time(f.flow.goAt))) missed = f.missed;
  if (asked) return as(now - time(asked.at) < SENDING_MS ? 'moving' : 'due');
  if (wakes.length >= MOST_WAKES) return as(idle >= quiet ? 'stopped' : 'moving');
  if (refused && now - time(refused.at) < (refused.times >= MANY_REFUSALS ? SLOW_MS : QUIET_MS)) return as('moving');
  // What other agents do meanwhile on the map does not tell her, so it is no reason to wait.
  if (missed) {
    const since = Math.max(time(missed.at), ...w.wakes.map((x) => time(x.at)));
    return as(now - since >= ENDED_MS * MISSED_TIMES ** wakes.length ? 'due' : 'moving');
  }
  // Nobody is at work any more, so there is nothing to wait an hour for.
  if (f.ended && Math.min(idle, now - time(f.ended)) >= ENDED_MS) return as('due');
  return as(idle >= quiet * 2 ** wakes.length ? 'due' : 'moving');
}

export type WakeAnswer =
  | { kind: 'started'; runId?: string }
  | { kind: 'refused'; why: string }
  /** No answer that says whether she was started. `taken`: the factory has the call. */
  | { kind: 'unknown'; taken?: true }
  /** Something changed meanwhile, so nothing was sent. */
  | { kind: 'not-sent' };

export interface LostWorkOptions {
  dataDir?: string;
  now?: () => number;
  maps: () => Promise<MapFacts[]>;
  /** Flo can be woken without a person. */
  ready: () => boolean;
  /** `at` names the wake: the same one is the same call. */
  wake: (map: MapFacts, at: string) => Promise<WakeAnswer>;
  log?: (line: string) => void;
}

const keyOf = (p: MapPlace): string => `${p.productId}::${p.mapId}`;

export class LostWork {
  private readonly o: LostWorkOptions;
  private readonly now: () => number;
  private readonly file: string | null;
  private kept = new Map<string, MapWatch>();
  /** When an agent last asked about a map, until the next check stores it. */
  private readonly heard = new Map<string, MapPlace & { at: string }>();

  constructor(o: LostWorkOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.file = o.dataDir ? join(o.dataDir, 'lost-work.json') : null;
  }

  /** An agent asked about this map, so somebody is at work. */
  hear(place: MapPlace): void { this.heard.set(keyOf(place), { ...place, at: iso(this.now()) }); }

  /** Flo's tool found this step. */
  note(place: MapPlace, found: Omit<StepNote, 'at'>): void {
    const at = iso(this.now());
    this.change(place, (w) => {
      const seen = w.steps ?? [];
      if (!seen.includes(found.step)) { w.steps = [...seen, found.step].slice(-100); w.progressAt = at; }
      w.step = { ...found, at };
    });
  }

  watchOf(place: MapPlace): MapWatch {
    this.load();
    const w = structuredClone(this.kept.get(keyOf(place)) ?? { wakes: [] });
    const heard = this.heard.get(keyOf(place));
    return heard && time(heard.at) > time(w.heardAt) ? { ...w, heardAt: heard.at } : w;
  }

  standing(f: MapFacts): Standing { return standing(f, this.watchOf(f), this.now()); }

  /** Wakes Flo for one map at most: she does one thing at a time. A map that fails is left out, and the next has its turn. */
  async check(): Promise<void> {
    for (const [key, h] of this.heard) {
      this.attempt(h, () => {
        this.change(h, (w) => { if (time(h.at) > time(w.heardAt)) w.heardAt = h.at; });
        if (this.heard.get(key) === h) this.heard.delete(key);
      });
    }
    if (!this.o.ready()) return;
    const due: Array<{ map: MapFacts; at: number }> = [];
    for (const map of await this.o.maps()) {
      this.attempt(map, () => { if (this.standing(map).state === 'due') due.push({ map, at: progressOf(map, this.watchOf(map)) }); });
    }
    for (const { map } of due.sort((a, b) => a.at - b.at)) {
      const again = this.watchOf(map).wakes.at(-1)?.open === true;
      let answer: WakeAnswer | null = null;
      try { answer = await this.wake(map); } catch (e) { this.failed(map, e); }
      // A call that is only sent again and stays unclear does not hold up the maps after it.
      if (answer?.kind === 'started' || (answer?.kind === 'unknown' && !again)) return;
    }
  }

  /** The portal's calls are set up anew, so what was refused is tried again soon. */
  tryAgain(): void {
    this.load();
    for (const key of [...this.kept].filter(([, w]) => w.refused).map(([k]) => k)) {
      const [productId, mapId] = key.split('::') as [string, string];
      this.attempt({ productId, mapId }, () => this.change({ productId, mapId }, (w) => { delete w.refused; }));
    }
  }

  /** A wake that has no answer yet is sent once more now, so that a person's go does not start Flo beside it. */
  async finishOpen(map: MapFacts, send: LostWorkOptions['wake']): Promise<void> {
    const at = this.watchOf(map).wakes.at(-1);
    if (at?.open && time(at.at) > progressOf(map, this.watchOf(map))) await this.send(map, at.at, send, true);
  }

  private async wake(map: MapFacts): Promise<WakeAnswer | null> {
    // Decided again and written down while no other portal can: whoever comes second finds the wake there.
    const call = this.change(map, (w) => {
      const found = standing(map, w, this.now());
      if (found.state !== 'due') return null; // another portal was first
      if (!found.refused) delete w.refused;
      const progressAt = progressOf(map, w);
      w.wakes = w.wakes.filter((x) => time(x.at) > progressAt);
      if (progressAt) w.progressAt = iso(progressAt);
      const open = w.wakes.at(-1);
      if (open?.open) {
        if (!open.taken || this.now() - time(open.at) < QUIET_MS * 2 ** w.wakes.length) return { at: open.at, again: true };
        // The factory will not say any more which run that was. It counts as a wake, and the next one is due.
        delete open.open;
        if (w.wakes.length >= MOST_WAKES) return null;
      }
      w.wakes.push({ at: iso(this.now()), open: true });
      return { at: w.wakes.at(-1)!.at, again: false };
    });
    return call ? this.send(map, call.at, this.o.wake, call.again) : null;
  }

  private async send(map: MapFacts, at: string, send: LostWorkOptions['wake'], again: boolean): Promise<WakeAnswer> {
    const answer = await send(map, at);
    const about = `${map.mapId} of ${map.productId}`;
    if (answer.kind === 'unknown') {
      if (answer.taken) this.change(map, (w) => { const mine = w.wakes.find((x) => x.at === at && x.open); if (mine) mine.taken = true; });
      this.o.log?.(`Lost work: the factory did not say whether Flo was woken for ${about}; the same call is sent again`);
      return answer;
    }
    // An earlier try may have started her, so its call stays until there is an answer.
    if (answer.kind === 'not-sent' && again) return answer;
    this.change(map, (w) => {
      const mine = w.wakes.find((x) => x.at === at && x.open);
      if (!mine) return; // answered meanwhile
      if (answer.kind === 'started') { delete mine.open; delete w.refused; return; }
      w.wakes = w.wakes.filter((x) => x !== mine);
      if (answer.kind === 'refused') w.refused = { at: iso(this.now()), why: answer.why, times: (w.refused?.times ?? 0) + 1 };
    });
    if (answer.kind === 'started') this.o.log?.(`Lost work: nothing happened on ${about}, so Flo was woken again${answer.runId ? ` (run ${answer.runId})` : ''}`);
    if (answer.kind === 'refused') this.o.log?.(`Lost work: Flo could not be woken for ${about}: ${answer.why}`);
    return answer;
  }

  private attempt(place: MapPlace, work: () => void): void {
    try { work(); } catch (e) { this.failed(place, e); }
  }

  private failed(place: MapPlace, e: unknown): void {
    this.o.log?.(`Lost work: ${place.mapId} of ${place.productId} could not be looked at (${e instanceof Error ? e.message : String(e)})`);
  }

  private load(): void {
    if (!this.file) return;
    let text: string;
    try { text = readFileSync(this.file, 'utf8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      this.kept = new Map();
      return;
    }
    this.kept = new Map(Object.entries((parseDataFile(text, this.file) as { maps?: Record<string, MapWatch> }).maps ?? {}));
  }

  /** Changes one map's record while no other portal on this data folder can. */
  private change<T>(place: MapPlace, work: (w: MapWatch) => T): T {
    const release = this.file ? fileLock(`${this.file}.lock`, 200) : () => {};
    if (!release) throw new Error('another portal is changing lost-work.json');
    try {
      this.load();
      const w = this.kept.get(keyOf(place)) ?? { wakes: [] };
      const done = work(w);
      this.kept.set(keyOf(place), w);
      if (this.file) writeDataFileSync(this.file, JSON.stringify({ maps: Object.fromEntries(this.kept) }, null, 2));
      return done;
    } finally { release(); }
  }
}
