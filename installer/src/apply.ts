// Apply a plan through the factory API only. Re-reads live state before each write. Never deletes.

import type { FactoryTransport } from './factory.ts';
import type { FleetPlan, LastApplied, PlanWrite } from './types.ts';

export interface ApplyResult {
  status: 'applied' | 'noop' | 'parked' | 'failed' | 'refused';
  reason?: string;
  steps: Array<{ kind: string; id: string; result: string }>;
  humanSteps: FleetPlan['humanSteps'];
  /** Skill adoptions the factory refused (skill not registered, not passed checks, or private). */
  refusedSkills?: Array<{ id: string; skill: string; status: number; reason: string }>;
  record: LastApplied;
}

async function getPolicy(t: FactoryTransport, id: string): Promise<Record<string, unknown>> {
  const r = await t.request('GET', `/api/v1/agents/${encodeURIComponent(id)}/policy?include=revision`);
  if (r.status !== 200) throw new Error(`could not read policy for ${id} (HTTP ${r.status})`);
  return r.body as Record<string, unknown>;
}

class SkillRefused extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

async function writeOne(t: FactoryTransport, w: PlanWrite): Promise<string> {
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
  if (w.kind === 'soul' && w.soul !== undefined) {
    const put = await t.request('PUT', `/api/v1/agents/${encodeURIComponent(w.id)}/settings`, { soul: w.soul });
    if (put.status !== 200) throw new Error(`soul for ${w.id} failed (HTTP ${put.status})`);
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
    const error = String((req.body as { error?: unknown } | null)?.error ?? '');
    if (req.status === 409 && (error === '' || error === 'already_adopted')) return 'kept';
    if (req.status === 404 || req.status === 403 || req.status === 409) {
      const message = String((req.body as { message?: unknown } | null)?.message ?? error ?? '');
      throw new SkillRefused(`adopt ${w.skill.id} ${w.skill.version} on ${w.id}: the factory refused it (HTTP ${req.status}${message ? `, ${message}` : ''})`, req.status);
    }
    throw new Error(`skill adoption ${w.skill.id} on ${w.id} failed (HTTP ${req.status})`);
  }
  return 'skipped';
}

const ORDER: PlanWrite['kind'][] = ['agent-create', 'helper-create', 'name', 'soul', 'policy', 'models', 'skill-adopt'];

export async function applyFleet(opts: { plan: FleetPlan; transport: FactoryTransport; lastApplied?: LastApplied }): Promise<ApplyResult> {
  const { plan, transport } = opts;
  if (plan.summary.blocked) {
    return { status: 'refused', reason: 'the plan has a failing check', steps: [], humanSteps: plan.humanSteps, record: opts.lastApplied ?? { agents: {} } };
  }
  const writes = [...plan.writes].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  if (!writes.length) {
    return { status: plan.humanSteps.length ? 'parked' : 'noop', steps: [], humanSteps: plan.humanSteps, record: plan.nextApplied };
  }
  const steps: ApplyResult['steps'] = [];
  const refusedSkills: NonNullable<ApplyResult['refusedSkills']> = [];
  try {
    for (const w of writes) {
      let result: string;
      try {
        result = await writeOne(transport, w);
      } catch (e) {
        if (e instanceof SkillRefused && w.skill) {
          refusedSkills.push({ id: w.id, skill: `${w.skill.id} ${w.skill.version}`, status: e.status, reason: e.message });
          steps.push({ kind: w.kind, id: w.id, result: 'refused' });
          continue;
        }
        throw e;
      }
      steps.push({ kind: w.kind, id: w.id, result });
    }
  } catch (e) {
    return { status: 'failed', reason: e instanceof Error ? e.message : String(e), steps, humanSteps: plan.humanSteps, refusedSkills, record: plan.nextApplied };
  }
  const humanSteps = [
    ...plan.humanSteps,
    ...refusedSkills.map((r) => ({ op: 'needs' as const, kind: 'skill-adoption', id: r.id, summary: r.reason, approver: 'person holding skills.register' })),
  ];
  return { status: humanSteps.length ? 'parked' : 'applied', steps, humanSteps, refusedSkills, record: plan.nextApplied };
}
