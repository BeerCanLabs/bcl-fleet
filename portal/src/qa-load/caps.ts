import type { LoadCaps } from './defaults.ts';

export interface CapAdjustment {
  field: 'vus' | 'duration_seconds' | 'rps';
  requested: number;
  applied: number;
}

export interface AppliedLoad {
  vus: number;
  duration_seconds: number;
  rps: number;
  adjustments: CapAdjustment[];
}

function clamp(field: CapAdjustment['field'], requested: number, max: number, adjustments: CapAdjustment[]): number {
  if (!Number.isFinite(requested) || requested <= 0) {
    throw Object.assign(new Error(`${field} must be a positive number`), { code: 'invalid_input' });
  }
  if (requested > max) {
    adjustments.push({ field, requested, applied: max });
    return max;
  }
  return requested;
}

/** Lowers any requested VU count, duration or rate to the hard cap and records the change. Never exceeds the caps. */
export function applyCaps(
  requested: { vus: number; duration_seconds: number; rps: number },
  caps: LoadCaps,
): AppliedLoad {
  const adjustments: CapAdjustment[] = [];
  return {
    vus: Math.round(clamp('vus', requested.vus, caps.max_vus, adjustments)),
    duration_seconds: clamp('duration_seconds', requested.duration_seconds, caps.max_duration_seconds, adjustments),
    rps: clamp('rps', requested.rps, caps.max_rps, adjustments),
    adjustments,
  };
}
