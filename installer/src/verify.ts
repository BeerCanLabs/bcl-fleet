// Verification: each agent wakes, Flo can reach the agents she builds and deploys with, a smoke-test pull request
// completes review.

import type { FactoryTransport } from './factory.ts';
import { agentId } from './plan.ts';
import { AGENT_TOKENS_MISSING } from './portal.ts';
import { REVIEWER_LOGIN_ENV, REVIEWER_LOGIN_ROLES, reviewerLoginMissing } from './reviewer-login.ts';
import type { Answers, FleetDefinition } from './types.ts';

export interface VerifyCheck {
  id: string;
  status: 'pass' | 'fail';
  detail: string;
  runId?: string;
}

export interface VerifyReport {
  status: 'passed' | 'failed';
  checks: VerifyCheck[];
  /** Setup that is missing but does not fail verification. */
  warnings: string[];
}

/** Wakes an agent and waits for its run. A factory that does not answer fails the check; the wake is not sent again. */
async function wake(t: FactoryTransport, id: string, input: Record<string, unknown>, timeoutSeconds: number) {
  try {
    return await wakeAndWait(t, id, input, timeoutSeconds);
  } catch (e) {
    return { ok: false, runId: undefined as string | undefined, run: undefined as Record<string, unknown> | undefined, detail: `wake ${id} failed: ${e instanceof Error ? e.message : String(e)}` };
  }
}

async function wakeAndWait(t: FactoryTransport, id: string, input: Record<string, unknown>, timeoutSeconds: number) {
  const r = await t.request('POST', `/api/v1/agents/${encodeURIComponent(id)}/wake`, { input });
  if (r.status !== 200 && r.status !== 201 && r.status !== 202) {
    return { ok: false, runId: undefined as string | undefined, run: undefined as Record<string, unknown> | undefined, detail: `wake ${id} failed (HTTP ${r.status})` };
  }
  const body = (r.body ?? {}) as Record<string, unknown>;
  const runId = String(body.runId ?? body.id ?? '');
  if (!runId) return { ok: false, runId: undefined, run: undefined, detail: `wake ${id} returned no run id` };
  const run = t.waitRun ? await t.waitRun(runId, { timeoutSeconds }) : ((await t.request('GET', `/api/v1/runs/${encodeURIComponent(runId)}`)).body as Record<string, unknown>);
  const state = String(run?.state ?? '');
  return { ok: state === 'DONE', runId, run, detail: state === 'DONE' ? `${id} woke` : `${id} wake ended ${state || 'unknown'}` };
}

function resultOf(run: Record<string, unknown> | undefined): Record<string, unknown> {
  const r = run?.result;
  return r && typeof r === 'object' && !Array.isArray(r) ? r as Record<string, unknown> : {};
}

/** The agents Flo builds and deploys with (docs/flow-handoff.md), in the order the report names them. */
const REACH_ROLES = ['rev', 'cody', 'tessa', 'thanos'];

export async function verifyFleet(opts: {
  transport: FactoryTransport;
  definition: FleetDefinition;
  answers: Answers;
  timeoutSeconds?: number;
}): Promise<VerifyReport> {
  const timeout = opts.timeoutSeconds ?? Number(opts.definition.defaults['fleet.verify.wake_timeout_seconds'] ?? 300);
  const checks: VerifyCheck[] = [];
  const ids = Object.fromEntries(opts.answers.agents.map((role) => [role, agentId(opts.answers.company, role)]));

  for (const role of opts.answers.agents) {
    const id = ids[role]!;
    const w = await wake(opts.transport, id, { event: 'fleet-verify', check: 'health' }, timeout);
    checks.push({ id: `wake:${role}`, status: w.ok ? 'pass' : 'fail', detail: w.detail, runId: w.runId });
  }

  const woke = checks.filter((c) => c.id.startsWith('wake:')).every((c) => c.status === 'pass');
  const targets = REACH_ROLES.filter((role) => ids[role]);
  if (woke && ids.flow && ids.rev && ids.cody) {
    const reach = await wake(opts.transport, ids.flow, { event: 'fleet-verify', check: 'reach', targets: targets.map((role) => ids[role]) }, timeout);
    const result = resultOf(reach.run);
    const list = Array.isArray(result.reached) ? result.reached as Array<{ id?: string; ok?: boolean }> : [];
    const reached = targets.map((role) => ({ role, ok: list.some((x) => x.id === ids[role] && x.ok) || result[role] === true }));
    const ok = reach.ok && reached.every((x) => x.ok);
    const [first, second, ...rest] = targets.map((role) => opts.definition.roles.find((r) => r.role === role)!.name.split(' (')[0]!);
    const extra = rest.length ? `, and ${rest.join(' and ')}` : '';
    checks.push({
      id: 'reach',
      status: ok ? 'pass' : 'fail',
      detail: ok ? `Flo reached ${first} and ${second}${extra}` : `Flo reach failed (${reached.map((x) => `${x.role}=${x.ok}`).join(', ')})`,
      runId: reach.runId,
    });
  } else {
    checks.push({ id: 'reach', status: 'fail', detail: 'reach check skipped because a required agent did not wake' });
  }

  if (woke && ids.cody && ids.rev && ids.flow) {
    const smokeRepo = opts.answers.repos[0]!;
    const opened = await wake(opts.transport, ids.cody, { event: 'fleet-verify', check: 'smoke-open', repo: smokeRepo }, timeout);
    const pr = resultOf(opened.run);
    const number = Number(pr.pr ?? pr.number ?? 0);
    if (!opened.ok || !number) {
      checks.push({ id: 'smoke', status: 'fail', detail: opened.ok ? 'smoke PR was not opened' : opened.detail, runId: opened.runId });
    } else {
      const reviewed = await wake(opts.transport, ids.rev, { event: 'fleet-verify', check: 'smoke-review', repo: smokeRepo, pr: number }, timeout);
      const review = resultOf(reviewed.run);
      const reviewedOk = reviewed.ok && (review.reviewed === true || review.verdict !== undefined);
      if (opts.definition.defaults['fleet.verify.close_smoke_pr'] !== false) {
        await wake(opts.transport, ids.cody, { event: 'fleet-verify', check: 'smoke-close', repo: smokeRepo, pr: number }, timeout);
      }
      checks.push({
        id: 'smoke',
        status: reviewedOk ? 'pass' : 'fail',
        detail: reviewedOk ? `smoke PR ${smokeRepo}#${number} completed review` : 'smoke PR review did not complete',
        runId: reviewed.runId,
      });
    }
  } else {
    checks.push({ id: 'smoke', status: 'fail', detail: 'smoke check skipped because a required agent did not wake' });
  }

  const warnings: string[] = [AGENT_TOKENS_MISSING];
  for (const role of Object.keys(REVIEWER_LOGIN_ROLES)) {
    const id = ids[role];
    if (!id) continue;
    const policy = await opts.transport.request('GET', `/api/v1/agents/${encodeURIComponent(id)}/policy?include=revision`).catch(() => undefined);
    const env = (policy?.body as { env?: Record<string, string> } | undefined)?.env;
    if (policy?.status === 200 && !env?.[REVIEWER_LOGIN_ENV]?.trim()) warnings.push(reviewerLoginMissing(role, id));
  }
  return { status: checks.every((c) => c.status === 'pass') ? 'passed' : 'failed', checks, warnings };
}

export function renderVerify(report: VerifyReport): string {
  const lines = ['Verification:'];
  for (const c of report.checks) lines.push(`  ${c.status.padEnd(4)} ${c.id}: ${c.detail}${c.runId ? ` (run ${c.runId})` : ''}`);
  for (const w of report.warnings) lines.push(`  warn ${w}`);
  lines.push(report.status === 'passed' ? 'Verification passed.' : 'Verification failed.');
  return `${lines.join('\n')}\n`;
}
