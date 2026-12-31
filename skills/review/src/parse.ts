import type { ChangedLine, Finding, MergedFinding, Severity, Vote } from './types.ts';

const SEVERITIES: Severity[] = ['blocker', 'bug', 'nit', 'owner-decision'];

export class FindingParseError extends Error {
  readonly code = 'model_reply_invalid';
}

function optionalFields(o: Record<string, unknown>): Pick<Finding, 'suggested_fix' | 'rule' | 'change' | 'safe_placeholder'> {
  const text = (key: string) => (typeof o[key] === 'string' && (o[key] as string).trim() ? (o[key] as string).trim() : undefined);
  const out: Pick<Finding, 'suggested_fix' | 'rule' | 'change' | 'safe_placeholder'> = {
    suggested_fix: typeof o.suggested_fix === 'string' ? o.suggested_fix : undefined,
  };
  for (const key of ['rule', 'change', 'safe_placeholder'] as const) {
    const value = text(key);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function asFinding(raw: unknown, index: number, juror: string): Finding {
  if (!raw || typeof raw !== 'object') throw new FindingParseError(`finding ${index} is not an object`);
  const o = raw as Record<string, unknown>;
  const severity = o.severity;
  if (!SEVERITIES.includes(severity as Severity)) throw new FindingParseError(`finding ${index} has no single severity`);
  if (typeof o.file !== 'string' || !o.file) throw new FindingParseError(`finding ${index} missing file`);
  if (!Number.isInteger(o.line) || (o.line as number) < 1) throw new FindingParseError(`finding ${index} missing line`);
  if (typeof o.finding !== 'string' || !o.finding.trim()) throw new FindingParseError(`finding ${index} missing text`);
  return {
    id: typeof o.id === 'string' && o.id ? o.id : `${juror}-${index + 1}`,
    severity: severity as Severity,
    file: o.file,
    line: o.line as number,
    finding: o.finding,
    ...optionalFields(o),
  };
}

export function parseFindings(reply: unknown, juror: string, changedFiles: string[]): Finding[] {
  const list = Array.isArray(reply) ? reply : (reply && typeof reply === 'object' && Array.isArray((reply as { findings?: unknown }).findings) ? (reply as { findings: unknown[] }).findings : null);
  if (!list) throw new FindingParseError('reply is not a findings list');
  const allowed = new Set(changedFiles);
  return list.map((raw, i) => {
    const f = asFinding(raw, i, juror);
    if (!allowed.has(f.file)) throw new FindingParseError(`finding ${f.id} is not on a changed file`);
    return f;
  });
}

function asTicketFinding(raw: unknown, index: number, juror: string, sections: string[]): Finding {
  if (!raw || typeof raw !== 'object') throw new FindingParseError(`finding ${index} is not an object`);
  const o = raw as Record<string, unknown>;
  const severity = o.severity;
  if (!SEVERITIES.includes(severity as Severity)) throw new FindingParseError(`finding ${index} has no single severity`);
  if (typeof o.section !== 'string' || !o.section.trim()) throw new FindingParseError(`finding ${index} missing section`);
  const section = o.section.trim();
  if (!sections.includes(section)) throw new FindingParseError(`finding ${index} names a section the ticket does not have`);
  if (typeof o.finding !== 'string' || !o.finding.trim()) throw new FindingParseError(`finding ${index} missing text`);
  return {
    id: typeof o.id === 'string' && o.id ? o.id : `${juror}-${index + 1}`,
    severity: severity as Severity,
    file: section,
    line: 1,
    section,
    finding: o.finding,
    ...optionalFields(o),
  };
}

/** Parse juror findings on a ticket. Each finding names one existing section and one severity. */
export function parseTicketFindings(reply: unknown, juror: string, sections: string[]): Finding[] {
  const list = Array.isArray(reply) ? reply : (reply && typeof reply === 'object' && Array.isArray((reply as { findings?: unknown }).findings) ? (reply as { findings: unknown[] }).findings : null);
  if (!list) throw new FindingParseError('reply is not a findings list');
  return list.map((raw, i) => asTicketFinding(raw, i, juror, sections));
}

function lineChanged(changed: ChangedLine[], file: string, line: number): boolean {
  return changed.some((c) => c.file === file && Math.abs(c.line - line) <= 0);
}

function matchesKept(finding: Finding, kept: MergedFinding[]): boolean {
  if (finding.section) return kept.some((k) => (k.section ?? k.file) === finding.section);
  return kept.some((k) => k.file === finding.file && Math.abs(k.line - finding.line) <= 5);
}

/** Later rounds refuse a new finding on an unchanged line unless it is a previous kept finding still present. */
export function scopeFindings(findings: Finding[], round: number, changed: ChangedLine[], previousKept: MergedFinding[]): Finding[] {
  if (round <= 1) return findings;
  return findings.filter((f) => lineChanged(changed, f.file, f.line) || matchesKept(f, previousKept));
}

export function refuseOutOfScope(findings: Finding[], round: number, changed: ChangedLine[], previousKept: MergedFinding[]): Finding[] {
  if (round <= 1) return findings;
  for (const f of findings) {
    if (!lineChanged(changed, f.file, f.line) && !matchesKept(f, previousKept)) {
      throw new FindingParseError(`finding_out_of_scope: ${f.file}:${f.line}`);
    }
  }
  return findings;
}

/**
 * Scope of a later round. A blocker on an unchanged line is set apart so it is recorded without failing the round; the
 * rubric still refuses every other new finding there.
 */
export function scopeLaterRound(findings: Finding[], round: number, changed: ChangedLine[], previousKept: MergedFinding[]): { findings: Finding[]; late_blockers: Finding[] } {
  if (round <= 1) return { findings, late_blockers: [] };
  const late = new Set(findings.filter((f) => f.severity === 'blocker' && !lineChanged(changed, f.file, f.line) && !matchesKept(f, previousKept)));
  return {
    findings: refuseOutOfScope(findings.filter((f) => !late.has(f)), round, changed, previousKept),
    late_blockers: [...late],
  };
}

/** One voter's ballot: exactly one keep or drop for every merged finding. */
export function parseBallot(reply: unknown, voter: string, mergedIds: string[]): Vote[] {
  const list = Array.isArray(reply) ? reply : (reply && typeof reply === 'object' && Array.isArray((reply as { votes?: unknown }).votes) ? (reply as { votes: unknown[] }).votes : null);
  if (!list) throw new Error('vote reply is not a list');
  const seen = new Set<string>();
  const votes = list.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('vote is not an object');
    const o = { ...(raw as Record<string, unknown>) };
    if (o.vote == null && typeof o.keep === 'boolean') o.vote = o.keep ? 'keep' : 'drop';
    else if (typeof o.keep === 'boolean' && o.keep !== (o.vote === 'keep')) throw new Error('vote says keep and drop');
    if (typeof o.finding_id !== 'string' || (o.vote !== 'keep' && o.vote !== 'drop')) throw new Error('vote missing finding_id or vote');
    if (!mergedIds.includes(o.finding_id)) throw new Error(`vote names unknown finding ${o.finding_id}`);
    if (seen.has(o.finding_id)) throw new Error(`ballot votes twice on ${o.finding_id}`);
    seen.add(o.finding_id);
    return { voter, finding_id: o.finding_id, vote: o.vote as 'keep' | 'drop' };
  });
  for (const id of mergedIds) {
    if (!seen.has(id)) throw new Error(`ballot missing vote for ${id}`);
  }
  return votes;
}
