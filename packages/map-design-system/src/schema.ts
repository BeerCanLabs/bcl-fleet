/**
 * Checks a value against the intent map skill's own JSON Schema files (skills/intent-map/schemas), so field names,
 * types and lengths are written once. skills/intent-map/core/schema_check.py reads the same files the same way.
 */

import { readFileSync } from 'node:fs';

export type Schema = Record<string, any>;

const loaded = new Map<string, Schema>();

export function loadSchema(name: 'epic-map-v3' | 'epic-map-v4' | 'initiative-map-v1'): Schema {
  let schema = loaded.get(name);
  if (!schema) {
    schema = JSON.parse(readFileSync(new URL(`../../../skills/intent-map/schemas/${name}.schema.json`, import.meta.url), 'utf8')) as Schema;
    loaded.set(name, schema);
  }
  return schema;
}

function hasType(v: unknown, type: string): boolean {
  if (type === 'array') return Array.isArray(v);
  if (type === 'object') return !!v && typeof v === 'object' && !Array.isArray(v);
  if (type === 'integer') return Number.isInteger(v);
  return typeof v === type;
}

/** Characters, counted the way the Python validator counts them. */
export function textLength(text: string): number {
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}

/** Problems with `value`, each naming where it is. Supports the keywords the intent map schemas use. */
export function schemaErrors(value: unknown, node: Schema, root: Schema = node, path = 'map'): string[] {
  if (typeof node.$ref === 'string') {
    return schemaErrors(value, node.$ref.slice(2).split('/').reduce((o: Schema, k: string) => o[k], root), root, path);
  }
  if (Array.isArray(node.oneOf)) {
    const fits = node.oneOf.filter((option: Schema) => !schemaErrors(value, option, root, path).length).length;
    return fits === 1 ? [] : [`${path} is not one of the allowed forms`];
  }
  if (node.type && !hasType(value, node.type)) return [`${path} must be of type ${node.type}`];
  if ('const' in node && value !== node.const) return [`${path} must be ${JSON.stringify(node.const)}`];
  if (node.enum && !node.enum.includes(value)) return [`${path} must be one of ${node.enum.join(', ')}`];
  const errors: string[] = [];
  const fails = (option: Schema): boolean => schemaErrors(value, option, root, path).length > 0;
  for (const part of node.allOf ?? []) errors.push(...schemaErrors(value, part, root, path));
  if (node.anyOf?.every(fails)) errors.push(`${path} is not one of the allowed forms`);
  if (node.not && !fails(node.not)) errors.push(`${path} has fields that do not go together`);
  if (node.if && node.then && !fails(node.if)) errors.push(...schemaErrors(value, node.then, root, path));
  if (typeof value === 'string') {
    const n = textLength(value);
    if (n < (node.minLength ?? 0)) errors.push(`${path} must be at least ${node.minLength} characters, got ${n}`);
    if (n > (node.maxLength ?? Infinity)) errors.push(`${path} must be at most ${node.maxLength} characters, got ${n}`);
    if (node.pattern && !new RegExp(node.pattern).test(value)) errors.push(`${path} must match ${node.pattern}`);
  } else if (typeof value === 'number') {
    if (value < (node.minimum ?? -Infinity)) errors.push(`${path} must be ${node.minimum} or more`);
  } else if (Array.isArray(value)) {
    if (value.length < (node.minItems ?? 0)) errors.push(`${path} needs at least ${node.minItems} item(s)`);
    if (value.length > (node.maxItems ?? Infinity)) errors.push(`${path} has more than ${node.maxItems} items`);
    if (node.items) value.forEach((item, i) => errors.push(...schemaErrors(item, node.items, root, `${path}[${i}]`)));
  } else if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const props = (node.properties ?? {}) as Record<string, Schema>;
    for (const key of node.required ?? []) if (!Object.hasOwn(obj, key)) errors.push(`${path} needs ${key}`);
    for (const [key, needs] of Object.entries((node.dependentRequired ?? {}) as Record<string, string[]>)) {
      if (Object.hasOwn(obj, key)) for (const need of needs) if (!Object.hasOwn(obj, need)) errors.push(`${path} needs ${need} with ${key}`);
    }
    if (Object.keys(obj).length < (node.minProperties ?? 0)) errors.push(`${path} must not be empty`);
    for (const key of Object.keys(obj)) {
      if (Object.hasOwn(props, key)) errors.push(...schemaErrors(obj[key], props[key]!, root, `${path}.${key}`));
      else if (node.additionalProperties === false) errors.push(`${path} has an unknown field ${key}`);
    }
  }
  return errors;
}
