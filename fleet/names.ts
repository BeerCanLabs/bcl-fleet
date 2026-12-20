// Fixed fleet names and titles. Every deployment shows "<Name> (Fleet <Title>)".
// Adopters do not name these roles. Agent ids stay company-scoped (fleet/ids.ts).
// The fleet installs six agents. Chuck Finley is factory house staff for budget governance,
// not a fleet agent the fleet installs (docs/it/install-path.md).

export const FLEET_ROLES = [
  'conductor',
  'architect',
  'coder',
  'reviewer',
  'qa',
  'ops',
] as const;

export type FleetRole = (typeof FLEET_ROLES)[number];

export interface FleetAgentName {
  role: FleetRole;
  /** Agent id suffix in the one install path: <company>-<suffix>. */
  idSuffix: string;
  /** Ids the earlier one-command install used. Left alone and listed by the install. */
  earlierIdSuffix: string;
  name: string;
  title: string;
  displayName: string;
}

const row = (role: FleetRole, idSuffix: string, earlierIdSuffix: string, name: string, title: string): FleetAgentName => ({
  role,
  idSuffix,
  earlierIdSuffix,
  name,
  title,
  displayName: `${name} (Fleet ${title})`,
});

/** The six fixed-name fleet agents. */
export const FLEET_AGENTS: readonly FleetAgentName[] = Object.freeze([
  row('conductor', 'flow', 'conductor', 'Flow', 'Scrum Master'),
  row('architect', 'archie', 'architect', 'Archie', 'Architect'),
  row('coder', 'cody', 'coder', 'Cody', 'Software Engineer'),
  row('reviewer', 'rev', 'pr-reviewer', 'Rev', 'Code Reviewer'),
  row('qa', 'tessa', 'qa', 'Tessa', 'QA Engineer'),
  row('ops', 'thanos', 'ops-leader', 'Thanos', 'CloudOps'),
]);

const BY_ROLE: Record<FleetRole, FleetAgentName> = Object.fromEntries(
  FLEET_AGENTS.map((a) => [a.role, a]),
) as Record<FleetRole, FleetAgentName>;

export function isFleetRole(value: string): value is FleetRole {
  return (FLEET_ROLES as readonly string[]).includes(value);
}

export function fleetAgent(role: FleetRole): FleetAgentName {
  return BY_ROLE[role];
}

/** Display name shown to an adopting company: "<Name> (Fleet <Title>)". */
export function displayName(role: FleetRole): string {
  return BY_ROLE[role].displayName;
}

export function agentName(role: FleetRole): string {
  return BY_ROLE[role].name;
}

export function agentTitle(role: FleetRole): string {
  return BY_ROLE[role].title;
}

/** Juror helper is not one of the six; its id is still company-scoped. */
export const JUROR_ID_SUFFIX = 'juror';
