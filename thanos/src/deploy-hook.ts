// The agents' webhooks on the factory: Thanos's, which a failed CI/CD deploy calls (docs/thanos-environments.md, section 4d),
// and Flo's. What the factory answers about them is read here, for the installer and for the portal's fleet setup.

/** The name the fleet gives the signing secret in Thanos's configuration. It is never the secret. */
export const DEPLOY_HOOK_SECRET = 'DEPLOY_HOOK_SECRET';
/** The same for Flo's webhook, which the Product Portal calls when work stands still (docs/flow-handoff.md, "Lost wakes"). */
export const FLOW_HOOK_SECRET = 'FLOW_HOOK_SECRET';

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** The secret's name in the agent's webhook trigger, from the factory's settings answer; undefined when it has none. */
export function webhookSecretRef(settings: unknown): string | undefined {
  const list = rec(rec(settings).settings).triggers;
  const hook = (Array.isArray(list) ? list : []).map(rec).find((t) => t.type === 'webhook');
  return typeof hook?.secretRef === 'string' ? hook.secretRef : undefined;
}

/**
 * The signing secret in the factory's list of the agent's credentials. The factory keeps it under a name of its own:
 * WEBHOOK_SIGNING_<agent>_<name in the configuration>_<hash>. Undefined when the list does not have it.
 */
export function hookCredential(credentials: unknown, secretRef: string): { name: string; stored: boolean } | undefined {
  const body = rec(credentials);
  const list = Array.isArray(body.credentials) ? body.credentials : Array.isArray(body.items) ? body.items : [];
  const name = new RegExp(`^WEBHOOK_SIGNING_[A-Z0-9_]*_${secretRef}_[0-9A-F]{16}$`);
  const found = list.map(rec).find((c) => typeof c.name === 'string' && name.test(c.name));
  return found && { name: found.name as string, stored: found.status === 'present' };
}

/** Whether the signing secret is stored. Undefined when the factory's list does not have it. */
export const hookSecretStored = (credentials: unknown, secretRef: string): boolean | undefined => hookCredential(credentials, secretRef)?.stored;

/** What a person does once, in order. The value goes to two places and is typed in no chat, command or file here. */
export function hookSecretSteps(agentId: string): string[] {
  return [
    'Make a secret, for example with: openssl rand -hex 32',
    `In the Agent Factory, open the credentials page of ${agentId} and paste it at "Signing secret for this agent's webhook (${DEPLOY_HOOK_SECRET})"`,
    'Store the same value in the secret store of the cloud that a product deploys to, under a name you choose, without a line break at the end',
    `Have the product's CI/CD job created again with --wake-url <the factory's address> --wake-agent ${agentId} --wake-secret <that name>`,
  ];
}
