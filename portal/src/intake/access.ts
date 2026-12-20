// Who may open a registered product and submit a PRD. Agents never count as team members.

import type { Product, TeamMember } from '../registry/product.ts';

const AGENT_ID = /\[bot\]$/i;

export function isAgentIdentity(actor: string): boolean {
  return AGENT_ID.test(actor.trim());
}

export function productMembers(product: Product): string[] {
  const ids = new Set<string>();
  for (const member of product.team ?? []) if (member.id) ids.add(member.id);
  if (product.pm) ids.add(product.pm);
  if (product.techLead) ids.add(product.techLead);
  if (product.owner) ids.add(product.owner);
  return [...ids];
}

export function isProductMember(product: Product, actor: string): boolean {
  const id = actor.trim();
  if (!id || isAgentIdentity(id)) return false;
  return productMembers(product).includes(id);
}

export function memberRole(product: Product, actor: string): string | null {
  const held = (product.team ?? []).find((m: TeamMember) => m.id === actor);
  if (held) return held.role;
  if (product.pm === actor) return 'product_owner';
  if (product.techLead === actor) return 'tech_lead';
  if (product.owner === actor) return 'owner';
  return null;
}
