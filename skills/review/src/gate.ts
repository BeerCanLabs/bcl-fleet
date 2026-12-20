export interface VerdictMarker {
  v: number;
  pr: number;
  head_sha: string;
  outcome: string;
  kind?: string;
}

const MARKER = /<!-- fleet-verdict (\{.*\}) -->/;

export function parseMarker(text: string): VerdictMarker | null {
  const m = text.match(MARKER);
  if (!m?.[1]) return null;
  try {
    return JSON.parse(m[1]) as VerdictMarker;
  } catch {
    return null;
  }
}

/** Merge gate: Rev identity, current head, approve, and a clean kind of either no_findings or tally. */
export function acceptApproval(input: {
  comment: string;
  head_sha: string;
  author: string;
  rev_identity: string;
  ci_green: boolean;
}): { ok: boolean; reason?: string } {
  if (input.author !== input.rev_identity) return { ok: false, reason: 'approval is not from the Rev identity' };
  if (!input.ci_green) return { ok: false, reason: 'required checks are not green' };
  const marker = parseMarker(input.comment);
  if (!marker) return { ok: false, reason: 'missing fleet-verdict marker' };
  if (marker.head_sha !== input.head_sha) return { ok: false, reason: 'approval is not on the current head' };
  if (marker.outcome !== 'approve') return { ok: false, reason: `outcome is ${marker.outcome}` };
  if (marker.kind !== 'no_findings' && marker.kind !== 'tally') return { ok: false, reason: 'clean round kind missing' };
  return { ok: true };
}
