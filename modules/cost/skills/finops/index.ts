// FinOps skill entry. Loaded only as part of the cost module.

import { estimatePlanCost, type EstimateOptions } from '../../finops.ts';

export const id = 'finops';

export function estimate(input: {
  plan: unknown;
  moduleConfig?: unknown;
  stories?: number;
  options?: EstimateOptions;
}) {
  if (!input || typeof input !== 'object') throw new TypeError('estimate input must be an object');
  return estimatePlanCost(input.plan, {
    ...(input.options ?? {}),
    moduleConfig: input.moduleConfig ?? input.options?.moduleConfig,
    stories: input.stories ?? input.options?.stories,
    roleModels: input.options?.roleModels,
    modelRates: input.options?.modelRates,
  });
}
