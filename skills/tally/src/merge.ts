import { SEVERITY_RANK, type Finding, type JurorReview, type MergedFinding, type Severity, type VoterFinding } from '../../review/src/types.ts';

export class MergeInvalidError extends Error {
  readonly code = 'merge_invalid';
  constructor(message: string) {
    super(message);
  }
}

export interface SourceFinding extends Finding {
  juror: string;
}

export function sourceFindings(reviews: JurorReview[]): SourceFinding[] {
  return reviews.flatMap((r) => r.findings.map((f) => ({ ...f, juror: r.juror })));
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function similar(a: SourceFinding, b: SourceFinding): boolean {
  if (a.file !== b.file) return false;
  if (Math.abs(a.line - b.line) > 5) return false;
  const na = normalize(a.finding);
  const nb = normalize(b.finding);
  return na === nb || na.includes(nb) || nb.includes(na) || a.line === b.line;
}

/** Deterministic first cluster: same file, line within +/-5, similar text. */
export function clusterFindings(sources: SourceFinding[]): string[][] {
  const groups: SourceFinding[][] = [];
  for (const src of sources) {
    const hit = groups.find((g) => g.some((other) => similar(src, other)));
    if (hit) hit.push(src);
    else groups.push([src]);
  }
  return groups.map((g) => g.map((s) => s.id));
}

export function majoritySeverity(severities: Severity[]): Severity {
  const counts: Record<Severity, number> = { blocker: 0, bug: 0, nit: 0 };
  for (const s of severities) counts[s] += 1;
  let best: Severity = 'nit';
  let bestCount = -1;
  for (const s of ['blocker', 'bug', 'nit'] as Severity[]) {
    if (counts[s] > bestCount || (counts[s] === bestCount && SEVERITY_RANK[s] > SEVERITY_RANK[best])) {
      best = s;
      bestCount = counts[s];
    }
  }
  return best;
}

export function validateMerge(sources: SourceFinding[], groups: string[][]): void {
  const expected = new Set(sources.map((s) => s.id));
  if (expected.size !== sources.length) throw new MergeInvalidError('duplicate source finding id');
  const seen = new Set<string>();
  for (const group of groups) {
    if (group.length === 0) throw new MergeInvalidError('merged finding lacks a source');
    for (const id of group) {
      if (!expected.has(id)) throw new MergeInvalidError(`merged finding invents source ${id}`);
      if (seen.has(id)) throw new MergeInvalidError(`finding ${id} placed in two merged findings`);
      seen.add(id);
    }
  }
  for (const id of expected) {
    if (!seen.has(id)) throw new MergeInvalidError(`finding ${id} dropped from the merged list`);
  }
}

export function buildMerged(sources: SourceFinding[], groups: string[][]): MergedFinding[] {
  validateMerge(sources, groups);
  const byId = new Map(sources.map((s) => [s.id, s]));
  return groups.map((ids, i) => {
    const members = ids.map((id) => byId.get(id)!);
    const first = members[0]!;
    const raised = [...new Set(members.map((m) => m.juror))];
    return {
      id: `m${i + 1}`,
      severity: majoritySeverity(members.map((m) => m.severity)),
      file: first.file,
      line: Math.min(...members.map((m) => m.line)),
      finding: first.finding,
      suggested_fix: first.suggested_fix,
      source_ids: ids,
      raised_by: raised,
      section: first.section,
    };
  });
}

export function voterList(merged: MergedFinding[]): VoterFinding[] {
  return merged.map(({ id, severity, file, line, finding, suggested_fix, section }) => ({
    id, severity, file, line, finding, suggested_fix, section,
  }));
}

export function mergeReviews(reviews: JurorReview[], groups?: string[][]): { merged: MergedFinding[]; voter_list: VoterFinding[] } {
  const sources = sourceFindings(reviews);
  const resolved = groups ?? clusterFindings(sources);
  const merged = buildMerged(sources, resolved);
  return { merged, voter_list: voterList(merged) };
}
