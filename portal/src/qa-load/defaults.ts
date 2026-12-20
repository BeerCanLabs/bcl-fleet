// Code defaults for Tessa load checks. Source of truth: process/tunables.md (qa.load.*).

export type LoadMode = 'smoke' | 'load' | 'performance';

export interface LoadThresholds {
  p95_ms: number;
  error_rate: number;
}

export interface ModeProfile {
  vus: number;
  duration_seconds: number;
  requests: number | null;
}

export interface LoadCaps {
  max_vus: number;
  max_duration_seconds: number;
  max_rps: number;
}

export interface LoadDefaults {
  smoke: ModeProfile;
  load: ModeProfile;
  performance: ModeProfile;
  caps: LoadCaps;
  thresholds: LoadThresholds;
  request_timeout_ms: number;
}

export const LOAD_DEFAULTS: LoadDefaults = Object.freeze({
  smoke: { vus: 1, duration_seconds: 2, requests: 5 },
  load: { vus: 5, duration_seconds: 5, requests: null },
  performance: { vus: 8, duration_seconds: 8, requests: null },
  caps: { max_vus: 20, max_duration_seconds: 30, max_rps: 50 },
  thresholds: { p95_ms: 500, error_rate: 0.01 },
  request_timeout_ms: 5_000,
});

export const LOAD_MODES: LoadMode[] = ['smoke', 'load', 'performance'];

export interface QaLoadConfig {
  smoke_vus: number;
  smoke_duration_seconds: number;
  load_vus: number;
  load_duration_seconds: number;
  performance_vus: number;
  performance_duration_seconds: number;
  max_vus: number;
  max_duration_seconds: number;
  max_rps: number;
  p95_ms: number;
  error_rate: number;
  allowed_hosts: string[];
}

/** Map resolved product config onto the runner defaults. */
export function defaultsFromConfig(qa: QaLoadConfig): LoadDefaults {
  return {
    smoke: { vus: qa.smoke_vus, duration_seconds: qa.smoke_duration_seconds, requests: LOAD_DEFAULTS.smoke.requests },
    load: { vus: qa.load_vus, duration_seconds: qa.load_duration_seconds, requests: null },
    performance: { vus: qa.performance_vus, duration_seconds: qa.performance_duration_seconds, requests: null },
    caps: { max_vus: qa.max_vus, max_duration_seconds: qa.max_duration_seconds, max_rps: qa.max_rps },
    thresholds: { p95_ms: qa.p95_ms, error_rate: qa.error_rate },
    request_timeout_ms: LOAD_DEFAULTS.request_timeout_ms,
  };
}
