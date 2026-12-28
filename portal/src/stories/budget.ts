// The phase budget and the review round budget (process/phases.md, "Budget caps spend"): a warning at
// `phase.budget_warn_pct`, no new stories at 100%, and work in progress finishes its current review round, then stops.
// Unset means no cap. Only the product owner raises a cap, in the product's settings.

import type { ProductConfig } from '../config/schema.ts';
import type { RunCost } from './run-costs.ts';
import { storyName } from './plan.ts';

export interface PhaseBudget {
  phase: number;
  spentUsd: number;
  /** null: no cap is set. */
  capUsd: number | null;
  warnPct: number;
  state: 'no-cap' | 'ok' | 'warn' | 'spent';
  /** What Flo posts on the phase issue, for `warn` and `spent`. */
  message?: string;
}

const usd = (n: number): string => `$${n.toFixed(2)}`;
/** To a millionth of a dollar, so adding many small costs neither passes nor misses a cap by a rounding error. */
const sum = (rows: RunCost[]): number => Math.round(rows.reduce((n, r) => n + r.costUsd, 0) * 1e6) / 1e6;

export function phaseBudget(config: ProductConfig, costs: RunCost[], phase: number): PhaseBudget {
  const spentUsd = sum(costs.filter((c) => c.phase === phase));
  const { budget_usd: capUsd, budget_warn_pct: warnPct } = config.phase;
  const base = { phase, spentUsd, capUsd, warnPct };
  if (capUsd === null) return { ...base, state: 'no-cap' };
  const said = `phase #${phase} has spent ${usd(spentUsd)} of its ${usd(capUsd)} budget`;
  if (spentUsd >= capUsd) return { ...base, state: 'spent', message: `${said}. No new story starts, and each story in progress stops after its current review round, until the product owner raises phase.budget_usd` };
  if (spentUsd * 100 >= capUsd * warnPct) return { ...base, state: 'warn', message: `${said} (${Math.floor((spentUsd / capUsd) * 100)}%). At 100% no new story starts` };
  return { ...base, state: 'ok' };
}

/** Why a new story may not start now, or null. */
export function phaseHold(budget: PhaseBudget): string | null {
  return budget.state === 'spent' ? `the phase budget is spent (${usd(budget.spentUsd)} of ${usd(budget.capUsd!)}); only the product owner can raise phase.budget_usd` : null;
}

/** Why small work may not start for the product now, or null: the budget of the phase in progress is spent. */
export function smallWorkHold(config: ProductConfig, costs: RunCost[], phase: number | null): string | null {
  return phase === null ? null : phaseHold(phaseBudget(config, costs, phase));
}

/** The runs a review round is made of. A run that does not say whose it is counts, so a cap is never missed. */
const REVIEW_AGENTS = new Set([undefined, 'rev', 'juror']);

/** Why a story may not go on to another review round after `round`, or null. */
export function roundHold(config: ProductConfig, costs: RunCost[], story: string, round: number): string | null {
  const cap = config.review.round_budget_usd;
  if (cap === null) return null;
  const spent = sum(costs.filter((c) => c.story === story && c.round === round && REVIEW_AGENTS.has(c.agent)));
  return spent >= cap ? `review round ${round} of ${storyName(story)} cost ${usd(spent)}, and the round budget is ${usd(cap)}; only the product owner can raise review.round_budget_usd` : null;
}
