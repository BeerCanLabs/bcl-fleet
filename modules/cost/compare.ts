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
  runs: number;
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
  summary: string;
}

const cents = (n: number): number => Math.round(n * 1e4) / 1e4;
const usd = (n: number): string => `$${n.toFixed(2)}`;

function compared(agent: string, estimated: number, recorded: number, runs: number): ComparedAgent {
  const gap = recorded - estimated;
  return { agent, estimatedUsd: cents(estimated), recordedUsd: cents(recorded), runs, gapUsd: cents(gap), gapPct: estimated > 0 ? Math.round((gap / estimated) * 1000) / 10 : null };
}

export function compareEstimate(estimate: CostEstimate, phase: number, costs: RecordedCost[]): CostComparison {
  const rows = costs.filter((c) => c.phase === phase);
  const agents = new Map<string, { estimated: number; recorded: number; runs: number }>();
  const of = (agent: string) => agents.get(agent) ?? agents.set(agent, { estimated: 0, recorded: 0, runs: 0 }).get(agent)!;
  for (const role of estimate.roles) of(role.role.startsWith('juror-') ? 'juror' : AGENT_OF[role.role] ?? role.role).estimated += role.cost_usd;
  for (const row of rows) {
    const agent = of(row.agent ?? 'unknown');
    agent.recorded += row.costUsd;
    agent.runs += 1;
  }
  const all = [...agents].map(([agent, a]) => compared(agent, a.estimated, a.recorded, a.runs));
  const sum = (pick: (a: { estimated: number; recorded: number; runs: number }) => number) => [...agents.values()].reduce((n, a) => n + pick(a), 0);
  const total = compared('total', sum((a) => a.estimated), sum((a) => a.recorded), rows.length);
  const notRecorded = all.filter((a) => a.estimatedUsd > 0 && a.runs === 0).map((a) => a.agent);
  const gap = total.gapUsd === 0 ? 'the same' : `${usd(Math.abs(total.gapUsd))}${total.gapPct === null ? '' : ` (${Math.abs(total.gapPct)}%)`} ${total.gapUsd > 0 ? 'more' : 'less'}`;
  return {
    estimateId: estimate.estimateId, phase, estimatedForPhase: estimate.phase === phase,
    stories: { estimated: estimate.stories, recorded: new Set(rows.flatMap((r) => r.story ?? [])).size },
    agents: all, total, infraEstimatedUsd: estimate.infraCostUsd, notRecorded,
    summary: `Phase #${phase}: ${usd(total.estimatedUsd)} estimated for agent runs, ${usd(total.recordedUsd)} recorded, ${gap}.`
      + (notRecorded.length ? ` No cost is recorded for ${notRecorded.join(', ')}.` : ''),
  };
}
