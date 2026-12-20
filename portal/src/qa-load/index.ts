import { checkAllowList } from './allowlist.ts';
import { applyCaps } from './caps.ts';
import { LOAD_DEFAULTS, LOAD_MODES, type LoadDefaults, type LoadMode, type LoadThresholds } from './defaults.ts';
import { evaluateThresholds } from './evaluate.ts';
import { errorRate, latencyMs } from './metrics.ts';
import { runTraffic } from './runner.ts';
import { suiteVerdict, type ModeSummary, type SuiteSummary } from './summary.ts';

export { LOAD_DEFAULTS, LOAD_MODES } from './defaults.ts';
export { checkAllowList } from './allowlist.ts';
export { applyCaps } from './caps.ts';
export { evaluateThresholds } from './evaluate.ts';
export { renderComment, toQaResultFragment, COMMENT_MARKER } from './summary.ts';
export { postSummary } from './post.ts';
export type { ModeSummary, SuiteSummary, QaResultFragment } from './summary.ts';
export type { LoadMode, LoadThresholds } from './defaults.ts';

export interface RunOptions {
  target_url: string;
  mode: LoadMode;
  allowed_hosts: string[];
  thresholds?: Partial<LoadThresholds>;
  vus?: number;
  duration_seconds?: number;
  rps?: number;
  requests?: number | null;
  defaults?: LoadDefaults;
  fetchImpl?: typeof fetch;
}

export interface SuiteOptions extends Omit<RunOptions, 'mode'> {
  modes?: LoadMode[];
  head_sha?: string;
  repo?: string;
  pr?: number;
}

function blockedRun(mode: LoadMode, target_url: string, reason: string, thresholds: LoadThresholds): ModeSummary {
  return {
    mode,
    target_url,
    request_count: 0,
    error_rate: 0,
    latency_ms: { p50: 0, p95: 0, p99: 0 },
    thresholds,
    vus: 0,
    duration_seconds: 0,
    rps: 0,
    adjustments: [],
    evaluation: { verdict: 'fail', results: [], missed: [] },
    verdict: 'blocked',
    blocked_reason: reason,
  };
}

export async function runMode(opts: RunOptions): Promise<ModeSummary> {
  const defaults = opts.defaults ?? LOAD_DEFAULTS;
  const thresholds: LoadThresholds = {
    p95_ms: opts.thresholds?.p95_ms ?? defaults.thresholds.p95_ms,
    error_rate: opts.thresholds?.error_rate ?? defaults.thresholds.error_rate,
  };
  const allow = checkAllowList(opts.target_url, opts.allowed_hosts);
  if (!allow.ok) return blockedRun(opts.mode, opts.target_url, allow.reason ?? 'blocked', thresholds);

  const profile = defaults[opts.mode];
  const applied = applyCaps(
    {
      vus: opts.vus ?? profile.vus,
      duration_seconds: opts.duration_seconds ?? profile.duration_seconds,
      rps: opts.rps ?? defaults.caps.max_rps,
    },
    defaults.caps,
  );
  const requests = opts.requests !== undefined ? opts.requests : profile.requests;
  const samples = await runTraffic({
    target_url: opts.target_url,
    vus: applied.vus,
    duration_seconds: applied.duration_seconds,
    rps: applied.rps,
    requests,
    timeout_ms: defaults.request_timeout_ms,
    fetchImpl: opts.fetchImpl,
  });
  const latency = latencyMs(samples);
  const errors = errorRate(samples);
  const evaluation = evaluateThresholds({ latency_ms: latency, error_rate: errors }, thresholds);
  return {
    mode: opts.mode,
    target_url: opts.target_url,
    request_count: samples.length,
    error_rate: errors,
    latency_ms: latency,
    thresholds,
    vus: applied.vus,
    duration_seconds: applied.duration_seconds,
    rps: applied.rps,
    adjustments: applied.adjustments,
    evaluation,
    verdict: evaluation.verdict,
  };
}

export async function runSuite(opts: SuiteOptions): Promise<SuiteSummary> {
  const modes = opts.modes ?? LOAD_MODES;
  const runs: ModeSummary[] = [];
  for (const mode of modes) {
    runs.push(await runMode({ ...opts, mode }));
    if (runs[runs.length - 1]?.verdict === 'blocked') break;
  }
  return {
    target_url: opts.target_url,
    head_sha: opts.head_sha,
    repo: opts.repo,
    pr: opts.pr,
    runs,
    verdict: suiteVerdict(runs),
  };
}
