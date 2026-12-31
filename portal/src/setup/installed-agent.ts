// Find the Flo or Archie the fleet install registered, when the portal was not told which company slug
// the install used (docs/flow-handoff.md and docs/archie-intent-map.md, "Find the installed agent").
// The portal reads the factory's agent list with the signed-in person's authorization. A read wakes no agent.

export type FleetRoleSuffix = 'flow' | 'archie';

export type InstalledAgentPick =
  | { kind: 'id'; id: string; how: 'guess-listed' | 'only-one' | 'fallback' }
  | { kind: 'ambiguous'; candidates: string[] };

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

/** The agent list in the shapes the factory returns: an array, or { items } or { agents }. */
export function agentListOf(body: unknown): unknown[] | undefined {
  if (Array.isArray(body)) return body;
  const o = rec(body);
  if (Array.isArray(o.items)) return o.items;
  if (Array.isArray(o.agents)) return o.agents;
  return undefined;
}

/** Whether the deployment named the agent or the company slug itself. */
export function agentIdIsExplicit(env: Record<string, string | undefined>, role: FleetRoleSuffix): boolean {
  const explicit = env[role === 'flow' ? 'PORTAL_FLOW_AGENT_ID' : 'PORTAL_ARCHIE_AGENT_ID']?.trim();
  if (explicit) return true;
  const company = env.PORTAL_FLEET_COMPANY?.trim();
  return Boolean(company && /^[a-z0-9][a-z0-9-]{0,40}$/.test(company));
}

/**
 * Pick the agent from the list answer. `list` is undefined when the list could not be read.
 * Retired agents on the list are left out first.
 * - the guessed id is listed: use it;
 * - otherwise exactly one id ends in `-<role>`: use it;
 * - otherwise more than one: ambiguous;
 * - otherwise (unreadable, not a list, none): the guessed id. When the person may not read the list, `kept` goes first: the id
 *   from someone who could (known-fleet.ts).
 */
export function pickInstalledAgent(role: FleetRoleSuffix, guessed: string, list: { status: number; body: unknown } | null, kept?: string): InstalledAgentPick {
  if (!list || list.status !== 200) return { kind: 'id', id: kept || guessed, how: 'fallback' };
  const rows = agentListOf(list.body);
  if (!rows) return { kind: 'id', id: guessed, how: 'fallback' };
  // A retired agent stays on the factory's list until it is purged; it cannot be the agent the fleet installed.
  const retired = (r: unknown) => {
    if (typeof r === 'string') return false;
    const o = rec(r);
    const state = typeof o.state === 'string' ? o.state : '';
    return (o.retiredAt !== undefined && o.retiredAt !== null) || state.startsWith('RETIRED') || state === 'PURGED';
  };
  const ids = [...new Set(rows.filter((r) => !retired(r)).map((r) => (typeof r === 'string' ? r : String(rec(r).id ?? rec(r).agentId ?? ''))).filter(Boolean))];
  if (ids.includes(guessed)) return { kind: 'id', id: guessed, how: 'guess-listed' };
  const suffix = `-${role}`;
  const candidates = ids.filter((id) => id.length > suffix.length && id.endsWith(suffix)).sort();
  if (candidates.length === 1) return { kind: 'id', id: candidates[0]!, how: 'only-one' };
  if (candidates.length > 1) return { kind: 'ambiguous', candidates };
  return { kind: 'id', id: guessed, how: 'fallback' };
}

export function ambiguousMessage(role: FleetRoleSuffix, guessed: string, candidates: string[]): string {
  const name = role === 'flow' ? 'Flo' : 'Archie';
  const envName = role === 'flow' ? 'PORTAL_FLOW_AGENT_ID' : 'PORTAL_ARCHIE_AGENT_ID';
  return `${name} was not started: the factory lists more than one ${name} (${candidates.join(', ')}), and ${guessed} is not one of them, ` +
    `so the portal cannot tell which ${name} the fleet installed. Set ${envName} to the right one.`;
}
