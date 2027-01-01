// Honest readiness for Thanos credentials and Tessa test infrastructure (docs/thanos-environments.md section 7).
// Never reports Ready for something it did not check.

import { readFile } from 'node:fs/promises';
import { checkCredential, type CredentialCheck } from './provision.ts';
import { environmentNeeds, inboundProblem, readDeployment, readEnvironment, readInfra, tessaSetupPath, type EnvironmentRecord } from './record.ts';
import { switchProblem } from './switch.ts';

export interface ReadinessItem {
  id: 'thanos' | 'tessa';
  label: string;
  state: 'ready' | 'not-configured' | 'not-reachable' | 'not-set-up' | 'not-checked';
  stateLabel: string;
  detail: string;
  /** Where Thanos's credential is delivered only to his own runs: none has reported yet, one is creating the environment now, or the last one failed. */
  cloudReport?: 'none' | 'working' | 'failed';
}

export interface TessaSetupRecord {
  browser: 'chromium';
  installed: boolean;
  launches: boolean;
  version?: string;
  reason?: string;
  checkedAt: string;
}

const LABELS: Record<ReadinessItem['state'], string> = {
  ready: 'Ready', 'not-configured': 'Not configured', 'not-reachable': 'Not reachable', 'not-set-up': 'Not set up', 'not-checked': 'Not checked',
};

function endSentence(s: string): string { return /[.!?]$/.test(s.trim()) ? s.trim() : s.trim() + '.'; }

function item(id: ReadinessItem['id'], label: string, state: ReadinessItem['state'], detail: string): ReadinessItem {
  return { id, label, state, stateLabel: LABELS[state], detail };
}

/** A job of Thanos ends after 100 minutes, and the cloud may take an hour for one step. What has not ended after this was interrupted. */
const APPLY_LIMIT_MS = 2 * 60 * 60_000;

/** How a person asks him: he has no call of his own in the portal. The factory's page lists its agents. */
const askHim = (env: EnvironmentRecord, verb = 'Create') => `A fleet admin opens "Talk to an agent" on the factory, chooses Thanos and writes: "${verb} the environment ${env.environment} of ${env.product}."`;

/**
 * The Product Portal never gets a `keymaster:` credential: the factory delivers it only to Thanos's own runs. So there it
 * is not tried. What such a run reported about this environment says whether he can use it.
 */
async function reported(stateDir: string, env: EnvironmentRecord, where: string, may: string | undefined, undelivered = false): Promise<Pick<ReadinessItem, 'state' | 'detail' | 'cloudReport'>> {
  if (may) return { state: 'not-configured', detail: `Not configured: ${where}. ${may}` };
  const infra = await readInfra(stateDir, env.product, env.environment);
  const says = (state: ReadinessItem['state'], detail: string, cloudReport?: ReadinessItem['cloudReport']) => ({ state, detail: `${LABELS[state]}: ${where}. ${detail}`, ...(cloudReport ? { cloudReport } : {}) });
  const changed = Date.parse(env.credentialChangedAt ?? '');
  /** What began before the account or the credential was changed says nothing about the new one. */
  const old = (at: string | undefined) => !Number.isNaN(changed) && !(Date.parse(at ?? '') > changed);
  const removed = infra?.status === 'destroying' || infra?.status === 'destroy-failed';
  const created = infra && !removed && infra.cloud === env.cloud ? infra.appliedAt : '';
  const before = created !== '' && old(infra!.status === 'failed' || infra!.status === 'applying' ? created : infra!.startedAt ?? created);
  const reason = endSentence(infra?.reason ?? 'no reason recorded');
  const failed = infra?.status === 'failed';
  if (failed && !old(infra.startedAt) && (!created || before || infra.refused)) {
    const what = infra.refused ? 'he could not use the credential' : created ? 'he could not update the infrastructure' : 'he could not create the infrastructure';
    const next = infra.nothingMade ? 'Nothing was created, so a fleet admin can send another account, region or credential, or have this one put right. Then: ' + askHim(env)
      : created ? `What he created on ${created} is still there. The credential can be changed. Before another account or region, Thanos has to destroy it.`
      : 'Some of it may exist already. When the cause is put right, or another credential for the same account is recorded, try again. ' + askHim(env) + ' Before another account or region, Thanos has to destroy what is there.';
    return says('not-reachable', `Thanos reported${infra.startedAt ? ` about his try on ${infra.startedAt}` : ''} that ${what}: ${reason} ${next}`, 'failed');
  }
  // Not a deploy: the product's CI/CD job makes those with an identity of its own.
  if (created && !before) return says('ready', `Thanos reported that he created the infrastructure on ${created} (${infra!.resources.length} resources).${failed ? ` His last try to change it failed: ${reason}` : ''}`);
  if (infra?.status === 'applying' && !old(infra.startedAt)) {
    if (!(Date.now() - Date.parse(infra.startedAt ?? '') > APPLY_LIMIT_MS)) return says('not-checked', 'Thanos reported that he is creating the infrastructure.', 'working');
    return says('not-checked', `Thanos began to create the infrastructure on ${infra.startedAt} and never reported how it ended, so he was interrupted. Some of it may exist. ${askHim(env)} That goes on from there.`, 'none');
  }
  const untimed = failed && !infra.startedAt ? `his last try failed at a time he did not report: ${reason.replace(/\.$/, '')}` : '';
  const facts = [before ? `he created the infrastructure on ${created}, before that` : '', untimed].filter(Boolean).join('; ');
  const earlier = facts ? ` (${facts})` : '';
  const none = before || (infra && !removed) ? `no run has reported since the account, the region or the credential was changed${earlier}` : 'no run has reported that it worked';
  return says('not-checked', `${undelivered ? 'Only a run of Thanos on the factory gets this credential' : `The portal has no ${env.cloud === 'aws' ? 'AWS' : 'gcloud'} CLI to ask the cloud with`}, so ${undelivered ? 'the portal' : 'it'} can't try ${undelivered ? 'it' : 'this credential'}, and ${none}. ${askHim(env, before ? 'Create or update' : 'Create')} That makes real infrastructure, which costs money in the cloud account. This is ready once he reports that it is there.`, 'none');
}

/** `portal`: asked by the Product Portal, which names its own fields and goes by Thanos's reports for a credential it does not get. */
export async function thanosReadiness(stateDir: string, product?: string, checker: (env: NonNullable<Awaited<ReturnType<typeof readEnvironment>>>) => Promise<CredentialCheck> = checkCredential, opts: { portal?: boolean } = {}): Promise<ReadinessItem> {
  const label = 'Thanos cloud credentials and environment';
  if (!product) return item('thanos', label, 'not-checked', 'Not checked: give --product to check the environment recorded for a product.');
  const env = await readEnvironment(stateDir, product);
  if (!env) return item('thanos', label, 'not-configured', `Not configured: no environment is recorded for product ${product}, so Thanos has nowhere to create infrastructure.`);
  const where = `${env.cloud} ${env.account} / ${env.region} / environment ${env.environment}, credential reference ${env.credentialRef}`;
  const c = await checker(env);
  const infra = await readInfra(stateDir, env.product, env.environment);
  const infraText = infra?.status === 'failed' || infra?.status === 'destroy-failed' ? ` The last ${infra.status === 'failed' ? 'apply' : 'destroy'} failed: ${endSentence(infra.reason ?? 'no reason recorded')}`
    : infra?.status === 'applying' || infra?.status === 'destroying' ? ` Infrastructure is being ${infra.status === 'applying' ? 'created or updated' : 'destroyed'}, or that was interrupted.`
    : infra ? ` Infrastructure created ${infra.appliedAt} (${infra.resources.length} resources).` : ' Infrastructure not created yet.';
  const blockers = [env.cloud === 'local' ? undefined : await switchProblem(stateDir, product), opts.portal ? environmentNeeds(env)?.text : inboundProblem(env)].filter((x) => x !== undefined);
  // The portal's own image has no cloud CLI, so it can't try any other credential either, and goes by the reports there too.
  if (opts.portal && (c.undelivered || (c.status === 'not-checked' && (infra || !blockers.length)))) {
    const r = await reported(stateDir, env, where, blockers.length ? blockers.map((x) => endSentence(x[0]!.toUpperCase() + x.slice(1))).join(' Also: ') : undefined, c.undelivered);
    return { ...item('thanos', label, r.state, r.detail), ...(r.cloudReport ? { cloudReport: r.cloudReport } : {}) };
  }
  if (c.status === 'reachable' && blockers.length) return item('thanos', label, 'not-configured', `Not configured: ${where}. ${endSentence(c.detail)} But ${blockers.map((x) => endSentence(x)).join(' Also, ')}${infraText}`);
  if (c.status === 'reachable') return item('thanos', label, 'ready', `Ready: ${where}. ${endSentence(c.detail)}${infraText}`);
  if (c.status === 'not-checked') return item('thanos', label, 'not-checked', `Not checked: ${where}. ${endSentence(c.detail)}${infraText}`);
  return item('thanos', label, 'not-reachable', `Not reachable: ${where}. ${endSentence(c.detail)} Thanos cannot create infrastructure there.`);
}

export async function tessaReadiness(stateDir: string, product?: string): Promise<ReadinessItem> {
  const label = 'Tessa Playwright and test infrastructure';
  let setup: TessaSetupRecord | undefined;
  try { setup = JSON.parse(await readFile(tessaSetupPath(stateDir), 'utf8')) as TessaSetupRecord; } catch { setup = undefined; }
  let envText = '';
  if (product) {
    const env = await readEnvironment(stateDir, product);
    const dep = env ? await readDeployment(stateDir, product, env.environment) : undefined;
    envText = !env ? ` No environment is recorded for product ${product}.`
      : dep?.status === 'deployed' ? ` Test environment for ${product} deployed by Thanos at ${dep.url} (SHA ${dep.sha.slice(0, 12)}).`
      : dep ? ` The last deploy of the test environment for ${product} failed: ${dep.reason ?? 'no reason recorded'}.`
      : ` No test environment deployed by Thanos is recorded for ${product}.`;
  }
  if (!setup) return item('tessa', label, 'not-set-up', `Not set up: Tessa's setup (node qa/src/setup.ts) has not run, so her Playwright browser is not installed.${envText}`);
  if (setup.installed && setup.launches) return item('tessa', label, 'ready', `Ready: Playwright ${setup.browser} installed and launches${setup.version ? ' (version ' + setup.version + ')' : ''}, checked ${setup.checkedAt}.${envText}`);
  return item('tessa', label, 'not-set-up', `Not set up: ${setup.reason ?? 'the Playwright browser does not launch'} (checked ${setup.checkedAt}).${envText}`);
}

export async function readiness(stateDir: string, product?: string): Promise<ReadinessItem[]> {
  return [await thanosReadiness(stateDir, product), await tessaReadiness(stateDir, product)];
}
