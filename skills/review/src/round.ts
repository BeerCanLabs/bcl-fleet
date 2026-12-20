import { mergeReviews, MergeInvalidError, voterList } from '../../tally/src/merge.ts';
import { tallyVotes } from '../../tally/src/tally.ts';
import { parseFindings, refuseOutOfScope } from './parse.ts';
import { fillPanel } from './panel.ts';
import { artifactOf, renderMarker, renderReport } from './report.ts';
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
  review(task: ReviewTask, model: string): Promise<unknown>;
  vote(task: VoteTask, model: string): Promise<unknown>;
  mergeGroups?(reviews: JurorReview[]): Promise<string[][] | undefined>;
}

function parseBallot(reply: unknown, voter: string, mergedIds: string[]): Ballot['votes'] {
  const list = Array.isArray(reply) ? reply : (reply && typeof reply === 'object' && Array.isArray((reply as { votes?: unknown }).votes) ? (reply as { votes: unknown[] }).votes : null);
  if (!list) throw new Error('vote reply is not a list');
  const votes = list.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('vote is not an object');
    const o = raw as Record<string, unknown>;
    if (typeof o.finding_id !== 'string' || (o.vote !== 'keep' && o.vote !== 'drop')) throw new Error('vote missing finding_id or vote');
    if (!mergedIds.includes(o.finding_id)) throw new Error(`vote names unknown finding ${o.finding_id}`);
    return { voter, finding_id: o.finding_id, vote: o.vote as 'keep' | 'drop' };
  });
  for (const id of mergedIds) {
    if (!votes.some((v) => v.finding_id === id)) throw new Error(`ballot missing vote for ${id}`);
  }
  return votes;
}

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
    report: `${report}\n\n${renderMarker(artifact, record.reviews, record.ballots)}`,
    marker: renderMarker(artifact, record.reviews, record.ballots),
    artifact,
    send_backs: input.prior_send_backs,
    kept: [],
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

  const pass1 = await fillPanel(count, 'juror', {
    models: runtime.models,
    run: async (id, model) => {
      const task = buildReviewTask({ ...input, juror: id });
      const reply = await runtime.review(task, model);
      const parsed = parseFindings(reply, id, input.changed_files);
      const scoped = refuseOutOfScope(parsed, input.round, input.changed_lines, input.previous_kept);
      const review: JurorReview = { juror: id, model, head_sha: input.head_sha, findings: scoped, status: 'ok', pass: 1 };
      return review;
    },
  }, (review) => review.status === 'ok');

  record.reviews = pass1.members.map((m) => m.value ?? {
    juror: m.id, model: m.model, head_sha: input.head_sha, findings: [], status: m.status, pass: 1 as const,
  });
  record.pass1_runs = pass1.members.map((m) => `${input.repo}#${input.pr}:r${input.round}:${m.id}`);

  if (!pass1.complete || record.reviews.length !== count) {
    return fail(input, record, pass1.reason ?? 'panel incomplete');
  }

  const anyFindings = record.reviews.some((r) => r.findings.length > 0);
  if (!anyFindings) {
    const outcome = input.ci_green ? 'approve' : 'review_error';
    const kind = 'no_findings' as const;
    const artifact = artifactOf({
      pr: input.pr, head_sha: input.head_sha, round: input.round, config_version: input.config_version,
      outcome: input.ci_green ? 'approve' : 'review_error',
      kind: input.ci_green ? kind : 'error',
      reviews: record.reviews, merged: [], votes: [], send_backs: input.prior_send_backs,
    });
    const marker = renderMarker(artifact, record.reviews, []);
    const report = renderReport({ ...artifact, reviews: record.reviews, ballots: [], reason: input.ci_green ? undefined : 'required checks are not green' });
    return {
      outcome: artifact.outcome,
      kind: artifact.kind,
      record: { ...record, stage: 'done' },
      report: `${report}\n\n${marker}`,
      marker,
      artifact,
      send_backs: input.prior_send_backs,
      kept: [],
      reason: input.ci_green ? undefined : 'required checks are not green',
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
    run: async (id, model) => {
      const task = buildVoteTask({
        repo: input.repo, pr: input.pr, head_sha: input.head_sha, round: input.round, voter: id, diff: input.diff, merged: voters,
      });
      const reply = await runtime.vote(task, model);
      const votes = parseBallot(reply, id, mergedIds);
      const ballot: Ballot = { voter: id, model, head_sha: input.head_sha, votes, status: 'ok', pass: 2 };
      return ballot;
    },
  }, (ballot) => ballot.status === 'ok');

  record.ballots = pass2.members.map((m) => m.value ?? {
    voter: m.id, model: m.model, head_sha: input.head_sha, votes: [], status: m.status, pass: 2 as const,
  });
  record.pass2_runs = pass2.members.map((m) => `${input.repo}#${input.pr}:r${input.round}:${m.id}`);

  if (!pass2.complete || record.ballots.length !== count) {
    return fail(input, record, pass2.reason ?? 'vote panel incomplete');
  }

  const tallied = tallyVotes(merged, record.ballots, input.config, input.prior_send_backs);
  const mergedWithVotes = merged.map((m) => ({
    ...m,
    kept_by: record.ballots.filter((b) => b.votes.some((v) => v.finding_id === m.id && v.vote === 'keep')).map((b) => b.voter),
  }));
  let outcome = tallied.outcome;
  if (outcome === 'approve' && !input.ci_green) outcome = 'review_error';
  const kind = outcome === 'review_error' ? 'error' : 'tally';
  const artifact = artifactOf({
    pr: input.pr, head_sha: input.head_sha, round: input.round, config_version: input.config_version,
    outcome, kind, reviews: record.reviews, merged: mergedWithVotes, votes: tallied.votes, send_backs: tallied.send_backs,
  });
  const marker = renderMarker(artifact, record.reviews, record.ballots);
  const report = renderReport({
    ...artifact, reviews: record.reviews, ballots: record.ballots,
    reason: outcome === 'review_error' ? 'required checks are not green' : undefined,
  });
  return {
    outcome,
    kind,
    record: { ...record, merged: mergedWithVotes, stage: 'done' },
    report: `${report}\n\n${marker}`,
    marker,
    artifact,
    send_backs: tallied.send_backs,
    kept: tallied.kept,
    reason: outcome === 'review_error' ? 'required checks are not green' : undefined,
  };
}

export function sourceIds(reviews: JurorReview[]): string[] {
  return reviews.flatMap((r) => r.findings.map((f: Finding) => f.id));
}
