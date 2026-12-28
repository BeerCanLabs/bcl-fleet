import { HEAD_SHA, readMarker } from './marker.ts';

export interface VerdictMarker {
  v: number;
  pr: number;
  head_sha: string;
  outcome: string;
  kind?: string;
  late_blockers?: number;
  round?: number;
  /** What the jury kept, each with its place. */
  kept?: unknown[];
}

/** The verdict record of a round report. Null unless it is the only fleet record and alone on the last line. */
export function parseMarker(text: string): VerdictMarker | null {
  const raw = readMarker(text, 'fleet-verdict');
  if (!raw || !Number.isInteger(raw.pr) || (raw.pr as number) < 1) return null;
  if (typeof raw.head_sha !== 'string' || !HEAD_SHA.test(raw.head_sha) || typeof raw.outcome !== 'string') return null;
  return raw as unknown as VerdictMarker;
}

/** Merge gate for the jury path: approve on the current head of this pull request, from the Rev identity, with a clean round. */
export function acceptApproval(input: {
  comment: string;
  pr: number;
  head_sha: string;
  author: string;
  rev_identity: string;
  ci_green: boolean;
}): { ok: boolean; reason?: string } {
  if (input.author !== input.rev_identity) return { ok: false, reason: 'approval is not from the Rev identity' };
  const marker = parseMarker(input.comment);
  if (!marker) return { ok: false, reason: 'the comment does not end with exactly one fleet-verdict marker' };
  if (marker.pr !== input.pr) return { ok: false, reason: 'marker is for another pull request' };
  if (marker.head_sha !== input.head_sha) return { ok: false, reason: 'approval is not on the current head' };
  if (marker.outcome !== 'approve') return { ok: false, reason: `outcome is ${marker.outcome}` };
  if (marker.kind !== 'no_findings' && marker.kind !== 'tally') return { ok: false, reason: 'clean round kind missing' };
  if (marker.late_blockers) return { ok: false, reason: 'a late blocker is not fixed' };
  if (!input.ci_green) return { ok: false, reason: 'required checks are not green' };
  return { ok: true };
}
