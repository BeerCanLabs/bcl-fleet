// Fleet start: load only the modules the deployment lists, then apply their product-record fields.
// Core never statically imports a module package; listed modules arrive through loadModules().

import { readFile } from 'node:fs/promises';
import {
  contributedAgents,
  loadModules,
  moduleNames,
  validateListedModuleConfig,
  type ContributedAgent,
  type FleetConfig,
} from './modules.ts';

export interface StartedFleet {
  modules: Map<string, Record<string, unknown>>;
  moduleNames: string[];
  costEnabled: boolean;
  contributedAgents: ContributedAgent[];
  config: FleetConfig;
}

export interface ProductRecord {
  [key: string]: unknown;
}

/** Field names the cost module adds. Core knows the names so it can refuse them when the module is off. */
export const COST_PRODUCT_FIELDS = ['costCenter', 'costCenterOwner', 'biller'] as const;
const COST_FIELDS = new Set<string>(COST_PRODUCT_FIELDS);

type ApplyFields = (input: Record<string, unknown>, errors: string[]) => Record<string, unknown>;
type PresentProduct = (product: Record<string, unknown>) => Record<string, unknown>;

/** Read the deployment's module list from config, FLEET_CONFIG, or FLEET_MODULES. Default: none. */
export async function readFleetConfig(
  env: NodeJS.ProcessEnv = process.env,
): Promise<FleetConfig> {
  if (env.FLEET_CONFIG) {
    const raw = JSON.parse(await readFile(env.FLEET_CONFIG, 'utf8')) as FleetConfig;
    return { modules: raw.modules, module_config: raw.module_config };
  }
  if (env.FLEET_MODULES !== undefined) {
    const modules = env.FLEET_MODULES.split(',').map((s) => s.trim()).filter(Boolean);
    return { modules };
  }
  return { modules: [] };
}

/** Start the fleet. A module package is imported only when its name is listed. */
export async function startFleet(config: FleetConfig = { modules: [] }): Promise<StartedFleet> {
  const names = moduleNames(config);
  const modules = await loadModules({ modules: names });
  validateListedModuleConfig(modules, config);
  return {
    modules,
    moduleNames: names,
    costEnabled: modules.has('cost'),
    contributedAgents: contributedAgents(modules, config),
    config,
  };
}

function costHandlers(fleet: StartedFleet): { apply: ApplyFields; present: PresentProduct } | null {
  const mod = fleet.modules.get('cost');
  if (!mod) return null;
  const apply = mod.applyProductFields;
  const present = mod.presentProduct;
  if (typeof apply !== 'function' || typeof present !== 'function') {
    throw new Error('module "cost" must export applyProductFields and presentProduct');
  }
  return { apply: apply as ApplyFields, present: present as PresentProduct };
}

/** Apply listed-module fields on register. With the cost module off, cost fields are refused. */
export function applyModuleFields(
  fleet: StartedFleet,
  input: Record<string, unknown>,
  errors: string[],
): Record<string, unknown> {
  const cost = costHandlers(fleet);
  if (!cost) {
    for (const field of COST_PRODUCT_FIELDS) {
      if (Object.hasOwn(input, field)) errors.push(`${field} requires the cost module`);
    }
    return {};
  }
  return cost.apply(input, errors);
}

/** Product record as shown: cost center and biller appear only with the module on. */
export function presentProduct(fleet: StartedFleet, product: ProductRecord): ProductRecord {
  const core: ProductRecord = {};
  for (const [k, v] of Object.entries(product)) {
    if (!COST_FIELDS.has(k)) core[k] = v;
  }
  const cost = costHandlers(fleet);
  if (!cost) return core;
  return cost.present({
    ...core,
    costCenter: product.costCenter,
    costCenterOwner: product.costCenterOwner,
    biller: product.biller,
  });
}
