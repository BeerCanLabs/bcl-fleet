import { contradicts, safePlaceholder } from '../../../portal/src/review/loop.ts';
import type { Ballot, MergedFinding, PriorQuestion, ReviewConfig, RoundOutcome, Vote } from '../../review/src/types.ts';

export function effectiveThreshold(config: ReviewConfig, severity: 'blocker' | 'bug', votesReceived: number): number {
  return Math.max(1, Math.min(config.keep_threshold[severity], votesReceived));
}

/** Whether one more failure stops the story. `priorSendBacks` is its failed attempts so far, of every kind (process/review-loop.md). */
export function lastAttempt(config: ReviewConfig, priorSendBacks: number): boolean {
  return priorSendBacks + 1 >= config.max_retry_loops;
}

/** On the last attempt a kept blocker closes the pull request, so the jury votes on one found late (process/severity-rubric.md). */
export function lateNeedsVote(config: ReviewConfig, priorSendBacks: number): boolean {
  return lastAttempt(config, priorSendBacks);
}

export function tallyVotes(
  merged: MergedFinding[],
  ballots: Ballot[],
  config: ReviewConfig,
  priorSendBacks: number,
  /** What the last round kept, and the questions already open. Epic rounds pass neither: the rule is for pull requests. */
  earlier: { previous_kept?: MergedFinding[]; prior_open_questions?: PriorQuestion[] } = {},
): { outcome: RoundOutcome; kept: MergedFinding[]; send_backs: number; votes: Vote[]; open_questions: MergedFinding[]; merged: MergedFinding[] } {
  const usable = ballots.filter((b) => b.status === 'ok' || b.status === 'replaced');
  const votes = usable.flatMap((b) => b.votes);
  const kept: MergedFinding[] = [];
  const decided = merged.map((finding) => {
    const keptBy = usable.filter((b) => b.votes.some((v) => v.finding_id === finding.id && v.vote === 'keep')).map((b) => b.voter);
    const next: MergedFinding = { ...finding, kept_by: keptBy };
    const ask = (why: MergedFinding['open_question'], prior?: MergedFinding): MergedFinding => ({
      ...next, open_question: why, safe_placeholder: safePlaceholder({ ...finding, safe_placeholder: finding.safe_placeholder ?? prior?.safe_placeholder }),
    });
    if (finding.severity === 'nit') return next;
    if (finding.severity === 'owner-decision') return keptBy.length ? ask('owner-decision') : next;
    const need = effectiveThreshold(config, finding.severity, usable.length);
    // A blocker found late sends the pull request back without a vote, but closes it only when the jury keeps it.
    if (!(finding.late && !lateNeedsVote(config, priorSendBacks)) && keptBy.length < need) return next;
    // process/review-loop.md: no send-back for a question that is open, or for the opposite of the last round's change.
    if (earlier.prior_open_questions?.some((q) => q.rule && q.file === finding.file && q.rule === finding.rule)) return ask('already-open');
    const prior = earlier.previous_kept?.find((p) => contradicts(p, finding) || contradicts(finding, p));
    if (prior) return ask('contradiction', prior);
    kept.push(next);
    return next;
  });
  const open_questions = decided.filter((f) => f.open_question !== undefined);
  if (kept.length === 0) {
    return { outcome: 'approve', kept: decided.filter((f) => (f.kept_by ?? []).length > 0 && f.severity === 'nit'), send_backs: priorSendBacks, votes, open_questions, merged: decided };
  }
  // The last of max_retry_loops failed attempts closes it (process/tunables.md, process/workflow.md step 12).
  // portal/src/review/loop.ts counts the same way.
  return { outcome: lastAttempt(config, priorSendBacks) ? 'close_rethink' : 'send_back', kept, send_backs: priorSendBacks + 1, votes, open_questions, merged: decided };
}
