// Work on an approved map that stands still because a run of an agent was lost, or ended without waking Flo: the run checks
// find it and wake Flo again (docs/flow-handoff.md, "Lost wakes"). What to do next is found by Flo's own tool, so a wake
// too many only makes her look. There is no last wake, so no person has to start the work again; the pauses grow. Kept in the data folder, so a restart or a second portal does not wake more.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { YOUR_TEAM, type DemoProgress } from '../maps/progress.ts';
import { parseDataFile } from '../kept-file.ts';
import { fileLock } from '../file-lock.ts';
import { writeDataFileSync } from '../data-folder-write.ts';
import type { FlowRunRecord } from '../registry/product.ts';
import type { StoryRecord } from '../stories/board.ts';
import type { Missed } from './missed-runs.ts';
import type { Awaited } from '../stories/flow-turns.ts';
import { isUnfinished } from './run-watch.ts';

/** How long nothing may happen on a map, when nothing says that the run Flo waits for is over: Rev and Archie can work that long (LONGER in flow_next.py is a little shorter). */
export const QUIET_MS = 60 * 60_000;
/** After a run has ended, this long is enough for its answer to reach Flo. */
export const ENDED_MS = 3 * 60_000;
/** Her tool asks for its turn at the start of her run. One that has not by then did not come to it. */
export const SILENT_MS = 15 * 60_000;
/** While a person has to act, Flo looks whether it is done: nobody has to tell her. */
export const PERSON_MS = 15 * 60_000;
/** Flo's tool starts a story whose runs came to nothing anew after half an hour (LOST_SECONDS in flow_story.py). */
export const RETRY_MS = 31 * 60_000;
/** A refused call starts nothing, so it is tried again soon. */
export const REFUSED_MS = 5 * 60_000;
/** Each wake without progress makes the next pause twice as long, up to this. There is no last one. */
export const LONGEST_MS = 6 * 60 * 60_000;
/** A map on which nothing has happened for this long is looked at once a day. */
export const OLD_MS = 7 * 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** Whatever happens, the portal starts Flo no more often than this in an hour for one map. */
export const MOST_AN_HOUR = 6;
const HOUR_MS = 60 * 60_000;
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
  /** The agents Flo waits for now, as her tool said. */
  waits?: Awaited[];
  /** A run of Flo's is looking at the map at this moment, as her tool says. */
  looking?: boolean;
  /** When a person last did something on the map that Flo has to see, such as a sign-off. */
  acted?: string | undefined;
  /** Flo's run ended without looking at the map, or Cody's ended without waking her, and nobody is at it. */
  missed?: Missed | undefined;
  /** The fleet's agents, by every name they go by, in lower case. Somebody else whom a story waits for is a person. */
  agents: ReadonlySet<string>;
  /** After how many minutes a story that is being built is looked at again. */
  checkAfterMinutes: number;
}

/** The step Flo's tool found last. */
export interface StepNote {
  step: string; do: string; why: string; at: string;
  /** The issue or pull request it is about, as owner/name#12. */
  on?: string;
}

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
  /** What Flo's tool last did itself, such as merging a pull request. */
  did?: { what: string; at: string };
  /** When the portal started Flo in the last hour. */
  sent?: string[];
  /** The factory took no wake. It does not count as one, and is over when something happens. */
  refused?: { at: string; why: string; times: number };
}

export interface Standing {
  /** `person`: only somebody of the team or an admin can bring it on. */
  state: 'finished' | 'moving' | 'person';
  /** When the work last moved on. What Flo says again after a wake by the portal, or an agent's call, is no such time. */
  since: string;
  /** When the portal starts Flo by itself. Absent while an agent works, and when there is nothing to do. */
  next?: string;
  wakes: number;
  /** A run of Flo's works now. */
  flo?: true;
  /** The agents Flo waits for. */
  waits?: Awaited[];
  /** What Flo's tool found last, when nothing has moved since. */
  said?: StepNote;
  did?: MapWatch['did'];
  refused?: MapWatch['refused'];
  /** Flo's last run, or what should have woken her, came to nothing. */
  missed?: Missed;
  /** A wake without an answer: Flo may be starting. */
  asked?: { at: string };
}

const time = (at: string | undefined): number => Date.parse(at ?? '') || 0;
const iso = (ms: number): string => new Date(ms).toISOString();

/** The factory said a short while ago that this run goes on. False says only that the portal does not know of it. */
export const isLive = (run: FlowRunRecord | undefined, now: number): boolean =>
  Boolean(run?.runId) && isUnfinished(run!.state) && now - time(run!.watch?.readAt) < FRESH_MS;

const progressOf = (f: MapFacts, w: MapWatch): number =>
  Math.max(time(w.progressAt), ...f.progress.map(time), time(f.flow.goAt));

/** Only a person can bring it on: somebody was named who is no agent. */
function waitsForPerson(d: DemoProgress, agents: ReadonlySet<string>): boolean {
  if (d.stories.some((s) => s.state === 'running')) return false;
  if (d.state !== 'waiting') return false;
  const on = (d.waiting_on ?? YOUR_TEAM).trim().toLowerCase();
  return on !== 'other work' && !agents.has(on);
}

/** Whether something of the map can go on without a person. */
function canMove(f: MapFacts): boolean {
  const demos = new Map(f.demos.map((d) => [d.demo, d]));
  const held = (id: string, seen: Set<string>): boolean => {
    const d = demos.get(id);
    if (!d || d.state === 'done' || seen.has(id)) return false;
    seen.add(id);
    return waitsForPerson(d, f.agents) || (f.needs.get(id) ?? []).some((n) => held(n, seen));
  };
  return f.demos.some((d) => d.state !== 'done' && (d.stories.some((s) => s.state === 'running') || !held(d.demo, new Set())));
}

/** An agent did not manage what it was woken for. Flo asks it again by herself after a while, so no person is needed. */
export const triesAgain = (step: string): boolean => step === 'story_lost' || step.endsWith('-stuck');

/** Flo's own run for the map came to nothing, as far as its record says. What the factory's lists of runs say comes first (missed-runs.ts). */
function ownMissed(f: MapFacts, w: MapWatch, started: number): Missed | undefined {
  const { flow } = f;
  if (flow.later) return { kind: 'later', at: iso(started || time(flow.watch?.since)) };
  // Her tool was heard of since, so she came to it.
  if (!started || Math.max(time(w.step?.at), time(w.heardAt)) >= started) return undefined;
  if (flow.state === 'failed' || flow.state === 'lost') return { kind: 'empty', at: iso(Math.max(started, time(flow.watch?.since))), state: flow.state === 'lost' ? 'LOST' : 'FAILED' };
  // Before the time is over it is only when the portal will look, which the page does not call missed.
  return flow.state !== 'succeeded' ? { kind: 'silent', at: iso(started) } : undefined;
}

export function standing(f: MapFacts, w: MapWatch, now: number): Standing {
  const progressAt = progressOf(f, w);
  const wakes = w.wakes.filter((x) => time(x.at) > progressAt), last = time(wakes.at(-1)?.at), n = wakes.length;
  // A run that is lost is so since the portal noticed it, which is no event.
  const run = f.flow.state === 'lost' ? 0 : time(f.flow.watch?.since);
  const event = Math.max(progressAt, time(w.heardAt), time(w.step?.at), ...f.heard.map(time), f.flow.again ? 0 : run);
  const from = Math.max(event, run, last), stepAt = time(w.step?.at);
  const building = f.stories.some((s) => s.state === 'running');
  const waits = (f.waits ?? []).filter((x) => !x.ended && !x.passed);
  const atWork = waits.some((x) => now - time(x.seen) < FRESH_MS);
  const said = w.step && stepAt >= progressAt ? w.step : undefined;
  const refused = w.refused && time(w.refused.at) > event ? w.refused : undefined;
  const asked = wakes.at(-1)?.open ? { at: wakes.at(-1)!.at } : undefined;
  const as = (state: Standing['state'], next?: number, more: Partial<Standing> = {}): Standing => ({
    state, since: iso(progressAt || event), wakes: n, ...(next === undefined ? {} : { next: iso(next) }), ...(said ? { said } : {}), ...(w.did ? { did: w.did } : {}),
    ...(waits.length ? { waits } : {}), ...(refused ? { refused } : {}), ...(asked ? { asked } : {}), ...more,
  });
  const pause = (first: number): number => Math.min(first * 2 ** Math.min(n, 20), Math.max(first, LONGEST_MS));
  /** Not more often than MOST_AN_HOUR, whatever the reason is. */
  const at = (next: number): number => {
    const sent = (w.sent ?? []).map(time).filter((t) => now - t < HOUR_MS);
    return sent.length < MOST_AN_HOUR ? next : Math.max(next, sent.sort((a, b) => a - b).at(-MOST_AN_HOUR)! + HOUR_MS);
  };

  if (f.demos.length && f.demos.every((d) => d.state === 'done')) return as('finished');
  if (f.looking || isLive(f.flow, now) || isLive(f.productRun, now)) return as('moving', undefined, { flo: true });
  // The same call again. It starts one run, however often it is sent.
  if (asked) return as('moving', time(asked.at) + SENDING_MS);
  const person = (said?.do === 'tell_team' && !triesAgain(said.step) && !building && !atWork) || (f.demos.length > 0 && !canMove(f));
  const since = Math.max(stepAt, time(f.flow.goAt));
  const missed = person ? undefined : f.missed && time(f.missed.at) > since ? f.missed : ownMissed(f, w, Math.max(time(f.flow.goAt), time(w.wakes.at(-1)?.at)));
  const silent = missed?.kind === 'silent' ? time(missed.at) + SILENT_MS : 0;
  const more = missed && now >= silent ? { missed } : {}, state = person ? 'person' as const : 'moving' as const;
  if (refused) return as(state, at(time(refused.at) + Math.min(REFUSED_MS * 2 ** (refused.times - 1), HOUR_MS)), more);
  if (now - event > OLD_MS) return as(state, at(Math.max(last, event + OLD_MS - DAY_MS) + DAY_MS), more);
  // What other agents do meanwhile on the map does not tell her, so it is no reason to wait.
  const soon: number[] = [];
  if (missed) soon.push(Math.max(time(missed.at), last, silent - pause(ENDED_MS)));
  if (f.acted && time(f.acted) > since) soon.push(Math.max(time(f.acted), last));
  if (f.ended) soon.push(Math.max(time(f.ended), from));
  // She found nobody to wake and nothing is being built: nobody is at work who could wake her.
  if (said && (said.do === 'none' || said.do === 'call') && !building && !waits.length) soon.push(from);
  if (soon.length) return as(state, at(Math.min(...soon) + pause(ENDED_MS)), more);
  // What people say in the portal is seen there, so Flo has to look only for what they do elsewhere.
  if (person) return as('person', at(from + (said?.do === 'tell_team' ? pause(PERSON_MS) : DAY_MS)));
  if (atWork) return as('moving');
  if (said?.step === 'story_lost') return as('moving', at(from + pause(RETRY_MS)), more);
  return as('moving', at(from + pause(building ? Math.max(QUIET_MS, f.checkAfterMinutes * 60_000) : QUIET_MS)), more);
}

const isDue = (s: Standing, now: number): boolean => s.next !== undefined && time(s.next) <= now;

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
  note(place: MapPlace, { did, ...found }: Omit<StepNote, 'at'> & { did?: string }): void {
    const at = iso(this.now());
    this.change(place, (w) => {
      const seen = w.steps ?? [];
      // Also when what a person had to do is done.
      if (!seen.includes(found.step) || (w.step?.do === 'tell_team' && found.do !== 'tell_team')) { w.steps = [...seen.filter((x) => x !== found.step), found.step].slice(-100); w.progressAt = at; }
      if (did) w.did = { what: did, at };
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
      this.attempt(map, () => { if (isDue(this.standing(map), this.now())) due.push({ map, at: progressOf(map, this.watchOf(map)) }); });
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

  private async wake(map: MapFacts): Promise<WakeAnswer | null> {
    // Decided again and written down while no other portal can: whoever comes second finds the wake there.
    const call = this.change(map, (w) => {
      const found = standing(map, w, this.now());
      if (!isDue(found, this.now())) return null; // another portal was first
      if (!found.refused) delete w.refused;
      const progressAt = progressOf(map, w);
      w.wakes = w.wakes.filter((x) => time(x.at) > progressAt);
      if (progressAt) w.progressAt = iso(progressAt);
      const open = w.wakes.at(-1);
      if (open?.open) {
        if (!open.taken || this.now() - time(open.at) < QUIET_MS) return { at: open.at, again: true };
        // The factory will not say any more which run that was. It counts as a wake, and the next one comes after its pause.
        delete open.open;
        return null;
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
      if (answer.kind === 'started') {
        delete mine.open;
        delete w.refused;
        w.sent = [...(w.sent ?? []).filter((x) => this.now() - time(x) < HOUR_MS), iso(this.now())];
        return;
      }
      w.wakes = w.wakes.filter((x) => x !== mine);
      if (answer.kind === 'refused') w.refused = { at: iso(this.now()), why: answer.why, times: (w.refused?.times ?? 0) + 1 };
    });
    if (answer.kind === 'started') this.o.log?.(`Lost work: the work on ${about} does not go on by itself, so Flo was woken${answer.runId ? ` (run ${answer.runId})` : ''}`);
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
