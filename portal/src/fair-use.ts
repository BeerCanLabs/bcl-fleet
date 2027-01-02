// Fair use: how much one person, or one agent, may ask of the portal (docs/portal-sign-in.md, "Fair use"). Sign-in
// already keeps strangers out; this keeps one signed-in person, or a script running as them, from crowding out the rest.
// The limits are far above what the portal's own pages and the fleet's agents use.

/** Each allowance fills up again steadily, and a full one can be used at once. */
export interface Allowance { size: number; perSecond: number }

export interface FairUseLimits {
  /** Every request. */
  requests: Allowance;
  /** Requests that change something. */
  changes: Allowance;
  /** Bytes sent to be stored or checked. */
  bytes: Allowance;
  /** Bytes of a PRD's file beyond what any other request may have. The file is read and not kept. */
  files: Allowance;
  /** Seconds in which a program reads a PRD's file, however small the file is. */
  reading: Allowance;
}
export type Use = keyof FairUseLimits;

const MB = 1024 * 1024;
const perMinute = (n: number): Allowance => ({ size: n, perSecond: n / 60 });
const perDay = (n: number): Allowance => ({ size: n, perSecond: n / 86_400 });
const perHour = (n: number): Allowance => ({ size: n, perSecond: n / 3_600 });

/** For one person. */
export const PERSON_LIMITS: FairUseLimits = { requests: perMinute(600), changes: perMinute(300), bytes: perDay(20 * MB), files: perHour(100 * MB), reading: perHour(600) };
/** For one agent: every run of it, for every product, counts as the same agent. */
export const AGENT_LIMITS: FairUseLimits = { requests: perMinute(6_000), changes: perMinute(3_000), bytes: perHour(200 * MB), files: perHour(100 * MB), reading: perHour(600) };

export class FairUseSettingsError extends Error {}

/** PERSON_LIMITS and AGENT_LIMITS, multiplied by PORTAL_FAIR_USE_FACTOR (default 1; 0 turns the limits off). */
export function fairUseFromEnv(env: Record<string, string | undefined> = process.env): FairUse | null {
  const raw = env.PORTAL_FAIR_USE_FACTOR?.trim();
  const factor = raw ? Number(raw) : 1;
  if (!Number.isFinite(factor) || factor < 0) throw new FairUseSettingsError('PORTAL_FAIR_USE_FACTOR must be a number such as 2, or 0 to turn the limits off');
  if (factor === 0) return null;
  const times = (l: FairUseLimits): FairUseLimits => Object.fromEntries(Object.entries(l).map(([k, a]: [string, Allowance]) => [k, { size: a.size * factor, perSecond: a.perSecond * factor }])) as unknown as FairUseLimits;
  return new FairUse({ person: times(PERSON_LIMITS), agent: times(AGENT_LIMITS) });
}

/** Asked for more than fair use allows: refused with 429 and when to try again. */
export class TooManyRequestsError extends Error {
  readonly code = 'too_many_requests';
  readonly retryAfter: number;
  constructor(retryAfter: number) {
    const wait = retryAfter < 120 ? `${retryAfter} second${retryAfter === 1 ? '' : 's'}` : retryAfter < 7_200 ? `${Math.ceil(retryAfter / 60)} minutes` : `${Math.ceil(retryAfter / 3_600)} hours`;
    super(`You have sent the portal too much in a short time, so this request was not carried out. Try again in ${wait}.`);
    this.retryAfter = retryAfter;
  }
}

export class FairUse {
  private readonly limits: { person: FairUseLimits; agent: FairUseLimits };
  private readonly now: () => number;
  private readonly left = new Map<string, { amount: number; at: number; full: number }>();

  constructor(limits: { person?: FairUseLimits; agent?: FairUseLimits } = {}, now: () => number = Date.now) {
    this.limits = { person: limits.person ?? PERSON_LIMITS, agent: limits.agent ?? AGENT_LIMITS };
    this.now = now;
  }

  /**
   * Counts one use of each allowance named, or throws TooManyRequestsError. When one of them is used up none is counted,
   * so waiting as told is enough, and changes that are refused do not use up a person's reading.
   */
  take(who: User, uses: Partial<Record<Use, number>>): void {
    const counted = (Object.entries(uses) as Array<[Use, number]>).map(([use, amount]) => {
      const { size, perSecond } = this.limits[who.kind][use];
      // Something larger than the whole allowance is let through when the allowance is full, and uses all of it.
      const needs = Math.min(amount, size);
      const have = this.have(who, use);
      return { use, left: have - needs, wait: have < needs ? Math.max(1, Math.ceil((needs - have) / perSecond)) : 0 };
    });
    const wait = Math.max(...counted.map((c) => c.wait));
    if (wait > 0) throw new TooManyRequestsError(wait);
    for (const { use, left } of counted) this.keep(who, use, left);
  }

  /** Gives back what was counted ahead and not used after all. */
  giveBack(who: User, use: Use, amount: number): void {
    this.keep(who, use, Math.min(this.limits[who.kind][use].size, this.have(who, use) + amount));
  }

  private have(who: User, use: Use): number {
    const { size, perSecond } = this.limits[who.kind][use];
    const had = this.left.get(keyOf(who, use));
    return had ? Math.min(size, had.amount + Math.max(0, this.now() - had.at) / 1000 * perSecond) : size;
  }

  private keep(who: User, use: Use, amount: number): void {
    const { size, perSecond } = this.limits[who.kind][use];
    const now = this.now();
    this.left.set(keyOf(who, use), { amount, at: now, full: now + (size - amount) / perSecond * 1000 });
    // A full allowance is the same as none kept.
    if (this.left.size > 5_000) for (const [k, v] of this.left) if (v.full <= now) this.left.delete(k);
  }
}

export interface User { kind: 'person' | 'agent'; id: string }
const keyOf = (who: User, use: Use): string => `${who.kind} ${use} ${who.id}`;
