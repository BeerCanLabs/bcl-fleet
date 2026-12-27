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
  /** Blockers a later round found on unchanged lines: recorded for a person, not merged or voted on. */
  late_blockers?: Finding[];
  status: JurorStatus;
  pass: 1;
}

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
  /** File and rule of the owner questions already open on this pull request. */
  prior_open_questions?: Array<{ file: string; rule: string }>;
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
  late_blockers: Finding[];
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
