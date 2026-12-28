// Whether an agent does several jobs at the same time (docs/it/install-path.md, "Stories at the same time"). A factory
// with teams (agent-factory TSK-726) runs the jobs of an agent side by side once its policy names a team, and one at a time otherwise.
// The fleet has one team for this, without members, so no job belongs to it, and what a job
// may do and remembers stays as it was.
// Used by the installer, which sets it, and by the portal's setup page, which only reads.

import { changePolicy, type PolicyAnswer } from './agent-policy.ts';

/**
 * Flo hands out the stories, so two of her jobs at once could start one twice; Thanos's deploys must not overlap. Both stay one at
 * a time, and so does Archie for now.
 */
export const SIDE_BY_SIDE_ROLES = ['cody', 'rev', 'tessa'] as const;
export const fleetTeamId = (company: string): string => `${company}-fleet`;

const TEAMS = '/api/v1/teams';
const WITHOUT = 'Until then each of them does one job after the other, so stories wait for each other. Nothing else changes.';

export type SideBySideState = 'ready' | 'not-set' | 'factory-too-old' | 'not-allowed' | 'team-deleted' | 'chat-of-a-team' | 'unknown';
export interface SideBySide { state: SideBySideState; detail: string }
export type TeamRequest = (method: 'GET' | 'PUT' | 'POST', path: string, body?: unknown) => Promise<PolicyAnswer | null>;
type Read = (path: string) => Promise<PolicyAnswer | null>;

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const teamsOf = (policy: unknown): string[] => { const t = rec(policy).teams; return Array.isArray(t) ? t.map(String) : []; };
const said = (a: PolicyAnswer | null) => (a ? `HTTP ${a.status}` : 'no answer');
const may = (a: PolicyAnswer | null) => a?.status !== 401 && a?.status !== 403;

/** What is so now. `lacking`: the agents that still do one job at a time. */
async function look(read: Read, ids: string[]): Promise<{ done: SideBySide } | { lacking: string[]; teams: PolicyAnswer | null }> {
  const [teams, ...policies] = await Promise.all([read(TEAMS), ...ids.map((id) => read(`/api/v1/agents/${encodeURIComponent(id)}/policy?include=revision`))]);
  if (teams?.status === 404) return { done: { state: 'factory-too-old', detail: `this factory gives every agent one job at a time. After a factory update, run factory fleet upgrade. ${WITHOUT}` } };
  const gone = ids.filter((_, i) => policies[i]?.status === 404);
  if (gone.length) return { done: { state: 'unknown', detail: `${gone.join(', ')} ${gone.length === 1 ? 'is' : 'are'} not on the factory yet` } };
  const lacking = ids.filter((_, i) => policies[i]?.status !== 200 || !teamsOf(policies[i]!.body).length);
  if (!lacking.length && teams?.status !== 200 && may(teams ?? null)) return { done: { state: 'unknown', detail: `the factory did not list its teams (${said(teams ?? null)}), so it is not known whether ${ids.join(', ')} do several jobs at the same time` } };
  if (!lacking.length) return { done: { state: 'ready', detail: `${ids.join(', ')} do several jobs at the same time, so independent stories do not wait for each other` } };
  const unread = policies.findIndex((p) => p?.status !== 200);
  if (unread >= 0) return { done: { state: 'unknown', detail: `the policy of ${ids[unread]} could not be read (${said(policies[unread]!)}), so it is not known whether it does several jobs at the same time` } };
  // An agent that serves a team no longer answers in a chat channel that an admin gave to another one.
  const list = rec(teams?.body).teams;
  const chats = (Array.isArray(list) ? list : []).map(rec).filter((t) => Array.isArray(t.channels) && t.channels.length > 0);
  if (chats.length) return { done: { state: 'chat-of-a-team', detail: `not set, because the factory has chat channels that belong to a team (${chats.slice(0, 5).map((t) => String(t.id)).join(', ')}), and there ${lacking.join(', ')} would no longer answer, if they do now. To have both, choose those teams for these agents on the factory; then only members of a team are answered in its channels, and their jobs belong to that team. ${WITHOUT}` } };
  return { lacking, teams: teams ?? null };
}

const notAllowed = (lacking: string[], what: string): SideBySide => ({
  state: 'not-allowed', detail: `${lacking.join(', ')} may do several jobs at the same time once a factory admin runs factory fleet upgrade: ${what}. ${WITHOUT}`,
});

export async function readSideBySide(read: Read, ids: string[]): Promise<SideBySide> {
  const now = await look(read, ids);
  if ('done' in now) return now.done;
  return { state: 'not-set', detail: `${now.lacking.join(', ')} ${now.lacking.length === 1 ? 'does' : 'do'} one job at a time. A factory admin runs factory fleet upgrade, which sets it. ${WITHOUT}` };
}

/** Sets it where it is missing. An agent that serves a team already is left as it is, and so is a team that is there. */
export async function setSideBySide(request: TeamRequest, company: string, ids: string[]): Promise<SideBySide> {
  const read: Read = (path) => request('GET', path);
  const now = await look(read, ids);
  if ('done' in now) return now.done;
  const { lacking, teams } = now;
  const team = fleetTeamId(company);
  if (!may(teams)) return notAllowed(lacking, `you may not keep teams (${said(teams)}); it takes groups.manage and policy.set`);
  const list = rec(teams?.body).teams;
  if (teams?.status !== 200 || !Array.isArray(list)) return { state: 'unknown', detail: `the factory did not list its teams (${said(teams)}); run factory fleet upgrade again. ${WITHOUT}` };
  if (!list.some((t) => rec(t).id === team)) {
    const made = await request('POST', TEAMS, { id: team, name: `${company} fleet: jobs at the same time`, members: [], channels: [] });
    const error = rec(made?.body).error;
    if (!may(made)) return notAllowed(lacking, `you may not add a team (${said(made)}); it takes groups.manage and policy.set`);
    // A person took it away on purpose, and the factory never uses an id twice.
    if (error === 'team_id_used') return { state: 'team-deleted', detail: `somebody deleted the team ${team} on the factory, so ${lacking.join(', ')} ${lacking.length === 1 ? 'does' : 'do'} one job at a time. To change that, add any team without members there and choose it for these agents` };
    // Two installs at once: the other one was first.
    if (made?.status !== 201 && error !== 'team_exists') return { state: 'unknown', detail: `the factory did not add the team ${team} (${said(made)}); run factory fleet upgrade again. ${WITHOUT}` };
  }
  for (const id of lacking) {
    const set = await changePolicy(request, id, (policy) => (teamsOf(policy).length ? undefined : { teams: [team] }));
    if (set.status === 'not-allowed') return notAllowed(lacking, `${set.reason}; it takes groups.manage and policy.set`);
    if (set.status === 'failed' || set.status === 'no-agent') return { state: 'unknown', detail: `${set.reason}; run factory fleet upgrade again. ${WITHOUT}` };
  }
  return readSideBySide(read, ids);
}
