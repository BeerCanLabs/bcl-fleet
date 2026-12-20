import type { ChangedLine, Finding, MergedFinding, Severity } from './types.ts';

const SEVERITIES: Severity[] = ['blocker', 'bug', 'nit'];

export class FindingParseError extends Error {
  readonly code = 'model_reply_invalid';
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
    suggested_fix: typeof o.suggested_fix === 'string' ? o.suggested_fix : undefined,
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
    suggested_fix: typeof o.suggested_fix === 'string' ? o.suggested_fix : undefined,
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
