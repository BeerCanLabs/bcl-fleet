// Honest readiness for Thanos credentials and Tessa test infrastructure (docs/thanos-environments.md section 7).
// Never reports Ready for something it did not check.

import { readFile } from 'node:fs/promises';
import { checkCredential, type CredentialCheck } from './provision.ts';
import { inboundProblem, readDeployment, readEnvironment, readInfra, tessaSetupPath } from './record.ts';
import { switchProblem } from './switch.ts';

export interface ReadinessItem {
  id: 'thanos' | 'tessa';
  label: string;
  state: 'ready' | 'not-configured' | 'not-reachable' | 'not-set-up' | 'not-checked';
  stateLabel: string;
  detail: string;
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

export async function thanosReadiness(stateDir: string, product?: string, checker: (env: NonNullable<Awaited<ReturnType<typeof readEnvironment>>>) => Promise<CredentialCheck> = checkCredential): Promise<ReadinessItem> {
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
  const blockers = [env.cloud === 'local' ? undefined : await switchProblem(stateDir, product), inboundProblem(env)].filter((x) => x !== undefined);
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
