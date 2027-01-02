// The portal starts Flo and Archie with one sentence and the data; the steps are in skills installed on them
// (docs/flow-handoff.md, "What the agent reads"). An agent with an older skill does not have those steps, so it is not started.

import { rec, type FactoryAnswer } from './factory-client.ts';

/**
 * The first version of each skill that has the steps the portal's messages leave out. For a go on an approved map these are also
 * Flo's tool for the next step (flow-ops) and Archie's for the epic and its stories (plan-ops).
 */
export const NEEDED_SKILLS: Record<'flow' | 'archie', Record<string, string>> = {
  flow: { rules: '0.4.9', 'onboard-product': '0.6.11', 'flow-ops': '0.4.1' },
  archie: { rules: '0.4.7', 'plan-ops': '0.3.0' },
};

/** The rules with how to answer in the portal's chats (process/portal-wakes.md, "idea-chat" and "map-chat"). Only a chat asks for them. */
export const CHAT_SKILLS: Record<'flow' | 'archie', Record<string, string>> = { flow: { rules: '0.4.13' }, archie: { rules: '0.4.13' } };

/** Flo's tool that finds or adds the sdlc.yaml of an existing product. Only a start that asks for that needs it. */
export const SDLC_SKILLS: Record<string, string> = { rules: '0.4.22', 'onboard-product': '0.6.11' };

/** What the agent is asked for beyond its usual steps. */
type Asked = '' | 'chat' | 'sdlc';

const neededFor = (role: 'flow' | 'archie', asked: Asked): Record<string, string> => ({ ...NEEDED_SKILLS[role], ...(asked === 'chat' ? CHAT_SKILLS[role] : asked === 'sdlc' ? SDLC_SKILLS : {}) });

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** Whether a is an older version than b; false when either is not a version. */
export function olderVersion(a: string, b: string): boolean {
  const [x, y] = [VERSION.exec(a), VERSION.exec(b)];
  if (!x || !y) return false;
  const i = [1, 2, 3].find((n) => Number(x[n]) !== Number(y[n]));
  return i !== undefined && Number(x[i]) < Number(y[i]);
}

/** What the factory says the agent adopted, from GET /api/v1/agents/<id>/skills. Undefined when it does not say. */
export function adoptedSkills(answer: FactoryAnswer | null): Array<Record<string, unknown>> | undefined {
  const adopted = answer?.status === 200 ? rec(answer.body).adopted : undefined;
  return Array.isArray(adopted) ? adopted.map(rec) : undefined;
}

/** The version the factory names on an adopted skill, when it is one that can be compared. */
export function adoptedVersion(row: Record<string, unknown>): string | undefined {
  return VERSION.test(String(row.version)) ? String(row.version) : undefined;
}

/** Whether the factory does not say the version of a skill the agent needs. The agent is started all the same. */
export function skillsUnread(role: 'flow' | 'archie', adopted: Array<Record<string, unknown>> | undefined): boolean {
  return Object.keys(NEEDED_SKILLS[role]).some((id) => !(adopted ?? []).some((r) => (r.id ?? r.skillId) === id && adoptedVersion(r)));
}

/** For an answer the portal cannot read, from an agent whose versions it could not read either. */
export function maybeOldSkills(role: 'flow' | 'archie', name: string, asked: Asked = ''): string {
  const needed = Object.entries(neededFor(role, asked)).map(([id, v]) => `${id} ${v}`).join(' and ');
  return ` A possible cause: the factory did not say which skill versions ${name} has, and with skills older than ${needed} ${name} does not know how to answer. A factory admin can check this and run factory fleet upgrade.`;
}

/** Why the agent cannot be started yet, or undefined. A factory that does not say which versions it has stops nobody. */
export function skillsTooOld(role: 'flow' | 'archie', name: string, adopted: Array<Record<string, unknown>> | undefined, again: string, asked: Asked = ''): string | undefined {
  const old = Object.entries(neededFor(role, asked)).flatMap(([id, needed]) => {
    const versions = (adopted ?? []).filter((r) => (r.id ?? r.skillId) === id && typeof r.version === 'string').map((r) => String(r.version));
    return versions.length && versions.every((v) => olderVersion(v, needed)) ? [`${id} ${versions[0]} (needs ${needed})`] : [];
  });
  return old.length ? `${name} has older skills than this portal works with: ${old.join(', ')}. A factory admin runs factory fleet upgrade and approves the new versions; then ${again}.` : undefined;
}
