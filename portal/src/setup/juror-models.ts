// The review jurors' models and prices, shown and checked in fleet setup (docs/guided-setup.md, "Setup shows each
// juror's model and price"). Read from the factory with the signed-in fleet admin's own authorization: the models Rev is
// allowed, and the factory's model list with its tiers and prices. Reads only; no model is named in this repository.

import { DEFAULTS, type ModelTier } from '../config/schema.ts';
import type { ReadinessItem } from './guided.ts';

export interface JurorModel {
  juror: string;
  /** null: Rev is allowed no further model for this juror. */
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

/** A model for each juror: those Rev is allowed, in that order, that are approved and of the jurors' tier. */
export function pickJurors(revModels: string[], catalog: unknown[], count: number, tier: ModelTier): JurorModel[] {
  const known = new Map(catalog.map(rec).map((m) => [String(m.name ?? m.id ?? ''), m]));
  const fits = [...new Set(revModels)].map((name) => ({ name, entry: known.get(name) }))
    .filter(({ entry }) => entry && entry.approved !== false && !entry.blocked && entry.tier === tier);
  return Array.from({ length: count }, (_, i): JurorModel => {
    const juror = `juror-${i + 1}`;
    const found = fits[i];
    if (!found) return { juror, model: null, tier: null, inputPerMTok: null, outputPerMTok: null, problem: `Rev is allowed no ${fits.length ? 'other ' : ''}approved ${tier} model for it` };
    const p = rec(found.entry!.price);
    const [inputPerMTok, outputPerMTok] = [price(p.inputPerMTok), price(p.outputPerMTok)];
    return {
      juror, model: found.name, tier, inputPerMTok, outputPerMTok,
      ...(inputPerMTok === null || outputPerMTok === null ? { problem: 'the factory\'s model list names no full price for it' } : {}),
    };
  });
}

function say(j: JurorModel): string {
  const cost = j.inputPerMTok !== null && j.outputPerMTok !== null ? `$${j.inputPerMTok} in and $${j.outputPerMTok} out for a million tokens` : '';
  return `${j.juror.replace('juror-', 'Juror ')}: ${[j.model, cost, j.problem].filter(Boolean).join(', ')}`;
}

const item = (state: ReadinessItem['state'], detail: string, jurors?: JurorModel[]): JurorsItem => ({ id: 'jurors', label: LABEL, state, detail, ...(jurors ? { jurors } : {}) });

export const jurorsNotChecked = (why: string): JurorsItem => item('not-checked', `Not checked: ${why}`);

/** Checked for the shipped juror count and tier; a product may set its own. `read` reads one factory address. */
export async function jurorsItem(
  revId: string,
  read: (path: string) => Promise<{ status: number; body: unknown } | null>,
  review: { juror_count: number; juror_model_tier: ModelTier } = DEFAULTS.review,
): Promise<JurorsItem> {
  const [allowed, catalog] = await Promise.all([read(`/api/v1/agents/${encodeURIComponent(revId)}/models`), read('/api/v1/models')]);
  const models = rec(allowed?.body).models;
  if (allowed?.status !== 200 || !Array.isArray(models)) return jurorsNotChecked('the models Rev is allowed could not be read from the factory.');
  const listed = Array.isArray(catalog?.body) ? catalog.body : rec(catalog?.body).items ?? rec(catalog?.body).models;
  if (catalog?.status !== 200 || !Array.isArray(listed)) return jurorsNotChecked('the factory\'s model list could not be read.');
  const jurors = pickJurors(models.filter((m): m is string => typeof m === 'string'), listed, review.juror_count, review.juror_model_tier);
  const bad = jurors.some((j) => j.problem);
  return item(bad ? 'not-ready' : 'ready', `${bad ? 'Not ready' : 'Ready'}: ${jurors.map(say).join('; ')}.`, jurors);
}
