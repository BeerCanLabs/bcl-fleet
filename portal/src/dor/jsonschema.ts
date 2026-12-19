// Tiny JSON Schema subset validator (type, required, properties, additionalProperties, items, minItems, minLength,
// maxLength, pattern, enum, const, minimum, exclusiveMinimum). Enough for process/templates/*.schema.json; avoids a
// dependency.

export type Schema = Record<string, unknown>;

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

export function validateSchema(schema: Schema, value: unknown, path = '$'): string[] {
  const e: string[] = [];
  const t = schema.type as string | undefined;
  if (t) {
    const actual = typeOf(value);
    const ok = actual === t || (t === 'number' && actual === 'integer');
    if (!ok) return [`${path}: expected ${t}, got ${actual}`];
  }
  if ('const' in schema && value !== schema.const) e.push(`${path}: must be ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) e.push(`${path}: must be one of ${schema.enum.join(', ')}`);
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) e.push(`${path}: too short`);
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) e.push(`${path}: too long`);
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) e.push(`${path}: does not match ${schema.pattern}`);
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) e.push(`${path}: below ${schema.minimum}`);
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) e.push(`${path}: must be > ${schema.exclusiveMinimum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) e.push(`${path}: needs at least ${schema.minItems} item(s)`);
    if (schema.items) value.forEach((v, i) => e.push(...validateSchema(schema.items as Schema, v, `${path}[${i}]`)));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const r of (schema.required as string[] | undefined) ?? []) if (!(r in obj) || obj[r] === null) e.push(`${path}.${r}: required`);
    const props = (schema.properties as Record<string, Schema> | undefined) ?? {};
    for (const [k, s] of Object.entries(props)) if (k in obj && obj[k] !== null) e.push(...validateSchema(s, obj[k], `${path}.${k}`));
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(obj)) if (!(k in props)) e.push(`${path}.${k}: unknown property`);
    }
  }
  return e;
}
