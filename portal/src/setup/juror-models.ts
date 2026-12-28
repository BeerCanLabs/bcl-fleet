// The review jurors' models and prices, shown and checked in fleet setup (docs/guided-setup.md, "Setup shows each
// juror's model and price"). Read from the factory with the signed-in fleet admin's own authorization: the models
// approved for the fleet's juror helper, and the factory's model list with its tiers and prices. Reads only; no model is named in this repository.

import { DEFAULTS, type ModelTier } from '../config/schema.ts';
import type { ReadinessItem } from './guided.ts';

export interface JurorModel {
  juror: string;
  /** null: the juror helper has no further approved model for this juror. */
  model: string | null;
  tier: string | null;
  /** US dollars for a million tokens; null when the factory names no price. */
  inputPerMTok: number | null;
  outputPerMTok: number | null;
  problem?: string;
}

export interface JurorsItem extends ReadinessItem { jurors?: JurorModel[] }

const LABEL = 'Review jurors: a model and a price for each';
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const price = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * What each juror runs on: Rev's juror tool takes the helper's approved models in their order (skills/review/jurors.py).
 * Past `count`, the models its votes and replacements can also use.
 */
export function pickJurors(helperModels: string[], catalog: unknown[], count: number, tier: ModelTier): JurorModel[] {
  const known = new Map(catalog.map(rec).map((m) => [String(m.name ?? m.id ?? ''), m]));
  return Array.from({ length: Math.max(count, helperModels.length) }, (_, i): JurorModel => {
    const juror = i < count ? `juror-${i + 1}` : 'spare';
    const model = helperModels[i];
    if (!model) return { juror, model: null, tier: null, inputPerMTok: null, outputPerMTok: null, problem: `the juror helper has no ${helperModels.length ? 'other ' : ''}approved model for it` };
    const entry = known.get(model);
    const p = rec(entry?.price);
    const [inputPerMTok, outputPerMTok] = [price(p.inputPerMTok), price(p.outputPerMTok)];
    const problem = i < count && helperModels.indexOf(model) !== i ? 'another juror has the same model'
      : !entry ? 'it is not in the factory\'s model list'
      : entry.approved === false || entry.blocked ? 'the factory does not approve it'
      : entry.tier !== tier ? `the factory's model list does not name it as ${tier}`
      : inputPerMTok === null || outputPerMTok === null ? 'the factory\'s model list names no full price for it' : '';
    return { juror, model, tier: typeof entry?.tier === 'string' ? entry.tier : null, inputPerMTok, outputPerMTok, ...(problem ? { problem } : {}) };
  });
}

function say(j: JurorModel): string {
  const cost = j.inputPerMTok !== null && j.outputPerMTok !== null ? `$${j.inputPerMTok} in and $${j.outputPerMTok} out for a million tokens` : '';
  return `${j.juror === 'spare' ? 'Votes and replacements also use' : j.juror.replace('juror-', 'Juror ')}: ${[j.model, cost, j.problem].filter(Boolean).join(', ')}`;
}

const item = (state: ReadinessItem['state'], detail: string, jurors?: JurorModel[]): JurorsItem => ({ id: 'jurors', label: LABEL, state, detail, ...(jurors ? { jurors } : {}) });

export const jurorsNotChecked = (why: string): JurorsItem => item('not-checked', `Not checked: ${why}`);

/** Checked for the shipped juror count and tier; a product may set its own. `read` reads one factory address. */
export async function jurorsItem(
  helperId: string,
  read: (path: string) => Promise<{ status: number; body: unknown } | null>,
  review: { juror_count: number; juror_model_tier: ModelTier } = DEFAULTS.review,
): Promise<JurorsItem> {
  const [helpers, catalog] = await Promise.all([read('/api/v1/registry/subagents'), read('/api/v1/models')]);
  const all = Array.isArray(helpers?.body) ? helpers.body : rec(helpers?.body).items ?? rec(helpers?.body).subagents;
  if (helpers?.status !== 200 || !Array.isArray(all)) return jurorsNotChecked('the factory\'s helper list could not be read.');
  const helper = all.map(rec).find((h) => h.id === helperId);
  if (!helper) return item('not-ready', `Not ready: the juror helper ${helperId} is not on the factory, so Rev cannot start its jurors.`);
  const models = helper.approvedModels;
  if (!Array.isArray(models)) return jurorsNotChecked(`the factory's helper list does not say which models ${helperId} may use.`);
  const listed = Array.isArray(catalog?.body) ? catalog.body : rec(catalog?.body).items ?? rec(catalog?.body).models;
  if (catalog?.status !== 200 || !Array.isArray(listed)) return jurorsNotChecked('the factory\'s model list could not be read.');
  const picked = pickJurors(models.filter((m): m is string => typeof m === 'string' && m !== ''), listed, review.juror_count, review.juror_model_tier);
  const jurors = picked.slice(0, review.juror_count);
  const spare = picked.slice(review.juror_count).filter((j) => j.problem);
  const bad = [...jurors, ...spare].some((j) => j.problem);
  return item(bad ? 'not-ready' : 'ready', `${bad ? 'Not ready' : 'Ready'}: ${[...jurors, ...spare].map(say).join('; ')}.`, jurors);
}
