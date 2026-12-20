// Product-team grooming roles (process/grooming.md). Aliases match the names already used on stories and epics.

export const GROOMING_ROLES = ['product', 'design', 'engineering'] as const;
export type GroomingRole = (typeof GROOMING_ROLES)[number];

export const DEFAULT_APPROVAL_ROLES: readonly GroomingRole[] = GROOMING_ROLES;

const ALIASES: Record<string, GroomingRole> = {
  product: 'product',
  product_owner: 'product',
  pm: 'product',
  po: 'product',
  design: 'design',
  designer: 'design',
  ux: 'design',
  engineering: 'engineering',
  tech_lead: 'engineering',
  eng: 'engineering',
  engineer: 'engineering',
};

export function resolveRole(input: string): GroomingRole | null {
  return ALIASES[input.trim().toLowerCase()] ?? null;
}

export interface TeamRoster {
  product?: string[];
  design?: string[];
  engineering?: string[];
}

export interface ApprovalRule {
  /** Roles whose approval counts. Owned by the approve slice; this skill only reads it. */
  roles: string[];
}

export function rolesHeldBy(team: TeamRoster, actor: string): GroomingRole[] {
  const key = actor.trim().toLowerCase();
  return GROOMING_ROLES.filter((role) => (team[role] ?? []).some((h) => h.trim().toLowerCase() === key));
}

export function approvalRoles(rule?: ApprovalRule): GroomingRole[] {
  if (!rule?.roles?.length) return [...DEFAULT_APPROVAL_ROLES];
  const out: GroomingRole[] = [];
  for (const raw of rule.roles) {
    const role = resolveRole(raw);
    if (role && !out.includes(role)) out.push(role);
  }
  return out.length ? out : [...DEFAULT_APPROVAL_ROLES];
}
