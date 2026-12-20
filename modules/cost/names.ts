// FinOps display-name setting. Lives in the cost module: core does not name this agent.
// The setting is module_config.cost.finops.name. Default: Finley.

export const DEFAULT_FINOPS_NAME = 'Finley';
export const DISPLAY_NAME_RE = /^[A-Za-z][A-Za-z0-9 .'-]{0,39}$/;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

export function assertDisplayName(name: unknown, role = 'agent'): string {
  if (typeof name !== 'string' || !DISPLAY_NAME_RE.test(name)) {
    throw new Error(`invalid ${role} name: ${String(name)}`);
  }
  return name;
}

/**
 * The FinOps agent's display name from the cost module's configuration.
 * Reads module_config.cost (or the `finops` object itself). Default: Finley.
 */
export function finopsName(moduleConfig?: unknown): string {
  if (moduleConfig === undefined || moduleConfig === null) return DEFAULT_FINOPS_NAME;
  if (!isPlainObject(moduleConfig)) throw new TypeError('cost module config must be an object');
  const entry = Object.hasOwn(moduleConfig, 'finops') ? moduleConfig.finops : moduleConfig;
  if (entry === undefined) return DEFAULT_FINOPS_NAME;
  if (!isPlainObject(entry)) throw new Error('invalid finops config: expected an object with name');
  if (!Object.hasOwn(entry, 'name') || entry.name === undefined) return DEFAULT_FINOPS_NAME;
  return assertDisplayName(entry.name, 'finops');
}

/** Ledger attribution for a FinOps action. The name always comes from the module setting. */
export function ledgerEntry({
  action,
  moduleConfig,
  ...details
}: {
  action: string;
  moduleConfig?: unknown;
  [key: string]: unknown;
}): Record<string, unknown> {
  const name = finopsName(moduleConfig);
  const clean = Object.fromEntries(
    Object.entries(details).filter(([k, v]) => v !== undefined && k !== 'agentName' && k !== 'role'),
  );
  return { role: 'finops', agentName: name, action, ...clean };
}
