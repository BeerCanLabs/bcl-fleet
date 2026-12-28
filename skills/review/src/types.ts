/** The four classes of process/severity-rubric.md. Only a kept blocker or bug sends a pull request back. */
export type Severity = 'blocker' | 'bug' | 'nit' | 'owner-decision';
export type VoteChoice = 'keep' | 'drop';
export type JurorStatus = 'ok' | 'timeout' | 'invalid' | 'failed' | 'replaced';
export type RoundOutcome = 'approve' | 'send_back' | 'review_error' | 'needs_split' | 'close_rethink';
export type RoundKind = 'no_findings' | 'tally' | 'error';
export type RoundStage = 'reviewing' | 'merging' | 'voting' | 'done';

export interface Finding {
  id: string;
  severity: Severity;
  file: string;
  line: number;
  finding: string;
  suggested_fix?: string;
  /** Stable rule id. The same file and rule with the opposite change on the next round is a contradiction (process/review-loop.md). */
  rule?: string;
  /** Requested change token, for example require-auth. */
  change?: string;
  /** Fail-closed or TBD value Cody writes when the finding is an owner question. */
  safe_placeholder?: string;
  /** Ticket reviews name a section; file is the section and line is 1 so the story-round merge still applies. */
  section?: string;
}

export interface JurorReview {
  juror: string;
  model: string;
  head_sha: string;
  findings: Finding[];
  /** Blockers a later round found on unchanged lines: not merged or voted on. */
  late_blockers?: Finding[];
  status: JurorStatus;
  pass: 1;
}

/** A late blocker of an earlier round, as that round's result gave it. */
export interface PriorLateBlocker extends Pick<Finding, 'file' | 'line' | 'finding' | 'suggested_fix' | 'rule' | 'change' | 'safe_placeholder' | 'section'> {
  /** The head it was found on. A round on another head reviews that head's code, so it no longer counts there. */
  head_sha: string;
  dropped?: true;
}

export interface LateBlocker extends PriorLateBlocker {
  id: string;
  raised_by: string;
  /** Sends the pull request back like a kept blocker. False when a person accepted it, or the jury dropped it. */
  open: boolean;
  /** On the last attempt the jury voted and did not keep it (process/severity-rubric.md). It is not voted on again on this head. */
  dropped?: true;
}

/** An owner question an earlier round left open. A later finding for the same file and rule never sends back again. */
export interface PriorQuestion { file: string; rule?: string; line?: number; finding?: string; safe_placeholder?: string }

export interface MergedFinding {
  id: string;
  severity: Severity;
  file: string;
  line: number;
  finding: string;
  suggested_fix?: string;
  rule?: string;
  change?: string;
  safe_placeholder?: string;
  source_ids: string[];
  raised_by: string[];
  kept_by?: string[];
  /** Set by the tally when the finding waits for the owner instead of sending back (process/review-loop.md). */
  open_question?: 'owner-decision' | 'contradiction' | 'already-open';
  section?: string;
  /** A late blocker: kept without a vote, except on the last attempt. */
  late?: true;
}

export interface VoterFinding {
  id: string;
  severity: Severity;
  file: string;
  line: number;
  finding: string;
  suggested_fix?: string;
  rule?: string;
  change?: string;
  safe_placeholder?: string;
  section?: string;
}

export interface Vote {
  voter: string;
  finding_id: string;
  vote: VoteChoice;
}

export interface Ballot {
  voter: string;
  model: string;
  head_sha: string;
  votes: Vote[];
  status: JurorStatus;
  pass: 2;
}

export interface ChangedLine {
  file: string;
  line: number;
}

export interface StoryHeader {
  goal: string;
  acceptance: string[];
}

export interface ReviewTask {
  pass: 1;
  repo: string;
  pr: number;
  head_sha: string;
  round: number;
  juror: string;
  story: StoryHeader;
  rubric: string;
  diff: string;
  pr_body: string;
  previous_kept: MergedFinding[];
  changed_lines: ChangedLine[];
}

export interface VoteTask {
  pass: 2;
  repo: string;
  pr: number;
  head_sha: string;
  round: number;
  voter: string;
  diff: string;
  merged: VoterFinding[];
}

export interface EpicReviewTask {
  pass: 1;
  repo: string;
  epic: number;
  text_sha256: string;
  round: number;
  juror: string;
  epic_text: string;
  map_text: string;
  sections: string[];
  previous_kept: MergedFinding[];
  changed_sections: string[];
}

export interface EpicVoteTask {
  pass: 2;
  repo: string;
  epic: number;
  text_sha256: string;
  round: number;
  voter: string;
  epic_text: string;
  merged: VoterFinding[];
}

export interface ReviewConfig {
  juror_count: number;
  juror_model_tier: string;
  rev_model_tier: string;
  max_retry_loops: number;
  keep_threshold: { blocker: number; bug: number };
  diff_split_limit_bytes: number;
  juror_timeout_seconds: number;
}

export interface RoundInput {
  repo: string;
  pr: number;
  head_sha: string;
  previous_head_sha?: string;
  round: number;
  prior_send_backs: number;
  config: ReviewConfig;
  config_version: number;
  story: StoryHeader;
  pr_body: string;
  diff: string;
  changed_files: string[];
  changed_lines: ChangedLine[];
  previous_kept: MergedFinding[];
  /** The owner questions still open on this pull request. The report lists the ones this round did not raise again. */
  prior_open_questions?: PriorQuestion[];
  /** The late blockers the last round returned. */
  prior_late_blockers?: PriorLateBlocker[];
  /** Ids of the late blockers a person accepted, as the merge gate read them on GitHub. It reads them again before a merge. */
  accepted_late_blockers?: string[];
  ci_green: boolean;
}

export interface RoundRecord {
  repo: string;
  pr: number;
  head_sha: string;
  round: number;
  stage: RoundStage;
  pass1_runs: string[];
  pass2_runs: string[];
  reviews: JurorReview[];
  merged: MergedFinding[];
  ballots: Ballot[];
}

export interface RoundResult {
  outcome: RoundOutcome;
  kind: RoundKind;
  record: RoundRecord;
  report: string;
  marker: string;
  artifact: RoundArtifact;
  send_backs: number;
  kept: MergedFinding[];
  /** Owner decisions a voter kept, and kept findings that contradict the last round. They never hold the pull request. */
  open_questions: MergedFinding[];
  /** Pass these to the next round as prior_late_blockers. */
  late_blockers: LateBlocker[];
  reason?: string;
}

export interface RoundArtifact {
  v: 1;
  pr: number;
  head_sha: string;
  round: number;
  config_version: number;
  outcome: RoundOutcome;
  kind: RoundKind;
  reviews: Array<{ juror: string; findings: Finding[] }>;
  merged: MergedFinding[];
  votes: Vote[];
  send_backs: number;
}

export interface HelperEnded {
  type: 'helper-ended';
  repo?: string;
  pr?: number;
  head_sha?: string;
  helper_run?: string;
}

export const SEVERITY_RANK: Record<Severity, number> = { nit: 1, 'owner-decision': 2, bug: 3, blocker: 4 };
