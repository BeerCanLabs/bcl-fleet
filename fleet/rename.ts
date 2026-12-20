// Rename step for an existing deployment: set each fleet agent's display name.
// A role bound to an existing agent is left alone (name, id, and binding).

import { acceptFleetConfig, type FleetNameConfig } from './config.ts';
import { AGENT_ID, fleetIds } from './ids.ts';
import { FLEET_AGENTS, type FleetRole } from './names.ts';

export interface LiveAgent {
  id: string;
  name: string;
}

export interface RenameTarget {
  role: FleetRole;
  id: string;
  displayName: string;
}

export interface RenameSkip {
  role: string;
  id: string;
  reason: string;
}

export interface RenamePlan {
  targets: RenameTarget[];
  skipped: RenameSkip[];
}

const EXISTING_ROLE_KEYS: Record<string, FleetRole> = {
  conductor: 'conductor',
  architect: 'architect',
  'ops-leader': 'ops',
  ops: 'ops',
  finops: 'finops',
};

export function renamePlan(company: string, fleet: unknown = {}): RenamePlan {
  const cfg = acceptFleetConfig(fleet);
  const ids = fleetIds(company);
  const bound = cfg.existing_agents ?? {};
  const skipped: RenameSkip[] = [];
  const skippedRoles = new Set<FleetRole>();

  for (const [key, id] of Object.entries(bound)) {
    if (typeof id !== 'string' || !AGENT_ID.test(id)) throw new Error(`existing_agents.${key} must be an agent id`);
    const role = EXISTING_ROLE_KEYS[key];
    if (!role) throw new Error(`existing_agents.${key}: only conductor, architect, ops-leader, and finops can bind to an existing agent`);
    skippedRoles.add(role);
    skipped.push({ role, id, reason: 'bound to an existing agent' });
  }

  const targets: RenameTarget[] = [];
  for (const agent of FLEET_AGENTS) {
    if (skippedRoles.has(agent.role)) continue;
    targets.push({ role: agent.role, id: ids[agent.role], displayName: agent.displayName });
  }
  return { targets, skipped };
}

export interface RenameClient {
  listAgents(): Promise<LiveAgent[]>;
  rename(id: string, name: string): Promise<void>;
}

export interface RenameReport {
  renamed: Array<{ id: string; from: string; to: string }>;
  unchanged: Array<{ id: string; name: string }>;
  absent: Array<{ role: FleetRole; id: string }>;
  skipped: RenameSkip[];
}

export async function renameAgents(company: string, client: RenameClient, fleet: unknown = {}): Promise<RenameReport> {
  const plan = renamePlan(company, fleet);
  const live = new Map((await client.listAgents()).map((a) => [a.id, a.name]));
  const report: RenameReport = { renamed: [], unchanged: [], absent: [], skipped: plan.skipped };
  for (const t of plan.targets) {
    const current = live.get(t.id);
    if (current === undefined) {
      report.absent.push({ role: t.role, id: t.id });
      continue;
    }
    if (current === t.displayName) {
      report.unchanged.push({ id: t.id, name: current });
      continue;
    }
    await client.rename(t.id, t.displayName);
    report.renamed.push({ id: t.id, from: current, to: t.displayName });
  }
  return report;
}

export type { FleetNameConfig };
