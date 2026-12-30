// Thanos's cloud credentials held in the factory Keymaster: whether the factory declares them for Thanos and holds
// their values, so the factory harness delivers them into Thanos's runs (docs/thanos-environments.md, "Thanos's
// cloud credential declared for the factory harness"). Reads only; names and states only, never a value.

import { THANOS_CLOUD_CREDENTIALS } from './definition.ts';
import { agentId } from './plan.ts';
import type { FleetDefinition, LiveState } from './types.ts';
import type { FactoryCloud } from './cloud.ts';

export type ThanosCredentialState = 'declared-stored' | 'declared-missing' | 'not-declared' | 'unconfirmed' | 'agent-absent';

export interface ThanosCredentialCheck {
  cloud: 'aws' | 'gcp';
  /** Keymaster name, ENV-style, which is also the environment variable the factory harness delivers it as. */
  name: string;
  /** The credential reference a product environment records, for Thanos's agent id. */
  reference: string;
  state: ThanosCredentialState;
  detail: string;
}

export interface ThanosCredentialReport {
  agentId: string;
  factoryCloud: FactoryCloud | 'unknown';
  checks: ThanosCredentialCheck[];
  openSteps: string[];
}

export function checkThanosCloudCredentials(definition: FleetDefinition, company: string, live: LiveState, cloud: FactoryCloud | 'unknown'): ThanosCredentialReport {
  const role = definition.roles.find((r) => r.role === 'thanos');
  const id = agentId(company, 'thanos');
  const wanted = THANOS_CLOUD_CREDENTIALS.filter((c) => cloud === 'unknown' || c.cloud === cloud)
    .filter((c) => !role || role.secretRefs.some((s) => s.name === c.name));
  const agent = live.agents[id];
  const listed = live.credentialsListed?.[id];
  const checks: ThanosCredentialCheck[] = wanted.map((c) => {
    const reference = `keymaster:${id}/${c.ref}`;
    const base = { cloud: c.cloud, name: c.name, reference };
    if (!agent) return { ...base, state: 'agent-absent', detail: `${id} is not on the factory yet; the check runs again once the install has created him` };
    const entry = listed?.ok ? listed.entries.find((e) => e.name === c.name) : undefined;
    const declaredByRecord = agent.declaredSecrets?.includes(c.name) ?? false;
    // Keymaster lists only declared credentials, so a listed name is declared.
    const declared = declaredByRecord || Boolean(entry);
    const known = agent.declaredSecrets !== undefined || Boolean(listed?.ok);
    if (!known) return { ...base, state: 'unconfirmed', detail: `the factory did not report which secrets ${id} declares or which credentials Keymaster lists for him` };
    if (!declared) {
      return {
        ...base, state: 'not-declared',
        detail: `${id} does not declare ${c.name} on the factory, so the value cannot be stored in Keymaster for him and the factory harness does not deliver it; his deploy skill declares it, so upgrade the factory to an agent-factory that reads the credentials of adopted skills`,
      };
    }
    const present = (live.secrets[id] ?? []).includes(c.name) || entry?.status === 'present';
    // Declared by his record, but Keymaster did not answer: whether the value is stored is not known.
    if (!present && !listed?.ok) {
      return { ...base, state: 'unconfirmed', detail: `${id} declares ${c.name}, but Keymaster did not answer which credentials it holds for him, so whether the value is stored is not known` };
    }
    // His record names the secrets his compute is given: a value stored some other way is listed but not delivered.
    if (present && !declaredByRecord && agent.declaredSecrets !== undefined) {
      return { ...base, state: 'declared-missing', detail: `Keymaster holds a value named ${c.name}, but it has not been stored for ${id}, so the factory harness does not deliver it; a factory admin stores it for him` };
    }
    if (present) return { ...base, state: 'declared-stored', detail: `${id} declares ${c.name} and Keymaster holds its value; the factory harness delivers it into his runs as ${c.name}, where thanos check reads it for ${reference}` };
    return { ...base, state: 'declared-missing', detail: declaredByRecord
      ? `${id} declares ${c.name}, but no value is stored in Keymaster for him; until a person with credentials.agent.set stores it, his runs do not start, because a declared secret that is missing stops the run`
      : `${id} declares ${c.name}, but no value is stored in Keymaster for him; a factory admin stores it, and the factory then redeploys him with it. His runs start without it` };
  });
  const openSteps = checks.filter((c) => c.state === 'not-declared' || c.state === 'declared-missing').map((c) => `${c.name} (${c.reference}): ${c.detail}`);
  return { agentId: id, factoryCloud: cloud, checks, openSteps };
}

const LABEL: Record<ThanosCredentialState, string> = {
  'declared-stored': 'declared and stored',
  'declared-missing': 'declared, not stored',
  'not-declared': 'not declared',
  unconfirmed: 'could not confirm',
  'agent-absent': 'not on the factory yet',
};

export function renderThanosCloudCredentials(report: ThanosCredentialReport): string {
  const cloud = report.factoryCloud === 'unknown' ? 'factory cloud unknown, so both' : `factory in ${report.factoryCloud.toUpperCase()}`;
  const lines = [`Thanos cloud credentials in Keymaster (${cloud}):`];
  for (const c of report.checks) lines.push(`  ${LABEL[c.state]}  ${report.agentId}  ${c.name}  ${c.reference}: ${c.detail}`);
  if (!report.checks.length) lines.push('  (none declared in the fleet definition)');
  if (report.openSteps.length) lines.push(`  open step: ${report.openSteps.length} Thanos cloud credential(s) not delivered by the factory harness yet.`);
  return `${lines.join('\n')}\n`;
}
