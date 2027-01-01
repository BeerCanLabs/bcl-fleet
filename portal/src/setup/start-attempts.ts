// Starts whose outcome the portal does not know yet, so one go starts one run (docs/flow-handoff.md, section 6).
// An attempt is written down before the factory is asked and removed once the factory's answer is certain. While one
// is open, the same start is not sent again until the run was looked for, or the wait is over.
// Holds keys and times, never a token. Kept on disk under the portal data folder.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeDataFileSync } from '../data-folder-write.ts';
import type { FactoryAnswer, NoFactoryAnswer } from './factory-client.ts';
import { parseDataFile } from '../kept-file.ts';

export interface StartAttempt {
  /** What is being started, for example `go:widget-shop:epic-1:r2`. */
  scope: string;
  /** Sent as the Idempotency-Key header and as `startKey` in the wake input. */
  key: string;
  agentId: string;
  /** Epoch ms of the latest time it was sent. */
  at: number;
}

/** How long a start with no certain outcome is not sent again. */
export const START_WAIT_MS = 15 * 60_000;

export type StartOutcome =
  | { kind: 'answer'; answer: FactoryAnswer }
  | { kind: 'found'; run: Record<string, unknown> }
  | { kind: 'not-sent' }
  /** The factory may have started a run. `again`: this call sent nothing, because an earlier one is still open. */
  | { kind: 'unknown'; again: boolean };

export class StartAttempts {
  private readonly open = new Map<string, StartAttempt>();
  private readonly going = new Map<string, Promise<unknown>>();
  private readonly file?: string;

  constructor(opts: { dataDir?: string } = {}) {
    if (!opts.dataDir) return;
    mkdirSync(opts.dataDir, { recursive: true });
    this.file = join(opts.dataDir, 'start-attempts.json');
    try {
      const snap = parseDataFile(readFileSync(this.file, 'utf8'), this.file) as { attempts?: StartAttempt[] };
      for (const a of snap.attempts ?? []) this.open.set(a.scope, a);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private save(): void {
    if (this.file) writeDataFileSync(this.file, JSON.stringify({ attempts: [...this.open.values()] }, null, 2));
  }

  get(scope: string): StartAttempt | undefined { return this.open.get(scope); }

  close(scope: string): void {
    if (this.open.delete(scope)) this.save();
  }

  /** Look again for the run an open attempt started. When it is found the attempt is closed. */
  async resolve(scope: string | undefined, find: (attempt: StartAttempt) => Promise<Record<string, unknown> | null>): Promise<Record<string, unknown> | null> {
    const attempt = scope ? this.open.get(scope) : undefined;
    const run = attempt ? await find(attempt) : null;
    if (run && scope) this.close(scope);
    return run;
  }

  /** Runs `job` once for callers that ask for the same start at the same time; they all get its result. */
  once<T>(scope: string, job: () => Promise<T>): Promise<T> {
    const going = this.going.get(scope) as Promise<T> | undefined;
    if (going) return going;
    const mine = job().finally(() => this.going.delete(scope));
    this.going.set(scope, mine);
    return mine;
  }

  /** Send a start, unless an earlier one with no certain outcome is still open for the same scope. */
  async start(o: {
    scope: string;
    agentId: string;
    now: number;
    /** The key of this start, when another portal on the same data folder would send the same one. */
    key?: string;
    find: (attempt: StartAttempt) => Promise<Record<string, unknown> | null>;
    send: (key: string) => Promise<FactoryAnswer | NoFactoryAnswer>;
  }): Promise<StartOutcome> {
    const earlier = this.open.get(o.scope);
    if (earlier) {
      const found = await o.find(earlier);
      if (found) {
        this.close(o.scope);
        return { kind: 'found', run: found };
      }
      if (o.now < earlier.at + START_WAIT_MS) return { kind: 'unknown', again: true };
    }
    const attempt: StartAttempt = { scope: o.scope, key: earlier?.key ?? o.key ?? randomUUID(), agentId: o.agentId, at: o.now };
    this.open.set(o.scope, attempt);
    this.save();
    const answer = await o.send(attempt.key);
    if (answer.status === 0) {
      if ((answer as NoFactoryAnswer).sent) return { kind: 'unknown', again: false };
      if (earlier) { this.open.set(o.scope, earlier); this.save(); } else this.close(o.scope);
      return { kind: 'not-sent' };
    }
    // A gateway gave up waiting; the factory behind it may have started the run.
    if ([408, 502, 504].includes(answer.status)) return { kind: 'unknown', again: false };
    const accepted = answer as FactoryAnswer;
    // Accepted without a run id: a run may exist that the portal cannot name, so the attempt stays open.
    const runId = (accepted.body as { runId?: unknown } | null)?.runId;
    if (accepted.status >= 300 || typeof runId === 'string') this.close(o.scope);
    return { kind: 'answer', answer: accepted };
  }
}

/** Where the portal looks for a run by its start key. Needs factory support (docs/flow-handoff.md, section 6). */
export const runLookupPath = (agentId: string): string => `/api/v1/runs?agentId=${encodeURIComponent(agentId)}`;

/**
 * The run an attempt started, from the factory's answer to runLookupPath: only a run that carries the attempt's key.
 * Null means it cannot tell. A list without the key never proves there is no run, because it may be cut short.
 */
export function findStartedRun(answer: FactoryAnswer | null, key: string): Record<string, unknown> | null {
  const body = answer?.status === 200 ? answer.body : null;
  const rows = Array.isArray(body) ? body : (body as { runs?: unknown } | null)?.runs;
  if (!Array.isArray(rows)) return null;
  return rows.find((r) => (r?.idempotencyKey ?? r?.input?.startKey) === key && typeof r.runId === 'string') ?? null;
}

/** What the person is told while the outcome is unknown. */
export function unknownStart(who: 'Flo' | 'Archie', again: string, held: boolean): string {
  const minutes = START_WAIT_MS / 60_000;
  return held
    ? `The factory did not confirm an earlier start of ${who}, so the portal did not start another run. It cannot tell whether ${who} started. ` +
      `Check ${who}'s runs in the factory. If there is no run ${minutes} minutes after the earlier start, ${again}.`
    : `The factory did not confirm the start in time, so the portal cannot tell whether ${who} started. ` +
      `Check ${who}'s runs in the factory. For ${minutes} minutes the portal looks for that run and does not start a second one; after that, ${again} if there is no run.`;
}
