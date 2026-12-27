// Fleet install/registration config. Old per-agent name keys, including fleet.finops.name,
// are accepted and ignored. One deprecation warning covers every ignored name key.

import { FLEET_AGENTS, displayName } from './names.ts';

export interface FleetNameConfig {
  company?: string;
  /** The Product Portal image, pinned by digest, that the install runs at <factory>/fleet (map d11). */
  portalImage?: string;
  /** The reviewer's GitHub login, set on Flo as FLEET_REVIEWER_LOGIN. */
  reviewerLogin?: string;
  existing_agents?: Partial<Record<'conductor' | 'ops-leader' | 'finops' | 'architect', string>>;
  finops?: { name?: string };
  conductor?: { name?: string };
  coder?: { name?: string };
  reviewer?: { name?: string };
  architect?: { name?: string };
  chiefArchitect?: { name?: string };
  opsLeader?: { name?: string };
  qa?: { name?: string };
}

const DEPRECATED_NAME_PATHS: Array<{ path: string; read: (fleet: FleetNameConfig) => unknown }> = [
  { path: 'fleet.finops.name', read: (f) => f.finops?.name },
  { path: 'fleet.conductor.name', read: (f) => f.conductor?.name },
  { path: 'fleet.coder.name', read: (f) => f.coder?.name },
  { path: 'fleet.reviewer.name', read: (f) => f.reviewer?.name },
  { path: 'fleet.architect.name', read: (f) => f.architect?.name },
  { path: 'fleet.chiefArchitect.name', read: (f) => f.chiefArchitect?.name },
  { path: 'fleet.opsLeader.name', read: (f) => f.opsLeader?.name },
  { path: 'fleet.qa.name', read: (f) => f.qa?.name },
];

export function deprecatedNameKeys(fleet: FleetNameConfig | undefined): string[] {
  if (!fleet) return [];
  return DEPRECATED_NAME_PATHS.filter((k) => {
    const v = k.read(fleet);
    return typeof v === 'string' && v.length > 0;
  }).map((k) => k.path);
}

/** One warning when any old per-agent name is set, including the FinOps name. */
export function deprecationWarning(fleet: FleetNameConfig | undefined): string | null {
  const keys = deprecatedNameKeys(fleet);
  if (!keys.length) return null;
  const names = FLEET_AGENTS.map((a) => displayName(a.role)).join(', ');
  return `deprecated: ${keys.join(', ')} ${keys.length === 1 ? 'is' : 'are'} ignored. ` +
    `Fleet agents always use the fixed display names ${names}.`;
}

export function warnDeprecatedNames(
  fleet: FleetNameConfig | undefined,
  warn: (msg: string) => void = (msg) => console.warn(msg),
): string | null {
  const warning = deprecationWarning(fleet);
  if (warning) warn(warning);
  return warning;
}

/** Schema still accepts the old keys; callers must ignore the values. */
export function acceptFleetConfig(raw: unknown): FleetNameConfig {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('fleet config must be an object');
  return raw as FleetNameConfig;
}
