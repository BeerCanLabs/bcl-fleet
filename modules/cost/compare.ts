// Compares an estimate with what the phase's runs cost, agent by agent, so the owner can see how far to trust the next one.

import type { CostEstimate } from './estimates.ts';

/** The fields of a recorded run cost that are read here (portal/src/stories/run-costs.ts). */
export interface RecordedCost { costUsd: number; agent?: string; story?: string; phase?: number }

const AGENT_OF: Record<string, string> = {
  chiefArchitect: 'archie', finops: 'finley', conductor: 'flow', coder: 'cody', reviewer: 'rev', qa: 'tessa', opsLeader: 'thanos',
};

export interface ComparedAgent {
  /** A fleet agent, `juror` for all jurors, or `unknown` for runs that did not say whose they were. */
  agent: string;
  estimatedUsd: number;
  recordedUsd: number;
  /** Recorded runs, and how many were estimated (null in an estimate from before runs were counted). */
  runs: number;
  estimatedRuns: number | null;
  /** Recorded minus estimated. */
  gapUsd: number;
  /** The gap as a share of the estimate, in percent; null when nothing was estimated. */
  gapPct: number | null;
}

export interface CostComparison {
  estimateId: string;
  phase: number;
  /** False: no estimate was made for this phase, so the product's latest one is used. */
  estimatedForPhase: boolean;
  stories: { estimated: number; recorded: number };
  agents: ComparedAgent[];
  total: ComparedAgent;
  /** Estimated but in no run's cost: infrastructure is billed by the cloud, not by a run. */
  infraEstimatedUsd: number;
  /** Agents that were estimated and have no recorded run, so the recorded total may be too low. */
  notRecorded: string[];
  /** Runs of the product that were recorded for no phase, so they are in no phase's comparison. */
  withoutPhase: { runs: number; recordedUsd: number };
  summary: string;
}

/** To a hundredth of a cent. */
const cents = (n: number): number => Math.round(n * 1e4) / 1e4;
const usd = (n: number): string => `$${n.toFixed(2)}`;

interface Sums { estimated: number; recorded: number; runs: number; estimatedRuns: number | null }

function compared(agent: string, { estimated, recorded, runs, estimatedRuns }: Sums): ComparedAgent {
  const gap = recorded - estimated;
  return { agent, estimatedUsd: cents(estimated), recordedUsd: cents(recorded), runs, estimatedRuns, gapUsd: cents(gap), gapPct: estimated > 0 ? Math.round((gap / estimated) * 1000) / 10 : null };
}

const unphased = (w: { runs: number; recordedUsd: number }): string =>
  (w.runs ? ` ${w.runs} ${w.runs === 1 ? 'run' : 'runs'} (${usd(w.recordedUsd)}) of the product ${w.runs === 1 ? 'was' : 'were'} recorded for no phase and ${w.runs === 1 ? 'is' : 'are'} left out.` : '');

export function compareEstimate(estimate: CostEstimate, phase: number, costs: RecordedCost[]): CostComparison {
  const rows = costs.filter((c) => c.phase === phase);
  const agents = new Map<string, Sums>();
  const of = (agent: string) => agents.get(agent) ?? agents.set(agent, { estimated: 0, recorded: 0, runs: 0, estimatedRuns: 0 }).get(agent)!;
  for (const role of estimate.roles) {
    const agent = of(role.role.startsWith('juror-') ? 'juror' : AGENT_OF[role.role] ?? role.role);
    agent.estimated += role.cost_usd;
    // An estimate kept from before runs were counted has none.
    const { runs } = role as { runs?: number };
    agent.estimatedRuns = runs === undefined || agent.estimatedRuns === null ? null : agent.estimatedRuns + runs;
  }
  for (const row of rows) {
    const agent = of(row.agent ?? 'unknown');
    agent.recorded += row.costUsd;
    agent.runs += 1;
  }
  const all = [...agents].map(([agent, a]) => compared(agent, a));
  const total = compared('total', [...agents.values()].reduce((n, a) => ({
    estimated: n.estimated + a.estimated, recorded: n.recorded + a.recorded, runs: n.runs + a.runs,
    estimatedRuns: n.estimatedRuns === null || a.estimatedRuns === null ? null : n.estimatedRuns + a.estimatedRuns,
  }), { estimated: 0, recorded: 0, runs: 0, estimatedRuns: 0 } as Sums));
  const loose = costs.filter((c) => c.phase === undefined);
  const withoutPhase = { runs: loose.length, recordedUsd: cents(loose.reduce((n, c) => n + c.costUsd, 0)) };
  const stories = { estimated: estimate.stories, recorded: new Set(rows.flatMap((r) => r.story ?? [])).size };
  const estimatedForPhase = estimate.phase === phase;
  const notRecorded = all.filter((a) => a.estimatedUsd > 0 && a.runs === 0).map((a) => a.agent);
  const other = estimatedForPhase ? '' : ` The estimate was not made for this phase: it is the product's latest one${estimate.phase ? `, for phase #${estimate.phase}` : ''}${rows.length ? ', so the gap says little' : ''}.`;
  const gap = Math.abs(total.gapUsd) < 0.005 ? 'the same' : `${usd(Math.abs(total.gapUsd))}${total.gapPct === null ? '' : ` (${Math.abs(total.gapPct)}%)`} ${total.gapUsd > 0 ? 'more' : 'less'}`;
  return {
    estimateId: estimate.estimateId, phase, estimatedForPhase, stories,
    agents: all, total, infraEstimatedUsd: estimate.infraCostUsd, notRecorded, withoutPhase,
    summary: !rows.length ? `Phase #${phase}: ${usd(total.estimatedUsd)} estimated for agent runs, nothing recorded yet.${other}${unphased(withoutPhase)}` : `Phase #${phase}: ${usd(total.estimatedUsd)} estimated for agent runs, ${usd(total.recordedUsd)} recorded, ${gap}.`
      + other
      + (stories.estimated === stories.recorded ? '' : ` The estimate counts ${stories.estimated} ${stories.estimated === 1 ? 'story' : 'stories'}; costs are recorded for ${stories.recorded}.`)
      + (notRecorded.length ? ` No cost is recorded for ${notRecorded.join(', ')}.` : '') + unphased(withoutPhase),
  };
}
