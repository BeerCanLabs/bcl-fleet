import { redactFindingText } from './secrets.ts';
import type { Ballot, JurorReview, MergedFinding, RoundArtifact, RoundKind, RoundOutcome, Vote } from './types.ts';

function locationOf(finding: { file: string; line: number; section?: string }): string {
  return finding.section ? `section ${finding.section}` : `${finding.file}:${finding.line}`;
}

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
  if (input.reason) lines.push(`Reason: ${input.reason}`);
  lines.push('', '### Pass 1 reviews', '');
  for (const review of input.reviews) {
    lines.push(`- ${review.juror} (${review.status}): ${review.findings.length} finding(s)`);
    for (const f of review.findings) {
      lines.push(`  - ${f.severity} ${locationOf(f)} — ${redactFindingText(f.finding, f.file, f.line, f.section)}`);
    }
  }
  if (input.kind === 'no_findings') {
    lines.push('', 'All juror reviews found nothing. No vote ran.');
  } else if (input.merged.length) {
    lines.push('', '### Merged findings', '');
    for (const m of input.merged) {
      const votes = input.ballots.flatMap((b) => b.votes.filter((v) => v.finding_id === m.id).map((v) => `${v.voter}=${v.vote}`));
      lines.push(`- ${m.id} ${m.severity} ${locationOf(m)} — ${redactFindingText(m.finding, m.file, m.line, m.section)}`);
      lines.push(`  - raised by: ${m.raised_by.join(', ')}`);
      lines.push(`  - votes: ${votes.join(', ') || 'none'}`);
      lines.push(`  - kept by: ${(m.kept_by ?? []).join(', ') || 'nobody'}`);
    }
  }
  return lines.join('\n');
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
    jurors: reviews.map((r) => ({ id: r.juror, pass: 1, status: r.status })),
    voters: ballots.map((b) => ({ id: b.voter, pass: 2, status: b.status })),
    kept: artifact.merged
      .filter((m) => (m.kept_by ?? []).length > 0 && m.severity !== 'nit')
      .map((m) => ({ id: m.id, severity: m.severity, raised_by: m.raised_by, kept_by: m.kept_by ?? [] })),
    notes: artifact.merged.filter((m) => m.severity === 'nit').length,
    send_backs: artifact.send_backs,
  };
  return `<!-- fleet-verdict ${JSON.stringify(body)} -->`;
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
