// Which CI jobs Tessa and Thanos may start on the factory, one of each for a product (docs/agent-ci-jobs.md). The factory wants
// them in the agent's policy by exact repository, workflow file and branch. Whoever may set policy gets them written as part of
// adding a product or starting an approved map; the setup page shows what is missing and writes it for every product at once.

import { allowCiJob, changePolicy, hasCiJob, type CiJob, type Policy, type PolicyRequest } from '../../../access/agent-policy.ts';
import { ciJobs, WORKFLOWS } from '../../../thanos/src/agent-workflows.ts';
import type { AgentJobsReport, Product } from '../registry/product.ts';
import type { FactoryRead } from './factory-prices.ts';
import type { ReadinessItem } from './guided.ts';

type Role = keyof typeof WORKFLOWS;
const ROLES = [['tessa', 'Tessa'], ['thanos', 'Thanos']] as const satisfies ReadonlyArray<readonly [Role, string]>;
export type JobAgents = Record<Role, string>;
type JobsProduct = Pick<Product, 'name' | 'repos' | 'agentJobs' | 'factoryTeam'>;

const seen = (p: JobsProduct): AgentJobsReport | undefined => (p.agentJobs && p.agentJobs.repo.toLowerCase() === p.repos[0]?.toLowerCase() ? p.agentJobs : undefined);

/**
 * The branch of the jobs that the factory allowed for the product's own team in this repo. It asked GitHub which branch is the
 * default one. What the team is allowed stands in the agents' policies as well, and only there it counts.
 */
const teamBranch = (p: JobsProduct): string | undefined => p.factoryTeam?.id && !p.factoryTeam.lost
  ? p.factoryTeam.jobs?.find((j) => j.repository.toLowerCase() === p.repos[0]!.toLowerCase() && Object.values(WORKFLOWS).some((w) => w.endsWith(`/${j.workflow}`)) && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(j.ref))?.ref
  : undefined;

/** The jobs of every product that has a repo. Until Flo or the factory has said which branch is the default one, `branch` stands for it. */
function wanted(products: readonly JobsProduct[], branch: string): Array<Record<Role, CiJob>> {
  return products.filter((p) => p.repos[0]).map((p) => ciJobs(p.repos[0]!, seen(p)?.branch ?? teamBranch(p) ?? branch));
}

/** The policy change for several jobs, or undefined when all of them are there. */
function allowAll(jobs: readonly CiJob[], now: Readonly<Policy>): Policy | undefined {
  let next: Policy | undefined;
  for (const job of jobs) next = allowCiJob(job)(next ?? now) ?? next;
  return next;
}

/** Writes what is missing, as the person `request` belongs to. Returns why an agent did not get its entries. */
export async function writeJobEntries(request: PolicyRequest, agents: JobAgents, products: readonly JobsProduct[], branch: string): Promise<string[]> {
  const jobs = wanted(products, branch);
  if (!jobs.length) return [];
  const problems = await Promise.all(ROLES.map(async ([role, name]) => {
    try {
      const done = await changePolicy(request, agents[role], (now) => allowAll(jobs.map((j) => j[role]), now));
      return 'reason' in done ? `${name}: ${done.reason}` : '';
    } catch (e) {
      return `${name}: ${e instanceof Error ? e.message : String(e)}`; // more jobs than the factory lets one agent have
    }
  }));
  return problems.filter(Boolean);
}

const LABEL = 'Tessa and Thanos may start their CI jobs';
const SHOWN = 10;
const short = (lines: string[]): string => lines.slice(0, SHOWN).join('; ') + (lines.length > SHOWN ? `; and ${lines.length - SHOWN} more` : '');

/** Ready when every product's jobs are allowed on the factory and its repository holds the two workflow files. */
export async function agentJobsItem(read: FactoryRead, agents: JobAgents, products: readonly JobsProduct[], branch: string): Promise<ReadinessItem | undefined> {
  const jobs = wanted(products, branch);
  if (!jobs.length) return undefined;
  const item = (state: ReadinessItem['state'], detail: string, more: Partial<ReadinessItem> = {}): ReadinessItem => ({ id: 'agent-jobs', label: LABEL, state, detail, ...more });
  const policies = await Promise.all(ROLES.map(([role]) => read(`/api/v1/agents/${encodeURIComponent(agents[role])}/policy?include=revision`)));
  const missing: string[] = [];
  for (const [i, [role, name]] of ROLES.entries()) {
    const policy = policies[i];
    if (policy?.status !== 200 || !policy.body || typeof policy.body !== 'object') return item('not-checked', `Not checked: the policy of ${agents[role]} could not be read from the factory${policy ? ` (HTTP ${policy.status})` : ''}.`);
    for (const j of jobs) {
      if (!hasCiJob(policy.body as Policy, j[role])) missing.push(`${name} (${agents[role]}): repository ${j[role].repository}, workflow ${j[role].workflow}, branch ${j[role].ref}`);
    }
  }
  const files = products.filter((p) => p.repos[0]).flatMap((p) => {
    const s = seen(p);
    if (s?.state === 'ready') return [];
    if (!s) return [`${p.name}: Flo has not looked yet; she does the next time she is started for it`];
    if (s.state === 'pull-request') return [`${p.name}: a person merges ${s.url ?? 'the pull request Flo opened'}`];
    return [`${p.name}: ${s.state === 'closed' ? `the pull request ${s.url ?? ''} was closed. Reopen and merge it, or add the files by hand` : "Flo could not add them; her answer on the product's page says why"}`];
  });
  if (!missing.length && !files.length) return item('ready', 'Ready: the factory lets both start their job for every product, and each repository had the two workflow files when Flo last looked.');
  return item('not-ready', [
    'Not ready.',
    ...(missing.length ? [`The factory does not let them start: ${short(missing)}. Someone who may set policy on the factory allows all of these at once here.`] : []),
    ...(files.length ? [`Workflow files: ${short(files)}. Flo looks again each time she is started for the product.`] : []),
    'Until then Tessa and Thanos cannot run their checks and deploys for these products on the factory. Only GitHub Actions is supported.',
  ].join(' '), missing.length ? { canAllow: true } : {});
}
