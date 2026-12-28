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

/** Give every finding of a round its own id. Ids that jurors reused become `<juror>:<id>`, then `<juror>:<id>#2` and so on. */
export function withUniqueIds(reviews: JurorReview[]): JurorReview[] {
  const ids = reviews.flatMap((r) => r.findings.map((f) => f.id));
  const reused = new Set(ids.filter((id, i) => ids.indexOf(id) !== i));
  if (reused.size === 0) return reviews;
  const taken = new Set(ids);
  const rename = (juror: string, id: string): string => {
    let next = `${juror}:${id}`;
    for (let n = 2; taken.has(next); n++) next = `${juror}:${id}#${n}`;
    taken.add(next);
    return next;
  };
  return reviews.map((r) => ({ ...r, findings: r.findings.map((f) => (reused.has(f.id) ? { ...f, id: rename(r.juror, f.id) } : f)) }));
}

export function sourceFindings(reviews: JurorReview[]): SourceFinding[] {
  return withUniqueIds(reviews).flatMap((r) => r.findings.map((f) => ({ ...f, juror: r.juror })));
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/[ \t\n\r\f\v\u00a0\u2028\u2029]+/g, ' ').trim();
}

/** One text restates the other when they are equal, or the shorter, of three words or more, is part of the longer. */
function sameText(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short === long || (short.split(' ').length >= 3 && long.includes(short));
}

const differ = (a?: string, b?: string) => a !== undefined && b !== undefined && normalize(a) !== normalize(b);

function similar(a: SourceFinding, b: SourceFinding): boolean {
  if (a.file !== b.file || Math.abs(a.line - b.line) > 5) return false;
  if (differ(a.rule, b.rule) || differ(a.change, b.change)) return false;
  // An owner's question and a defect are different things, even in the same words.
  if ((a.severity === 'owner-decision') !== (b.severity === 'owner-decision')) return false;
  return sameText(normalize(a.finding), normalize(b.finding));
}

/** Deterministic first cluster: same file, line within +/-5, and the same text. A shared line number alone is not enough. */
export function clusterFindings(sources: SourceFinding[]): string[][] {
  const groups: SourceFinding[][] = [];
  for (const src of sources) {
    const hit = groups.find((g) => g.every((other) => similar(src, other)));
    if (hit) hit.push(src);
    else groups.push([src]);
  }
  return groups.map((g) => g.map((s) => s.id));
}

export function highestSeverity(severities: Severity[]): Severity {
  return severities.reduce((best, s) => (SEVERITY_RANK[s] > SEVERITY_RANK[best] ? s : best));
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

/** Every distinct text, the most severe finding's first. Later ones say where they were raised. */
function joinTexts(members: SourceFinding[], textOf: (f: SourceFinding) => string | undefined): string | undefined {
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const m of members) {
    const text = textOf(m);
    if (text === undefined || seen.has(normalize(text))) continue;
    seen.add(normalize(text));
    parts.push(parts.length === 0 ? text : `Also at ${m.section ? `section ${m.section}` : `${m.file}:${m.line}`}: ${text}`);
  }
  return parts.length ? parts.join('\n') : undefined;
}

export function buildMerged(sources: SourceFinding[], groups: string[][]): MergedFinding[] {
  validateMerge(sources, groups);
  const byId = new Map(sources.map((s) => [s.id, s]));
  return groups.map((ids, i) => {
    const members = ids.map((id) => byId.get(id)!);
    const severity = highestSeverity(members.map((m) => m.severity));
    // Stable sort: the most severe finding leads and gives the merged finding its place.
    const ranked = [...members].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
    const lead = ranked[0]!;
    // rule, change and safe_placeholder come from one finding, so they stay a matching set.
    const ruled = ranked.find((m) => m.rule !== undefined) ?? ranked.find((m) => m.change !== undefined || m.safe_placeholder !== undefined) ?? lead;
    for (const m of members) {
      if (ruled.rule !== undefined && m.rule !== undefined && !differ(m.rule, ruled.rule) && differ(m.change, ruled.change)) {
        throw new MergeInvalidError(`findings ${ruled.id} and ${m.id} ask for different changes under one rule`);
      }
    }
    return {
      id: `m${i + 1}`,
      severity,
      file: lead.file,
      line: lead.line,
      finding: joinTexts(ranked, (m) => m.finding)!,
      suggested_fix: joinTexts(ranked, (m) => m.suggested_fix),
      rule: ruled.rule,
      change: ruled.change,
      safe_placeholder: ruled.safe_placeholder,
      source_ids: ids,
      raised_by: [...new Set(members.map((m) => m.juror))],
      section: lead.section,
    };
  });
}

/** What a voter or a later juror may see of a merged finding: no juror names and no source ids. */
/** A nit never blocks, so a list of nits alone is not voted on (process/quality-dial.md, step 4). */
export function needsVote(merged: MergedFinding[]): boolean {
  return merged.some((m) => m.severity !== 'nit');
}

export function voterList(merged: MergedFinding[]): VoterFinding[] {
  return merged.map(({ id, severity, file, line, finding, suggested_fix, rule, change, safe_placeholder, section }) => ({
    id, severity, file, line, finding, suggested_fix, rule, change, safe_placeholder, section,
  }));
}

export function mergeReviews(reviews: JurorReview[], groups?: string[][]): { merged: MergedFinding[]; voter_list: VoterFinding[] } {
  const sources = sourceFindings(reviews);
  const resolved = groups ?? clusterFindings(sources);
  const merged = buildMerged(sources, resolved);
  return { merged, voter_list: needsVote(merged) ? voterList(merged) : [] };
}
