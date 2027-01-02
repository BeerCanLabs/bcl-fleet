// Work on an approved map that stands still because a run of an agent was lost, or ended without waking Flo: the run checks
// find it and wake Flo again (docs/flow-handoff.md, "Lost wakes"). What to do next is found by Flo's own tool, so a wake
// too many only makes her look. Each one costs money, so the pauses grow, a person who has to act is looked for once a day at most, and a map on which
// for a week nothing came further and no person did anything rests until somebody does. Her own looks are neither. Kept in the data folder, so a restart or a second portal does not wake more.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withoutOldWay, YOUR_TEAM, type DemoProgress } from '../maps/progress.ts';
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
/** While a person has to act, or an agent was asked too often today, Flo looks no more often than this. */
export const DAY_MS = 24 * 60 * 60_000;
/** An agent woken only a moment ago may not be seen at work yet. */
export const GAP_MS = 5 * 60_000;
/** Flo's tool starts a story whose runs came to nothing anew after half an hour (LOST_SECONDS in flow_story.py). */
export const RETRY_MS = 31 * 60_000;
/** A refused call starts nothing, so it is tried again soon. */
export const REFUSED_MS = 5 * 60_000;
/** Each wake without progress makes the next pause twice as long, up to this. */
export const LONGEST_MS = DAY_MS;
/** A map that came no further and for which no person did anything for this long rests: Flo is not started for it any more until somebody acts. */
export const OLD_MS = 7 * DAY_MS;
/** Whatever happens, the portal starts Flo no more often than this in an hour for one map. */
export const MOST_AN_HOUR = 6;
const HOUR_MS = 60 * 60_000;
/** What held up the work from outside puts off the rest of a map only until Flo was started this often without progress, so that it cannot cost without end. */
const MOST_HELD = 30;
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
  /** When something of it came further: a story, a demo or Rev's review of the epic. A start, also of a story, and a look of Flo's are not that. */
  progress: string[];
  /** When something was heard that is no progress. */
  heard: string[];
  /** When the run of the agent Flo waits for ended. Absent while it goes on, and when the portal cannot tell. */
  ended?: string | undefined;
  /** The agents Flo waits for now, as her tool said. */
  waits?: Awaited[];
  /** The run of an agent she waits for that somebody stopped in the factory. */
  cancelled?: { who: string; at: string; by?: string } | undefined;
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

/** A message of somebody of the team to Flo. */
export interface Wrote { by: string; text: string; at: string }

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
  /** Every step found so far, and everything her tool did, without the commits. A new one is progress; there are only so many. */
  steps?: string[];
  done?: string[];
  /** When somebody of the team last answered, as Flo's tool or the map's page says. */
  actedAt?: string;
  /** What somebody wrote to Flo on the map's page and no run of hers was started with yet. */
  wrote?: Wrote;
  step?: StepNote;
  /** What Flo's tool last did itself, such as merging a pull request. */
  did?: { what: string; at: string };
  /** When the portal started Flo in the last hour. */
  sent?: string[];
  /** The factory took no wake. It does not count as one, and is over when something happens. */
  refused?: { at: string; why: string; times: number };
  /** When nothing could go on last because of something outside the map: the factory took no wake or held a run, or GitHub did not answer. The week after which a map rests begins then. */
  heldAt?: string;
  /** A person stopped a run of Flo's that an agent had woken. */
  stopped?: { at: string; by?: string };
}

export interface Standing {
  /** `person`: only somebody of the team or an admin can bring it on. `stopped`: a person stopped a run. `resting`: for a week nothing came further and nobody did anything.
   * In the last two, and at a closed epic, the portal starts Flo only when a person acts. */
  state: 'finished' | 'moving' | 'person' | 'stopped' | 'resting';
  /** A run works now, or the next one is about to. */
  active?: true;
  /** Who stopped whose run, when `stopped`. */
  stopped?: { who: string; at: string; by?: string };
  /** Since when it rests. */
  restsSince?: string;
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

/** When the work last came further, or a person last did something for it. */
const progressOf = (f: MapFacts, w: MapWatch): number =>
  Math.max(time(w.progressAt), ...f.progress.map(time), actedAt(f, w));
/** When a person last did something for it. */
const actedAt = (f: MapFacts, w: MapWatch): number => Math.max(time(f.flow.goAt), time(f.acted), time(w.actedAt), time(w.wrote?.at));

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

/** Only a person gets a closed epic or pull request open again, and Flo is not started to look whether they did. */
const CLOSED = new Set(['epic_closed', 'map_pull_closed']);

/** An agent did not manage what it was woken for. Flo asks it again by herself after a while, so no person is needed. */
export const triesAgain = (step: string): boolean => step === 'story_lost' || step.endsWith('-stuck');

/** Flo's own run for the map came to nothing, as far as its record says. What the factory's lists of runs say comes first (missed-runs.ts). */
function ownMissed(f: MapFacts, w: MapWatch, started: number): Missed | undefined {
  const { flow } = f;
  if (flow.later) return { kind: 'later', at: iso(started || time(flow.watch?.since)) };
  // Her tool was heard of since, so she came to it.
  if (!started || Math.max(time(w.step?.at), time(w.heardAt)) >= started) return undefined;
  if (flow.watch?.factoryState === 'CANCELLED') return undefined; // a person did that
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
  const acted = actedAt(f, w);
  const closed = w.step !== undefined && CLOSED.has(w.step.step) && acted <= stepAt;
  const said = w.step && (closed || stepAt >= progressAt) ? { ...w.step, why: withoutOldWay(w.step.why) } : undefined;
  const refused = w.refused && time(w.refused.at) > event ? w.refused : undefined;
  const asked = wakes.at(-1)?.open ? { at: wakes.at(-1)!.at } : undefined;
  const atWorkNow = f.looking || isLive(f.flow, now) || isLive(f.productRun, now) || atWork || Boolean(asked)
    || now - Math.max(last, ...waits.map((x) => time(x.at))) < GAP_MS || now - time(f.flow.goAt) < GAP_MS;
  const as = (state: Standing['state'], next?: number, more: Partial<Standing> = {}): Standing => ({
    state, since: iso(progressAt || event), wakes: n, ...(atWorkNow ? { active: true } : {}), ...(next === undefined ? {} : { next: iso(next) }), ...(said ? { said } : {}), ...(w.did ? { did: w.did } : {}),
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
  const since = Math.max(stepAt, time(f.flow.goAt));
  const again = refused && time(refused.at) + Math.min(REFUSED_MS * 2 ** (refused.times - 1), HOUR_MS);
  // Somebody wrote to her: she is started with it at once.
  if (w.wrote) return as('moving', at(again || time(w.wrote.at)));
  // A person stopped a run in the factory. Nothing starts it again but a person, or an agent who wakes Flo.
  const own = f.flow.watch?.factoryState === 'CANCELLED' ? { who: 'flow', at: f.flow.watch.since, ...(f.flow.watch.stoppedBy ? { by: f.flow.watch.stoppedBy } : {}) } : undefined;
  const hers = w.stopped && { who: 'flow', ...w.stopped };
  const stopped = [own, hers, f.cancelled].filter((x) => x && time(x.at) > Math.max(stepAt, acted)).sort((a, b) => time(a!.at) - time(b!.at)).at(-1);
  if (stopped && !atWork) return as('stopped', undefined, { stopped });
  if (closed && !atWork) return as('person');
  const quietSince = Math.max(progressAt, n < MOST_HELD ? Math.max(time(w.heldAt), time(w.refused?.at)) : 0);
  if (now - quietSince >= OLD_MS && !atWork) return as('resting', undefined, { restsSince: iso(quietSince + OLD_MS) });
  const person = (said?.do === 'tell_team' && !triesAgain(said.step) && !building && !atWork) || (f.demos.length > 0 && !canMove(f));
  const missed = person ? undefined : f.missed && time(f.missed.at) > since ? f.missed : ownMissed(f, w, Math.max(time(f.flow.goAt), time(w.wakes.at(-1)?.at)));
  const silent = missed?.kind === 'silent' ? time(missed.at) + SILENT_MS : 0;
  const more = missed && now >= silent ? { missed } : {}, state = person ? 'person' as const : 'moving' as const;
  if (again) return as(state, at(again), more);
  // What other agents do meanwhile on the map does not tell her, so it is no reason to wait.
  const soon: number[] = [];
  if (missed) soon.push(Math.max(time(missed.at), last, silent - pause(ENDED_MS)));
  if (acted > since) soon.push(Math.max(acted, last));
  // While a person has to act, a run that ended is looked at once.
  if (f.ended && (!person || time(f.ended) > Math.max(stepAt, last))) soon.push(Math.max(time(f.ended), from));
  // She found nobody to wake and nothing is being built: nobody is at work who could wake her.
  if (!person && said && (said.do === 'none' || said.do === 'call') && !building && !waits.length) soon.push(from);
  if (soon.length) return as(state, at(Math.min(...soon) + pause(ENDED_MS)), more);
  // What people do in the portal is seen there, so this look is only for what they do elsewhere.
  if (person) return as('person', at(from + DAY_MS));
  if (atWork) return as('moving');
  if (said?.step.endsWith('-stuck') && !building) return as('moving', at(from + DAY_MS), more);
  if (said?.step === 'story_lost') return as('moving', at(from + pause(RETRY_MS)), more);
  return as('moving', at(from + pause(building ? Math.max(QUIET_MS, f.checkAfterMinutes * 60_000) : QUIET_MS)), more);
}

/** The factory holds her run, or that of the agent she waits for, for its budget, a person or because the agent is paused. */
const isHeld = (f: MapFacts, now: number): boolean => [f.flow, f.productRun].some((r) => isLive(r, now) && r!.watch?.factoryState?.startsWith('BLOCKED'))
  || (f.waits ?? []).some((x) => !x.ended && !x.cancelled && now - time(x.seen) < FRESH_MS && (x.state?.startsWith('BLOCKED') || now - time(x.at) >= DAY_MS));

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
  wake: (map: MapFacts, at: string, wrote?: Wrote) => Promise<WakeAnswer>;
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
  note(place: MapPlace, { did, acted, ...found }: Omit<StepNote, 'at'> & { did?: string; /** When somebody of the team answered, as her tool found now. */ acted?: string }): void {
    const at = iso(this.now());
    this.change(place, (w) => {
      const first = (known: string[] = [], one: string): string[] | null => (known.includes(one) ? null : [...known, one].slice(-300));
      const step = first(w.steps, found.step);
      // Starting the same checks again is the same thing, whatever the commit is.
      const done = did ? first(w.done, did.replace(/\b[0-9a-f]{7,40}\b/g, '').trim()) : null;
      if (step) w.steps = step;
      if (done) w.done = done;
      if (step || done) w.progressAt = at;
      const person = acted ? Math.min(time(acted), this.now()) : w.step && CLOSED.has(w.step.step) && found.step !== w.step.step ? this.now() : 0;
      if (person > time(w.actedAt)) w.actedAt = iso(person);
      if (did) w.did = { what: did, at };
      w.step = { ...found, at };
    });
  }

  /** Nothing can go on now, for a reason outside the map. Said again within the hour, it changes nothing. */
  held(place: MapPlace): void {
    if (this.now() - time(this.watchOf(place).heldAt) >= HOUR_MS) this.change(place, (w) => { w.heldAt = iso(this.now()); });
  }

  /** A person stopped a run of Flo's for this map. */
  stop(place: MapPlace, at: string, by?: string): void {
    if (time(at) > time(this.watchOf(place).stopped?.at)) this.change(place, (w) => { w.stopped = { at, ...(by ? { by } : {}) }; });
  }

  /** When a person last did something on it. */
  actedAt(f: MapFacts): string { return iso(actedAt(f, this.watchOf(f))); }

  /** Somebody of the team wrote to Flo on the map's page: she is started with it at the next check, unless a run of hers works. */
  write(place: MapPlace, by: string, text: string): void {
    this.change(place, (w) => { w.wrote = { by, text, at: iso(this.now()) }; delete w.refused; });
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
      this.attempt(map, () => { if (isHeld(map, this.now())) this.held(map); });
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
        if (!open.taken || this.now() - time(open.at) < QUIET_MS) return { at: open.at, again: true }; // what was written since is for the next one
        // The factory will not say any more which run that was. It counts as a wake, and the next one comes after its pause.
        delete open.open;
        return null;
      }
      w.wakes.push({ at: iso(this.now()), open: true });
      return { at: w.wakes.at(-1)!.at, again: false, ...(w.wrote ? { wrote: w.wrote } : {}) };
    });
    return call ? this.send(map, call.at, this.o.wake, call.again, call.wrote) : null;
  }

  private async send(map: MapFacts, at: string, send: LostWorkOptions['wake'], again: boolean, wrote?: Wrote): Promise<WakeAnswer> {
    const answer = await send(map, at, wrote);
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
        if (this.now() - time(at) >= HOUR_MS) w.heldAt = iso(this.now()); // the factory gave no answer until now
        if (wrote && w.wrote?.at === wrote.at) { w.actedAt = wrote.at; delete w.wrote; }
        w.sent = [...(w.sent ?? []).filter((x) => this.now() - time(x) < HOUR_MS), iso(this.now())];
        return;
      }
      w.wakes = w.wakes.filter((x) => x !== mine);
      if (answer.kind === 'refused') {
        w.refused = { at: iso(this.now()), why: answer.why, times: (w.refused?.times ?? 0) + 1 };
        w.heldAt = w.refused.at;
      }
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
