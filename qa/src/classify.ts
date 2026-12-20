import { isUiCriterion } from './story.ts';
import type { AcceptanceCriterion } from './types.ts';

export type CheckKind = 'browser' | 'load' | 'other';

const LOAD_VERIFY = new Set(['smoke', 'load', 'performance', 'perf']);
const LOAD_TEXT = /\b(p95|latency|error[- ]rate|smoke|load test|performance)\b/i;

/** Decide which independent check covers one acceptance criterion. UI wins when both could apply. */
export function classifyCriterion(ac: AcceptanceCriterion): CheckKind {
  if (isUiCriterion(ac)) return 'browser';
  if (LOAD_VERIFY.has(ac.verify.toLowerCase())) return 'load';
  const text = `${ac.given} ${ac.when} ${ac.then} ${ac.verify} ${ac.evidence ?? ''}`;
  if (LOAD_TEXT.test(text)) return 'load';
  return 'other';
}
