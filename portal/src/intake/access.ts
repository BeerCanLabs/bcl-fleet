// Who may open a registered product and submit a PRD. Agents never count as team members.

import type { Product, TeamMember } from '../registry/product.ts';

const AGENT_ID = /\[bot\]$/i;

export function isAgentIdentity(actor: string): boolean {
  return AGENT_ID.test(actor.trim());
}

/**
 * The recorded owner, while the product has no product owner on its team. That is when someone must still be able to set
 * the team up (process/approval.md). Once there is a product owner, the owner is a member only when on the team.
 */
function fallbackOwner(product: Product): string | null {
  if ((product.team ?? []).some((m) => m.role === 'product_owner')) return null;
  return product.owner || null;
}

/**
 * The people on the product's current team. The product manager and tech lead named at registration are on the team it
 * was given then; someone taken off the team since is no longer a member.
 */
export function productMembers(product: Product): string[] {
  const ids = new Set<string>();
  for (const member of product.team ?? []) if (member.id) ids.add(member.id);
  const owner = fallbackOwner(product);
  if (owner) ids.add(owner);
  return [...ids];
}

export function isProductMember(product: Product, actor: string): boolean {
  const id = actor.trim();
  if (!id || isAgentIdentity(id)) return false;
  return productMembers(product).includes(id);
}

/** The product owner on the product's team. The recorded owner only while no product owner is on it. */
export function managesTeam(product: Product, who: string): boolean {
  return fallbackOwner(product) === who || (product.team ?? []).some((m) => m.id === who && m.role === 'product_owner');
}

export interface TeamRefusal { status: number; message: string }

/** Why the team can not become this one. Null when it can. */
export function whyNotTeam(product: Product, team: TeamMember[]): TeamRefusal | null {
  if (!team.length) return { status: 409, message: 'Nobody would be left on the team. Add somebody else first.' };
  const owned = (members: TeamMember[]) => members.some((m) => m.role === 'product_owner');
  return owned(product.team ?? []) && !owned(team) ? { status: 409, message: 'The team keeps a product owner. The product owner names another one first.' } : null;
}

/**
 * Why `by` can not take this person off the team. Null when they can. Anyone on the team takes off themselves and people with
 * the role `member`; the product owner takes off anyone (process/approval.md). The page and the API both ask this.
 */
export function whyNotRemoved(product: Product, by: string, id: string): TeamRefusal | null {
  const team = product.team ?? [];
  const had = team.find((m) => m.id === id);
  if (!had) return null;
  const no = whyNotTeam(product, team.filter((m) => m.id !== id));
  if (no || id === by || had.role === 'member' || managesTeam(product, by)) return no;
  return { status: 403, message: `Only the product owner takes a ${had.role.replaceAll('_', ' ')} off the team.` };
}

export function memberRole(product: Product, actor: string): string | null {
  const held = (product.team ?? []).find((m: TeamMember) => m.id === actor);
  if (held) return held.role;
  if (fallbackOwner(product) === actor) return 'owner';
  return null;
}
