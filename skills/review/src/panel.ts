import type { JurorStatus } from './types.ts';

export interface Attempt<T> {
  status: JurorStatus | 'ok';
  value?: T;
}

export interface PanelMember<T> {
  id: string;
  model: string;
  status: JurorStatus;
  value?: T;
  replaced: boolean;
}

export interface PanelClient<T> {
  models: string[];
  /** Each attempt is given this long, then counted as a timeout (review.juror_timeout_seconds). */
  timeout_seconds: number;
  /** `signal` aborts when the attempt runs out of time. */
  run(id: string, model: string, signal: AbortSignal): Promise<T>;
}

class AttemptTimeout extends Error {}
class NoAnswer extends Error {}

/** The juror's call itself. What it throws means that no answer came, unlike an answer that cannot be read. */
export async function answered<R>(call: () => R | Promise<R>): Promise<R> {
  try {
    return await call();
  } catch (err) {
    throw new NoAnswer(err instanceof Error ? err.message : String(err), { cause: err });
  }
}

/** setTimeout fires at once above this many milliseconds. */
const MAX_TIMER_MS = 2 ** 31 - 1;

async function withTimeout<T>(seconds: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new AttemptTimeout(`timeout: no reply within ${seconds} s`));
      controller.abort();
    }, Math.min(seconds * 1000, MAX_TIMER_MS));
  });
  try {
    return await Promise.race([run(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fill a panel of `count` usable results. The slots run at the same time, and each asks at most three times. A call that
 * failed or timed out is replaced at once by an approved model that no other slot has and that did not fail in this
 * review. An unusable reply is asked once more first, and so is a failed one when no such model is there. The panel never
 * shrinks: a slot that stays empty makes it incomplete. `down`: the models that failed in this review; they come last.
 */
export async function fillPanel<T>(
  count: number,
  idPrefix: 'juror' | 'voter',
  client: PanelClient<T>,
  usable: (value: T) => boolean,
  down: Set<string> = new Set(),
): Promise<{ members: PanelMember<T>[]; complete: boolean; reason?: string }> {
  const models = [...client.models].sort((a, b) => Number(down.has(a)) - Number(down.has(b)));
  const modelAt = (index: number) => (models.length ? models[index % models.length]! : `model-${index}`);
  // Slot i starts on model i. Replacements take the models after those, in the order the slots need one.
  const holds = Array.from({ length: count }, (_, slot) => modelAt(slot));
  const spare = models.map((_, n) => modelAt(count + n));
  /** One that failed, or that another slot has, only with `shared`. */
  const other = (slot: number, shared: boolean): string | undefined => {
    const cost = (m: string) => (down.has(m) ? count + 1 : 0) + holds.filter((h) => h === m).length;
    const found = spare.filter((m) => m !== holds[slot] && (shared || cost(m) === 0)).sort((a, b) => cost(a) - cost(b))[0];
    if (found !== undefined) holds[slot] = found;
    return found;
  };

  const fillSlot = async (slot: number): Promise<PanelMember<T>> => {
    const id = `${idPrefix}-${slot + 1}`;
    let model = holds[slot]!, asked = 0, replaced = false;
    let status: JurorStatus = 'failed', lost = false, slow = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (lost || asked === 2) {
        const instead = other(slot, false) ?? (slow || asked === 2 ? other(slot, true) : undefined);
        if (instead !== undefined || asked === 2) {
          model = instead ?? model;
          asked = 0;
          replaced = true;
        }
      }
      asked += 1;
      lost = slow = false;
      try {
        const value = await withTimeout(client.timeout_seconds, (signal) => client.run(id, model, signal));
        if (usable(value)) return { id, model, status: replaced ? 'replaced' : 'ok', value, replaced };
        status = 'invalid';
      } catch (err) {
        status = err instanceof AttemptTimeout || (err instanceof Error && /timeout/i.test(err.message)) ? 'timeout' : 'failed';
        lost = err instanceof AttemptTimeout || err instanceof NoAnswer;
        slow = err instanceof AttemptTimeout;
        if (lost) down.add(model);
      }
    }
    return { id, model, status, replaced: true };
  };

  const members = await Promise.all(Array.from({ length: count }, (_, slot) => fillSlot(slot)));
  const empty = members.filter((m) => m.value === undefined).map((m) => m.id);
  if (empty.length) {
    return { members, complete: false, reason: `${empty.join(', ')} had no usable reply after retry and replacement` };
  }
  return { members, complete: true };
}
