// The webhook that lets a signed call start an agent: a product's CI/CD job Thanos, and the Product Portal Flo
// (docs/it/install-path.md, "Thanos's deploy hook" and "Flo's hook").
// The definition names it; the install writes it as a change of its own, so that a factory which does not know the
// field, or a person who may not set it, never stops the install. Thanos's secret is a person's to enter, on the
// factory; Flo's is made by the portal.

import { FLOW_HOOK_SECRET, hookSecretSteps, hookSecretStored, webhookSecretRef } from '../../thanos/src/deploy-hook.ts';
import type { FactoryTransport } from './factory.ts';
import { agentId } from './plan.ts';
import { redact } from './secrets.ts';
import type { FleetDefinition } from './types.ts';

export type TriggerState = 'ready' | 'secret-missing' | 'not-set' | 'factory-too-old' | 'not-allowed' | 'other-trigger' | 'unknown';
export interface AgentTrigger { id: string; title: string; state: TriggerState; detail: string; steps?: string[] }

/** What each webhook is for, by the name of its secret. */
const about = (secretRef: string, id: string) => (secretRef === FLOW_HOOK_SECRET ? {
  title: 'The Product Portal wakes Flo when work stands still (webhook on the factory):',
  without: 'Until then lost work waits until a person presses Tell Flo to go.',
  ready: 'the Product Portal wakes it by itself when work on an approved map stands still',
  steps: ['In the Product Portal, open fleet setup as a fleet admin and choose "Let the portal wake Flo when work stands still". The portal makes the secret and stores it. It also does so when an admin saves a product or tells Flo to go'],
} : {
  title: 'A failed deploy starts Thanos (webhook on the factory):',
  without: 'Until then a failed deploy is recorded and posted on the pull request, and starts nobody.',
  ready: 'a signed call from a product\'s CI/CD job starts it. Each product\'s job needs the same secret (docs/thanos-environments.md, section 4d)',
  steps: hookSecretSteps(id),
});

async function one(t: FactoryTransport, id: string, secretRef: string, write: boolean): Promise<AgentTrigger> {
  const { title, without: WITHOUT, ready, steps } = about(secretRef, id);
  const say = (state: TriggerState, detail: string): AgentTrigger => ({ id, title, state, detail: redact(detail) });
  const url = `/api/v1/agents/${encodeURIComponent(id)}/settings`;
  if (write) t.forget?.();
  const live = await t.request('GET', url);
  if (live.status !== 200) return say('unknown', live.status === 404 ? 'the agent is not on the factory yet' : [401, 403].includes(live.status) ? `you may not read its settings (HTTP ${live.status}); a factory admin runs factory fleet ${write ? 'upgrade' : 'status'}` : `its settings could not be read (HTTP ${live.status}); run the command again`);
  let have = webhookSecretRef(live.body);
  if (have !== undefined && have !== secretRef) return say('other-trigger', `it has a webhook of its own, signed with ${have}, which this install did not set and leaves as it is. To use the fleet's, remove that one on the factory, then run factory fleet upgrade. ${WITHOUT}`);
  if (have === undefined) {
    if (!write) return say('not-set', `the webhook is not set; factory fleet install or upgrade sets it. ${WITHOUT}`);
    const put = await t.request('PUT', url, { triggers: [{ type: 'webhook', secretRef }] });
    const body = (put.body && typeof put.body === 'object' ? put.body : {}) as { error?: unknown; message?: unknown };
    if (put.status === 400 && /unknown setting/.test(String(body.message))) return say('factory-too-old', `this factory cannot give an agent a webhook yet. Update the factory, then run factory fleet upgrade. ${WITHOUT}`);
    if (put.status === 401 || put.status === 403) return say('not-allowed', `you may not let another system start an agent (HTTP ${put.status}). A factory admin, who holds policy.set, runs factory fleet upgrade. ${WITHOUT}`);
    if (put.status === 422) return say('unknown', `the factory refused the webhook (HTTP 422): an agent that runs from a repository has its triggers there. ${WITHOUT}`);
    if (put.status !== 200) return say('unknown', `the factory did not set the webhook (HTTP ${put.status}); run factory fleet upgrade again. ${WITHOUT}`);
    have = webhookSecretRef(put.body);
    if (have !== secretRef) return say('unknown', `the factory answered but did not keep the webhook. ${WITHOUT}`);
    t.forget?.();
  }
  const listed = await t.request('GET', `/api/v1/keymaster/agents/${encodeURIComponent(id)}/credentials`);
  const stored = listed.status === 200 ? hookSecretStored(listed.body, secretRef) : undefined;
  if (stored) return say('ready', ready);
  if (stored === undefined) return say('unknown', `the webhook is set, but the factory did not say whether its secret is stored${listed.status === 200 ? '' : ` (HTTP ${listed.status})`}`);
  return { ...say('secret-missing', `the webhook is set and waits for its secret. ${WITHOUT}`), steps };
}

/** Sets (with `write`) and reports the webhook of each agent that has one in the definition. Never throws. */
export async function agentTriggers(opts: { transport: FactoryTransport; definition: FleetDefinition; company: string; write: boolean }): Promise<AgentTrigger[]> {
  const out: AgentTrigger[] = [];
  for (const role of opts.definition.roles) {
    const hook = role.triggers?.find((x) => x.type === 'webhook');
    if (!hook) continue;
    const id = agentId(opts.company, role.role);
    out.push(await one(opts.transport, id, hook.secretRef, opts.write)
      .catch((): AgentTrigger => ({ id, title: about(hook.secretRef, id).title, state: 'unknown', detail: 'the factory did not answer about its webhook; run factory fleet upgrade again' })));
  }
  return out;
}

const LABEL: Record<TriggerState, string> = {
  ready: 'ready', 'secret-missing': 'open step', 'not-set': 'not set', 'factory-too-old': 'not possible yet',
  'not-allowed': 'open step', 'other-trigger': 'left as it is', unknown: 'could not confirm',
};

export function renderAgentTriggers(list: AgentTrigger[]): string {
  if (!list.length) return '';
  return list.flatMap((x) => [x.title, `  ${LABEL[x.state]}  ${x.id}: ${x.detail}`, ...(x.steps ?? []).map((s, i) => `    ${i + 1}. ${s}`)]).join('\n') + '\n';
}
