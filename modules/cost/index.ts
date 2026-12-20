// Optional cost module. Loaded only when the fleet configuration lists "cost".
// Product-record fields, the FinOps engine, the FinOps skill, agent registration, the
// FinOps name setting, charges, billing approval and live-factory estimates all live here.
// Core reaches them only through the module loader.

export const name = 'cost';

export const productFieldNames = ['costCenter', 'costCenterOwner', 'biller'] as const;

export { validateModuleConfig } from './config.ts';
export {
  attachFinopsEstimate,
  estimatePlanCost,
  renderFinopsMarkdown,
} from './finops.ts';
export { DEFAULT_FINOPS_NAME, finopsName } from './names.ts';
export { registration } from './registration.ts';
export { estimate as estimateSkill, id as skillId } from './skills/finops/index.ts';
export {
  COST_MODULE,
  costModuleOn,
  finishRun,
  InMemoryChargeLedger,
} from './charges.ts';
export {
  activateProduct,
  approveBilling,
  approveCost,
  InMemoryBillingStore,
  noteChargeForApproval,
  productCostView,
  requestBilling,
  startWork,
  withdrawBilling,
} from './billing.ts';
export {
  askFinleyEstimate,
  InMemoryEstimateStore,
} from './estimates.ts';
export {
  InMemoryFactorySource,
  parseRoleAgents,
} from './factory.ts';

const COST_CENTER = /^[A-Za-z0-9 _.-]{1,40}$/;
const BILLER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const HANDLE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,99}$/;

export interface CostProductFields {
  costCenter?: string;
  costCenterOwner?: string;
  biller?: string;
}

function optionalId(
  value: unknown,
  pattern: RegExp,
  message: string,
  errors: string[],
): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !pattern.test(value)) {
    errors.push(message);
    return undefined;
  }
  return value;
}

/** Validate and pick cost fields from a registration or edit body. */
export function applyProductFields(input: Record<string, unknown>, errors: string[]): CostProductFields {
  const out: CostProductFields = {};
  const costCenter = optionalId(
    input.costCenter,
    COST_CENTER,
    'costCenter must be 1-40 letters, digits, spaces, dot, dash or underscore',
    errors,
  );
  const costCenterOwner = optionalId(
    input.costCenterOwner,
    HANDLE,
    'costCenterOwner must be a person handle',
    errors,
  );
  const biller = optionalId(
    input.biller,
    BILLER,
    'biller must be an id of 1-63 letters, digits, dot, dash or underscore',
    errors,
  );
  const owner = input.costCenterOwner;
  if (owner !== undefined && owner !== null && owner !== '') {
    if (typeof owner !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._@:-]{0,99}$/.test(owner)) errors.push('costCenterOwner must be a person handle');
    else out.costCenterOwner = owner;
  }
  if (costCenter !== undefined) out.costCenter = costCenter;
  if (costCenterOwner !== undefined) out.costCenterOwner = costCenterOwner;
  if (biller !== undefined) out.biller = biller;
  return out;
}

/** Product record as the portal shows it while the module is on: cost fields are present. */
export function presentProduct(product: Record<string, unknown>): Record<string, unknown> {
  return {
    ...product,
    costCenter: typeof product.costCenter === 'string' ? product.costCenter : null,
    costCenterOwner: typeof product.costCenterOwner === 'string' ? product.costCenterOwner : null,
    biller: typeof product.biller === 'string' ? product.biller : null,
    ...(typeof product.costCenterOwner === 'string' ? { costCenterOwner: product.costCenterOwner } : {}),
  };
}

/** True when a body names a cost field, used to refuse those fields with the module off. */
export function namesCostFields(input: Record<string, unknown>): boolean {
  return Object.hasOwn(input, 'costCenter') || Object.hasOwn(input, 'costCenterOwner') || Object.hasOwn(input, 'biller');
}
