// Guided setup sets the fleet budget (map demo d9; docs/guided-setup.md, "Guided setup sets the fleet budget").
// The fleet admin picks one monthly budget for the fleet from a short list of amounts. The portal splits it by each
// fleet agent's expected use (fleet/expected-use.ts), so the busiest agent does not run out first, and sets each agent's monthly budget on the factory with the admin's own factory
// authorization (`PUT /api/v1/budget/agents/:id`, the budget Chuck Finley governs). That admits each agent held for
// its budget; the portal then starts the deploy of each agent waiting for one. The amounts never exceed the
// factory's own monthly total: when the factory's total cannot be read, no amount is offered. Nothing is spent here.

import type { PortalSession } from '../session.ts';
import type { FactoryReadiness } from './factory-readiness.ts';
import { expectedUse, sharesOf } from '../fleet/expected-use.ts';

/** The monthly amounts offered, in US dollars, before the factory's own total trims them. */
export const BUDGET_AMOUNTS = [50, 100, 150, 200, 300, 500] as const;
/** The agent that takes the cents left over from the split: it writes the code, so it spends the most. */
const REMAINDER_ROLE = 'cody';
/** Agents in these states are already running; a budget change needs no deploy. */
const DEPLOYED = new Set(['SLEEPING', 'IDLE', 'RUNNING', 'WORKING', 'TRAINING', 'DEPLOYING']);

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const money = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

export interface BudgetAgent { role: string; name: string; id: string; state: string; perMonthUsd: number | null }
export interface BudgetView { agents: BudgetAgent[]; factoryMonthUsd: number | null; choices: number[]; fleetMonthUsd: number | null; /** Each agent's share of each amount in `choices`, by amount and role. */ splits: Record<string, Record<string, number>>; message?: string }
export interface BudgetAgentResult { role: string; name: string; id: string; perMonthUsd: number; budget: 'set' | 'failed'; deploy: 'started' | 'not-needed' | 'failed' | 'skipped'; detail: string }

/** The amounts to offer: the list, trimmed to the factory's monthly total (the total itself if none fit); none when it is unknown. */
export function budgetChoices(factoryMonthUsd: number | null): number[] {
  if (factoryMonthUsd === null) return [];
  const fit = BUDGET_AMOUNTS.filter((a) => a <= factoryMonthUsd);
  return fit.length ? fit : factoryMonthUsd > 0 ? [factoryMonthUsd] : [];
}

/** The budget split by expected use, in cents, the remainder to Cody, so the shares add up to the fleet budget exactly. */
export function splitBudget(totalUsd: number, roles: readonly string[]): Record<string, number> {
  const use: Record<string, number> = expectedUse();
  const shares = sharesOf(Object.fromEntries(roles.map((r) => [r, use[r] ?? 0])));
  const cents = Math.round(totalUsd * 100);
  const each = new Map(roles.map((r) => [r, Math.floor(cents * shares[r]!)]));
  const extra = roles.includes(REMAINDER_ROLE) ? REMAINDER_ROLE : roles[0]!;
  each.set(extra, each.get(extra)! + cents - [...each.values()].reduce((n, c) => n + c, 0));
  return Object.fromEntries([...each].map(([r, c]) => [r, c / 100]));
}

function monthOf(policy: unknown): number | null {
  const b = rec(rec(policy).budgetUsd);
  return typeof b.perMonth === 'number' && Number.isFinite(b.perMonth) ? b.perMonth : null;
}

function refusal(status: number | undefined, name: string, what: string): string {
  if (status === undefined) return `The factory did not answer, so ${name}'s ${what} was not done. Try again in a moment.`;
  if (status === 401 || status === 403) return `The factory did not let you set ${name}'s ${what}. Only a factory admin or budget owner can.`;
  if (status === 404) return `${name} is not on the factory any more.`;
  return `The factory refused ${name}'s ${what} (HTTP ${status}).`;
}

export class FleetBudget {
  private readonly readiness: FactoryReadiness;
  constructor(readiness: FactoryReadiness) { this.readiness = readiness; }

  private async factoryMonth(session: PortalSession): Promise<number | null> {
    const r = await this.readiness.request(session, 'GET', '/api/v1/spend/budgets');
    if (!r || r.status !== 200) return null;
    const t = rec(rec(rec(r.body).current).budgets).totalMonthUsd;
    return typeof t === 'number' && Number.isFinite(t) && t >= 0 ? t : null;
  }

  /** The six agents with their monthly budgets, the factory's monthly total, and the amounts to offer. */
  async view(session: PortalSession): Promise<{ problem: string } | BudgetView> {
    const found = await this.readiness.fleetAgents(session);
    if ('problem' in found) return found;
    const [agents, factoryMonthUsd] = await Promise.all([
      Promise.all(found.agents.map(async (a): Promise<BudgetAgent> => {
        const pol = await this.readiness.request(session, 'GET', `/api/v1/agents/${encodeURIComponent(a.id)}/policy`);
        return { ...a, perMonthUsd: pol && pol.status === 200 ? monthOf(pol.body) : null };
      })),
      this.factoryMonth(session),
    ]);
    const choices = budgetChoices(factoryMonthUsd);
    const set = agents.map((a) => a.perMonthUsd);
    const fleetMonthUsd = set.every((v) => typeof v === 'number') ? Math.round(set.reduce((n, v) => n + (v as number), 0) * 100) / 100 : null;
    return {
      agents, factoryMonthUsd, choices, fleetMonthUsd,
      splits: Object.fromEntries(choices.map((amount) => [String(amount), splitBudget(amount, agents.map((a) => a.role))])),
      ...(factoryMonthUsd === null ? { message: 'I couldn\'t read this factory\'s monthly budget, so I can\'t offer an amount that fits inside it. Try again in a moment, or ask a factory admin to set the factory budget.' } : {}),
    };
  }

  /** Set the fleet's monthly budget: one of the offered amounts, split across the six agents, then deploy who waits. */
  async set(session: PortalSession, monthlyUsd: unknown): Promise<{ status: number; message: string; results?: BudgetAgentResult[] }> {
    const view = await this.view(session);
    if ('problem' in view) return { status: 409, message: view.problem };
    if (!view.choices.length) return { status: 409, message: view.message ?? 'This factory\'s monthly budget is $0, so there is no amount to give the fleet.' };
    if (typeof monthlyUsd !== 'number' || !view.choices.includes(monthlyUsd)) {
      return { status: 400, message: `Pick one of the amounts offered: ${view.choices.map(money).join(', ')} a month.` };
    }
    const shares = splitBudget(monthlyUsd, view.agents.map((a) => a.role));
    const results: BudgetAgentResult[] = [];
    // One at a time: the factory keeps the budgets in one versioned record, and a refusal should name one agent.
    for (const a of view.agents) {
      const perMonthUsd = shares[a.role]!;
      const put = await this.readiness.request(session, 'PUT', `/api/v1/budget/agents/${encodeURIComponent(a.id)}`, { budgetUsd: { perMonth: perMonthUsd } });
      if (!put || put.status !== 200) {
        results.push({ ...a, perMonthUsd, budget: 'failed', deploy: 'skipped', detail: refusal(put?.status, a.name, 'budget') });
      } else {
        results.push({ ...a, perMonthUsd, budget: 'set', deploy: 'not-needed', detail: `${money(perMonthUsd)} a month` });
      }
    }
    const unset = results.filter((r) => r.budget === 'failed');
    if (unset.length) {
      // A partial split leaves the fleet total short of what was chosen: deploy nothing, and say who has which budget.
      for (const r of results) if (r.budget === 'set') { r.deploy = 'skipped'; r.detail += '; not deployed until every agent has its share'; }
      const set = results.filter((r) => r.budget === 'set');
      return {
        status: 207,
        message: `The fleet budget is not complete: ${set.length} of six agents have their new share${set.length ? ` (${set.map((r) => r.name).join(', ')})` : ''}. ${unset.map((r) => `${r.name}: ${r.detail}`).join(' ')} No agent was deployed. Fix that, then set the budget again.`,
        results,
      };
    }
    // Setting a budget moves an agent held for it to waiting for a deploy; start each of those deploys.
    const after = await this.readiness.fleetAgents(session);
    if ('problem' in after) {
      for (const r of results) { r.deploy = 'skipped'; r.detail += '; not deployed: the factory agent list could not be read'; }
      return { status: 207, message: `The fleet budget is ${money(monthlyUsd)} a month, split across the six agents, but I couldn't check which agents to deploy. ${after.problem}`, results };
    }
    const stateOf = new Map(after.agents.map((a) => [a.id, a.state] as const));
    for (const r of results) {
      const state = stateOf.get(r.id) ?? '';
      if (DEPLOYED.has(state)) continue;
      if (state !== 'PENDING_DEPLOY') { r.deploy = 'skipped'; r.detail += `; not deployed: the factory says it is ${state || 'in an unknown state'}`; continue; }
      const dep = await this.readiness.request(session, 'POST', `/api/v1/registry/agents/${encodeURIComponent(r.id)}/deploy`, {});
      if (dep && (dep.status === 200 || dep.status === 202)) { r.deploy = 'started'; r.detail += '; deploy started'; }
      else { r.deploy = 'failed'; r.detail += `; ${refusal(dep?.status, r.name, 'deploy')}${typeof rec(dep?.body).message === 'string' ? ` ${String(rec(dep?.body).message)}` : ''}`; }
    }
    const failed = results.filter((r) => r.deploy === 'failed' || r.deploy === 'skipped');
    const message = failed.length
      ? `The fleet budget is ${money(monthlyUsd)} a month, split across the six agents, but ${failed.length} of six ${failed.length === 1 ? 'was' : 'were'} not deployed. ${failed.map((r) => `${r.name}: ${r.detail}`).join(' ')}`
      : `The fleet budget is ${money(monthlyUsd)} a month, split across the six agents.${results.some((r) => r.deploy === 'started') ? ' Their deploys have started; check again in a minute or two.' : ''}`;
    return { status: failed.length ? 207 : 200, message, results };
  }
}
