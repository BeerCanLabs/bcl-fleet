// Reference quality-gate loop for owner questions, contradicting rounds, and blocked stories.
// Process source of truth: process/review-loop.md. No GitHub calls and no secrets.

export type FindingClass = 'blocker' | 'bug' | 'nit' | 'owner-decision';

export interface Finding {
  id: string;
  severity: FindingClass;
  file: string;
  line: number;
  finding: string;
  suggested_fix?: string;
  /** Stable rule id used to match rounds. Required to detect a contradiction. */
  rule?: string;
  /** Requested change token, e.g. require-auth. Opposite tokens mark a contradiction. */
  change?: string;
  safe_placeholder?: string;
}

export interface OpenQuestion {
  id: string;
  story: number;
  pr: number;
  file: string;
  rule: string;
  question: string;
  placeholder: string;
  source: 'owner-decision' | 'contradiction';
}

export type GateOutcome = 'approve' | 'send_back' | 'close_rethink';

export interface GateInput {
  story: number;
  pr: number;
  findings: Finding[];
  previousFindings?: Finding[];
  priorOpenQuestions?: OpenQuestion[];
  prBody: string;
  ciGreen: boolean;
  /** The story's failed attempts so far, of every kind (countAttempts). */
  sendBacks: number;
  /** review.max_retry_loops: the failed attempt with this number stops the story. */
  maxRetryLoops: number;
}

export interface GateResult {
  outcome: GateOutcome;
  sendBacks: number;
  sendBackFindings: Finding[];
  notes: Finding[];
  openQuestions: OpenQuestion[];
  placeholders: Array<{ file: string; rule: string; placeholder: string }>;
  prBody: string;
  prCanMerge: boolean;
}

export type CoderReply = 'ok' | 'truncated' | 'failed' | 'none';

export interface StoryState {
  story: number;
  status: 'active' | 'blocked';
  rounds: number;
  sendBacks: number;
  openPr: boolean;
  coderReply: CoderReply;
  coderRetries: number;
}

const OPPOSITES: Record<string, string> = {
  'require-auth': 'allow-unauthenticated',
  'allow-unauthenticated': 'require-auth',
  enable: 'disable',
  disable: 'enable',
  add: 'remove',
  remove: 'add',
  true: 'false',
  false: 'true',
  on: 'off',
  off: 'on',
  open: 'close',
  close: 'open',
  allow: 'deny',
  deny: 'allow',
  require: 'omit',
  omit: 'require',
};

const OPEN_HEADING = '## Open questions';

export function normalizeToken(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_]+/g, '-');
}

export function oppositeChange(a: string, b: string): boolean {
  const left = normalizeToken(a);
  const right = normalizeToken(b);
  if (!left || !right || left === right) return false;
  if (OPPOSITES[left] === right || OPPOSITES[right] === left) return true;
  if (left === `not-${right}` || right === `not-${left}`) return true;
  if (left.startsWith('not-') && left.slice(4) === right) return true;
  if (right.startsWith('not-') && right.slice(4) === left) return true;
  return false;
}

export function findingKey(file: string, rule: string): string {
  return `${file}::${rule}`;
}

export function contradicts(previous: Finding, current: Finding): boolean {
  if (previous.file !== current.file) return false;
  if (!previous.rule || !current.rule || previous.rule !== current.rule) return false;
  const prevChange = previous.change ?? previous.suggested_fix ?? '';
  const currChange = current.change ?? current.suggested_fix ?? '';
  return oppositeChange(prevChange, currChange);
}

export function safePlaceholder(finding: Finding): string {
  if (finding.safe_placeholder && finding.safe_placeholder.trim()) return finding.safe_placeholder.trim();
  const change = normalizeToken(finding.change ?? '');
  if (change === 'require-auth' || change === 'allow-unauthenticated') return 'require-auth';
  if (change === 'true' || change === 'false') return 'false';
  return 'TBD';
}

function questionFrom(finding: Finding, story: number, pr: number, source: OpenQuestion['source']): OpenQuestion {
  const rule = finding.rule?.trim() || finding.id;
  return {
    id: `${pr}:${finding.file}:${rule}`,
    story,
    pr,
    file: finding.file,
    rule,
    question: finding.finding,
    placeholder: safePlaceholder(finding),
    source,
  };
}

function alreadyOpen(questions: OpenQuestion[], file: string, rule: string): boolean {
  return questions.some((q) => q.file === file && q.rule === rule);
}

/** Merge open questions into the pull request body under a single heading. */
export function listQuestionsOnPr(prBody: string, questions: OpenQuestion[]): string {
  const kept = prBody.replace(/\n## Open questions\n[\s\S]*$/m, '').trimEnd();
  if (questions.length === 0) return kept ? `${kept}\n` : '';
  const lines = questions.map(
    (q) => `- \`${q.file}\` / \`${q.rule}\`: ${q.question} (placeholder: \`${q.placeholder}\`)`,
  );
  return `${kept}\n\n${OPEN_HEADING}\n\n${lines.join('\n')}\n`;
}

export function questionsListed(prBody: string, questions: OpenQuestion[]): boolean {
  if (questions.length === 0) return true;
  if (!prBody.includes(OPEN_HEADING)) return false;
  return questions.every((q) => prBody.includes(q.rule) && prBody.includes(q.placeholder));
}

export function renderDigest(product: string, entries: OpenQuestion[]): string {
  const header = `# Open questions for ${product}\n`;
  if (entries.length === 0) return `${header}\nNo open questions.\n`;
  const rows = entries.map(
    (q) =>
      `- story #${q.story} PR #${q.pr} \`${q.file}\` / \`${q.rule}\`: ${q.question} (placeholder: \`${q.placeholder}\`)`,
  );
  return `${header}\n${rows.join('\n')}\n`;
}

function sendsBack(severity: FindingClass): boolean {
  return severity === 'blocker' || severity === 'bug';
}

/**
 * One quality-gate decision. Owner-decision findings and contradicting rounds become open questions.
 * They never increment send-backs and never block merge.
 */
export function decideGate(input: GateInput): GateResult {
  const previous = input.previousFindings ?? [];
  const openQuestions: OpenQuestion[] = [...(input.priorOpenQuestions ?? [])];
  const sendBackFindings: Finding[] = [];
  const notes: Finding[] = [];
  const placeholders: Array<{ file: string; rule: string; placeholder: string }> = [];

  for (const finding of input.findings) {
    if (finding.severity === 'nit') {
      notes.push(finding);
      continue;
    }

    const rule = finding.rule?.trim() || finding.id;
    if (alreadyOpen(openQuestions, finding.file, rule) && (finding.severity === 'owner-decision' || sendsBack(finding.severity))) {
      continue;
    }

    if (finding.severity === 'owner-decision') {
      const question = questionFrom(finding, input.story, input.pr, 'owner-decision');
      openQuestions.push(question);
      placeholders.push({ file: question.file, rule: question.rule, placeholder: question.placeholder });
      continue;
    }

    if (sendsBack(finding.severity)) {
      const prior = previous.find((p) => contradicts(p, finding) || contradicts(finding, p));
      if (prior) {
        const question = questionFrom(
          { ...finding, finding: finding.finding || prior.finding, safe_placeholder: finding.safe_placeholder ?? prior.safe_placeholder },
          input.story,
          input.pr,
          'contradiction',
        );
        openQuestions.push(question);
        placeholders.push({ file: question.file, rule: question.rule, placeholder: question.placeholder });
        continue;
      }
      sendBackFindings.push(finding);
    }
  }

  const prBody = listQuestionsOnPr(input.prBody, openQuestions);
  let sendBacks = input.sendBacks;
  let outcome: GateOutcome = 'approve';

  if (sendBackFindings.length > 0) {
    sendBacks += 1;
    outcome = sendBacks >= input.maxRetryLoops ? 'close_rethink' : 'send_back';
  } else if (!input.ciGreen) {
    outcome = 'send_back';
  }

  const prCanMerge = outcome === 'approve' && input.ciGreen && sendBackFindings.length === 0;

  return {
    outcome,
    sendBacks,
    sendBackFindings,
    notes,
    openQuestions,
    placeholders,
    prBody,
    prCanMerge,
  };
}

/** Retry a truncated or failed coder reply once before any block decision. */
export function shouldRetryCoderReply(state: StoryState): boolean {
  return (state.coderReply === 'truncated' || state.coderReply === 'failed') && state.coderRetries < 1;
}

/**
 * A story is blocked only when there is no open pull request, the coder reply is not waiting on its one retry,
 * and the caller has otherwise decided the story cannot proceed.
 */
export function mayBlockStory(state: StoryState): { block: boolean; retry: boolean; reason: string } {
  if (shouldRetryCoderReply(state)) {
    return { block: false, retry: true, reason: 'retry truncated or failed coder reply once' };
  }
  if (state.openPr) {
    return { block: false, retry: false, reason: 'open pull request exists for this story' };
  }
  return { block: true, retry: false, reason: 'no open pull request and coder reply already retried or succeeded' };
}

export function blockStory(state: StoryState): StoryState {
  const decision = mayBlockStory(state);
  if (decision.retry) {
    return { ...state, coderRetries: state.coderRetries + 1, status: 'active' };
  }
  if (!decision.block) return { ...state, status: 'active' };
  return { ...state, status: 'blocked' };
}

/** What failed: Rev sent it back, QA failed, or a review round ended without a verdict. All share one limit. */
export type FailureKind = 'review' | 'qa' | 'juror';

/** In time order. The same `id` counts once. `team` is a person who may write to the repo. `stop`: the story's stop was recorded. */
export type AttemptEvent = { kind: FailureKind; id?: string } | { kind: 'comment'; team: boolean } | { kind: 'stop' };

export interface Attempts {
  failed_attempts: number;
  limit: number;
  by: Record<FailureKind, number>;
  stopped: boolean;
  /** Why the story stopped, for the comment on its pull request. */
  why?: string;
}

const FAILURE_NAMES: Array<[FailureKind, string]> = [['review', 'review send-back'], ['qa', 'QA failure'], ['juror', 'juror error']];

/**
 * The one count of failed attempts a story has (process/review-loop.md, "When a story stops"). Python twin: `count` in
 * skills/review/fleet_attempts.py. Before a story stops, no comment changes the count.
 * When the product has raised its limit since a recorded stop, the story goes on with its count, and the team's next comment
 * still restarts it until another attempt has failed.
 */
export function countAttempts(events: AttemptEvent[], limit: number): Attempts {
  let by: Record<FailureKind, number> = { review: 0, qa: 0, juror: 0 };
  let seen = new Set<string>();
  const failed = () => by.review + by.qa + by.juror;
  let recorded = false;
  for (const event of events) {
    if (event.kind === 'stop') recorded = failed() > 0; // One posted after the restart it came before says nothing new.
    else if (event.kind === 'comment') {
      if (event.team && (recorded || failed() >= limit)) {
        recorded = false;
        by = { review: 0, qa: 0, juror: 0 };
        seen = new Set();
      }
    } else if (event.id === undefined || !seen.has(event.id)) {
      if (event.id !== undefined) seen.add(event.id);
      by[event.kind] += 1;
      recorded = false;
    }
  }
  const total = failed();
  const stopped = total >= limit;
  const parts = FAILURE_NAMES.map(([kind, name]) => `${by[kind]} ${name}${by[kind] === 1 ? '' : 's'}`).join(', ');
  return {
    failed_attempts: total, limit, by, stopped,
    ...(stopped ? { why: `Stopped after ${total} failed attempts (limit ${limit}): ${parts}. A comment from someone on the team, or telling Flo to go, starts it again with a fresh count.` } : {}),
  };
}

/** A comment from someone on the team on the blocked story's pull request wakes it and resets the count. */
export function onPrComment(state: StoryState, commenter: { human: boolean; team: boolean }): StoryState {
  if (state.status !== 'blocked' || !commenter.human || !commenter.team) return state;
  return { ...state, status: 'active', rounds: 0, sendBacks: 0 };
}
