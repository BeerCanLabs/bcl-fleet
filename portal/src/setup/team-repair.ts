// Repairing products registered before #137 (docs/portal-sign-in.md, "Repairing products registered before #137").
// On a portal pointed at a factory, a product registered before #137 can hold typed names such as `pat.po` on its
// team, as pm or as techLead. When a typed name is the product owner, nobody can open its maps as the team or
// change the team. A fleet admin repairs it by giving the team it should have, by known factory identity.

import type { Product, TeamMember } from '../registry/product.ts';

export interface TeamRepairBefore {
  team: TeamMember[];
  pm: string;
  techLead: string;
}

/** Ids on the team, as pm or as techLead that are not known factory identities, in order, without repeats. */
export function unknownStoredIds(product: Pick<Product, 'team' | 'pm' | 'techLead'>, known: Set<string>): string[] {
  const ids: unknown[] = [...(product.team ?? []).map((m) => m?.id), product.pm, product.techLead];
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !id) continue;
    if (!known.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/** The stored pm and techLead after a repair to `team`, which has a product owner. */
export function repairedLeads(product: Pick<Product, 'techLead'>, team: TeamMember[], known: Set<string>): { pm: string; techLead: string } {
  const pm = team.find((m) => m.role === 'product_owner')!.id;
  const lead = team.find((m) => m.role === 'tech_lead')?.id;
  const techLead = lead ?? (product.techLead && known.has(product.techLead) ? product.techLead : pm);
  return { pm, techLead };
}

export function beforeRepair(product: Product): TeamRepairBefore {
  return { team: structuredClone(product.team ?? []), pm: product.pm, techLead: product.techLead };
}
