// Cost-module configuration (module_config.cost). Validated only when the module is listed.

import { DISPLAY_NAME_RE } from './names.ts';

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Violations of modules/cost/schema.json for module_config.cost. Empty means valid. */
export function validateModuleConfig(config: unknown): string[] {
  if (config === undefined || config === null) return [];
  if (!isPlainObject(config)) return ['module_config.cost must be an object'];
  const errors: string[] = [];
  for (const key of Object.keys(config)) {
    if (key !== 'finops') errors.push(`unknown key module_config.cost.${key}`);
  }
  if (!Object.hasOwn(config, 'finops') || config.finops === undefined) return errors;
  if (!isPlainObject(config.finops)) {
    errors.push('module_config.cost.finops must be an object');
    return errors;
  }
  for (const key of Object.keys(config.finops)) {
    if (key !== 'name') errors.push(`unknown key module_config.cost.finops.${key}`);
  }
  if (Object.hasOwn(config.finops, 'name')) {
    const name = config.finops.name;
    if (typeof name !== 'string' || !DISPLAY_NAME_RE.test(name)) {
      errors.push('module_config.cost.finops.name must be a display name of 1-40 letters, digits, spaces, dot, apostrophe or dash');
    }
  }
  return errors;
}
