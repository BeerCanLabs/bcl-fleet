import { mergeReviews, MergeInvalidError, voterList, withUniqueIds } from '../../tally/src/merge.ts';
import { tallyVotes } from '../../tally/src/tally.ts';
import { parseFindings, parseBallot, scopeLaterRound } from './parse.ts';
import { fillPanel } from './panel.ts';
import { withMarker } from './marker.ts';
import { artifactOf, lateBlockers, renderMarker, renderReport } from './report.ts';
import { buildReviewTask, buildVoteTask } from './task.ts';
import type {
  Ballot,
  Finding,
  JurorReview,
  MergedFinding,
  ReviewTask,
  RoundInput,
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

function fail(input: RoundInput, record: RoundRecord, reason: string): RoundResult {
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
    send_backs: input.prior_send_backs,
  });
  const report = renderReport({ ...artifact, reviews: record.reviews, ballots: record.ballots, reason });
  return {
    outcome: 'review_error',
    kind: 'error',
    record: { ...record, stage: 'done' },
    report: withMarker(report, renderMarker(artifact, record.reviews, record.ballots)),
    marker: renderMarker(artifact, record.reviews, record.ballots),
    artifact,
    send_backs: input.prior_send_backs,
    kept: [],
    open_questions: [],
    late_blockers: lateBlockers(record.reviews),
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

  const count = input.config.juror_count;
  if (count < 1) {
    return fail(input, record, 'this slice runs the jury path; juror_count 0 is Rev alone and is not started here');
  }

  // Checked before any juror is paid for. The merge gate reads the checks again on the head it merges.
  if (!input.ci_green) return fail(input, record, CHECKS_NOT_GREEN);

  const pass1 = await fillPanel(count, 'juror', {
    models: runtime.models,
    timeout_seconds: input.config.juror_timeout_seconds,
    run: async (id, model, signal) => {
      const task = buildReviewTask({ ...input, juror: id });
      const reply = await runtime.review(task, model, signal);
      const parsed = parseFindings(reply, id, input.changed_files);
      const scoped = scopeLaterRound(parsed, input.round, input.changed_lines, input.previous_kept);
      const review: JurorReview = { juror: id, model, head_sha: input.head_sha, ...scoped, status: 'ok', pass: 1 };
      return review;
    },
  }, (review) => review.status === 'ok');

  record.reviews = withUniqueIds(pass1.members.map((m) => (m.value ? { ...m.value, status: m.status } : {
    juror: m.id, model: m.model, head_sha: input.head_sha, findings: [], status: m.status, pass: 1 as const,
  })));
  record.pass1_runs = pass1.members.map((m) => `${input.repo}#${input.pr}:r${input.round}:${m.id}`);

  if (!pass1.complete || record.reviews.length !== count) {
    return fail(input, record, pass1.reason ?? 'panel incomplete');
  }

  const anyFindings = record.reviews.some((r) => r.findings.length > 0);
  if (!anyFindings) {
    const artifact = artifactOf({
      pr: input.pr, head_sha: input.head_sha, round: input.round, config_version: input.config_version,
      outcome: 'approve', kind: 'no_findings', reviews: record.reviews, merged: [], votes: [], send_backs: input.prior_send_backs,
    });
    const marker = renderMarker(artifact, record.reviews, []);
    const report = renderReport({ ...artifact, reviews: record.reviews, ballots: [] });
    return {
      outcome: 'approve',
      kind: 'no_findings',
      record: { ...record, stage: 'done' },
      report: withMarker(report, marker),
      marker,
      artifact,
      send_backs: input.prior_send_backs,
      kept: [],
      open_questions: [],
      late_blockers: lateBlockers(record.reviews),
    };
  }

  record.stage = 'merging';
  let merged: MergedFinding[];
  try {
    merged = await mergeWithRetry(record.reviews, runtime);
  } catch (err) {
    return fail(input, record, err instanceof Error ? err.message : 'merge failed');
  }
  record.merged = merged;

  record.stage = 'voting';
  const voters = voterList(merged);
  const mergedIds = merged.map((m) => m.id);
  const pass2Models = [...runtime.models].reverse();
  const pass2 = await fillPanel(count, 'voter', {
    models: pass2Models.length ? pass2Models : runtime.models,
    timeout_seconds: input.config.juror_timeout_seconds,
    run: async (id, model, signal) => {
      const task = buildVoteTask({
        repo: input.repo, pr: input.pr, head_sha: input.head_sha, round: input.round, voter: id, diff: input.diff, merged: voters,
      });
      const reply = await runtime.vote(task, model, signal);
      const votes = parseBallot(reply, id, mergedIds);
      const ballot: Ballot = { voter: id, model, head_sha: input.head_sha, votes, status: 'ok', pass: 2 };
      return ballot;
    },
  }, (ballot) => ballot.status === 'ok');

  record.ballots = pass2.members.map((m) => (m.value ? { ...m.value, status: m.status } : {
    voter: m.id, model: m.model, head_sha: input.head_sha, votes: [], status: m.status, pass: 2 as const,
  }));
  record.pass2_runs = pass2.members.map((m) => `${input.repo}#${input.pr}:r${input.round}:${m.id}`);

  if (!pass2.complete || record.ballots.length !== count) {
    return fail(input, record, pass2.reason ?? 'vote panel incomplete');
  }

  const tallied = tallyVotes(merged, record.ballots, input.config, input.prior_send_backs);
  const mergedWithVotes = merged.map((m) => ({
    ...m,
    kept_by: record.ballots.filter((b) => b.votes.some((v) => v.finding_id === m.id && v.vote === 'keep')).map((b) => b.voter),
  }));
  const { outcome } = tallied;
  const kind = 'tally';
  const artifact = artifactOf({
    pr: input.pr, head_sha: input.head_sha, round: input.round, config_version: input.config_version,
    outcome, kind, reviews: record.reviews, merged: mergedWithVotes, votes: tallied.votes, send_backs: tallied.send_backs,
  });
  const marker = renderMarker(artifact, record.reviews, record.ballots);
  const report = renderReport({ ...artifact, reviews: record.reviews, ballots: record.ballots });
  return {
    outcome,
    kind,
    record: { ...record, merged: mergedWithVotes, stage: 'done' },
    report: withMarker(report, marker),
    marker,
    artifact,
    send_backs: tallied.send_backs,
    kept: tallied.kept,
    open_questions: tallied.open_questions,
    late_blockers: lateBlockers(record.reviews),
  };
}

export function sourceIds(reviews: JurorReview[]): string[] {
  return reviews.flatMap((r) => r.findings.map((f: Finding) => f.id));
}
