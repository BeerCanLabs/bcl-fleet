// One change to one part of an agent's policy on the factory. The factory replaces the whole policy with what it is sent, so
// everything else goes back as it was read, with the revision it was read at: when somebody changed it in between, it
// is read again. The one function for this, so that two parts of the fleet never overwrite each other.

export interface PolicyAnswer { status: number; body: unknown }
export type PolicyRequest = (method: 'GET' | 'PUT', path: string, body?: unknown) => Promise<PolicyAnswer | null>;
export type Policy = Record<string, unknown>;

/** `not-allowed`: this person may not set policy, so someone who may has to. `failed`: nothing is known to have changed. */
export type PolicyChange =
  | { status: 'changed' | 'unchanged' }
  | { status: 'not-allowed' | 'no-agent' | 'failed'; reason: string };

const TRIES = 4;
const isObject = (v: unknown): v is Policy => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `change` gets the policy as it is now and returns the parts to set, or undefined when it is right already. */
export async function changePolicy(request: PolicyRequest, agentId: string, change: (now: Readonly<Policy>) => Policy | undefined): Promise<PolicyChange> {
  const path = `/api/v1/agents/${encodeURIComponent(agentId)}/policy`;
  for (let i = 0; i < TRIES; i++) {
    const live = await request('GET', `${path}?include=revision`);
    if (!live) return { status: 'failed', reason: 'the factory did not answer' };
    if (live.status === 404) return { status: 'no-agent', reason: `${agentId} is not on the factory` };
    if (live.status === 401 || live.status === 403) return { status: 'not-allowed', reason: `you may not read the policy of ${agentId} (HTTP ${live.status})` };
    // Without a revision a write could undo someone else's, so there is none.
    if (live.status !== 200 || !isObject(live.body) || typeof live.body.revision !== 'string') return { status: 'failed', reason: `the policy of ${agentId} could not be read (HTTP ${live.status})` };
    const parts = change(live.body);
    if (!parts) return { status: 'unchanged' };
    const put = await request('PUT', path, { ...live.body, ...parts, revision: live.body.revision });
    if (!put) return { status: 'failed', reason: 'the factory did not answer, so it is not known whether the policy changed' };
    if (put.status === 200) return { status: 'changed' };
    if (put.status === 401 || put.status === 403) return { status: 'not-allowed', reason: `you may not set the policy of ${agentId} (HTTP ${put.status})` };
    const code = isObject(put.body) && typeof put.body.error === 'string' ? put.body.error.slice(0, 200) : '';
    if (put.status === 409 && code === 'policy_revision_conflict') continue;
    return { status: 'failed', reason: `the factory refused (HTTP ${put.status}${code ? `, ${code}` : ''})` };
  }
  return { status: 'failed', reason: `the policy of ${agentId} kept changing; try again` };
}

/** A CI job an agent may start: exact values, at most as many for one agent as the factory takes. */
export interface CiJob { repository: string; workflow: string; ref: string }
export const MAX_CI_JOBS = 1000;

/** Whether the factory lets an agent start exactly `job`, by the same rule as the factory: whoever allowed it, and whatever else is allowed. */
export const hasCiJob = (now: Readonly<Policy>, job: CiJob): boolean => Array.isArray(now.ciJobs)
  && (now.ciJobs as CiJob[]).some((j) => String(j?.repository).toLowerCase() === job.repository.toLowerCase() && j?.workflow === job.workflow && j?.ref === job.ref);

/** The change that lets an agent start `job`. An older entry for the same workflow file, on another branch, is replaced. */
export function allowCiJob(job: CiJob): (now: Readonly<Policy>) => Policy | undefined {
  return (now) => {
    const have = Array.isArray(now.ciJobs) ? now.ciJobs as CiJob[] : [];
    // The factory compares repositories without regard to case, and refuses a list that names one job twice.
    const same = (j: CiJob) => String(j?.repository).toLowerCase() === job.repository.toLowerCase() && j?.workflow === job.workflow;
    if (have.filter(same).length === 1 && have.some((j) => same(j) && j.ref === job.ref)) return undefined;
    const next = [...have.filter((j) => !same(j)), { repository: job.repository, workflow: job.workflow, ref: job.ref }];
    if (next.length > MAX_CI_JOBS) throw new Error(`the factory lets one agent have ${MAX_CI_JOBS} CI jobs, and this would be one more`);
    return { ciJobs: next };
  };
}
