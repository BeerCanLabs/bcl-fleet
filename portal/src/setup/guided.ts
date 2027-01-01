// Guided setup (#103): the lists the chat offers as picks, and the honest fleet readiness status.
// Nothing here checks agents, LLMs or Finley, because those checks are not wired into the portal yet
// (docs/ga.md, remaining GA gaps); those items are reported as not checked. Thanos and Tessa are reported
// from the real checks in thanos-env.ts.

import type { IdentityApp } from '../github/identities.ts';
import type { PermissionHelp, PermissionLink } from './app-permissions.ts';
import { DRAFT_SETTING_ANSWERS, type FleetAdminSettings, missingNewProductSettings } from '../admin/schema.ts';

export interface KnownProduct {
  repos?: string[];
  pm?: string;
  techLead?: string;
  owner?: string;
  team?: { id: string; role: string }[];
}

export interface SetupChoices {
  repos: string[];
  orgs: string[];
  people: string[];
  /** True when `people` holds only factory identities the portal knows (a portal pointed at a factory). */
  peopleAreFactoryIdentities: boolean;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function unique(values: (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const s = String(v ?? '').trim();
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

/** Repos, repo owners and people the portal already knows, for the chat's pick lists. */
export function setupChoices(products: KnownProduct[], settings: FleetAdminSettings, principal: string, signedIn: string[] = [], factoryIdentitiesOnly = false): SetupChoices {
  const repos = unique(products.flatMap((p) => p.repos ?? [])).filter((r) => REPO.test(r));
  const orgs = unique([
    settings.new_product.github_org,
    ...repos.map((r) => r.split('/')[0]),
    settings.new_product.repo_template ? settings.new_product.repo_template.split('/')[0] : '',
  ]);
  // On a portal pointed at a factory, people who appear only on earlier product teams are left out:
  // an earlier team may hold typed names (such as pat.po) that the products API refuses (docs/guided-setup.md, P6).
  const people = unique([
    principal,
    ...signedIn,
    ...(factoryIdentitiesOnly ? [] : products.flatMap((p) => [p.pm, p.techLead, p.owner, ...(p.team ?? []).map((m) => m.id)])),
  ]);
  return { repos, orgs, people, peopleAreFactoryIdentities: factoryIdentitiesOnly };
}

export type ReadinessState = 'done' | 'missing' | 'answered' | 'not-answered' | 'partly-configured' | 'not-configured' | 'not-checked'
  | 'ready' | 'not-reachable' | 'not-set-up' | 'not-ready';

export interface ReadinessItem {
  id: string;
  label: string;
  state: ReadinessState;
  detail: string;
  gap?: string;
  /** For the agents item: what the agents still wait for, in setup order (the readiness chips lead to it). */
  needs?: Array<'budget' | 'model' | 'repos'>;
  /** For the agents item: an agent has actions that nobody approved. */
  actions?: true;
  /** The chat can set up what is missing: the CI jobs (POST /portal-api/agent-jobs), waking Flo (POST /portal-api/flow-hook), the products' teams (/portal-api/setup-approval), or the GitHub sign-in (POST /portal-api/github-sign-in). */
  canAllow?: true;
  /** For the GitHub Apps item: each app's missing permissions, with links to GitHub. */
  permissions?: PermissionHelp[];
  /** For the Thanos item, where only Thanos's own runs can use the credential: none has reported yet, one is creating the environment now, or the last one failed. */
  cloudReport?: 'none' | 'working' | 'failed';
  /** What a person does for it, one after the other, with the exact values. */
  steps?: Array<{ text: string; links?: PermissionLink[] }>;
}

/** The readiness label for the GitHub organization access check. */
export function orgAccessLabel(org: string): string {
  return org ? `Fleet can reach the GitHub organization ${org}` : 'Fleet can reach its GitHub organization';
}

/**
 * The GitHub organization access item when the factory cannot be asked. The Portal has no direct internet egress
 * and reaches GitHub only through each fleet agent's GitHub App in the factory, so with no factory nothing is checked.
 */
export function orgAccessNotChecked(org: string, why: string): ReadinessItem {
  return {
    id: 'github-org',
    label: orgAccessLabel(org),
    state: 'not-checked',
    detail: org ? `Not checked yet: ${why}` : 'Not checked yet: no GitHub organization is saved yet.',
    gap: 'GA gap: GitHub Apps per agent',
  };
}

/**
 * The readiness item for the DRAFT drafting table. DRAFT is required, so it is needed until a drafting table and a
 * valid answer are saved. A new drafting table (want-to-adopt) is not done until DRAFT is set up in it: the chat
 * records that as already-adopted once the admin says DRAFT is now installed there.
 */
export function draftReadiness(settings: FleetAdminSettings): ReadinessItem {
  const table = settings.draft?.drafting_table ?? '';
  const answer = settings.draft?.answer ?? '';
  const label = 'DRAFT drafting table';
  if (!table || !(DRAFT_SETTING_ANSWERS as readonly string[]).includes(answer)) {
    return {
      id: 'draft', label, state: 'missing',
      detail: 'Needed: DRAFT keeps the company\'s architecture work in a repo called the drafting table, and none is set yet. Fleet setup suggests one.',
    };
  }
  if (answer === 'want-to-adopt') {
    const org = settings.new_product?.github_org || table.split('/')[0];
    return {
      id: 'draft', label, state: 'not-set-up',
      detail: `Drafting table: ${table}, but DRAFT is not set up in it yet. Next: run the DRAFT setup step, `
        + `node portal/src/setup/cli.ts --org ${org} --drafting-table ${table} --answer want-to-adopt --out-dir ./fleet-setup, `
        + 'then set the drafting table up from that checkout. When it is done, tell Flo DRAFT is now set up there.',
    };
  }
  return { id: 'draft', label, state: 'done', detail: `Drafting table: ${table}. DRAFT is installed there.` };
}

const FLEET_AGENTS = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'] as const;
const AGENT_NAMES: Record<string, string> = {
  flow: 'Flo', archie: 'Archie', cody: 'Cody', rev: 'Rev', tessa: 'Tessa', thanos: 'Thanos',
};

/** Which apps the portal's own instance config names, for the GitHub Apps readiness item. */
export function configuredAppsText(apps: IdentityApp[]): string {
  const configured = new Set(apps.map((a) => String(a.identity)));
  const withApp = FLEET_AGENTS.filter((a) => configured.has(a));
  const withoutApp = FLEET_AGENTS.filter((a) => !configured.has(a));
  const names = (xs: readonly string[]) => xs.map((a) => AGENT_NAMES[a] ?? a).join(', ');
  return withApp.length
    ? `Apps configured in the portal for: ${names(withApp)}. No app configured for: ${names(withoutApp) || 'none'}.`
    : 'No per-agent GitHub App is configured in the portal.';
}

/** Every setting the fleet configuration still misses. */
export function missingFleetSettings(settings: FleetAdminSettings): Array<{ key: string; label: string }> {
  const missing: Array<{ key: string; label: string }> = [...missingNewProductSettings(settings)];
  // Not needed by a fleet admin to create a product, but the company has to say it before any product team can.
  if (!settings.repo_creation?.who) missing.push({ key: 'repo_creation.who', label: 'Who may create product repos (until it is answered, only fleet admins may)' });
  if (!settings.thanos?.deploys) missing.push({ key: 'thanos.deploys', label: 'Let Thanos create and deploy (until it is answered, Thanos creates and deploys nothing)' });
  return missing;
}

export function fleetReadiness(settings: FleetAdminSettings, apps: IdentityApp[]): ReadinessItem[] {
  const missing = missingFleetSettings(settings);
  const configured = new Set(apps.map((a) => String(a.identity)));
  const withApp = FLEET_AGENTS.filter((a) => configured.has(a));
  const withoutApp = FLEET_AGENTS.filter((a) => !configured.has(a));
  const names = (xs: readonly string[]) => xs.map((a) => AGENT_NAMES[a] ?? a).join(', ');
  const cloud = settings.cloud;
  const cloudText = cloud.target || cloud.region || cloud.environment
    ? `Saved cloud names: ${cloud.target || '(not set)'} / ${cloud.region || '(not set)'} / ${cloud.environment || '(not set)'}.`
    : 'No cloud target, region or environment is saved yet.';
  return [
    {
      id: 'fleet-config',
      label: 'Fleet configuration',
      state: missing.length ? 'missing' : 'done',
      detail: missing.length
        ? 'Missing: ' + missing.map((m) => m.label).join(', ') + '.'
        : 'Every setting a brand-new product needs is saved.',
    },
    draftReadiness(settings),
    {
      id: 'agents',
      label: 'Fleet agents running with LLM access (Flo, Archie, Cody, Rev, Tessa, Thanos)',
      state: 'not-checked',
      detail: 'Not checked yet: nothing confirms the six fleet agents are running with LLM access.',
      gap: 'GA gap: fleet agents running with access to LLMs',
    },
    {
      id: 'finley',
      label: 'Chuck Finley available (factory house staff, budget governance)',
      state: 'not-checked',
      detail: 'Not checked yet: nothing checks that Chuck Finley is available.',
      gap: 'GA gap: Chuck Finley availability',
    },
    {
      id: 'github-apps',
      label: 'One GitHub App per fleet agent',
      state: withApp.length ? 'partly-configured' : 'not-configured',
      // With no factory configured. On a portal pointed at a factory, the server replaces this item with the
      // factory check (docs/guided-setup.md, "Readiness checks each fleet agent's GitHub App from the factory").
      detail: configuredAppsText(apps)
        + ' Not checked: this portal is not pointed at a factory, so each fleet agent\'s GitHub App and its permissions are not checked here.',
      gap: 'GA gap: GitHub Apps per agent',
    },
    orgAccessNotChecked(settings.new_product.github_org,
      `this portal is not pointed at a factory, and the fleet reaches GitHub only through its GitHub Apps there.`),
    {
      id: 'thanos',
      label: 'Thanos cloud credentials and environment',
      state: 'not-checked',
      detail: 'Not checked yet: nothing checks that Thanos has cloud credentials or can create infrastructure. ' + cloudText,
      gap: 'GA gap: Thanos infrastructure creation',
    },
    {
      id: 'tessa',
      label: 'Tessa Playwright and test infrastructure',
      state: 'not-checked',
      detail: 'Not checked yet: nothing sets up Tessa\'s Playwright browser or test infrastructure.',
      gap: 'GA gap: Tessa testing skills and infrastructure',
    },
  ];
}
