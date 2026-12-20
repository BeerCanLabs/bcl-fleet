// Company-scoped fleet ids. Never a publisher slug, never a hard-coded juror id.

import { FLEET_AGENTS, JUROR_ID_SUFFIX, type FleetRole } from './names.ts';

export const COMPANY_SLUG = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function assertCompany(company: string): string {
  if (!COMPANY_SLUG.test(company)) throw new Error(`invalid company slug: ${String(company)}`);
  return company;
}

export function agentId(company: string, role: FleetRole): string {
  assertCompany(company);
  const suffix = FLEET_AGENTS.find((a) => a.role === role)?.idSuffix;
  if (!suffix) throw new Error(`unknown fleet role: ${role}`);
  return `${company}-${suffix}`;
}

export function jurorId(company: string): string {
  assertCompany(company);
  return `${company}-${JUROR_ID_SUFFIX}`;
}

export function fleetIds(company: string): Record<FleetRole, string> & { juror: string } {
  const ids = Object.fromEntries(FLEET_AGENTS.map((a) => [a.role, agentId(company, a.role)])) as Record<FleetRole, string>;
  return { ...ids, juror: jurorId(company) };
}

/** Turn a factory host or org label into a company slug. Never falls back to a publisher name. */
export function companyFromHost(host: string): string {
  const label = host.split(':')[0]?.split('.')[0] ?? '';
  const slug = label.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 41);
  if (COMPANY_SLUG.test(slug) && slug !== 'www' && slug !== 'api' && slug !== 'factory') return slug;
  return 'fleet';
}
