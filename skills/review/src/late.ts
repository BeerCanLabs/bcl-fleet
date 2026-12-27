import { createHash } from 'node:crypto';
import { oneLine } from './marker.ts';
import type { JurorReview, LateBlocker, PriorLateBlocker } from './types.ts';

/** The same blocker at the same place has the same id in every round, so one decision by a person covers it. */
export function lateId(f: PriorLateBlocker): string {
  return createHash('sha256').update(`${f.file}\n${f.line}\n${oneLine(f.finding)}`, 'utf8').digest('hex').slice(0, 12);
}

/** This round's late blockers and the earlier rounds', each once. `decided` names those a person has decided on. */
export function lateList(reviews: JurorReview[], prior: PriorLateBlocker[] = [], decided: string[] = []): LateBlocker[] {
  const found = [
    ...reviews.flatMap((r) => (r.late_blockers ?? []).map((f) => ({ f: f as PriorLateBlocker, from: r.juror }))),
    ...prior.map((f) => ({ f, from: 'an earlier round' })),
  ];
  const out = new Map<string, LateBlocker>();
  for (const { f, from } of found) {
    const id = lateId(f);
    if (!out.has(id)) out.set(id, { id, file: f.file, line: f.line, finding: f.finding, raised_by: from, open: !decided.includes(id) });
  }
  return [...out.values()];
}
