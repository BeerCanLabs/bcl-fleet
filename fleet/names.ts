// Fixed fleet names and titles. Every deployment shows "<Name> (Fleet <Title>)".
// Adopters do not name these roles. Agent ids stay company-scoped (fleet/ids.ts).

export const FLEET_ROLES = [
  'conductor',
  'architect',
  'coder',
  'reviewer',
  'qa',
  'ops',
  'finops',
] as const;

export type FleetRole = (typeof FLEET_ROLES)[number];

export interface FleetAgentName {
  role: FleetRole;
  /** Factory / GitHub identity suffix, e.g. conductor, pr-reviewer. */
  idSuffix: string;
  name: string;
  title: string;
  displayName: string;
}

const row = (role: FleetRole, idSuffix: string, name: string, title: string): FleetAgentName => ({
  role,
  idSuffix,
  name,
  title,
  displayName: `${name} (Fleet ${title})`,
});

/** The seven fixed-name agents, in registration order. */
export const FLEET_AGENTS: readonly FleetAgentName[] = Object.freeze([
  row('conductor', 'conductor', 'Flow', 'Scrum Master'),
  row('architect', 'architect', 'Archie', 'Architect'),
  row('coder', 'coder', 'Cody', 'Software Engineer'),
  row('reviewer', 'pr-reviewer', 'Rev', 'Code Reviewer'),
  row('qa', 'qa', 'Tessa', 'QA Engineer'),
  row('ops', 'ops-leader', 'Thanos', 'CloudOps'),
  row('finops', 'finops', 'Finley', 'FinOps'),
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

/** Juror helper is not one of the seven; its id is still company-scoped. */
export const JUROR_ID_SUFFIX = 'juror';
