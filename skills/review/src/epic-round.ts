/**
 * Two-pass review of one epic ticket. Reuses the story round: three juror reviews,
 * Rev's merge without adding or dropping a finding, three new jurors voting, Rev's tally.
 * Findings name a section of the epic. A clean round passes the epic to the team for approval.
 */
import { mergeReviews, MergeInvalidError, needsVote, voterList, withUniqueIds } from '../../tally/src/merge.ts';
import { lateNeedsVote, tallyVotes } from '../../tally/src/tally.ts';
import { parseTicketFindings, parseBallot, scopeLaterRound } from './parse.ts';
import { lateAsKept, lateList } from './late.ts';
import { answered, fillPanel } from './panel.ts';
import { formatMarker, readMarker, withMarker } from './marker.ts';
import { artifactOf, carriedQuestions, EPIC_STOPS, lateBlockers, openQuestions, renderReport } from './report.ts';
import { buildEpicReviewTask, buildEpicVoteTask } from './task.ts';
import { changedSections, hashTicketText, ticketSections } from './ticket.ts';
import type {
  Ballot,
  EpicReviewTask,
  EpicVoteTask,
  Finding,
  JurorReview,
  MergedFinding,
  ReviewConfig,
  RoundKind,
  PriorQuestion,
  RoundRecord,
} from './types.ts';

export type { EpicReviewTask, EpicVoteTask };

export type EpicRoundOutcome = 'pass_to_approval' | 'send_back' | 'review_error' | 'needs_human' | 'not_ready';

export interface EpicJurorRuntime {
  models: string[];
  /** `signal` aborts when review.juror_timeout_seconds runs out; stop the call then. */
  review(task: EpicReviewTask, model: string, signal?: AbortSignal): Promise<unknown>;
  vote(task: EpicVoteTask, model: string, signal?: AbortSignal): Promise<unknown>;
  mergeGroups?(reviews: JurorReview[]): Promise<string[][] | undefined>;
}

export interface EpicRoundInput {
  repo: string;
  epic: number;
  epic_text: string;
  map_text: string;
  round: number;
  prior_send_backs: number;
  config: ReviewConfig;
  config_version: number;
  previous_text?: string;
  previous_kept: MergedFinding[];
  /** Questions earlier rounds left open. They are only shown again: an epic round has no rule on contradictions. */
  prior_open_questions?: PriorQuestion[];
  ready_for_review: boolean;
  readiness_errors?: string[];
  current_text?: string;
}

export interface EpicReviewRecord {
  v: 1;
  epic: number;
  text_sha256: string;
  round: number;
  config_version: number;
  outcome: EpicRoundOutcome;
  kind: RoundKind;
  author: 'rev';
}

export interface EpicRoundResult {
  outcome: EpicRoundOutcome;
  kind: RoundKind;
  record: RoundRecord;
  report: string;
  marker: string;
  review: EpicReviewRecord;
  send_backs: number;
  kept: MergedFinding[];
  open_questions: MergedFinding[];
  late_blockers: Finding[];
  text_sha256: string;
  reason?: string;
}

async function mergeWithRetry(reviews: JurorReview[], runtime: EpicJurorRuntime): Promise<MergedFinding[]> {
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

export function renderEpicMarker(review: EpicReviewRecord, reviews: JurorReview[], ballots: Ballot[], merged: MergedFinding[], send_backs: number, carried: PriorQuestion[] = []): string {
  const body = {
    v: 1,
    epic: review.epic,
    text_sha256: review.text_sha256,
    round: review.round,
    config_version: review.config_version,
    outcome: review.outcome,
    kind: review.kind,
    open_questions: openQuestions(merged) + carried.length,
    jurors: reviews.map((r) => ({ id: r.juror, pass: 1, status: r.status })),
    voters: ballots.map((b) => ({ id: b.voter, pass: 2, status: b.status })),
    kept: merged
      .filter((m) => (m.kept_by ?? []).length > 0 && (m.severity === 'blocker' || m.severity === 'bug'))
      .map((m) => ({ id: m.id, severity: m.severity, section: m.section ?? m.file, raised_by: m.raised_by, kept_by: m.kept_by ?? [] })),
    notes: merged.filter((m) => m.severity === 'nit').length,
    late_blockers: lateBlockers(reviews).length,
    send_backs,
  };
  return formatMarker('fleet-epic-verdict', body);
}

/** The epic review record of a report. Null unless it is the only fleet record and alone on the last line. */
export function parseEpicMarker(text: string): EpicReviewRecord | null {
  const raw = readMarker(text, 'fleet-epic-verdict');
  if (!raw || !Number.isInteger(raw.epic) || (raw.epic as number) < 1 || typeof raw.outcome !== 'string') return null;
  if (typeof raw.text_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.text_sha256)) return null;
  return {
    v: 1,
    epic: raw.epic as number,
    text_sha256: raw.text_sha256,
    round: typeof raw.round === 'number' ? raw.round : 1,
    config_version: typeof raw.config_version === 'number' ? raw.config_version : 0,
    outcome: raw.outcome as EpicRoundOutcome,
    kind: (raw.kind as RoundKind) ?? 'error',
    author: 'rev',
  };
}

/** A story or approval step trusts a clean record only from Rev, for the epic's current text. */
export function acceptEpicReview(input: {
  comment: string;
  epic: number;
  epic_text: string;
  author: string;
  rev_identity: string;
}): { ok: boolean; reason?: string; record?: EpicReviewRecord } {
  if (input.author !== input.rev_identity) return { ok: false, reason: 'review record is not from the Rev identity' };
  const record = parseEpicMarker(input.comment);
  if (!record) return { ok: false, reason: 'the comment does not end with exactly one fleet-epic-verdict marker' };
  if (record.epic !== input.epic) return { ok: false, reason: 'review record is for another epic' };
  if (record.text_sha256 !== hashTicketText(input.epic_text)) return { ok: false, reason: 'review is not for the current epic text' };
  if (record.outcome !== 'pass_to_approval') return { ok: false, reason: `outcome is ${record.outcome}` };
  if (record.kind !== 'no_findings' && record.kind !== 'tally') return { ok: false, reason: 'clean round kind missing' };
  return { ok: true, record };
}

const TEXT_CHANGED = 'epic text changed during the round';

function fail(input: EpicRoundInput, record: RoundRecord, text_sha256: string, reason: string, outcome: EpicRoundOutcome = 'review_error'): EpicRoundResult {
  // Jurors ran and gave no verdict: a failed attempt. A text that changed meanwhile is nobody's failure.
  const send_backs = input.prior_send_backs + (record.reviews.length && reason !== TEXT_CHANGED ? 1 : 0);
  const artifact = artifactOf({
    pr: input.epic,
    head_sha: text_sha256.slice(0, 40),
    round: input.round,
    config_version: input.config_version,
    outcome: 'review_error',
    kind: 'error',
    reviews: record.reviews,
    merged: record.merged,
    votes: record.ballots.flatMap((b) => b.votes),
    send_backs,
  });
  const review: EpicReviewRecord = {
    v: 1, epic: input.epic, text_sha256, round: input.round, config_version: input.config_version,
    outcome, kind: 'error', author: 'rev',
  };
  const carried = carriedQuestions(input.prior_open_questions ?? [], record.merged);
  const report = renderReport({
    ...artifact, max_retry_loops: input.config.max_retry_loops, stops: EPIC_STOPS, reviews: record.reviews, ballots: record.ballots, reason, carried,
    later_scope: input.round > 1 ? 'Scope: previous kept findings and only the sections changed since the last reviewed text.' : undefined,
  });
  const marker = renderEpicMarker(review, record.reviews, record.ballots, record.merged, send_backs, carried);
  return {
    outcome,
    kind: 'error',
    record: { ...record, stage: 'done' },
    report: withMarker(report, marker),
    marker,
    review,
    send_backs,
    kept: [],
    open_questions: [],
    late_blockers: lateBlockers(record.reviews),
    text_sha256,
    reason,
  };
}

export async function runEpicRound(input: EpicRoundInput, runtime: EpicJurorRuntime): Promise<EpicRoundResult> {
  const text_sha256 = hashTicketText(input.epic_text);
  const sections = ticketSections(input.epic_text);
  const record: RoundRecord = {
    repo: input.repo,
    pr: input.epic,
    head_sha: text_sha256.slice(0, 40),
    round: input.round,
    stage: 'reviewing',
    pass1_runs: [],
    pass2_runs: [],
    reviews: [],
    merged: [],
    ballots: [],
  };

  if (!input.ready_for_review) {
    return fail(input, record, text_sha256, input.readiness_errors?.join('; ') || 'epic is not ready for review', 'not_ready');
  }

  const count = input.config.juror_count;
  if (count < 1) {
    return fail(input, record, text_sha256, 'this slice runs the jury path; juror_count 0 is Rev alone and is not started here');
  }

  const changed = input.round > 1 && input.previous_text
    ? changedSections(input.previous_text, input.epic_text)
    : sections;

  const down = new Set<string>(); // the models that failed in this review
  const pass1 = await fillPanel(count, 'juror', {
    models: runtime.models,
    timeout_seconds: input.config.juror_timeout_seconds,
    run: async (id, model, signal) => {
      const task = buildEpicReviewTask({
        repo: input.repo,
        epic: input.epic,
        text_sha256,
        round: input.round,
        juror: id,
        epic_text: input.epic_text,
        map_text: input.map_text,
        sections,
        previous_kept: input.previous_kept,
        changed_sections: changed,
      });
      const reply = await answered(() => runtime.review(task, model, signal));
      const parsed = parseTicketFindings(reply, id, sections);
      const scoped = scopeLaterRound(
        parsed,
        input.round,
        changed.map((section) => ({ file: section, line: 1 })),
        input.previous_kept,
      );
      const review: JurorReview = { juror: id, model, head_sha: record.head_sha, ...scoped, status: 'ok', pass: 1 };
      return review;
    },
  }, (review) => review.status === 'ok', down);

  record.reviews = withUniqueIds(pass1.members.map((m) => (m.value ? { ...m.value, status: m.status } : {
    juror: m.id, model: m.model, head_sha: record.head_sha, findings: [], status: m.status, pass: 1 as const,
  })));
  record.pass1_runs = pass1.members.map((m) => `${input.repo}#${input.epic}:r${input.round}:${m.id}`);

  if (!pass1.complete || record.reviews.length !== count) {
    return fail(input, record, text_sha256, pass1.reason ?? 'panel incomplete');
  }

  if (input.current_text !== undefined && hashTicketText(input.current_text) !== text_sha256) {
    return fail(input, record, text_sha256, TEXT_CHANGED);
  }

  // A blocker found late sends the epic back like a kept one, and is voted on only on the last attempt (process/severity-rubric.md).
  const late = lateAsKept(lateList(record.reviews, record.head_sha));
  const voteOnLate = lateNeedsVote(input.config, input.prior_send_backs) ? late : [];
  const anyFindings = record.reviews.some((r) => r.findings.length > 0);
  if (!anyFindings && !late.length) {
    const review: EpicReviewRecord = {
      v: 1, epic: input.epic, text_sha256, round: input.round, config_version: input.config_version,
      outcome: 'pass_to_approval', kind: 'no_findings', author: 'rev',
    };
    const artifact = artifactOf({
      pr: input.epic, head_sha: record.head_sha, round: input.round, config_version: input.config_version,
      outcome: 'approve', kind: 'no_findings', reviews: record.reviews, merged: [], votes: [], send_backs: input.prior_send_backs,
    });
    const carried = carriedQuestions(input.prior_open_questions ?? [], []);
    const marker = renderEpicMarker(review, record.reviews, [], [], input.prior_send_backs, carried);
    const report = renderReport({
    max_retry_loops: input.config.max_retry_loops, stops: EPIC_STOPS,
      ...artifact, reviews: record.reviews, ballots: [], carried,
      later_scope: input.round > 1 ? 'Scope: previous kept findings and only the sections changed since the last reviewed text.' : undefined,
    });
    return {
      outcome: 'pass_to_approval',
      kind: 'no_findings',
      record: { ...record, stage: 'done' },
      report: withMarker(`${report}\n\nPassed to the team for approval.`, marker),
      marker,
      review,
      send_backs: input.prior_send_backs,
      kept: [],
      open_questions: [],
      late_blockers: lateBlockers(record.reviews),
      text_sha256,
    };
  }

  record.stage = 'merging';
  let merged: MergedFinding[];
  try {
    merged = await mergeWithRetry(record.reviews, runtime);
  } catch (err) {
    return fail(input, record, text_sha256, err instanceof Error ? err.message : 'merge failed');
  }
  record.merged = merged;

  record.stage = 'voting';
  const ballot = [...merged, ...voteOnLate];
  const voters = needsVote(ballot) ? voterList(ballot) : [];
  const mergedIds = ballot.map((m) => m.id);
  const pass2Models = [...runtime.models].reverse();
  const pass2 = await fillPanel(voters.length ? count : 0, 'voter', {
    models: pass2Models.length ? pass2Models : runtime.models,
    timeout_seconds: input.config.juror_timeout_seconds,
    run: async (id, model, signal) => {
      const task = buildEpicVoteTask({
        repo: input.repo, epic: input.epic, text_sha256, round: input.round, voter: id, epic_text: input.epic_text, merged: voters,
      });
      const reply = await answered(() => runtime.vote(task, model, signal));
      const votes = parseBallot(reply, id, mergedIds);
      const ballot: Ballot = { voter: id, model, head_sha: record.head_sha, votes, status: 'ok', pass: 2 };
      return ballot;
    },
  }, (ballot) => ballot.status === 'ok', down);

  record.ballots = pass2.members.map((m) => (m.value ? { ...m.value, status: m.status } : {
    voter: m.id, model: m.model, head_sha: record.head_sha, votes: [], status: m.status, pass: 2 as const,
  }));
  record.pass2_runs = pass2.members.map((m) => `${input.repo}#${input.epic}:r${input.round}:${m.id}`);

  if (!pass2.complete || record.ballots.length !== (voters.length ? count : 0)) {
    return fail(input, record, text_sha256, pass2.reason ?? 'vote panel incomplete');
  }

  if (input.current_text !== undefined && hashTicketText(input.current_text) !== text_sha256) {
    return fail(input, record, text_sha256, TEXT_CHANGED);
  }

  const tallied = tallyVotes([...merged, ...late], record.ballots, input.config, input.prior_send_backs);
  let outcome: EpicRoundOutcome = tallied.outcome === 'approve' ? 'pass_to_approval' : tallied.outcome === 'close_rethink' ? 'needs_human' : tallied.outcome === 'send_back' ? 'send_back' : 'review_error';
  const kind: RoundKind = outcome === 'review_error' ? 'error' : 'tally';
  const review: EpicReviewRecord = {
    v: 1, epic: input.epic, text_sha256, round: input.round, config_version: input.config_version,
    outcome, kind, author: 'rev',
  };
  const artifact = artifactOf({
    pr: input.epic, head_sha: record.head_sha, round: input.round, config_version: input.config_version,
    outcome: tallied.outcome, kind, reviews: record.reviews, merged: tallied.merged, votes: tallied.votes, send_backs: tallied.send_backs,
  });
  const carried = carriedQuestions(input.prior_open_questions ?? [], tallied.merged);
  const marker = renderEpicMarker(review, record.reviews, record.ballots, tallied.merged, tallied.send_backs, carried);
  const report = renderReport({
    ...artifact, max_retry_loops: input.config.max_retry_loops, stops: EPIC_STOPS, reviews: record.reviews, ballots: record.ballots, carried,
    later_scope: input.round > 1 ? 'Scope: previous kept findings and only the sections changed since the last reviewed text.' : undefined,
  });
  const handoff = outcome === 'pass_to_approval'
    ? '\n\nPassed to the team for approval.'
    : outcome === 'send_back'
      ? '\n\nSent back to Archie with the surviving findings.'
      : outcome === 'needs_human'
        ? '\n\nHeld for a person after the limit of failed attempts.'
        : '';
  return {
    outcome,
    kind,
    record: { ...record, merged: tallied.merged, stage: 'done' },
    report: withMarker(`${report}${handoff}`, marker),
    marker,
    review,
    send_backs: tallied.send_backs,
    kept: tallied.kept,
    open_questions: tallied.open_questions,
    late_blockers: lateBlockers(record.reviews),
    text_sha256,
  };
}
