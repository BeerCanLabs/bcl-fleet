// Team members through the products API (docs/portal-sign-in.md, "Team members through the products API").
// On a portal pointed at a factory, approvals, comments and product access compare the signed-in
// person with team member ids exactly, and the signed-in person is their factory actor. So the
// products API records pm, techLead and team member ids only when they are a factory identity the
// portal knows: someone who has signed in to the portal through the factory, or the signed-in person.

export interface TeamIdsInput {
  pm?: unknown;
  techLead?: unknown;
  team?: unknown;
}

/** Factory identities the portal knows: people who signed in, plus the signed-in person. */
export function knownFactoryIdentities(signedIn: string[], principal?: string): Set<string> {
  const known = new Set(signedIn.filter((p) => typeof p === 'string' && p));
  if (principal) known.add(principal);
  return known;
}

/** Ids in pm, techLead and team that are not known factory identities, in order, without repeats. */
export function unknownTeamIds(input: TeamIdsInput, known: Set<string>, seeded: boolean): string[] {
  const ids: unknown[] = [];
  if (seeded || input.pm !== undefined) ids.push(input.pm);
  if (seeded || input.techLead !== undefined) ids.push(input.techLead);
  if (Array.isArray(input.team)) for (const m of input.team) ids.push(m && typeof m === 'object' ? (m as { id?: unknown }).id : undefined);
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !id) continue; // missing ids are reported by the usual validation
    if (!known.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/** `you`: how the person who asks signs in, which is often the id that was meant. */
export function unknownTeamIdsMessage(ids: string[], you?: string): string {
  const list = ids.map((id) => `"${id}"`).join(', ');
  return `${ids.length === 1 ? 'Team member' : 'Team members'} ${list} ${ids.length === 1 ? 'is not a factory identity' : 'are not factory identities'} the portal knows. `
    + `List each team member by their factory identity${you ? `. Yours is "${you}". ` : ' (for example user:pat.lee). '}`
    + 'A person who is not known yet needs to sign in to the portal once.';
}
