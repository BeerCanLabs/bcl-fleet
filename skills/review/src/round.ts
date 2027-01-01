import { mergeReviews, MergeInvalidError, needsVote, voterList, withUniqueIds } from '../../tally/src/merge.ts';
import { effectiveThreshold, lateNeedsVote, tallyVotes } from '../../tally/src/tally.ts';
import { parseFindings, parseBallot, scopeLaterRound } from './parse.ts';
import { answered, fillPanel } from './panel.ts';
import { withMarker } from './marker.ts';
import { artifactOf, carriedQuestions, renderMarker, renderReport } from './report.ts';
import { lateAsKept, lateList } from './late.ts';
import { buildReviewTask, buildVoteTask } from './task.ts';
import type {
  Ballot,
  Finding,
  JurorReview,
  MergedFinding,
  ReviewTask,
  RoundInput,
  RoundArtifact,
  RoundRecord,
  RoundResult,
  VoteTask,
} from './types.ts';

export interface JurorRuntime {
  models: string[];
  /** `signal` aborts when review.juror_timeout_seconds runs out; stop the call then. */
  review(task: ReviewTask, model: string, signal?: AbortSignal): Promise<unknown>;
  vote(task: VoteTask, model: string, signal?: AbortSignal): Promise<unknown>;
  mergeGroups?(reviews: JurorReview[]): Promise<string[][] | undefined>;
}

const CHECKS_NOT_GREEN = 'required checks are not green';

async function mergeWithRetry(reviews: JurorReview[], runtime: JurorRuntime): Promise<MergedFinding[]> {
  const attempt = async () => {
    const groups = runtime.mergeGroups ? await runtime.mergeGroups(reviews) : undefined;
    return mergeReviews(reviews, groups).merged;
  };
  try {
    return await attempt();
  } catch (err) {
    if (!(err instanceof MergeInvalidError) && !(err instanceof Error)) throw err;
    try {
      return await attempt();
    } catch (again) {
      throw new MergeInvalidError(again instanceof Error ? again.message : 'merge failed');
    }
  }
}

function lateOf(input: RoundInput, record: RoundRecord) {
  return lateList(record.reviews, input.head_sha, input.prior_late_blockers, input.accepted_late_blockers);
}

/** Counts the votes. An open late blocker is kept without one, unless the round is at its limit. */
function count(input: RoundInput, record: RoundRecord): RoundResult {
  const tallied = tallyVotes([...record.merged.filter((m) => !m.late), ...lateAsKept(lateOf(input, record))], record.ballots, input.config, input.prior_send_backs, {
    previous_kept: input.previous_kept, prior_open_questions: input.prior_open_questions,
  });
  const kind = 'tally';
  const artifact = artifactOf({
    pr: input.pr, head_sha: input.head_sha, round: input.round, config_version: input.config_version,
    outcome: tallied.outcome, kind, reviews: record.reviews, merged: tallied.merged, votes: tallied.votes, send_backs: tallied.send_backs,
  });
  return {
    kind,
    record: { ...record, merged: tallied.merged, stage: 'done' },
    ...write(input, record, artifact, record.ballots),
    send_backs: tallied.send_backs,
    kept: tallied.kept,
    open_questions: tallied.open_questions,
  };
}

/** The report and its record, with what earlier rounds left open. */
function write(input: RoundInput, record: RoundRecord, artifact: RoundArtifact, ballots: Ballot[], reason?: string) {
  // One that the tally made an owner question is on that list instead, and holds nothing (process/review-loop.md).
  const asked = new Set(artifact.merged.filter((m) => m.late && m.open_question !== undefined).map((m) => m.id));
  // Voted on and not kept: only a full vote on the last attempt can do that.
  const voted = artifact.outcome !== 'review_error' && lateNeedsVote(input.config, input.prior_send_backs);
  const need = effectiveThreshold(input.config, 'blocker', ballots.length);
  const lost = new Set(voted ? artifact.merged.filter((m) => m.late && (m.kept_by ?? []).length < need).map((m) => m.id) : []);
  const late_blockers = lateOf(input, record).filter((f) => !asked.has(f.id)).map((f) => (lost.has(f.id) ? { ...f, open: false, dropped: true as const } : f));
  const carried = carriedQuestions(input.prior_open_questions ?? [], artifact.merged);
  const marker = renderMarker(artifact, record.reviews, ballots, late_blockers, carried);
  const report = renderReport({ ...artifact, max_retry_loops: input.config.max_retry_loops, reviews: record.reviews, ballots, reason, late: late_blockers, carried });
  return { outcome: artifact.outcome, artifact, marker, report: withMarker(report, marker), late_blockers };
}

/** A round that ended without a verdict. It is a failed attempt when jurors ran (process/review-loop.md). */
function fail(input: RoundInput, record: RoundRecord, reason: string): RoundResult {
  const send_backs = input.prior_send_backs + (record.reviews.length ? 1 : 0);
  const artifact = artifactOf({
    pr: input.pr,
    head_sha: input.head_sha,
    round: input.round,
    config_version: input.config_version,
    outcome: 'review_error',
    kind: 'error',
    reviews: record.reviews,
    merged: record.merged,
    votes: record.ballots.flatMap((b) => b.votes),
    send_backs,
  });
  return {
    kind: 'error',
    record: { ...record, stage: 'done' },
    ...write(input, record, artifact, record.ballots, reason),
    send_backs,
    kept: [],
    open_questions: [],
    reason,
  };
}

export async function runRound(input: RoundInput, runtime: JurorRuntime): Promise<RoundResult> {
  const bytes = Buffer.byteLength(input.diff, 'utf8');
  const record: RoundRecord = {
    repo: input.repo,
    pr: input.pr,
    head_sha: input.head_sha,
    round: input.round,
    stage: 'reviewing',
    pass1_runs: [],
    pass2_runs: [],
    reviews: [],
    merged: [],
    ballots: [],
  };

  if (bytes > input.config.diff_split_limit_bytes) {
    return { ...fail(input, record, 'needs-split'), outcome: 'needs_split', reason: 'needs-split' };
  }

  const jurors = input.config.juror_count;
  if (jurors < 1) {
    return fail(input, record, 'this slice runs the jury path; juror_count 0 is Rev alone and is not started here');
  }

  // Checked before any juror is paid for. The merge gate reads the checks again on the head it merges.
  if (!input.ci_green) return fail(input, record, CHECKS_NOT_GREEN);

  const down = new Set<string>(); // the models that failed in this review
  const pass1 = await fillPanel(jurors, 'juror', {
    models: runtime.models,
    timeout_seconds: input.config.juror_timeout_seconds,
    run: async (id, model, signal) => {
      const task = buildReviewTask({ ...input, juror: id });
      const reply = await answered(() => runtime.review(task, model, signal));
      const parsed = parseFindings(reply, id, input.changed_files);
      const scoped = scopeLaterRound(parsed, input.round, input.changed_lines, input.previous_kept);
      const review: JurorReview = { juror: id, model, head_sha: input.head_sha, ...scoped, status: 'ok', pass: 1 };
      return review;
    },
  }, (review) => review.status === 'ok', down);

  record.reviews = withUniqueIds(pass1.members.map((m) => (m.value ? { ...m.value, status: m.status } : {
    juror: m.id, model: m.model, head_sha: input.head_sha, findings: [], status: m.status, pass: 1 as const,
  })));
  record.pass1_runs = pass1.members.map((m) => `${input.repo}#${input.pr}:r${input.round}:${m.id}`);

  if (!pass1.complete || record.reviews.length !== jurors) {
    return fail(input, record, pass1.reason ?? 'panel incomplete');
  }

  const anyFindings = record.reviews.some((r) => r.findings.length > 0);
  // Nothing to vote on, but a late blocker still sends the pull request back.
  const late = lateAsKept(lateOf(input, record));
  const voteOnLate = lateNeedsVote(input.config, input.prior_send_backs) ? late : [];
  if (!anyFindings && late.length && !voteOnLate.length) return count(input, record);
  if (!anyFindings && !late.length) {
    const artifact = artifactOf({
      pr: input.pr, head_sha: input.head_sha, round: input.round, config_version: input.config_version,
      outcome: 'approve', kind: 'no_findings', reviews: record.reviews, merged: [], votes: [], send_backs: input.prior_send_backs,
    });
    return {
      kind: 'no_findings',
      record: { ...record, stage: 'done' },
      ...write(input, record, artifact, []),
      send_backs: input.prior_send_backs,
      kept: [],
      open_questions: [],
    };
  }

  record.stage = 'merging';
  let merged: MergedFinding[];
  try {
    merged = anyFindings ? await mergeWithRetry(record.reviews, runtime) : [];
  } catch (err) {
    return fail(input, record, err instanceof Error ? err.message : 'merge failed');
  }
  record.merged = merged;

  if (!needsVote([...merged, ...voteOnLate])) return count(input, record);

  record.stage = 'voting';
  // One vote for everything: on the last attempt the late blockers are on the same ballot.
  const voters = voterList([...merged, ...voteOnLate]);
  const mergedIds = voters.map((m) => m.id);
  const pass2Models = [...runtime.models].reverse();
  const pass2 = await fillPanel(jurors, 'voter', {
    models: pass2Models.length ? pass2Models : runtime.models,
    timeout_seconds: input.config.juror_timeout_seconds,
    run: async (id, model, signal) => {
      const task = buildVoteTask({
        repo: input.repo, pr: input.pr, head_sha: input.head_sha, round: input.round, voter: id, diff: input.diff, merged: voters,
      });
      const reply = await answered(() => runtime.vote(task, model, signal));
      const votes = parseBallot(reply, id, mergedIds);
      const ballot: Ballot = { voter: id, model, head_sha: input.head_sha, votes, status: 'ok', pass: 2 };
      return ballot;
    },
  }, (ballot) => ballot.status === 'ok', down);

  record.ballots = pass2.members.map((m) => (m.value ? { ...m.value, status: m.status } : {
    voter: m.id, model: m.model, head_sha: input.head_sha, votes: [], status: m.status, pass: 2 as const,
  }));
  record.pass2_runs = pass2.members.map((m) => `${input.repo}#${input.pr}:r${input.round}:${m.id}`);

  if (!pass2.complete || record.ballots.length !== jurors) {
    return fail(input, record, pass2.reason ?? 'vote panel incomplete');
  }

  return count(input, record);
}

export function sourceIds(reviews: JurorReview[]): string[] {
  return reviews.flatMap((r) => r.findings.map((f: Finding) => f.id));
}
