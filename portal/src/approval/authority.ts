// Decision authority comes from the product's registered roster and that product's approval rule.
// Role names are whatever the product stored. Nothing here assumes a default owner or a fixed role name.

import type { TeamMember } from '../registry/product.ts';

const AGENT_ID = /\[bot\]$/i;

export interface DecisionAuthority {
  allowed: boolean;
  member: TeamMember | null;
  role: string | null;
  reason: string;
}

export function rosterMember(team: TeamMember[], actor: string): TeamMember | null {
  const id = String(actor ?? '').trim();
  if (!id || AGENT_ID.test(id)) return null;
  return team.find((member) => member.id === id) ?? null;
}

/** A roster role holds decision authority when the product's approval rule lists that role. */
export function holdsDecisionAuthority(
  team: TeamMember[],
  actor: string,
  requiredRoles: string[],
): DecisionAuthority {
  const roles = (requiredRoles ?? []).filter((role) => typeof role === 'string' && role.length > 0);
  if (!roles.length) {
    return { allowed: false, member: null, role: null, reason: 'this product lists no roles with decision authority' };
  }
  const member = rosterMember(team, actor);
  if (!member) {
    return { allowed: false, member: null, role: null, reason: 'only a member of this product team can approve' };
  }
  if (!roles.includes(member.role)) {
    return {
      allowed: false,
      member,
      role: member.role,
      reason: `role ${member.role} does not hold decision authority for this product`,
    };
  }
  return {
    allowed: true,
    member,
    role: member.role,
    reason: `role ${member.role} holds decision authority`,
  };
}
