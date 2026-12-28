import { createHash } from 'node:crypto';
import { oneLine } from './marker.ts';
import type { JurorReview, LateBlocker, MergedFinding, PriorLateBlocker } from './types.ts';

/** The same blocker at the same place has the same id in every round, so one acceptance by a person covers it. */
export function lateId(f: Pick<PriorLateBlocker, 'file' | 'line' | 'finding'>): string {
  return createHash('sha256').update(`${f.file}\n${f.line}\n${oneLine(f.finding)}`, 'utf8').digest('hex').slice(0, 12);
}

/** The id of one from an earlier round. One the tally had to shorten keeps the id its full text gave it. */
function priorId(f: PriorLateBlocker): string {
  const told = (f as { id?: unknown }).id;
  return f.finding.endsWith(' [...]') && typeof told === 'string' && /^[0-9a-f]{12}$/.test(told) ? told : lateId(f);
}

/**
 * The late blockers of this head, each once: this round's, and those an earlier round found on the same head. One found
 * on another head went back to Cody with the kept findings, so this round's jurors check the fix.
 */
export function lateList(reviews: JurorReview[], head_sha: string, prior: PriorLateBlocker[] = [], accepted: string[] = []): LateBlocker[] {
  const found = [
    ...reviews.flatMap((r) => (r.late_blockers ?? []).map((f) => ({ f: { ...f, head_sha } as PriorLateBlocker, from: r.juror, id: lateId({ ...f, head_sha } as PriorLateBlocker) }))),
    ...prior.filter((f) => f.head_sha === head_sha).map((f) => ({ f, from: 'an earlier round', id: priorId(f) })),
  ];
  const dropped = new Set(prior.filter((f) => f.head_sha === head_sha && f.dropped).map(priorId));
  const out = new Map<string, LateBlocker>();
  for (const { f, from, id } of found) {
    if (out.has(id)) continue;
    const said = Object.fromEntries((['suggested_fix', 'rule', 'change', 'safe_placeholder', 'section'] as const).filter((k) => f[k] !== undefined).map((k) => [k, f[k]]));
    out.set(id, { id, file: f.file, line: f.line, finding: f.finding, ...said, head_sha, raised_by: from, open: !accepted.includes(id) && !dropped.has(id), ...(dropped.has(id) && !accepted.includes(id) ? { dropped: true as const } : {}) });
  }
  return [...out.values()];
}

/** The open ones as findings for the tally: the same send-back, limit and owner questions as any kept blocker. */
export function lateAsKept(late: LateBlocker[]): MergedFinding[] {
  return late.filter((f) => f.open).map(({ head_sha: _head, open: _open, raised_by, ...f }) => ({ ...f, severity: 'blocker' as const, source_ids: [], raised_by: [raised_by], late: true as const }));
}
