// The repositories an agent may work in on the factory (docs/it/install-path.md, "Cody's workspace"). A factory with
// workspaces (agent-factory TSK-727, docs/design/workspaces.md) gives an agent git and build tools for exactly the repositories in
// its policy. The portal adds a product's repos when a person who may set policy starts work on it or asks for it.

import { changePolicy, type Policy, type PolicyAnswer, type PolicyRequest } from './agent-policy.ts';

/** Where the usual package managers for JavaScript and Python download from. Set once; an admin changes them on the factory. */
export const PACKAGE_SITES = ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'];
/** The factory's own limit for one agent. */
export const MAX_REPOSITORIES = 50;
/** The system that carries git; the factory's GitHub connector brings it. */
const GIT_SYSTEM = 'github-git';
/** What the factory takes as a repository; one name it refuses would refuse them all. */
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)(?!.*\.git$)[A-Za-z0-9._-]{1,100}$/i;

export type WorkspaceState = 'ready' | 'missing' | 'no-git-system' | 'factory-too-old' | 'not-allowed' | 'full' | 'unknown';
export interface WorkspaceAnswer { state: WorkspaceState; detail: string; missing: string[] }
type Read = (path: string) => Promise<PolicyAnswer | null>;

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const listOf = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const said = (a: PolicyAnswer | null) => (a ? `HTTP ${a.status}` : 'no answer');
const lacking = (policy: unknown, repos: readonly string[]): string[] => {
  const have = new Set(listOf(rec(rec(policy).workspace).repositories).map((r) => r.toLowerCase()));
  return [...new Map(repos.map((r) => [r.toLowerCase(), r])).entries()].filter(([key]) => !have.has(key)).map(([, r]) => r);
};

/** The change that adds `repos`; what is there stays. No repos: a workspace for an agent that has none. Undefined when nothing is missing. */
export function allowRepositories(repos: readonly string[]): (now: Readonly<Policy>) => Policy | undefined {
  return (now) => {
    const missing = lacking(now, repos).filter((r) => REPOSITORY.test(r));
    if (!missing.length && (repos.length || now.workspace)) return undefined;
    const workspace = rec(now.workspace);
    return { workspace: { ...workspace, repositories: [...listOf(workspace.repositories), ...missing], packageSites: Array.isArray(workspace.packageSites) ? workspace.packageSites : PACKAGE_SITES } };
  };
}

const byHand = (agentId: string, repos: string[]) => !repos.length ? `A factory admin, who holds policy.set, can also give it one on the factory: in the policy of ${agentId}, workspace {"repositories": []}` : `A factory admin, who holds policy.set, can also add ${repos.length === 1 ? 'it' : 'them'} on the factory: in the policy of ${agentId}, workspace.repositories ${JSON.stringify(repos)}`;

/** Whether the factory has the system workspaces carry git on; undefined when it does not say. */
export async function hasWorkspaces(read: Read): Promise<boolean | undefined> {
  const systems = await read('/api/v1/systems');
  const listed = systems?.status === 200 ? rec(systems.body).systems : undefined;
  if (!Array.isArray(listed)) return systems?.status === 404 ? false : undefined;
  return listed.map(rec).some((s) => s.id === GIT_SYSTEM && (s.status === 'approved' || s.approvedVersion != null));
}

/** Whether the agent may work in each of `repos`. `byTeam` are those it may work in without being named in its policy. Reads only. */
export async function readWorkspace(read: Read, agentId: string, repos: readonly string[], byTeam: readonly string[] = []): Promise<WorkspaceAnswer> {
  const [policy, systems] = await Promise.all([read(`/api/v1/agents/${encodeURIComponent(agentId)}/policy?include=revision`), read('/api/v1/systems')]);
  if (policy?.status !== 200) return { state: 'unknown', missing: [], detail: `the policy of ${agentId} could not be read (${said(policy)})` };
  // A team's repos count only for an agent that has a workspace.
  const team = rec(policy.body).workspace ? byTeam : [];
  const missing = lacking(policy.body, repos.filter((r) => REPOSITORY.test(r) && !team.includes(r)));
  const listed = systems?.status === 200 ? rec(systems.body).systems : undefined;
  if (Array.isArray(listed) && !listed.map(rec).some((s) => s.id === GIT_SYSTEM && (s.status === 'approved' || s.approvedVersion != null))) {
    return { state: 'no-git-system', missing, detail: `the factory has no system ${GIT_SYSTEM}, so no agent can copy or push code. On a factory with workspaces a factory admin runs factory connector add github-actions; an older one has to be updated first` };
  }
  if (missing.length) return { state: 'missing', missing, detail: `${agentId} may not work in ${missing.join(', ')} yet. ${byHand(agentId, missing)}. The factory needs a workspace image for it (FACTORY_WORKSPACE_IMAGE), and says so when there is none` };
  return { state: 'ready', missing, detail: `${agentId} may work in ${repos.filter((r) => REPOSITORY.test(r)).join(', ')}` };
}

/** Adds what is missing, with the rights of the person who asks. Never throws. */
export async function allowWorkspace(request: PolicyRequest, agentId: string, repos: readonly string[]): Promise<WorkspaceAnswer> {
  let missing = [...repos];
  let full = false;
  const set = await changePolicy(request, agentId, (now) => {
    missing = lacking(now, repos);
    const next = allowRepositories(repos)(now);
    full = next !== undefined && listOf(rec(next.workspace).repositories).length > MAX_REPOSITORIES;
    return full ? undefined : next;
  }).catch((): { status: 'failed'; reason: string } => ({ status: 'failed', reason: 'the factory did not answer' }));
  if (full) return { state: 'full', missing, detail: `the factory lets one agent work in ${MAX_REPOSITORIES} repositories, and this would be more. A factory admin takes some off ${agentId} first` };
  const refused = missing.filter((r) => !REPOSITORY.test(r));
  if (!('reason' in set) && refused.length) return { state: 'unknown', missing: refused, detail: `the factory does not take the name ${refused.join(', ')}; the other repos are allowed` };
  if (set.status === 'changed') return { state: 'ready', missing: [], detail: missing.length ? `${agentId} may now work in ${missing.join(', ')}` : `${agentId} has a workspace now` };
  if (!('reason' in set)) return { state: 'ready', missing: [], detail: repos.length ? `${agentId} may work in ${repos.join(', ')} already` : `${agentId} has a workspace` };
  if (/unknown policy field workspace/.test(set.reason)) return { state: 'factory-too-old', missing, detail: `this factory has no workspaces yet, so ${agentId} cannot build, test or push code there. Update the factory first` };
  if (/workspace_not_configured/.test(set.reason)) return { state: 'factory-too-old', missing, detail: 'this factory has no workspace image (FACTORY_WORKSPACE_IMAGE). The person who runs the factory sets it; a factory release normally does' };
  if (set.status === 'not-allowed') return { state: 'not-allowed', missing, detail: `${set.reason}. ${byHand(agentId, missing)}` };
  return { state: 'unknown', missing, detail: `${set.reason}. ${byHand(agentId, missing)}` };
}
