// Parse a PRD the product team hands to Archie (process/templates/prd.md).

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseFrontMatter } from '../dor/validate.ts';
import { type Schema, validateSchema } from '../dor/jsonschema.ts';
import { assertNoSecrets } from '../secrets/detect.ts';

const schema = JSON.parse(readFileSync(fileURLToPath(new URL('../../../process/templates/prd.schema.json', import.meta.url)), 'utf8')) as Schema;

export interface PrdCapability {
  id: string;
  title: string;
  story: string;
  demo_line: string;
  depends_on: string[];
  user_facing: boolean;
  design?: string;
  architecture?: string;
  security?: string;
  testability?: string;
}

export interface PrdOutcome {
  id: string;
  title: string;
  outcome: string;
  success_measure: string;
  why?: string;
  capabilities: PrdCapability[];
}

export interface Prd {
  kind: 'prd';
  template: 'prd-v1';
  product: string;
  repo?: string;
  title: string;
  scope: { in: string[]; out: string[] };
  outcomes: PrdOutcome[];
  body: string;
}

export class PrdInvalidError extends Error {
  readonly code = 'prd_invalid';
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`prd_invalid: ${errors.join('; ')}`);
    this.errors = errors;
  }
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function asStringList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x).trim()).filter(Boolean);
}

function markdownBody(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

function capability(raw: unknown, path: string, errors: string[]): PrdCapability | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${path}: expected a capability`);
    return null;
  }
  const r = raw as Record<string, unknown>;
  const id = asString(r.id);
  const title = asString(r.title);
  const story = asString(r.story);
  const demo_line = asString(r.demo_line);
  if (!id || !title || !story || !demo_line) {
    errors.push(`${path}: id, title, story, and demo_line are required`);
    return null;
  }
  return {
    id,
    title,
    story,
    demo_line,
    depends_on: asStringList(r.depends_on),
    user_facing: r.user_facing !== false,
    design: asString(r.design),
    architecture: asString(r.architecture),
    security: asString(r.security),
    testability: asString(r.testability),
  };
}

export function parsePrd(text: string): Prd {
  let header: Record<string, unknown>;
  try {
    header = parseFrontMatter(text);
  } catch (err) {
    throw new PrdInvalidError([(err as Error).message]);
  }
  const errors = validateSchema(schema, header);
  const placeholders = JSON.stringify(header).match(/<[^<>"]+>/g);
  if (placeholders) errors.push(`unfilled template placeholders: ${[...new Set(placeholders)].slice(0, 5).join(' ')}`);

  const outcomes: PrdOutcome[] = [];
  const rawOutcomes = Array.isArray(header.outcomes) ? header.outcomes : [];
  rawOutcomes.forEach((raw, i) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`$.outcomes[${i}]: expected an outcome`);
      return;
    }
    const o = raw as Record<string, unknown>;
    const caps: PrdCapability[] = [];
    const rawCaps = Array.isArray(o.capabilities) ? o.capabilities : [];
    rawCaps.forEach((c, j) => {
      const parsed = capability(c, `$.outcomes[${i}].capabilities[${j}]`, errors);
      if (parsed) caps.push(parsed);
    });
    const id = asString(o.id);
    const title = asString(o.title);
    const outcome = asString(o.outcome);
    const success = asString(o.success_measure);
    if (!id || !title || !outcome || !success) {
      errors.push(`$.outcomes[${i}]: id, title, outcome, and success_measure are required`);
      return;
    }
    if (!caps.length) errors.push(`$.outcomes[${i}]: needs at least one capability`);
    const ids = new Set<string>();
    for (const cap of caps) {
      if (ids.has(cap.id)) errors.push(`$.outcomes[${i}]: capability id ${cap.id} is used twice`);
      ids.add(cap.id);
    }
    for (const cap of caps) {
      for (const dep of cap.depends_on) {
        if (!ids.has(dep)) errors.push(`capability ${cap.id} depends on unknown capability ${dep}`);
        if (dep === cap.id) errors.push(`capability ${cap.id} depends on itself`);
      }
    }
    outcomes.push({
      id,
      title,
      outcome,
      success_measure: success,
      why: asString(o.why),
      capabilities: caps,
    });
  });

  if (!outcomes.length) errors.push('the PRD needs at least one outcome');
  if (errors.length) throw new PrdInvalidError(errors);

  const scope = header.scope && typeof header.scope === 'object' ? header.scope as Record<string, unknown> : {};
  const prd: Prd = {
    kind: 'prd',
    template: 'prd-v1',
    product: String(header.product),
    repo: asString(header.repo),
    title: String(header.title),
    scope: { in: asStringList(scope.in), out: asStringList(scope.out) },
    outcomes,
    body: markdownBody(text),
  };
  try {
    assertNoSecrets(prd);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'secret_rejected';
    throw Object.assign(new Error(message), { code: 'secret_rejected' });
  }
  return prd;
}
