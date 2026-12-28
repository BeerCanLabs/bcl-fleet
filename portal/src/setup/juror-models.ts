// The review jurors' models and prices, shown and checked in fleet setup (docs/guided-setup.md, "Setup shows each
// juror's model and price"). Read from the factory with the signed-in fleet admin's own authorization: the models
// granted to the fleet's juror helper, the factory's model list with its prices, and whether Rev may start the helper. Reads only; no model is named in this repository.

import { DEFAULTS, type ModelTier } from '../config/schema.ts';
import { rec } from './factory-client.ts';
import { helperList, jurorHelperId, modelList, pricesOf, usableModels, type FactoryRead } from './factory-prices.ts';
import type { ReadinessItem } from './guided.ts';

export interface JurorModel {
  juror: string;
  /** null: the juror helper has no further approved model for this juror. */
  model: string | null;
  /** US dollars for a million tokens; null when the factory names no price. */
  inputPerMTok: number | null;
  outputPerMTok: number | null;
  problem?: string;
}

export interface JurorsItem extends ReadinessItem { jurors?: JurorModel[] }

const LABEL = 'Review jurors: a model and a price for each';
/** An economy model's output costs at most this for a million tokens: `fleet.models.economy_max_output_usd_per_mtok` (installer/src/definition.ts). */
export const ECONOMY_MAX_OUTPUT_USD = 2;

/**
 * What each juror runs on: Rev's juror tool takes the helper's models in the factory's order (skills/review/jurors.py).
 * Past `count`, the models its votes and replacements can also use. The factory's model list has no tiers, so an
 * economy model is told by its price; for the other tiers the fleet has no price rule and nothing is checked.
 */
export function pickJurors(helperModels: string[], offered: Array<Record<string, unknown>>, count: number, tier: ModelTier): JurorModel[] {
  const known = new Map(offered.map((m) => [m.name, m]));
  const models = usableModels(helperModels, offered);
  return Array.from({ length: Math.max(count, models.length) }, (_, i): JurorModel => {
    const juror = i < count ? `juror-${i + 1}` : 'spare';
    const model = models[i];
    if (!model) return { juror, model: null, inputPerMTok: null, outputPerMTok: null, problem: `the juror helper has no ${models.length ? 'other ' : ''}model for it that the factory offers` };
    const { inputPerMTok, outputPerMTok } = pricesOf(known.get(model));
    const problem = inputPerMTok === null || outputPerMTok === null ? 'the factory\'s model list names no full price for it'
      : tier === 'economy' && outputPerMTok > ECONOMY_MAX_OUTPUT_USD ? `it is not an economy model, whose output costs at most $${ECONOMY_MAX_OUTPUT_USD}` : '';
    return { juror, model, inputPerMTok, outputPerMTok, ...(problem ? { problem } : {}) };
  });
}

function say(j: JurorModel): string {
  const cost = j.inputPerMTok !== null && j.outputPerMTok !== null ? `$${j.inputPerMTok} in and $${j.outputPerMTok} out for a million tokens` : '';
  return `${j.juror === 'spare' ? 'Votes and replacements also use' : j.juror.replace('juror-', 'Juror ')}: ${[j.model, cost, j.problem].filter(Boolean).join(', ')}`;
}

const item = (state: ReadinessItem['state'], detail: string, jurors?: JurorModel[]): JurorsItem => ({ id: 'jurors', label: LABEL, state, detail, ...(jurors ? { jurors } : {}) });

export const jurorsNotChecked = (why: string): JurorsItem => item('not-checked', `Not checked: ${why}`);

/**
 * Checked for the shipped juror count and tier; a product may set its own. `read` reads one factory address. Rev may
 * start the helper only when its policy lists it, and finds it by SDLC_JUROR_ID; the install sets both.
 */
export async function jurorsItem(
  revId: string,
  read: FactoryRead,
  review: { juror_count: number; juror_model_tier: ModelTier } = DEFAULTS.review,
): Promise<JurorsItem> {
  const helperId = jurorHelperId(revId);
  const [helpersRead, modelsRead, policy] = await Promise.all([
    read('/api/v1/registry/subagents'), read('/api/v1/models'), read(`/api/v1/agents/${encodeURIComponent(revId)}/policy?include=revision`),
  ]);
  const helpers = helperList(helpersRead);
  if (!helpers) return jurorsNotChecked('the factory\'s helper list could not be read.');
  const granted = helpers.get(helperId);
  if (!granted) return item('not-ready', `Not ready: the juror helper ${helperId} is not on the factory, so Rev cannot start its jurors.`);
  const offered = modelList(modelsRead);
  if (!offered) return jurorsNotChecked('the factory\'s model list could not be read.');
  const picked = pickJurors(granted, offered, review.juror_count, review.juror_model_tier);
  const jurors = picked.slice(0, review.juror_count);
  const { subagents, env } = rec(policy?.body);
  const mayStart = policy?.status !== 200 ? null : Array.isArray(subagents) && subagents.includes(helperId);
  const wrong = [
    ...(mayStart === false ? [`Rev (${revId}) may not start ${helperId}: its policy does not list it`] : []),
    ...(mayStart !== null && rec(env).SDLC_JUROR_ID !== helperId ? [`Rev's setting SDLC_JUROR_ID does not name ${helperId}`] : []),
  ];
  const text = [...wrong, ...picked.map(say)].join('; ');
  if (wrong.length || picked.some((j) => j.problem)) return item('not-ready', `Not ready: ${text}.`, jurors);
  if (mayStart === null) return item('not-checked', `Not checked: Rev's policy could not be read, so it is not known whether Rev may start its jurors. ${text}.`, jurors);
  return item('ready', `Ready: ${text}.`, jurors);
}
