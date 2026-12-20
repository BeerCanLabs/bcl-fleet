export interface Sample {
  latency_ms: number;
  ok: boolean;
  status: number;
}

export interface LatencyMs {
  p50: number;
  p95: number;
  p99: number;
}

/** Nearest-rank percentile. Empty input returns 0. */
export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1]!;
}

export function latencyMs(samples: Sample[]): LatencyMs {
  const values = samples.map((s) => s.latency_ms);
  return { p50: percentile(values, 50), p95: percentile(values, 95), p99: percentile(values, 99) };
}

export function errorRate(samples: Sample[]): number {
  if (!samples.length) return 1;
  const errors = samples.filter((s) => !s.ok).length;
  return errors / samples.length;
}
