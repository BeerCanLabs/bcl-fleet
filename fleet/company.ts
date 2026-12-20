// Company slug for agent ids. Never a publisher name.

import { COMPANY_SLUG } from './ids.ts';

export function companyFromHost(host: string): string {
  const label = host.split(':')[0]?.split('.')[0] ?? '';
  const slug = label.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 41);
  if (COMPANY_SLUG.test(slug) && slug !== 'www' && slug !== 'api' && slug !== 'factory') return slug;
  return 'fleet';
}

export function companyOf(factoryUrl: string, whoamiCompany: string | undefined, fleetCompany: string | undefined): string {
  if (fleetCompany && COMPANY_SLUG.test(fleetCompany)) return fleetCompany;
  if (whoamiCompany && COMPANY_SLUG.test(whoamiCompany)) return whoamiCompany;
  return companyFromHost(new URL(factoryUrl).host);
}
