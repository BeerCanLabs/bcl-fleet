// Pull requests take turns in a product's one test environment (docs/thanos-environments.md section 5a).
// A turn names the pull request and commit it is for and when it ends. It is taken before a deploy, kept while QA
// tests, and ended by QA or by its expiry.

import { randomUUID } from 'node:crypto';
import type { SharedStore } from './shared-store.ts';

export interface TurnHolder { pr?: number; sha: string }

export interface Turn {
  id: string;
  /** deploying: the environment is changing. testing: the version is up and QA may use it. ended: free. */
  phase: 'deploying' | 'testing' | 'ended';
  holder: TurnHolder;
  takenAt: string;
  expiresAt: string;
}

export const DEFAULT_TEST_MINUTES = 60;
export const DEFAULT_WAIT_MINUTES = 120;
/** Longer than a deploy can take, so a turn never expires under a running deploy: the ECS wait is limited to 20 minutes. */
export const DEPLOY_MINUTES = 60;

export function holderName(h: TurnHolder): string {
  return (h.pr ? 'pull request #' + h.pr : 'the configured branch') + ' at ' + h.sha.slice(0, 12);
}

const later = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

export function isActive(t: Turn | undefined): t is Turn {
  // A turn whose end cannot be read is treated as active: it is safer to wait than to replace a version under test.
  return t !== undefined && t.phase !== 'ended' && !(Date.parse(t.expiresAt) <= Date.now());
}

/** Write, and find out about a write that arrived although its answer was lost. */
async function put(store: SharedStore, turn: Turn, replaces: string | null): Promise<boolean> {
  if (await store.write(turn, replaces)) return true;
  const now = (await store.read<Turn>())?.value;
  return now?.id === turn.id && now.phase === turn.phase && now.expiresAt === turn.expiresAt;
}

export type TakeResult = { taken: Turn } | { busy: Turn } | { superseded: string };

export interface TakeOptions {
  waitMinutes: number;
  pollMs?: number;
  /** Says why this version no longer needs a turn (the pull request has moved on or is closed), or undefined. */
  superseded?: () => Promise<string | undefined>;
  /** Whether nobody will test the version that is up any more: it is tested, or its pull request is closed or has moved on. */
  finished?: (holder: TurnHolder, takenAt: string) => Promise<boolean>;
}

/**
 * Take the environment, waiting while another version has it. The same pull request may replace its own version once
 * it is up, because QA refuses a version that is no longer the head; never while a deploy is running.
 */
export async function takeTurn(store: SharedStore, holder: TurnHolder, opts: TakeOptions): Promise<TakeResult> {
  const until = Date.now() + opts.waitMinutes * 60_000;
  for (;;) {
    const why = await opts.superseded?.();
    if (why) return { superseded: why };
    const now = await store.read<Turn>();
    const current = now?.value;
    const own = holder.pr !== undefined && current?.holder.pr === holder.pr && current.phase === 'testing';
    if (!isActive(current) || own || (current.phase === 'testing' && await opts.finished?.(current.holder, current.takenAt))) {
      const turn: Turn = { id: randomUUID(), phase: 'deploying', holder, takenAt: new Date().toISOString(), expiresAt: later(DEPLOY_MINUTES) };
      if (await put(store, turn, now?.version ?? null)) return { taken: turn };
      continue; // someone else was first; look again at once
    }
    const left = until - Date.now();
    if (left <= 0) return { busy: current };
    await new Promise((r) => setTimeout(r, Math.min(left, opts.pollMs ?? 20_000)));
  }
}

/** Change a turn this process holds. Undefined when it is no longer held: it expired and someone else took it. */
async function change(store: SharedStore, id: string, to: Pick<Turn, 'phase' | 'expiresAt'>): Promise<Turn | undefined> {
  for (;;) {
    const now = await store.read<Turn>();
    if (now?.value.id !== id || now.value.phase === 'ended') return undefined;
    const next: Turn = { ...now.value, ...to };
    if (await put(store, next, now.version)) return next;
  }
}

export const startTesting = (store: SharedStore, turn: Turn, minutes: number) => change(store, turn.id, { phase: 'testing', expiresAt: later(minutes) });
export const endTurn = (store: SharedStore, turn: Turn) => change(store, turn.id, { phase: 'ended', expiresAt: new Date().toISOString() });

/** QA has finished with a version. Only the turn for exactly this pull request and commit ends, and not during a deploy. */
export async function releaseTurn(store: SharedStore, holder: TurnHolder): Promise<{ released: boolean; detail: string }> {
  const now = (await store.read<Turn>())?.value;
  if (!isActive(now)) return { released: false, detail: 'nothing to release: the test environment is free' };
  if (now.holder.pr !== holder.pr || now.holder.sha !== holder.sha) return { released: false, detail: 'not released: the turn is for ' + holderName(now.holder) };
  if (now.phase === 'deploying') return { released: false, detail: 'not released: this version is still being deployed' };
  return await endTurn(store, now) ? { released: true, detail: 'released the test environment' } : { released: false, detail: 'nothing to release: the turn has changed' };
}
