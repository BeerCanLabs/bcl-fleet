// Apply a plan through the factory API only. Looks before it creates, and writes a policy only as it was read for the plan. Never deletes.

import { readHelper, type FactoryTransport } from './factory.ts';
import { redact } from './secrets.ts';
import type { FleetPlan, LastApplied, PlanWrite } from './types.ts';

/**
 * Whether a refused adoption says the skill itself is not usable on the factory yet: not registered (404 not_found
 * naming the skill), not approved or retired (409). Those are open steps. Anything else (an unknown agent, a bad
 * request, a refusal of the person) is a failure (BeerCanLabs/agent-factory packages/control-plane/src/skills.ts).
 */
function skillUnusable(status: number, body: unknown, skillId: string): boolean {
  const reason = errorOf(body);
  if (status === 409) return reason === 'skill_not_approved' || reason === 'skill_retired';
  if (status === 404) {
    const named = body && typeof body === 'object' ? (body as { skillId?: unknown }).skillId : undefined;
    return reason === 'not_found' && named === skillId;
  }
  return false;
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
    if (existing.status !== 404) throw new Error(`could not check whether ${w.id} exists (HTTP ${existing.status}); run the command again`);
    const created = await t.request('POST', '/api/v1/agents', w.record);
    if (created.status !== 200 && created.status !== 201) throw new Error(`create ${w.id} failed (HTTP ${created.status})`);
    if (w.policy) {
      const put = await t.request('PUT', `/api/v1/agents/${encodeURIComponent(w.id)}/policy`, w.policy);
      if (put.status !== 200) throw new Error(`policy for ${w.id} failed (HTTP ${put.status}${errorOf(put.body) ? `, ${safeFactoryError(errorOf(put.body), tokens)}` : ''})`);
    }
    return 'created';
  }
  if (w.kind === 'policy') {
    // The revision is the one the plan read (factory.ts). A newer one here would write over what was added since, such as
    // what a product got on the factory in between.
    const put = await t.request('PUT', `/api/v1/agents/${encodeURIComponent(w.id)}/policy`, w.policy);
    if (put.status === 409 && (!errorOf(put.body) || errorOf(put.body) === 'policy_revision_conflict')) throw new Error(`policy for ${w.id} changed since the plan; re-run to re-plan`);
    if (put.status !== 200) throw new Error(`policy for ${w.id} failed (HTTP ${put.status}${errorOf(put.body) ? `, ${safeFactoryError(errorOf(put.body), tokens)}` : ''})`);
    return 'updated';
  }
  if (w.kind === 'name' && w.name) {
    const put = await t.request('PUT', `/api/v1/agents/${encodeURIComponent(w.id)}/name`, { name: w.name });
    if (put.status !== 200) throw new Error(`display name for ${w.id} failed (HTTP ${put.status})`);
    return 'updated';
  }
  if (w.kind === 'soul' && w.soul) {
    const put = await t.request('PUT', `/api/v1/agents/${encodeURIComponent(w.id)}/settings`, { soul: w.soul });
    if (put.status === 200) return 'updated';
    // A factory that does not let this person or this agent take a soul leaves it as an open step.
    if ([403, 404, 405, 501].includes(put.status)) return `refused (HTTP ${put.status})`;
    throw new Error(`soul text for ${w.id} failed (HTTP ${put.status})`);
  }
  if (w.kind === 'helper-create') {
    const existing = await t.request('GET', `/api/v1/registry/subagents/${encodeURIComponent(w.id)}`);
    if (existing.status === 200) return 'kept';
    if (existing.status !== 404) throw new Error(`could not check whether helper ${w.id} exists (HTTP ${existing.status}); run the command again`);
    const created = await t.request('POST', '/api/v1/registry/subagents', w.helper);
    if (created.status !== 200 && created.status !== 201) throw new Error(`helper ${w.id} failed (HTTP ${created.status})`);
    return 'created';
  }
  if (w.kind === 'helper-update' && w.helper) {
    const have = await readHelper(t, w.id);
    if (!have) throw new Error(`could not read helper ${w.id}; run the command again`);
    if (have.prompt === w.helper.prompt) return 'kept';
    // The POST replaces the record, so what an admin added to it goes along. Its approved models the factory keeps itself.
    const put = await t.request('POST', '/api/v1/registry/subagents', { ...have, name: w.helper.name, prompt: w.helper.prompt });
    if (put.status === 403) return `refused (HTTP ${put.status})`;
    if (put.status !== 200 && put.status !== 201) throw new Error(`helper ${w.id} failed (HTTP ${put.status})`);
    return 'updated';
  }
  if (w.kind === 'skill-register' && w.skill) {
    const label = `${w.skill.id} ${w.skill.version}`;
    // Registered already (by an earlier install or by anyone): versions are immutable, so there is nothing to send.
    const have = await t.request('GET', `/api/v1/skills/${encodeURIComponent(w.skill.id)}/versions/${encodeURIComponent(w.skill.version)}`);
    if (have.status === 200) return 'kept';
    if (have.status !== 404) throw new Error(`could not read skill ${label} from the factory catalog (HTTP ${have.status}${errorOf(have.body) ? `, ${safeFactoryError(errorOf(have.body), tokens)}` : ''})`);
    // The fleet names this skill, so it must ship its package; a missing or invalid package is a fleet defect.
    const pkg = skillPackage(w.skill);
    if (!pkg) throw new Error(`the fleet has no valid skill package for ${label} (skills/${w.skill.id}); this is a fleet defect, not a factory refusal`);
    // The same intake as `factory skill register`: POST /api/v1/registry/skills with the gzipped package.
    const reg = await t.request('POST', '/api/v1/registry/skills', pkg);
    if (reg.status === 200 || reg.status === 201) return 'registered';
    const reasons = reg.body && typeof reg.body === 'object' && Array.isArray((reg.body as { reasons?: unknown }).reasons) ? (reg.body as { reasons: unknown[] }).reasons.map(String) : [];
    if (reg.status === 422 && reasons.length && reasons.every((r) => /already registered/.test(r))) return 'kept';
    const reason = errorOf(reg.body);
    const why = `HTTP ${reg.status}${reason ? `, ${safeFactoryError(reason, tokens)}` : ''}`;
    // A refusal on the factory's side (the person may not register skills, or the factory cannot check packages) is an
    // open step. Anything else, including a package the factory's check refuses, fails the install with its reasons.
    if (reg.status === 403 || reg.status === 501) return `refused (${why})`;
    throw new Error(`skill registration ${label} failed (${why})${reasons.length ? `: ${reasons.map((r) => safeFactoryError(r, tokens)).join('; ')}` : ''}`);
  }
  if (w.kind === 'skill-adopt' && w.skill) {
    const req = await t.request('POST', `/api/v1/agents/${encodeURIComponent(w.id)}/skills`, { skillId: w.skill.id, version: w.skill.version });
    if (req.status === 200 || req.status === 201 || req.status === 202) return 'requested';
    const reason = errorOf(req.body);
    // A skill the factory does not have, has not approved or has retired is an open step. A 409 already_adopted is
    // kept. Any other answer (an unknown agent, 400, 401, 403, 422, another 409, 5xx) fails.
    if (skillUnusable(req.status, req.body, w.skill.id)) return `refused (HTTP ${req.status}${reason ? `, ${safeFactoryError(reason, tokens)}` : ''})`;
    if (req.status === 409 && reason === 'already_adopted') return 'kept';
    throw new Error(`skill adoption ${w.skill.id} on ${w.id} failed (HTTP ${req.status}${reason ? `, ${safeFactoryError(reason, tokens)}` : ''})`);
  }
  return 'skipped';
}

const ORDER: PlanWrite['kind'][] = ['agent-create', 'helper-create', 'helper-update', 'name', 'soul', 'policy', 'skill-register', 'skill-adopt'];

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
  // What was read for the plan may be old by now (the confirmation waited), so each write reads again.
  transport.forget?.();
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
