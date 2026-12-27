import type { Ballot, MergedFinding, ReviewConfig, RoundOutcome, Vote } from '../../review/src/types.ts';

export function effectiveThreshold(config: ReviewConfig, severity: 'blocker' | 'bug', votesReceived: number): number {
  return Math.max(1, Math.min(config.keep_threshold[severity], votesReceived));
}

export function tallyVotes(
  merged: MergedFinding[],
  ballots: Ballot[],
  config: ReviewConfig,
  priorSendBacks: number,
): { outcome: RoundOutcome; kept: MergedFinding[]; send_backs: number; votes: Vote[]; open_questions: MergedFinding[] } {
  const usable = ballots.filter((b) => b.status === 'ok' || b.status === 'replaced');
  const votes = usable.flatMap((b) => b.votes);
  const kept: MergedFinding[] = [];
  const decided = merged.map((finding) => {
    const keptBy = usable.filter((b) => b.votes.some((v) => v.finding_id === finding.id && v.vote === 'keep')).map((b) => b.voter);
    const next = { ...finding, kept_by: keptBy };
    if (finding.severity === 'nit' || finding.severity === 'owner-decision') return next;
    const need = effectiveThreshold(config, finding.severity, usable.length);
    if (keptBy.length >= need) kept.push(next);
    return next;
  });
  const open_questions = decided.filter((f) => f.severity === 'owner-decision' && (f.kept_by ?? []).length > 0);
  if (kept.length === 0) {
    return { outcome: 'approve', kept: decided.filter((f) => (f.kept_by ?? []).length > 0 && f.severity === 'nit'), send_backs: priorSendBacks, votes, open_questions };
  }
  // max_retry_loops is the number of "send-backs to Cody before the PR is closed for a rethink" (process/tunables.md);
  // process/workflow.md step 12 closes it after that many. portal/src/review/loop.ts counts the same way.
  if (priorSendBacks >= config.max_retry_loops) {
    return { outcome: 'close_rethink', kept, send_backs: priorSendBacks, votes, open_questions };
  }
  return { outcome: 'send_back', kept, send_backs: priorSendBacks + 1, votes, open_questions };
}
