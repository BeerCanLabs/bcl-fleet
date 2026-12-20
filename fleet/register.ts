// Registration records for a new fleet. Display names are the fixed "<Name> (Fleet <Title>)" form.
// Ids come from the adopting company's slug. Nothing here names a publisher.

import { acceptFleetConfig, warnDeprecatedNames, type FleetNameConfig } from './config.ts';
import { fleetIds } from './ids.ts';
import { FLEET_AGENTS, displayName, type FleetRole } from './names.ts';

export interface RegisteredAgent {
  id: string;
  role: FleetRole;
  name: string;
  soul: string;
  memory: { archetype: 'purpose-built' };
}

export interface JurorHelper {
  id: string;
  name: string;
}

export interface Registration {
  company: string;
  agents: RegisteredAgent[];
  juror: JurorHelper;
  names: Record<FleetRole, string>;
  warnings: string[];
}

const SOUL: Record<FleetRole, (display: string) => string> = {
  conductor: (d) => `You are ${d}. You move work through the delivery gates when an event arrives. You never write code, review, or design.`,
  architect: (d) => `You are ${d}. You spike, groom, and write epic maps. You never merge or approve a map.`,
  coder: (d) => `You are ${d}. You implement one Ready story per pull request. You never approve or merge your own pull request.`,
  reviewer: (d) => `You are ${d}. You run the quality gate and post the verdict. You never write the code you review.`,
  qa: (d) => `You are ${d}. You check that accepted work meets the story and the definition of done.`,
  ops: (d) => `You are ${d}. You deploy, watch, and diagnose. You never bypass deploy approval.`,
  finops: (d) => `You are ${d}. You estimate cost and hold budget. You never spend.`,
};

export function soulFor(role: FleetRole): string {
  return SOUL[role](displayName(role));
}

/** FinOps estimate header uses the fixed name Finley. */
export function finopsEstimateHeader(): string {
  return `${displayName('finops')} estimate`;
}

export function registration(company: string, fleet: unknown = {}, warn?: (msg: string) => void): Registration {
  const cfg = acceptFleetConfig(fleet);
  const warnings: string[] = [];
  const deprecation = warnDeprecatedNames(cfg, (msg) => {
    warnings.push(msg);
    warn?.(msg);
  });
  if (deprecation && !warnings.includes(deprecation)) warnings.push(deprecation);

  const ids = fleetIds(company);
  const names = Object.fromEntries(FLEET_AGENTS.map((a) => [a.role, a.displayName])) as Record<FleetRole, string>;
  const agents = FLEET_AGENTS.map((a) => ({
    id: ids[a.role],
    role: a.role,
    name: a.displayName,
    soul: soulFor(a.role),
    memory: { archetype: 'purpose-built' as const },
  }));
  return {
    company,
    agents,
    juror: { id: ids.juror, name: `${company} juror` },
    names,
    warnings,
  };
}

export function boundRoles(fleet: FleetNameConfig | undefined): Set<string> {
  const bound = fleet?.existing_agents ?? {};
  return new Set(Object.keys(bound));
}
