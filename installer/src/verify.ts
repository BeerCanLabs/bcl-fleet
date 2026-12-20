// Verification: each agent wakes, Flow can reach Rev and Cody, a smoke-test pull request completes review.

import type { FactoryTransport } from './factory.ts';
import { agentId } from './plan.ts';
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
}

async function wake(t: FactoryTransport, id: string, input: Record<string, unknown>, timeoutSeconds: number) {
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
  if (woke && ids.flow && ids.rev && ids.cody) {
    const reach = await wake(opts.transport, ids.flow, { event: 'fleet-verify', check: 'reach', targets: [ids.rev, ids.cody] }, timeout);
    const reached = resultOf(reach.run).reached;
    const list = Array.isArray(reached) ? reached as Array<{ id?: string; ok?: boolean }> : [];
    const revOk = list.some((x) => x.id === ids.rev && x.ok) || resultOf(reach.run).rev === true;
    const codyOk = list.some((x) => x.id === ids.cody && x.ok) || resultOf(reach.run).cody === true;
    const ok = reach.ok && revOk && codyOk;
    checks.push({
      id: 'reach',
      status: ok ? 'pass' : 'fail',
      detail: ok ? 'Flow reached Rev and Cody' : `Flow reach failed (rev=${revOk}, cody=${codyOk})`,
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

  return { status: checks.every((c) => c.status === 'pass') ? 'passed' : 'failed', checks };
}

export function renderVerify(report: VerifyReport): string {
  const lines = ['Verification:'];
  for (const c of report.checks) lines.push(`  ${c.status.padEnd(4)} ${c.id}: ${c.detail}${c.runId ? ` (run ${c.runId})` : ''}`);
  lines.push(report.status === 'passed' ? 'Verification passed.' : 'Verification failed.');
  return `${lines.join('\n')}\n`;
}
