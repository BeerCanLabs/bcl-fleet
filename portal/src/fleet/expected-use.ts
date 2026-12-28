// How much each fleet agent is expected to use, for splitting the fleet budget (setup/fleet-budget.ts). Token counts
// only: no model and no price is named here.

export type FleetRole = 'flow' | 'archie' | 'cody' | 'rev' | 'tessa' | 'thanos';

/** `input` includes what is read from the prompt cache; `cachedShare` is that part of it, from 0 to 1. */
interface Tokens { input: number; output: number; cachedShare: number }

/** Coding passes a story takes on average: the first one, and the fixes after a send-back. */
export const PASSES_PER_STORY = 2.5;

/**
 * Juror runs for one story. Every pass is reviewed by each juror; a pass with findings is then voted on by as many new
 * jurors (docs/rev-flip.md). The last pass is the clean one, so it has no vote. Three jurors: 12 runs.
 */
export const jurorRuns = (jurors: number, passes = PASSES_PER_STORY): number => jurors * (passes + Math.max(0, passes - 1));

/**
 * Tokens of one run: input and output as measured, except Tessa's. Tessa's, and every cached share, are assumptions until
 * recorded costs correct them (process/cost.md, "Estimate and recorded cost"). An agent that works in many steps reads
 * most of its input again from the cache.
 */
export const TOKENS_PER_RUN = {
  archie: { input: 1_200_000, output: 110_000, cachedShare: 0.8 },
  flow: { input: 12_000, output: 1_200, cachedShare: 0.5 },
  cody: { input: 380_000, output: 16_000, cachedShare: 0.8 },
  rev: { input: 190_000, output: 6_000, cachedShare: 0.7 },
  juror: { input: 95_000, output: 2_500, cachedShare: 0.5 },
  tessa: { input: 150_000, output: 5_000, cachedShare: 0.8 },
  thanos: { input: 950_000, output: 60_000, cachedShare: 0.8 },
} as const satisfies Record<FleetRole | 'juror', Tokens>;

/** The phase the split is made for: five stories, planned once by Archie, with one deploy that needs Thanos. */
const STORIES = 5;
const JURORS = 3;
/** An output token costs about five times an input token, and an economy model about a fifth of a standard one. */
const OUTPUT_WEIGHT = 5;
const ECONOMY_WEIGHT = 0.2;
/** No agent gets less than this share: an agent with no budget left stops, and Flo's stop would stop the fleet. */
export const SMALLEST_SHARE = 0.05;

/** Each agent's expected use, in the same unit for all. The jurors run on Rev's budget. */
export function expectedUse(): Record<FleetRole, number> {
  const run = (who: keyof typeof TOKENS_PER_RUN): number => TOKENS_PER_RUN[who].input + OUTPUT_WEIGHT * TOKENS_PER_RUN[who].output;
  const passes = STORIES * PASSES_PER_STORY;
  return {
    flow: passes * run('flow') * ECONOMY_WEIGHT,
    archie: run('archie'),
    cody: passes * run('cody'),
    rev: passes * run('rev') + STORIES * jurorRuns(JURORS) * run('juror') * ECONOMY_WEIGHT,
    tessa: passes * run('tessa'),
    thanos: run('thanos'),
  };
}

/** Shares that add up to 1, in proportion to `use`, with none below SMALLEST_SHARE. */
export function sharesOf(use: Record<string, number>): Record<string, number> {
  const raised = new Set<string>();
  for (;;) {
    const rest = Object.entries(use).filter(([r]) => !raised.has(r));
    const total = rest.reduce((n, [, u]) => n + u, 0);
    const left = 1 - raised.size * SMALLEST_SHARE;
    const low = rest.filter(([, u]) => (u / total) * left < SMALLEST_SHARE);
    if (!low.length) return Object.fromEntries(Object.entries(use).map(([r, u]) => [r, raised.has(r) ? SMALLEST_SHARE : (u / total) * left]));
    for (const [r] of low) raised.add(r);
  }
}
