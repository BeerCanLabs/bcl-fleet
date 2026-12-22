// Apply a plan through the factory API only. Re-reads live state before each write. Never deletes.

import type { FactoryTransport } from './factory.ts';
import { GCP_THANOS_SKILL } from './cloud.ts';
import { INTENT_MAP_SKILL } from './definition.ts';
import { redact } from './secrets.ts';
import type { FleetPlan, LastApplied, PlanWrite } from './types.ts';

/** Factory answers that mean the skill itself is not in its catalog or not usable there (BeerCanLabs/agent-factory packages/control-plane/src/skills.ts). */
const SKILL_UNUSABLE_REASONS = new Set(['skill_not_approved', 'skill_retired']);
function cloudDeployUnusable(status: number, reason: string): boolean {
  if (status === 404 || status === 422) return true;
  return status === 409 && SKILL_UNUSABLE_REASONS.has(reason);
}

export interface ApplyResult {
  status: 'applied' | 'noop' | 'parked' | 'failed' | 'refused';
  reason?: string;
  steps: Array<{ kind: string; id: string; result: string; skill?: string }>;
  humanSteps: FleetPlan['humanSteps'];
  record: LastApplied;
}

async function getPolicy(t: FactoryTransport, id: string): Promise<Record<string, unknown>> {
  const r = await t.request('GET', `/api/v1/agents/${encodeURIComponent(id)}/policy?include=revision`);
  if (r.status !== 200) throw new Error(`could not read policy for ${id} (HTTP ${r.status})`);
  return r.body as Record<string, unknown>;
}

/**
 * The factory's error text, safe to print: the token in use and any secret-shaped value are replaced.
 * A factory controls this text and could repeat the token the command signed in with.
 */
export function safeFactoryError(reason: string, tokens: Array<string | undefined> = []): string {
  let out = reason.replace(/[\r\n]+/g, ' ');
  for (const t of tokens) {
    const v = (t ?? '').trim();
    if (v.length >= 4) out = out.split(v).join('[redacted:token]');
  }
  return redact(out);
}

async function writeOne(t: FactoryTransport, w: PlanWrite, tokens: Array<string | undefined>): Promise<string> {
  if (w.kind === 'agent-create') {
    const existing = await t.request('GET', `/api/v1/registry/agents/${encodeURIComponent(w.id)}`);
    if (existing.status === 200) return 'kept';
    const created = await t.request('POST', '/api/v1/agents', w.record);
    if (created.status !== 200 && created.status !== 201) throw new Error(`create ${w.id} failed (HTTP ${created.status})`);
    if (w.policy) {
      const put = await t.request('PUT', `/api/v1/agents/${encodeURIComponent(w.id)}/policy`, w.policy);
      if (put.status !== 200) throw new Error(`policy for ${w.id} failed (HTTP ${put.status})`);
    }
    return 'created';
  }
  if (w.kind === 'policy') {
    const live = await getPolicy(t, w.id);
    const revision = live.revision;
    const body = { ...w.policy, ...(typeof revision === 'string' ? { revision } : {}) };
    const put = await t.request('PUT', `/api/v1/agents/${encodeURIComponent(w.id)}/policy`, body);
    if (put.status === 409) throw new Error(`policy for ${w.id} changed since the plan; re-run to re-plan`);
    if (put.status !== 200) throw new Error(`policy for ${w.id} failed (HTTP ${put.status})`);
    return 'updated';
  }
  if (w.kind === 'models' && w.models) {
    const put = await t.request('PUT', `/api/v1/agents/${encodeURIComponent(w.id)}/models`, w.models);
    if (put.status !== 200) throw new Error(`models for ${w.id} failed (HTTP ${put.status})`);
    return 'updated';
  }
  if (w.kind === 'name' && w.name) {
    const put = await t.request('PUT', `/api/v1/agents/${encodeURIComponent(w.id)}/name`, { name: w.name });
    if (put.status !== 200) throw new Error(`display name for ${w.id} failed (HTTP ${put.status})`);
    return 'updated';
  }
  if (w.kind === 'helper-create') {
    const existing = await t.request('GET', `/api/v1/registry/subagents/${encodeURIComponent(w.id)}`);
    if (existing.status === 200) return 'kept';
    const created = await t.request('POST', '/api/v1/registry/subagents', w.helper);
    if (created.status !== 200 && created.status !== 201) throw new Error(`helper ${w.id} failed (HTTP ${created.status})`);
    return 'created';
  }
  if (w.kind === 'skill-adopt' && w.skill) {
    const req = await t.request('POST', `/api/v1/agents/${encodeURIComponent(w.id)}/skills`, { skillId: w.skill.id, version: w.skill.version });
    if (req.status === 200 || req.status === 201 || req.status === 202) return 'requested';
    const reason = req.body && typeof req.body === 'object' && typeof (req.body as { error?: unknown }).error === 'string' ? (req.body as { error: string }).error : '';
    if (req.status === 409 && !((w.skill.id === GCP_THANOS_SKILL || w.skill.id === INTENT_MAP_SKILL.id) && SKILL_UNUSABLE_REASONS.has(reason))) return 'kept';
    // cloud-deploy and intent-map are new to a factory's catalog: when the factory refuses one of them because the skill
    // is not registered or not usable there, that is an open step, not a failed install. Any other failure (401, 403,
    // 400, 5xx) fails the install. Archie still gets the intent map skill from the Product Portal with each PRD.
    if ((w.skill.id === GCP_THANOS_SKILL || w.skill.id === INTENT_MAP_SKILL.id) && cloudDeployUnusable(req.status, reason)) return `refused (HTTP ${req.status}${reason ? `, ${safeFactoryError(reason, tokens)}` : ''})`;
    throw new Error(`skill adoption ${w.skill.id} on ${w.id} failed (HTTP ${req.status}${reason ? `, ${safeFactoryError(reason, tokens)}` : ''})`);
  }
  return 'skipped';
}

const ORDER: PlanWrite['kind'][] = ['agent-create', 'helper-create', 'name', 'policy', 'models', 'skill-adopt'];

export async function applyFleet(opts: { plan: FleetPlan; transport: FactoryTransport; lastApplied?: LastApplied; /** Tokens in use, removed from any factory error text that is printed. */ tokens?: Array<string | undefined> }): Promise<ApplyResult> {
  const { plan, transport } = opts;
  if (plan.summary.blocked) {
    return { status: 'refused', reason: 'the plan has a failing check', steps: [], humanSteps: plan.humanSteps, record: opts.lastApplied ?? { agents: {} } };
  }
  const writes = [...plan.writes].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  if (!writes.length) {
    return { status: plan.humanSteps.length ? 'parked' : 'noop', steps: [], humanSteps: plan.humanSteps, record: plan.nextApplied };
  }
  const steps: ApplyResult['steps'] = [];
  try {
    for (const w of writes) {
      const result = await writeOne(transport, w, opts.tokens ?? []);
      steps.push({ kind: w.kind, id: w.id, result, ...(w.kind === 'skill-adopt' && w.skill ? { skill: w.skill.id } : {}) });
    }
  } catch (e) {
    return { status: 'failed', reason: e instanceof Error ? e.message : String(e), steps, humanSteps: plan.humanSteps, record: plan.nextApplied };
  }
  return { status: plan.humanSteps.length ? 'parked' : 'applied', steps, humanSteps: plan.humanSteps, record: plan.nextApplied };
}
