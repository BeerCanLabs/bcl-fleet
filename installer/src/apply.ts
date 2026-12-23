// Apply a plan through the factory API only. Re-reads live state before each write. Never deletes.

import type { FactoryTransport } from './factory.ts';
import { redact } from './secrets.ts';
import type { FleetPlan, LastApplied, PlanWrite } from './types.ts';

/** Factory answers that mean the skill itself is not in its catalog or not usable there (BeerCanLabs/agent-factory packages/control-plane/src/skills.ts). */
const SKILL_UNUSABLE_REASONS = new Set(['skill_not_approved', 'skill_retired']);
function skillUnusable(status: number, reason: string): boolean {
  if (status === 404 || status === 422) return true;
  return status === 409 && SKILL_UNUSABLE_REASONS.has(reason);
}

/** The fleet's package for a skill version (installer/src/skill-package.ts), or undefined when it has none. */
export type SkillPackageFn = (skill: { id: string; version: string }) => Buffer | undefined;

function errorOf(body: unknown): string {
  return body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string' ? (body as { error: string }).error : '';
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

async function writeOne(t: FactoryTransport, w: PlanWrite, tokens: Array<string | undefined>, skillPackage: SkillPackageFn): Promise<string> {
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
  if (w.kind === 'skill-register' && w.skill) {
    // Registered already (by an earlier install or by anyone): versions are immutable, so there is nothing to send.
    const path = `/api/v1/skills/${encodeURIComponent(w.skill.id)}/versions/${encodeURIComponent(w.skill.version)}`;
    const have = await t.request('GET', path);
    if (have.status === 200) return 'kept';
    if (have.status === 401) throw new Error(`could not read skill ${w.skill.id} ${w.skill.version} from the factory catalog (HTTP 401)`);
    const pkg = skillPackage(w.skill);
    if (!pkg) return `refused (the fleet has no package for ${w.skill.id} ${w.skill.version})`;
    // The same intake as `factory skill register`: POST /api/v1/registry/skills with the gzipped package.
    const reg = await t.request('POST', '/api/v1/registry/skills', pkg);
    if (reg.status === 200 || reg.status === 201) return 'registered';
    const reasons = reg.body && typeof reg.body === 'object' && Array.isArray((reg.body as { reasons?: unknown }).reasons) ? (reg.body as { reasons: unknown[] }).reasons.map(String) : [];
    if (reg.status === 422 && reasons.some((r) => /already registered/.test(r))) return 'kept';
    const reason = errorOf(reg.body);
    if (reg.status === 401 || reg.status >= 500) throw new Error(`skill registration ${w.skill.id} ${w.skill.version} failed (HTTP ${reg.status}${reason ? `, ${safeFactoryError(reason, tokens)}` : ''})`);
    // Refused (403, 413, 415, 422, or 501 when the factory cannot check packages): an open step, not a failed install.
    return `refused (HTTP ${reg.status}${reason ? `, ${safeFactoryError(reason, tokens)}` : ''})`;
  }
  if (w.kind === 'skill-adopt' && w.skill) {
    const req = await t.request('POST', `/api/v1/agents/${encodeURIComponent(w.id)}/skills`, { skillId: w.skill.id, version: w.skill.version });
    if (req.status === 200 || req.status === 201 || req.status === 202) return 'requested';
    const reason = errorOf(req.body);
    // A skill the factory does not have, has not approved or has retired (HTTP 404, 422, or 409 skill_not_approved or
    // skill_retired) is an open step, not a failed install. Another 409 (already adopted, or a request is waiting) is
    // kept. Any other failure (401, 403, 400, 5xx) fails the install.
    if (skillUnusable(req.status, reason)) return `refused (HTTP ${req.status}${reason ? `, ${safeFactoryError(reason, tokens)}` : ''})`;
    if (req.status === 409) return 'kept';
    throw new Error(`skill adoption ${w.skill.id} on ${w.id} failed (HTTP ${req.status}${reason ? `, ${safeFactoryError(reason, tokens)}` : ''})`);
  }
  return 'skipped';
}

const ORDER: PlanWrite['kind'][] = ['agent-create', 'helper-create', 'name', 'policy', 'skill-register', 'skill-adopt'];

export async function applyFleet(opts: {
  plan: FleetPlan;
  transport: FactoryTransport;
  lastApplied?: LastApplied;
  /** Tokens in use, removed from any factory error text that is printed. */
  tokens?: Array<string | undefined>;
  /** The fleet's skill packages, registered before they are adopted. */
  skillPackage?: SkillPackageFn;
}): Promise<ApplyResult> {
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
      const result = await writeOne(transport, w, opts.tokens ?? [], opts.skillPackage ?? (() => undefined));
      steps.push({ kind: w.kind, id: w.id, result, ...((w.kind === 'skill-adopt' || w.kind === 'skill-register') && w.skill ? { skill: w.skill.id } : {}) });
    }
  } catch (e) {
    return { status: 'failed', reason: e instanceof Error ? e.message : String(e), steps, humanSteps: plan.humanSteps, record: plan.nextApplied };
  }
  return { status: plan.humanSteps.length ? 'parked' : 'applied', steps, humanSteps: plan.humanSteps, record: plan.nextApplied };
}
