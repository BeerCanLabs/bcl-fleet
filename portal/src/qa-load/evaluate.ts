import type { LoadThresholds } from './defaults.ts';
import type { LatencyMs } from './metrics.ts';

export interface ThresholdResult {
  name: 'p95_ms' | 'error_rate';
  threshold: number;
  measured: number;
  pass: boolean;
}

export interface Evaluation {
  verdict: 'pass' | 'fail';
  results: ThresholdResult[];
  missed: ThresholdResult[];
}

export function evaluateThresholds(
  measured: { latency_ms: LatencyMs; error_rate: number },
  thresholds: LoadThresholds,
): Evaluation {
  const results: ThresholdResult[] = [
    {
      name: 'p95_ms',
      threshold: thresholds.p95_ms,
      measured: measured.latency_ms.p95,
      pass: measured.latency_ms.p95 <= thresholds.p95_ms,
    },
    {
      name: 'error_rate',
      threshold: thresholds.error_rate,
      measured: measured.error_rate,
      pass: measured.error_rate <= thresholds.error_rate,
    },
  ];
  const missed = results.filter((r) => !r.pass);
  return { verdict: missed.length ? 'fail' : 'pass', results, missed };
}

export function formatMiss(m: ThresholdResult): string {
  if (m.name === 'p95_ms') return `p95 latency ${round(m.measured)}ms exceeded ${m.threshold}ms`;
  return `error rate ${pct(m.measured)} exceeded ${pct(m.threshold)}`;
}

export function round(n: number): string {
  return (Math.round(n * 100) / 100).toString();
}

export function pct(n: number): string {
  return `${round(n * 100)}%`;
}
