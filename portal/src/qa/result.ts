// qa-result: Tessa's structured report. Schema: harness/schemas/qa-result.schema.json.
// Flow gates on this object. Browser and load checks fill evidence; they do not invent another format.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Schema, validateSchema } from '../dor/jsonschema.ts';
import { findSecrets } from '../secrets/detect.ts';

const SCHEMA_PATH = fileURLToPath(new URL('../../../harness/schemas/qa-result.schema.json', import.meta.url));
const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as Schema;

export const QA_RESULT_SCHEMA = 'qa-result' as const;
export const EVIDENCE_KINDS = ['browser', 'load', 'smoke', 'log', 'screenshot', 'other'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
export type CriterionResult = 'pass' | 'fail';

export interface QaEvidence {
  kind: EvidenceKind;
  summary: string;
  ref?: string;
}

export interface QaCriterion {
  id: string;
  criterion: string;
  result: CriterionResult;
  evidence: QaEvidence[];
}

export interface QaResult {
  schema: typeof QA_RESULT_SCHEMA;
  story: number;
  repo: string;
  pr: number;
  head_sha: string;
  overall: CriterionResult;
  criteria: QaCriterion[];
}

export interface QaResultCheck {
  ok: boolean;
  errors: string[];
  result?: QaResult;
}

/** overall is pass only when every criterion passed. */
export function overallFromCriteria(criteria: QaCriterion[]): CriterionResult {
  return criteria.every((c) => c.result === 'pass') ? 'pass' : 'fail';
}

export function failingCriteria(result: QaResult): QaCriterion[] {
  return result.criteria.filter((c) => c.result === 'fail');
}

export function checkQaResult(value: unknown): QaResultCheck {
  const errors = validateSchema(schema, value);
  if (errors.length) return { ok: false, errors };

  const result = value as QaResult;
  const ids = new Set<string>();
  for (const [i, c] of result.criteria.entries()) {
    if (ids.has(c.id)) errors.push(`$.criteria[${i}].id: duplicate ${c.id}`);
    ids.add(c.id);
  }
  const expected = overallFromCriteria(result.criteria);
  if (result.overall !== expected) {
    errors.push(`$.overall: must be ${expected} given the criterion results`);
  }
  const secrets = findSecrets(result);
  if (secrets.length) {
    errors.push(`secret_rejected: ${secrets.map((h) => `${h.kind} at ${h.path}`).join(', ')}`);
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, errors: [], result };
}
