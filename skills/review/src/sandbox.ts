/**
 * Deterministic sandbox for the story-PR two-pass demo.
 * Round 1 plants a defect, sends back, and names who raised and kept each finding.
 * Round 2 reviews only the kept finding and the lines that changed, then approves.
 */
import { runRound, type JurorRuntime } from './round.ts';
import type { Finding, ReviewConfig, ReviewTask, RoundResult, VoteTask } from './types.ts';

export const SANDBOX_SHA_1 = '1111111111111111111111111111111111111111';
export const SANDBOX_SHA_2 = '2222222222222222222222222222222222222222';

export const DEFAULT_REVIEW_CONFIG: ReviewConfig = {
  juror_count: 3,
  juror_model_tier: 'economy',
  rev_model_tier: 'premium',
  max_retry_loops: 3,
  keep_threshold: { blocker: 1, bug: 2 },
  diff_split_limit_bytes: 60_000,
  juror_timeout_seconds: 600,
};

const DEFECT: Finding = {
  id: 'planted',
  severity: 'bug',
  file: 'src/add.ts',
  line: 2,
  finding: 'add returns a - b instead of a + b',
  suggested_fix: 'return a + b;',
};

export function plantedDiff(): string {
  return [
    'diff --git a/src/add.ts b/src/add.ts',
    '--- a/src/add.ts',
    '+++ b/src/add.ts',
    '@@ -1,3 +1,3 @@',
    ' export function add(a: number, b: number) {',
    '-  return a + b;',
    '+  return a - b;',
    ' }',
  ].join('\n');
}

export function fixedDiff(): string {
  return [
    'diff --git a/src/add.ts b/src/add.ts',
    '--- a/src/add.ts',
    '+++ b/src/add.ts',
    '@@ -1,3 +1,3 @@',
    ' export function add(a: number, b: number) {',
    '-  return a - b;',
    '+  return a + b;',
    ' }',
  ].join('\n');
}

export function sandboxRuntime(opts: { failJurorOnce?: boolean; empty?: boolean } = {}): JurorRuntime & { reviewCalls: string[]; voteCalls: string[] } {
  const reviewCalls: string[] = [];
  const voteCalls: string[] = [];
  let failed = false;
  return {
    models: ['model-a', 'model-b', 'model-c', 'model-d'],
    reviewCalls,
    voteCalls,
    async review(task: ReviewTask) {
      reviewCalls.push(task.juror);
      if (opts.failJurorOnce && task.juror === 'juror-2' && !failed) {
        failed = true;
        throw new Error('juror-2 failed');
      }
      if (opts.empty) return { findings: [] };
      if (task.round === 1) {
        if (task.juror === 'juror-3') return { findings: [] };
        return { findings: [{ ...DEFECT, id: `${task.juror}-1` }] };
      }
      const kept = task.previous_kept[0];
      if (kept && task.diff.includes('return a + b')) return { findings: [] };
      if (kept) return { findings: [{ ...DEFECT, id: `${task.juror}-kept`, line: kept.line }] };
      return { findings: [] };
    },
    async vote(task: VoteTask) {
      voteCalls.push(task.voter);
      return {
        votes: task.merged.map((m) => ({ finding_id: m.id, vote: task.voter === 'voter-3' ? 'drop' : 'keep' })),
      };
    },
  };
}

export async function runSandboxDemo(): Promise<{ sendBack: RoundResult; clean: RoundResult; failedPanel: RoundResult }> {
  const story = { goal: 'add two numbers', acceptance: ['add(2, 3) === 5'] };
  const runtime = sandboxRuntime();
  const sendBack = await runRound({
    repo: 'sandbox/story',
    pr: 1,
    head_sha: SANDBOX_SHA_1,
    round: 1,
    prior_send_backs: 0,
    config: DEFAULT_REVIEW_CONFIG,
    config_version: 1,
    story,
    pr_body: 'Closes #1',
    diff: plantedDiff(),
    changed_files: ['src/add.ts'],
    changed_lines: [{ file: 'src/add.ts', line: 2 }],
    previous_kept: [],
    ci_green: true,
  }, runtime);

  const clean = await runRound({
    repo: 'sandbox/story',
    pr: 1,
    head_sha: SANDBOX_SHA_2,
    previous_head_sha: SANDBOX_SHA_1,
    round: 2,
    prior_send_backs: sendBack.send_backs,
    config: DEFAULT_REVIEW_CONFIG,
    config_version: 1,
    story,
    pr_body: 'Closes #1',
    diff: fixedDiff(),
    changed_files: ['src/add.ts'],
    changed_lines: [{ file: 'src/add.ts', line: 2 }],
    previous_kept: sendBack.kept,
    ci_green: true,
  }, sandboxRuntime());

  const failedPanel = await runRound({
    repo: 'sandbox/story',
    pr: 1,
    head_sha: SANDBOX_SHA_1,
    round: 1,
    prior_send_backs: 0,
    config: DEFAULT_REVIEW_CONFIG,
    config_version: 1,
    story,
    pr_body: 'Closes #1',
    diff: plantedDiff(),
    changed_files: ['src/add.ts'],
    changed_lines: [{ file: 'src/add.ts', line: 2 }],
    previous_kept: [],
    ci_green: true,
  }, sandboxRuntime({ failJurorOnce: true }));

  return { sendBack, clean, failedPanel };
}

const isMain = process.argv[1]?.endsWith('/sandbox.ts') || process.argv[1]?.endsWith('\\sandbox.ts');
if (isMain) {
  const demo = await runSandboxDemo();
  console.log(demo.sendBack.report);
  console.log('\n---\n');
  console.log(demo.clean.report);
  console.log('\n---\n');
  console.log(`failed juror panel size: ${demo.failedPanel.record.reviews.filter((r) => r.status === 'ok' || r.status === 'replaced').length}`);
}
