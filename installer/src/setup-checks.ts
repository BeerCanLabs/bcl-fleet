// Setup checks for the one fleet install path (docs/it/install-path.md):
// catalog model choice, Chuck Finley availability from the factory house staff, and earlier-install agents.

import type { FactoryTransport } from './factory.ts';
import type { CatalogModel } from './types.ts';

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

function listOf(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  const o = rec(body);
  if (Array.isArray(o.items)) return o.items;
  if (Array.isArray(o.agents)) return o.agents;
  return [];
}

export function approvedModels(catalog: CatalogModel[]): CatalogModel[] {
  return catalog.filter((m) => m.approved !== false && !m.blocked);
}

/**
 * The catalog model an agent should run:
 * - its current model, when that is still an approved catalog model;
 * - else a model chosen in the answers, when that is an approved catalog model;
 * - else the factory default model, when offered and approved;
 * - else the first approved model the catalog offers.
 * Undefined when the catalog offers no approved model, or the chosen model is not approved.
 */
export function chooseModel(opts: {
  catalog: CatalogModel[];
  defaultModel?: string;
  current?: string;
  requested?: string;
}): { model?: string; reason: string } {
  const approved = approvedModels(opts.catalog);
  const ok = (id: string | undefined) => Boolean(id) && approved.some((m) => m.id === id);
  if (ok(opts.current)) return { model: opts.current, reason: 'keeps its approved catalog model' };
  if (opts.requested !== undefined) {
    if (ok(opts.requested)) return { model: opts.requested, reason: 'chosen in the answers' };
    return { model: undefined, reason: `model ${opts.requested} is not an approved model in the factory catalog` };
  }
  if (ok(opts.defaultModel)) return { model: opts.defaultModel, reason: 'factory default model' };
  if (approved.length) return { model: approved[0]!.id, reason: 'first approved catalog model' };
  return { model: undefined, reason: 'the factory catalog offers no approved model' };
}

export const FINLEY_HOUSE_STAFF_ID = 'finley';

export interface FinleyCheck {
  status: 'available' | 'not-available' | 'unknown';
  detail: string;
}

/** Confirms Chuck Finley is available from the factory house staff. Reads only; never creates or changes Finley. */
export async function checkFinley(t: FactoryTransport): Promise<FinleyCheck> {
  let r;
  try {
    r = await t.request('GET', '/api/v1/registry/agents');
  } catch (e) {
    return { status: 'unknown', detail: `could not read the factory agent list (${e instanceof Error ? e.message : String(e)})` };
  }
  if (r.status !== 200) {
    return { status: 'unknown', detail: `could not read the factory agent list (HTTP ${r.status}); the signed-in person may not be allowed to read agents` };
  }
  const rows = listOf(r.body).map(rec);
  const finley = rows.find((a) => String(a.id ?? '').toLowerCase() === FINLEY_HOUSE_STAFF_ID);
  if (!finley) {
    return {
      status: 'not-available',
      detail: "Chuck Finley (finley) is not registered in this factory. A factory admin admits him with the factory's one-action Chuck Finley admission.",
    };
  }
  if (finley.houseStaff !== true) {
    return { status: 'not-available', detail: 'an agent with id finley is registered, but it is not marked as factory house staff' };
  }
  const state = typeof finley.state === 'string' ? finley.state : undefined;
  if (state === 'ERROR') {
    return { status: 'not-available', detail: 'Chuck Finley is registered as house staff but is in the ERROR state' };
  }
  // A retired Finley stays in the factory's agent list until it is purged, so being listed is not enough.
  const retired = (finley.retiredAt !== undefined && finley.retiredAt !== null)
    || (state !== undefined && (state.startsWith('RETIRED') || state === 'PURGED'));
  if (retired) {
    return { status: 'not-available', detail: 'Chuck Finley is registered as house staff but is retired' + (state ? ' (state ' + state + ')' : '') + ". A factory admin admits him again with the factory's one-action Chuck Finley admission." };
  }
  if (state === 'PAUSED' || state === 'ISOLATED') {
    return { status: 'not-available', detail: 'Chuck Finley is registered as house staff but is ' + state.toLowerCase() + '. A factory admin resumes him.' };
  }
  return { status: 'available', detail: `Chuck Finley is available from the factory house staff${state ? ` (state ${state})` : ''}` };
}

export function renderFinley(check: FinleyCheck): string {
  return `Chuck Finley (factory house staff): ${check.status}. ${check.detail}\n`;
}

/** Ids the earlier one-command install used, which the one install path leaves alone and lists. */
export const EARLIER_FLEET_ID_SUFFIXES = ['conductor', 'architect', 'coder', 'pr-reviewer', 'qa', 'ops-leader'] as const;

export interface EarlierAgents {
  earlierFleet: string[];
  earlierFinops?: string;
}

export async function findEarlierAgents(t: FactoryTransport, company: string): Promise<EarlierAgents> {
  let r;
  try { r = await t.request('GET', '/api/v1/registry/agents'); } catch { return { earlierFleet: [] }; }
  if (r.status !== 200) return { earlierFleet: [] };
  const ids = new Set(listOf(r.body).map((a) => String(rec(a).id ?? '')));
  const earlierFleet = EARLIER_FLEET_ID_SUFFIXES.map((s) => `${company}-${s}`).filter((id) => ids.has(id));
  const finops = `${company}-finops`;
  return { earlierFleet, ...(ids.has(finops) ? { earlierFinops: finops } : {}) };
}

export function renderEarlier(e: EarlierAgents): string {
  const lines: string[] = [];
  if (e.earlierFleet.length) {
    lines.push(`Earlier install found: ${e.earlierFleet.join(', ')}. Left unchanged; the one install path uses <company>-flow, -archie, -cody, -rev, -tessa and -thanos.`);
  }
  if (e.earlierFinops) {
    lines.push(`Earlier install found ${e.earlierFinops} (Finley (Fleet FinOps)). Left unchanged. It is not the house staff Chuck Finley, and the fleet does not install Finley.`);
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}
