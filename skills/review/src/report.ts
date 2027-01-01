import { needsVote } from '../../tally/src/merge.ts';
import { formatMarker, oneLine } from './marker.ts';
import { redactFindingText } from './secrets.ts';
import type { Ballot, Finding, JurorReview, LateBlocker, MergedFinding, PriorQuestion, RoundArtifact, RoundKind, RoundOutcome, Vote } from './types.ts';

function locationOf(finding: { file: string; line: number; section?: string }): string {
  return oneLine(finding.section ? `section ${finding.section}` : `${finding.file}:${finding.line}`);
}

function textOf(finding: { finding: string; file: string; line: number; section?: string }): string {
  return oneLine(redactFindingText(finding.finding, finding.file, finding.line, finding.section));
}

export function lateBlockers(reviews: JurorReview[]): Finding[] {
  return reviews.flatMap((r) => r.late_blockers ?? []);
}

/** Earlier questions this round did not raise again, so the pull request still shows them. */
export function carriedQuestions(prior: PriorQuestion[], merged: MergedFinding[]): PriorQuestion[] {
  const raised = merged.filter((m) => m.open_question !== undefined);
  return prior.filter((q) => !raised.some((m) => m.file === q.file && (q.rule ? m.rule === q.rule : m.finding === q.finding)));
}

/**
 * A late blocker has its own part of the report, unless it became a question for the owner. That part shows no votes for an
 * epic (a round without `late`), so one the jury voted on is listed too.
 */
const listedIn = (round: { late?: LateBlocker[]; ballots: Ballot[] }) => (m: MergedFinding): boolean =>
  !m.late || m.open_question !== undefined || (round.late === undefined && round.ballots.some((b) => b.votes.some((v) => v.finding_id === m.id)));

const STORY_STOPS = 'The story stops here: it reached the limit of failed attempts. A comment from someone on the team, or telling Flo to go, starts it again with a fresh count.';
export const EPIC_STOPS = 'The epic is held for a person: it reached the limit of failed attempts. A comment from someone on the team, or telling Flo to go, starts it again with a fresh count.';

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
  max_retry_loops: number;
  reason?: string;
  later_scope?: string;
  /** Said when this round was the last attempt. */
  stops?: string;
  /** Pull request rounds only: late blockers of this head, and the questions earlier rounds left open. */
  late?: LateBlocker[];
  carried?: PriorQuestion[];
}): string {
  const lines = [
    `## Round ${input.round} report`,
    '',
    `Head: \`${input.head_sha}\``,
    `Outcome: **${input.outcome}** (${input.kind})`,
    `Failed attempts: ${input.send_backs} of ${input.max_retry_loops}`,
  ];
  if (input.round > 1) {
    lines.push(input.later_scope ?? 'Scope: previous kept findings and only the lines changed since the last reviewed head.');
  }
  if (input.reason) lines.push(`Reason: ${oneLine(input.reason)}`);
  if ((input.outcome === 'close_rethink' || input.outcome === 'review_error') && input.send_backs >= input.max_retry_loops) lines.push(input.stops ?? STORY_STOPS);
  const listed = listedIn(input);
  lines.push('', '### Pass 1 reviews', '');
  for (const review of input.reviews) {
    lines.push(`- ${review.juror} (${review.status}): ${review.findings.length} finding(s)`);
    for (const f of review.findings) {
      lines.push(`  - ${f.severity} ${locationOf(f)} — ${textOf(f)}`);
    }
  }
  if (input.kind === 'no_findings') {
    lines.push('', 'All juror reviews found nothing. No vote ran.');
  } else if (input.merged.some(listed)) {
    lines.push('', '### Merged findings', '');
    if (input.kind === 'tally' && !input.ballots.length && !needsVote(input.merged)) lines.push('Only nits remained. No vote ran.', '');
    for (const m of input.merged.filter(listed)) {
      const votes = input.ballots.flatMap((b) => b.votes.filter((v) => v.finding_id === m.id).map((v) => `${v.voter}=${v.vote}`));
      lines.push(`- ${m.id} ${m.severity} ${locationOf(m)} — ${textOf(m)}`);
      lines.push(`  - raised by: ${m.raised_by.join(', ')}`);
      lines.push(`  - votes: ${votes.join(', ') || 'none'}`);
      lines.push(`  - kept by: ${(m.kept_by ?? []).join(', ') || 'nobody'}`);
      if (m.open_question) lines.push(`  - open question for the owner (${m.open_question}); placeholder: ${oneLine(redactFindingText(m.safe_placeholder ?? 'TBD', m.file, m.line, m.section))}`);
    }
  }
  if (input.carried?.length) {
    lines.push('', '### Open questions from earlier rounds', '', 'The owner has not answered these yet. They never send back and never block merge.', '');
    for (const q of input.carried) {
      const at = { file: q.file, line: q.line ?? 1 };
      const place = oneLine(q.line ? `${q.file}:${q.line}` : q.file);
      const said = q.finding ? ` — ${textOf({ ...at, finding: q.finding })}` : '';
      lines.push(`- ${place}${q.rule ? ` (${oneLine(q.rule)})` : ''}${said}; placeholder: ${textOf({ ...at, finding: q.safe_placeholder ?? 'TBD' })}`);
    }
  }
  if (input.late) {
    if (input.late.length) {
      lines.push('', '### Late blockers', '', 'Found on lines the round did not change, so not voted on. An open one sends the pull request back to Cody like any kept blocker. A person who may write to the repo can comment `late blocker: accept` instead; nothing waits for that. On the last attempt the jury votes on it, and only a kept one closes the pull request.', '');
      for (const f of input.late) lines.push(`- ${f.id} (${f.open ? 'open' : f.dropped ? 'not kept by the vote' : 'accepted'}) ${f.raised_by}: ${locationOf(f)} — ${textOf(f)}`);
    }
    return lines.join('\n');
  }
  const late = input.reviews.flatMap((r) => (r.late_blockers ?? []).map((f) => `- ${r.juror}: ${locationOf(f)} — ${textOf(f)}`));
  if (late.length) {
    lines.push('', '### Late blockers', '', 'Found in sections this round did not change. Each sends the epic back to Archie like a kept finding, without a vote. On the last attempt the jury votes on it, and only a kept one holds the epic for a person.', '', ...late);
  }
  return lines.join('\n');
}

export function openQuestions(merged: MergedFinding[]): number {
  return merged.filter((m) => m.open_question !== undefined).length;
}

export function renderMarker(artifact: RoundArtifact, reviews: JurorReview[], ballots: Ballot[], late: LateBlocker[] = [], carried: PriorQuestion[] = []): string {
  const body = {
    v: 1,
    pr: artifact.pr,
    head_sha: artifact.head_sha,
    round: artifact.round,
    config_version: artifact.config_version,
    outcome: artifact.outcome,
    kind: artifact.kind,
    open_questions: openQuestions(artifact.merged) + carried.length,
    jurors: reviews.map((r) => ({ id: r.juror, pass: 1, status: r.status })),
    voters: ballots.map((b) => ({ id: b.voter, pass: 2, status: b.status })),
    kept: artifact.merged
      .filter((m) => !m.late && m.open_question === undefined && (m.kept_by ?? []).length > 0 && (m.severity === 'blocker' || m.severity === 'bug'))
      .map((m) => ({ id: m.id, severity: m.severity, raised_by: m.raised_by, kept_by: m.kept_by ?? [] })),
    notes: artifact.merged.filter((m) => m.severity === 'nit').length,
    late_blockers: late.filter((f) => f.open).length,
    late_blocker_ids: late.filter((f) => !f.dropped).map((f) => f.id),
    dropped_late_blocker_ids: late.filter((f) => f.dropped).map((f) => f.id),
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
