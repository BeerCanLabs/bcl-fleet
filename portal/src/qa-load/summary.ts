import { assertNoSecrets } from '../secrets/detect.ts';
import type { LoadMode, LoadThresholds } from './defaults.ts';
import { formatMiss, pct, round, type Evaluation } from './evaluate.ts';
import type { LatencyMs } from './metrics.ts';
import type { CapAdjustment } from './caps.ts';

export const COMMENT_MARKER = 'tessa-qa-load';

export interface ModeSummary {
  mode: LoadMode;
  target_url: string;
  request_count: number;
  error_rate: number;
  latency_ms: LatencyMs;
  thresholds: LoadThresholds;
  vus: number;
  duration_seconds: number;
  rps: number;
  adjustments: CapAdjustment[];
  evaluation: Evaluation;
  verdict: 'pass' | 'fail' | 'blocked';
  blocked_reason?: string;
}

export interface SuiteSummary {
  target_url: string;
  head_sha?: string;
  repo?: string;
  pr?: number;
  runs: ModeSummary[];
  verdict: 'pass' | 'fail' | 'blocked';
}

export interface QaResultFragment {
  target_url: string;
  target_kind: 'preview' | 'none';
  verdict: 'pass' | 'fail' | 'blocked';
  checks: ['qa-load'];
  criteria: Array<{ id: string; text: string; result: 'pass' | 'fail' | 'skipped'; evidence: string }>;
  artifacts: Array<{ kind: 'summary'; body: string }>;
}

export function suiteVerdict(runs: ModeSummary[]): SuiteSummary['verdict'] {
  if (runs.some((r) => r.verdict === 'blocked')) return 'blocked';
  if (runs.some((r) => r.verdict === 'fail')) return 'fail';
  return 'pass';
}

export function toQaResultFragment(suite: SuiteSummary): QaResultFragment {
  const criteria: QaResultFragment['criteria'] = [];
  for (const run of suite.runs) {
    if (run.verdict === 'blocked') {
      criteria.push({
        id: `${run.mode}-blocked`,
        text: `${run.mode} checks run against a preview endpoint`,
        result: 'skipped',
        evidence: run.blocked_reason ?? 'blocked',
      });
      continue;
    }
    for (const r of run.evaluation.results) {
      criteria.push({
        id: `${run.mode}-${r.name}`,
        text: `${run.mode} ${r.name === 'p95_ms' ? 'p95 latency' : 'error rate'} is within threshold`,
        result: r.pass ? 'pass' : 'fail',
        evidence: r.name === 'p95_ms'
          ? `p95=${round(r.measured)}ms threshold=${r.threshold}ms`
          : `error_rate=${pct(r.measured)} threshold=${pct(r.threshold)}`,
      });
    }
  }
  return {
    target_url: suite.target_url,
    target_kind: suite.verdict === 'blocked' ? 'none' : 'preview',
    verdict: suite.verdict,
    checks: ['qa-load'],
    criteria,
    artifacts: [{ kind: 'summary', body: renderComment(suite) }],
  };
}

export function renderComment(suite: SuiteSummary): string {
  const lines: string[] = [
    `<!-- ${COMMENT_MARKER}: ${JSON.stringify({ repo: suite.repo ?? null, pr: suite.pr ?? null, head_sha: suite.head_sha ?? null })} -->`,
    '## Tessa load checks',
    '',
    `Target: \`${suite.target_url}\``,
  ];
  if (suite.head_sha) lines.push(`Head: \`${suite.head_sha}\``);
  lines.push(`Verdict: **${suite.verdict}**`, '');
  lines.push('| Mode | Requests | Error rate | Error-rate threshold | p50 | p95 | p99 | p95 threshold | Result |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const run of suite.runs) {
    if (run.verdict === 'blocked') {
      lines.push(`| ${run.mode} | 0 | n/a | n/a | n/a | n/a | n/a | n/a | blocked |`);
      continue;
    }
    lines.push(
      `| ${run.mode} | ${run.request_count} | ${pct(run.error_rate)} | ${pct(run.thresholds.error_rate)} | ${round(run.latency_ms.p50)}ms | ${round(run.latency_ms.p95)}ms | ${round(run.latency_ms.p99)}ms | ${run.thresholds.p95_ms}ms | ${run.verdict} |`,
    );
  }
  const misses = suite.runs.flatMap((run) => run.evaluation.missed.map((m) => `- ${run.mode}: ${formatMiss(m)}`));
  if (misses.length) {
    lines.push('', 'Missed thresholds:', ...misses);
  }
  const blocked = suite.runs.filter((r) => r.blocked_reason).map((r) => `- ${r.mode}: ${r.blocked_reason}`);
  if (blocked.length) {
    lines.push('', 'Blocked:', ...blocked);
  }
  const caps = suite.runs.flatMap((run) =>
    run.adjustments.map((a) => `- ${run.mode}: ${a.field} lowered from ${a.requested} to ${a.applied}`),
  );
  if (caps.length) {
    lines.push('', 'Hard caps applied:', ...caps);
  }
  lines.push('', 'Summary JSON:', '', '```json', JSON.stringify(publicSummary(suite), null, 2), '```');
  const body = lines.join('\n');
  assertNoSecrets(body);
  return body;
}

export function publicSummary(suite: SuiteSummary): unknown {
  return {
    target_url: suite.target_url,
    head_sha: suite.head_sha ?? null,
    verdict: suite.verdict,
    runs: suite.runs.map((run) => ({
      mode: run.mode,
      request_count: run.request_count,
      error_rate: run.error_rate,
      latency_ms: run.latency_ms,
      thresholds: run.thresholds,
      verdict: run.verdict,
      missed: run.evaluation.missed,
      blocked_reason: run.blocked_reason ?? null,
      adjustments: run.adjustments,
    })),
  };
}
