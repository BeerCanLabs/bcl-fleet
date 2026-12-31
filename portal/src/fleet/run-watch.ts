// What the portal remembers about a factory run between reads, and when a run counts as stuck or lost
// (docs/flow-handoff.md, section 7). Pure functions: the clock is passed in.

import { isDeepStrictEqual } from 'node:util';

/** Kept on a run's record as `watch`. Times are ISO strings. */
export interface RunWatch {
  /** When the run entered the state it is in, as far as the portal knows. */
  since: string;
  /** The factory's own state at the latest read, for example BLOCKED_FOR_HUMAN. */
  factoryState?: string;
  readAt?: string;
  /** The first of the latest unbroken row of "no such run" answers. */
  missingSince?: string;
  /** The start this record came from, while its outcome is unknown (start-attempts.ts). */
  scope?: string;
  /** When Flo's tool found her next step in this run. She ends soon after, which a portal that cannot read runs does not see. */
  stepAt?: string;
  /** The alert already raised, so one problem raises one alert. */
  alerted?: string;
}

export interface WatchedRun {
  runId: string;
  state: string;
  progress: string;
  failure?: string;
  watch?: RunWatch;
}

/** The factory still owes an answer about this run: keep reading it. */
export const isUnfinished = (state: string): boolean => state === 'queued' || state === 'running' || state === 'stuck';
/** Nobody waits for this run any more, though it may still go on: it is stuck, or its agent has no budget left. */
export const isHeldUp = (run: { state: string; watch?: RunWatch }): boolean =>
  run.state === 'stuck' || (isUnfinished(run.state) && run.watch?.factoryState === 'BLOCKED_BUDGET_EXCEEDED');
/** Why it is held up, in plain words. */
export const heldUpText = (run: { progress: string; watch?: RunWatch }, who: string): string =>
  (run.watch?.factoryState === 'BLOCKED_BUDGET_EXCEEDED' ? `${who} has no budget left in the factory, so no answer comes. A factory admin can raise it.` : run.progress);
/** Flo may be started: there is no run, or it failed, or the factory does not know it. */
export const mayStartAgain = (run: { runId: string; state: string }): boolean => !run.runId || run.state === 'failed' || run.state === 'lost';

/** Flo's run on an approved map ended well, and yet no story of the map is being built or done: the work may never have begun. */
export const endedWithoutWork = (run: { runId: string; state: string; purpose?: string }, workBegun: boolean): boolean =>
  !workBegun && Boolean(run.runId) && run.state === 'succeeded' && run.purpose === 'map-handoff';

/** Minutes a run may stay in one state before it is stuck. Other states count as OTHER. */
export const RUN_LIMIT_MINUTES: Record<string, number> = {
  UNKNOWN: 15, QUEUED: 30, STARTING: 15, WORKING: 360,
  BLOCKED_FOR_HUMAN: 30, BLOCKED_BUDGET_EXCEEDED: 30, BLOCKED_UNHEALTHY: 30, OTHER: 60,
};

/** RUN_LIMIT_MINUTES with changes from text such as `WORKING=720,BLOCKED_FOR_HUMAN=60`. */
export function runLimits(text: string | undefined): Record<string, number> {
  const limits = { ...RUN_LIMIT_MINUTES };
  for (const part of (text ?? '').split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^([A-Z_]+)\s*=\s*(\d+(?:\.\d+)?)$/.exec(part);
    if (!m || !(m[1]! in RUN_LIMIT_MINUTES) || Number(m[2]) <= 0) {
      throw new Error(`PORTAL_RUN_LIMIT_MINUTES: "${part}" is not a state and a number of minutes, for example WORKING=360. States: ${Object.keys(RUN_LIMIT_MINUTES).join(', ')}`);
    }
    limits[m[1]!] = Number(m[2]);
  }
  return limits;
}

const iso = (now: number): string => new Date(now).toISOString();

/** The watch after the factory said which state the run is in. */
export function sawState(run: WatchedRun, factoryState: string, now: number): RunWatch {
  const { missingSince: _m, scope: _s, ...before } = run.watch ?? { since: iso(now) };
  return { ...before, factoryState, readAt: iso(now), since: before.factoryState && before.factoryState !== factoryState ? iso(now) : before.since };
}

/** One "no such run" answer can be a hiccup; the run is lost when the factory still says so this much later. */
export const LOST_AFTER_MS = 60_000;

/** The record after the factory said it knows no such run. */
export function sawMissing<T extends WatchedRun>(run: T, who: string, now: number): T {
  const before = run.watch ?? { since: iso(now) };
  const missingSince = before.missingSince ?? iso(now);
  const watch: RunWatch = { ...before, missingSince, readAt: iso(now) };
  if (run.state === 'lost' || now - Date.parse(missingSince) < LOST_AFTER_MS) return { ...run, watch };
  return {
    ...run, state: 'lost',
    progress: `The factory no longer knows ${who}'s run ${run.runId}, so its result cannot be read.`,
    watch: { ...watch, since: iso(now) },
  };
}

const time = (text: string | undefined): number => Date.parse(text ?? '') || 0;
const at = (text: string): string => `${text.slice(0, 16).replace('T', ' ')} UTC`;

export interface RunAlert {
  kind: 'stuck' | 'lost' | 'unknown';
  /** One key for one problem; the same problem never raises a second alert. */
  key: string;
  message: string;
}

/** The record judged by age, and the alert to raise when this is a new problem. Does not read the factory. */
export function judgeRun<T extends WatchedRun>(run: T, who: string, now: number, limits: Record<string, number>): { run: T; alert?: RunAlert } {
  const watch = run.watch ?? { since: iso(now) };
  let next: T = run.watch ? run : { ...run, watch };
  let alert: RunAlert | undefined;
  if (run.state === 'lost') {
    alert = { kind: 'lost', key: `lost:${watch.missingSince}`, message: run.progress };
  } else {
    const state = run.state === 'unknown' ? 'UNKNOWN' : watch.factoryState ?? (run.state === 'queued' ? 'QUEUED' : 'WORKING');
    const minutes = (now - Date.parse(watch.since)) / 60_000;
    if (minutes < (limits[state] ?? limits.OTHER!)) return { run: next };
    if (run.state === 'unknown') {
      alert = { kind: 'unknown', key: `unknown:${watch.since}`, message: `${who} was asked to start at ${at(watch.since)} and the factory never confirmed it. Check ${who}'s runs in the factory.` };
    } else {
      if (watch.stepAt && !(time(watch.readAt) > time(watch.stepAt))) {
        const progress = `${who}'s run ${run.runId} found its next step at ${at(watch.stepAt)}. The portal has not read since whether it has ended.`;
        return { run: run.progress === progress ? next : { ...next, progress } };
      }
      const read = watch.readAt && now - Date.parse(watch.readAt) < 10 * 60_000;
      const message = read
        ? `${who}'s run ${run.runId} has been ${state} in the factory since ${at(watch.since)}.${state === 'BLOCKED_FOR_HUMAN' ? ` ${who} is waiting for a person.` : ''}`
        : `${who}'s run ${run.runId} was last known to be ${state}, at ${at(watch.readAt ?? watch.since)}, and the portal has not been able to read it since. Open it in the factory.`;
      alert = { kind: 'stuck', key: `stuck:${state}:${watch.since}`, message };
      if (run.state !== 'stuck' || run.progress !== message) next = { ...next, state: 'stuck', progress: message };
    }
  }
  if (watch.alerted === alert.key) return { run: next };
  return { run: { ...next, watch: { ...watch, alerted: alert.key } }, alert };
}

/**
 * Whether a page view stores what it learnt about a run: the run ended, or an unconfirmed start was found. Anything
 * else a view learns (the run moved on, or the factory does not know it) is only noted in memory, and the run checks
 * store it. So looking at a run again and again writes nothing (docs/flow-handoff.md, section 7).
 */
export function viewStores(before: WatchedRun, after: WatchedRun): boolean {
  return after.runId !== before.runId || after.state === 'succeeded' || after.state === 'failed';
}

/** Nothing worth storing changed: only `updatedAt`, or the time of the read by less than five minutes. */
export function sameRun(next: { watch?: RunWatch }, stored: { watch?: RunWatch }): boolean {
  if (Date.parse(next.watch?.readAt ?? '') - Date.parse(stored.watch?.readAt ?? '') >= 5 * 60_000) return false;
  const plain = (run: { watch?: RunWatch }) => ({ ...run, updatedAt: '', ...(run.watch ? { watch: { ...run.watch, readAt: Boolean(run.watch.readAt) } } : {}) });
  return isDeepStrictEqual(plain(next), plain(stored));
}
