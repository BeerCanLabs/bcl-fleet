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
 * Fill a panel of `count` usable results. The slots run at the same time. A failed, timed-out or unusable reply is
 * asked once more, then replaced by another approved model. The panel never shrinks: a slot that stays empty makes it
 * incomplete.
 */
export async function fillPanel<T>(
  count: number,
  idPrefix: 'juror' | 'voter',
  client: PanelClient<T>,
  usable: (value: T) => boolean,
): Promise<{ members: PanelMember<T>[]; complete: boolean; reason?: string }> {
  const { models } = client;
  const modelAt = (index: number) => (models.length ? models[index % models.length]! : `model-${index}`);
  // Slot i starts on model i. Replacements take the models after those, in the order the slots need one.
  let spare = count;
  const replacementFor = (failed: string) => {
    for (let tries = 0; tries < models.length && modelAt(spare) === failed; tries++) spare += 1;
    return modelAt(spare++);
  };

  const fillSlot = async (slot: number): Promise<PanelMember<T>> => {
    const id = `${idPrefix}-${slot + 1}`;
    let model = modelAt(slot);
    let status: JurorStatus = 'failed';
    for (let attempt = 0; attempt < 3; attempt++) {
      const replaced = attempt === 2;
      if (replaced) model = replacementFor(model);
      try {
        const value = await withTimeout(client.timeout_seconds, (signal) => client.run(id, model, signal));
        if (usable(value)) return { id, model, status: replaced ? 'replaced' : 'ok', value, replaced };
        status = 'invalid';
      } catch (err) {
        status = err instanceof AttemptTimeout || (err instanceof Error && /timeout/i.test(err.message)) ? 'timeout' : 'failed';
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
