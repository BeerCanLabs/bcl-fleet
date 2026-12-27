import { formatMarker, oneLine } from './marker.ts';
import { redactFindingText } from './secrets.ts';
import type { Ballot, Finding, JurorReview, MergedFinding, RoundArtifact, RoundKind, RoundOutcome, Vote } from './types.ts';

function locationOf(finding: { file: string; line: number; section?: string }): string {
  return oneLine(finding.section ? `section ${finding.section}` : `${finding.file}:${finding.line}`);
}

function textOf(finding: { finding: string; file: string; line: number; section?: string }): string {
  return oneLine(redactFindingText(finding.finding, finding.file, finding.line, finding.section));
}

export function lateBlockers(reviews: JurorReview[]): Finding[] {
  return reviews.flatMap((r) => r.late_blockers ?? []);
}

/** The report for people. Post it through withMarker, which escapes comment openers and adds the record. */
export function renderReport(input: {
  pr: number;
  head_sha: string;
  round: number;
  outcome: RoundOutcome;
  kind: RoundKind;
  reviews: JurorReview[];
  merged: MergedFinding[];
  ballots: Ballot[];
  send_backs: number;
  reason?: string;
  later_scope?: string;
}): string {
  const lines = [
    `## Round ${input.round} report`,
    '',
    `Head: \`${input.head_sha}\``,
    `Outcome: **${input.outcome}** (${input.kind})`,
    `Send-backs: ${input.send_backs}`,
  ];
  if (input.round > 1) {
    lines.push(input.later_scope ?? 'Scope: previous kept findings and only the lines changed since the last reviewed head.');
  }
  if (input.reason) lines.push(`Reason: ${oneLine(input.reason)}`);
  lines.push('', '### Pass 1 reviews', '');
  for (const review of input.reviews) {
    lines.push(`- ${review.juror} (${review.status}): ${review.findings.length} finding(s)`);
    for (const f of review.findings) {
      lines.push(`  - ${f.severity} ${locationOf(f)} — ${textOf(f)}`);
    }
  }
  if (input.kind === 'no_findings') {
    lines.push('', 'All juror reviews found nothing. No vote ran.');
  } else if (input.merged.length) {
    lines.push('', '### Merged findings', '');
    for (const m of input.merged) {
      const votes = input.ballots.flatMap((b) => b.votes.filter((v) => v.finding_id === m.id).map((v) => `${v.voter}=${v.vote}`));
      lines.push(`- ${m.id} ${m.severity} ${locationOf(m)} — ${textOf(m)}`);
      lines.push(`  - raised by: ${m.raised_by.join(', ')}`);
      lines.push(`  - votes: ${votes.join(', ') || 'none'}`);
      lines.push(`  - kept by: ${(m.kept_by ?? []).join(', ') || 'nobody'}`);
      if (m.open_question) lines.push(`  - open question for the owner (${m.open_question}); placeholder: ${oneLine(redactFindingText(m.safe_placeholder ?? 'TBD', m.file, m.line, m.section))}`);
    }
  }
  const late = input.reviews.flatMap((r) => (r.late_blockers ?? []).map((f) => `- ${r.juror}: ${locationOf(f)} — ${textOf(f)}`));
  if (late.length) {
    lines.push('', '### Late blockers', '', 'Found on lines this round did not change. Recorded for a person; not voted on and not counted as a send-back.', '', ...late);
  }
  return lines.join('\n');
}

export function openQuestions(merged: MergedFinding[]): number {
  return merged.filter((m) => m.open_question !== undefined).length;
}

export function renderMarker(artifact: RoundArtifact, reviews: JurorReview[], ballots: Ballot[]): string {
  const body = {
    v: 1,
    pr: artifact.pr,
    head_sha: artifact.head_sha,
    round: artifact.round,
    config_version: artifact.config_version,
    outcome: artifact.outcome,
    kind: artifact.kind,
    open_questions: openQuestions(artifact.merged),
    jurors: reviews.map((r) => ({ id: r.juror, pass: 1, status: r.status })),
    voters: ballots.map((b) => ({ id: b.voter, pass: 2, status: b.status })),
    kept: artifact.merged
      .filter((m) => m.open_question === undefined && (m.kept_by ?? []).length > 0 && (m.severity === 'blocker' || m.severity === 'bug'))
      .map((m) => ({ id: m.id, severity: m.severity, raised_by: m.raised_by, kept_by: m.kept_by ?? [] })),
    notes: artifact.merged.filter((m) => m.severity === 'nit').length,
    late_blockers: lateBlockers(reviews).length,
    send_backs: artifact.send_backs,
  };
  return formatMarker('fleet-verdict', body);
}

export function artifactOf(input: {
  pr: number;
  head_sha: string;
  round: number;
  config_version: number;
  outcome: RoundOutcome;
  kind: RoundKind;
  reviews: JurorReview[];
  merged: MergedFinding[];
  votes: Vote[];
  send_backs: number;
}): RoundArtifact {
  return {
    v: 1,
    pr: input.pr,
    head_sha: input.head_sha,
    round: input.round,
    config_version: input.config_version,
    outcome: input.outcome,
    kind: input.kind,
    reviews: input.reviews.map((r) => ({ juror: r.juror, findings: r.findings })),
    merged: input.merged,
    votes: input.votes,
    send_backs: input.send_backs,
  };
}
