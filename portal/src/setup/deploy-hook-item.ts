// Whether a failed CI/CD deploy can start Thanos, shown in fleet setup (docs/guided-setup.md, "Setup shows whether a
// failed deploy starts Thanos"). Read from the factory as the signed-in fleet admin. Reads only; no value is asked for here.

import { DEPLOY_HOOK_SECRET, hookSecretSteps, hookSecretStored, webhookSecretRef } from '../../../thanos/src/deploy-hook.ts';
import type { FactoryRead } from './factory-prices.ts';
import type { ReadinessItem } from './guided.ts';

const item = (state: ReadinessItem['state'], detail: string): ReadinessItem => ({ id: 'deploy-hook', label: 'A failed deploy starts Thanos', state, detail });
const WITHOUT = 'Until then a failed deploy is posted on its pull request and starts nobody.';

export async function deployHookItem(thanosId: string, read: FactoryRead): Promise<ReadinessItem> {
  const path = encodeURIComponent(thanosId);
  // Both at once: the setup page answers within one time limit.
  const [settings, credentials] = await Promise.all([read(`/api/v1/agents/${path}/settings`), read(`/api/v1/keymaster/agents/${path}/credentials`)]);
  if (settings?.status !== 200) return item('not-checked', `Not checked: the settings of ${thanosId} could not be read from the factory${settings ? ` (HTTP ${settings.status})` : ''}.`);
  const secretRef = webhookSecretRef(settings.body);
  if (secretRef === undefined) return item('not-ready', `Not ready: ${thanosId} has no webhook on the factory yet. A factory admin runs factory fleet upgrade, which sets it or says that the factory must be updated first. ${WITHOUT}`);
  if (secretRef !== DEPLOY_HOOK_SECRET) return item('not-checked', `Not checked: ${thanosId} has a webhook that the fleet did not set (${secretRef}).`);
  const stored = credentials?.status === 200 ? hookSecretStored(credentials.body, secretRef) : undefined;
  if (stored === undefined) return item('not-checked', `Not checked: the factory did not say whether the secret of ${thanosId}'s webhook is stored.`);
  if (stored) return item('ready', `Ready: ${thanosId}'s webhook has its secret. Each product's CI/CD job needs the same one.`);
  return item('not-ready', `Not ready: the secret of ${thanosId}'s webhook is still missing. ${hookSecretSteps(thanosId).map((s, i) => `${i + 1}. ${s}.`).join(' ')} ${WITHOUT}`);
}
