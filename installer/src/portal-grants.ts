// The Portal actions each fleet agent is granted (docs/it/install-path.md, "Each agent's Portal actions"). The skills
// declare them (skills/<id>/skill.yaml, route addon:fleet) and the definition lists them per agent. Granting needs the
// Portal installed and the skill adopted, so it comes last, and a refusal is an open step, not a failed install.

import type { FactoryTransport } from './factory.ts';
import { agentId } from './plan.ts';
import { PORTAL_ADDON } from './portal.ts';
import { redact } from './secrets.ts';
import type { AddonAction, AddonCallSupport, FleetDefinition } from './types.ts';

export const NEEDS_ADDON_CALLS = 'this fleet version needs a factory that supports agent calls to add-ons';
const SUPPORT_UNKNOWN = 'whether this factory supports agent calls to add-ons could not be read; run the command again when the factory answers';
const PROBE = '/api/v1/gatekeeper-egress/addons/assertion';

/** Read from the factory's own API description, before anything that needs the feature is written. */
export async function addonCallSupport(t: FactoryTransport): Promise<AddonCallSupport> {
  const r = await t.request('GET', '/api/v1/openapi.json').catch(() => undefined);
  const paths = r?.status === 200 && r.body && typeof r.body === 'object' ? (r.body as { paths?: unknown }).paths : undefined;
  if (!paths || typeof paths !== 'object') return 'unknown';
  return Object.hasOwn(paths, PROBE) ? 'supported' : 'unsupported';
}

/** Why the skills and grants that need the feature are left out, or undefined when the factory has it. */
export const addonCallProblem = (s: AddonCallSupport | undefined): string | undefined =>
  (s === undefined || s === 'supported' ? undefined : s === 'unsupported' ? NEEDS_ADDON_CALLS : SUPPORT_UNKNOWN);

export interface PortalGrant { id: string; status: 'granted' | 'unchanged' | 'missing' | 'open-step'; detail: string }

interface Policy extends Record<string, unknown> { revision?: unknown; addons?: Record<string, Record<string, unknown>> }

const key = (a: Partial<AddonAction>) => `${a.method} ${a.path} ${a.hold}`;
function same(have: unknown, want: AddonAction[]): boolean {
  if (!Array.isArray(have) || have.length !== want.length) return false;
  const h = new Set(have.map((a) => key(a as AddonAction)));
  return h.size === want.length && want.every((a) => h.has(key(a)));
}

const errorOf = (body: unknown) => (body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string' ? (body as { error: string }).error : '');

const REFUSALS: Record<string, string> = {
  addon_action_not_declared: 'the skill that declares them is not adopted yet; approve it on the factory, then run factory fleet upgrade',
  addon_not_installed: 'the Portal is not installed on the factory; install it, then run factory fleet upgrade',
  'unknown policy field addons': NEEDS_ADDON_CALLS,
};

const TRIES = 4;

async function grantOne(t: FactoryTransport, id: string, want: AddonAction[], write: boolean, tokens: Array<string | undefined>): Promise<PortalGrant> {
  const url = `/api/v1/agents/${encodeURIComponent(id)}/policy`;
  const open = (why: string): PortalGrant => {
    let safe = why;
    for (const x of tokens) if (x && x.length >= 4) safe = safe.split(x).join('[redacted:token]');
    return { id, status: 'open-step', detail: `its Portal actions are not granted: ${redact(safe)}` };
  };
  for (let i = 0; i < TRIES; i++) {
    t.forget?.();
    const live = await t.request('GET', `${url}?include=revision`);
    if (live.status !== 200) return open(live.status === 404 ? 'the agent is not on the factory' : `its policy could not be read (HTTP ${live.status})`);
    const policy = live.body as Policy;
    const before = policy.addons?.[PORTAL_ADDON];
    if (same(before?.actions, want)) return { id, status: 'unchanged', detail: `has its ${want.length} Portal actions` };
    if (!write) return { id, status: 'missing', detail: before ? 'its Portal actions are not the ones this fleet version uses; run factory fleet upgrade' : 'has no Portal actions; run factory fleet upgrade' };
    // Everything else in the policy goes back as it was read, other add-ons included.
    const put = await t.request('PUT', url, { ...policy, addons: { ...policy.addons, [PORTAL_ADDON]: { ...before, actions: want } } });
    if (put.status === 200) return { id, status: 'granted', detail: `granted ${want.length} Portal actions` };
    const code = errorOf(put.body);
    if (put.status === 409 && code === 'policy_revision_conflict') continue;
    return open(REFUSALS[code] ?? `the factory refused (HTTP ${put.status}${code ? `, ${code.slice(0, 200)}` : ''})`);
  }
  return open('its policy kept changing while this ran; run factory fleet upgrade again');
}

/** Grants each agent exactly the actions the definition lists. With `write: false`, only says what is there. */
export async function portalGrants(opts: {
  transport: FactoryTransport; definition: FleetDefinition; company: string; support: AddonCallSupport; portalInstalled: boolean; write: boolean; tokens?: Array<string | undefined>;
}): Promise<PortalGrant[]> {
  const out: PortalGrant[] = [];
  for (const role of opts.definition.roles) {
    const want = role.addons?.[PORTAL_ADDON]?.actions;
    if (!want?.length) continue;
    const id = agentId(opts.company, role.role);
    const problem = addonCallProblem(opts.support) ?? (opts.portalInstalled ? undefined : REFUSALS.addon_not_installed);
    out.push(problem ? { id, status: 'open-step', detail: `its Portal actions are not granted: ${problem}` } : await grantOne(opts.transport, id, want, opts.write, opts.tokens ?? []));
  }
  return out;
}

export function renderPortalGrants(grants: PortalGrant[]): string {
  if (!grants.length) return '';
  return `Agents that call the Portal:\n${grants.map((g) => `  ${g.status === 'open-step' || g.status === 'missing' ? 'open step' : g.status}  ${g.id}: ${g.detail}\n`).join('')}`;
}
