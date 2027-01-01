export type CriterionResult = 'pass' | 'fail' | 'skipped';
export type Verdict = 'pass' | 'fail' | 'blocked';
export type TargetKind = 'preview' | 'non-prod';

export type BrowserAction = 'goto' | 'click' | 'fill' | 'expect_text' | 'expect_visible' | 'expect_url';

export interface BrowserStep {
  action: BrowserAction;
  path?: string;
  selector?: string;
  value?: string;
  text?: string;
}

export interface AcceptanceCriterion {
  id: string;
  given: string;
  when: string;
  then: string;
  verify: string;
  evidence?: string;
  browser?: BrowserStep[];
  /** The story is a front-end story. */
  page?: boolean;
}

export interface StoryHeader {
  ref?: string;
  title?: string;
  acceptance_criteria: AcceptanceCriterion[];
}

export interface CriterionEvidence {
  screenshot?: string;
  console_errors: string[];
  network_errors: string[];
  log: string;
  reason?: string;
}

export interface CriterionReport {
  id: string;
  text: string;
  result: CriterionResult;
  evidence: CriterionEvidence;
}

export interface QaBrowserResult {
  kind: 'qa-result';
  check: 'browser';
  repo: string;
  pr: number;
  head_sha: string;
  story: string;
  target_url: string;
  target_kind: TargetKind;
  verdict: Verdict;
  criteria: CriterionReport[];
  checks: ['browser'];
  artifacts: string[];
  agent: { role: 'qa'; agentName: 'Tessa' };
  started_at: string;
  finished_at: string;
  blocked_reason?: string;
}

export interface BrowserRunInput {
  repo: string;
  pr: number;
  head_sha: string;
  storyMarkdown: string;
  target_url: string;
  target_kind: TargetKind;
  allowed_hosts: string[];
  /** Allow loopback and private addresses, for testing locally. Link-local and metadata addresses stay refused. */
  allow_private_network?: boolean;
  /** true refuses the target; false says a production-looking host name is not production. */
  production?: boolean;
  artifact_dir: string;
  check_timeout_seconds: number;
  run_timeout_seconds: number;
}

export const DEFAULT_CHECK_TIMEOUT_SECONDS = 30;
export const DEFAULT_RUN_TIMEOUT_SECONDS = 180;

export const COMMENT_MARKER_PREFIX = 'tessa-qa-browser:';
