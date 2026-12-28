// What each role is expected to use for a plan, and what that costs at a model's price. Shared by the live estimate
// (estimates.ts) and the plan engine (finops.ts), so both count the same runs.

import { jurorRuns, TOKENS_PER_RUN } from '../../portal/src/fleet/expected-use.ts';

/** Token counts for one run, not model or price defaults. */
export const TOKEN_BASELINE = Object.freeze({
  chiefArchitect: TOKENS_PER_RUN.archie,
  finops: Object.freeze({ input: 15_000, output: 1_500, cachedShare: 0 }),
  conductor: TOKENS_PER_RUN.flow,
  coder: TOKENS_PER_RUN.cody,
  reviewer: TOKENS_PER_RUN.rev,
  juror: TOKENS_PER_RUN.juror,
  qa: TOKENS_PER_RUN.tessa,
  opsLeader: TOKENS_PER_RUN.thanos,
});

export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  /** Input read from the prompt cache. Unset: the factory names no such price, and it is priced as plain input. */
  cachedInputPerMTok?: number | null;
}

export interface ExpectedTokens { runs: number; input: number; cachedInput: number; output: number }

const round = (n: number): number => Math.floor(n + 0.5 + 1e-9);

/** One role's runs and tokens for a plan. `input` includes `cachedInput`. A juror's runs are its reviews and its votes. */
export function expectedTokens(role: string, plan: { stories: number; passes: number; deployPoints: number }): ExpectedTokens {
  const juror = role.startsWith('juror-');
  const use = TOKEN_BASELINE[(juror ? 'juror' : role) as keyof typeof TOKEN_BASELINE];
  if (!use) throw new Error(`unknown role ${role}`);
  const runs = juror ? plan.stories * jurorRuns(1, plan.passes)
    : role === 'chiefArchitect' || role === 'finops' ? 1
    : role === 'opsLeader' ? plan.deployPoints
    : plan.stories * plan.passes;
  const input = round(runs * use.input);
  return { runs, input, cachedInput: round(input * use.cachedShare), output: round(runs * use.output) };
}

export const validPrice = (p: unknown): p is ModelPrice => {
  const ok = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const price = p as ModelPrice | null | undefined;
  return Boolean(price) && ok(price!.inputPerMTok) && ok(price!.outputPerMTok) && (price!.cachedInputPerMTok == null || ok(price!.cachedInputPerMTok));
};

export function costOf(tokens: ExpectedTokens, price: ModelPrice): number {
  const cached = price.cachedInputPerMTok ?? price.inputPerMTok;
  return ((tokens.input - tokens.cachedInput) * price.inputPerMTok + tokens.cachedInput * cached + tokens.output * price.outputPerMTok) / 1_000_000;
}
