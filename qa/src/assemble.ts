// Map browser and load fragments into the pinned qa-result Flo gates on.

import { onlyOpened, criterionText } from './story.ts';
import type { AcceptanceCriterion } from './types.ts';
import type { QaBrowserResult } from './types.ts';
import { classifyCriterion } from './classify.ts';

export type EvidenceKind = 'browser' | 'load' | 'smoke' | 'log' | 'screenshot' | 'other';

export interface QaEvidence {
  kind: EvidenceKind;
  summary: string;
  ref?: string;
}

export interface QaCriterion {
  id: string;
  criterion: string;
  result: 'pass' | 'fail';
  evidence: QaEvidence[];
}

export interface QaResult {
  schema: 'qa-result';
  story: number;
  repo: string;
  pr: number;
  head_sha: string;
  overall: 'pass' | 'fail';
  criteria: QaCriterion[];
}

export interface LoadRunSummary {
  mode: string;
  request_count: number;
  error_rate: number;
  latency_ms: { p50: number; p95: number; p99: number };
  thresholds: { p95_ms: number; error_rate: number };
  verdict: 'pass' | 'fail' | 'blocked';
  blocked_reason?: string;
}

export interface LoadSuiteSummary {
  target_url: string;
  verdict: 'pass' | 'fail' | 'blocked';
  runs: LoadRunSummary[];
}

function clip(text: string, max = 500): string {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (trimmed.length <= max) return trimmed || 'no evidence recorded';
  return `${trimmed.slice(0, max - 1)}…`;
}

/** Said of a page that was looked at without the action its criterion is about (skills/qa/tessa_story.py knows it by these words). */
export const ONLY_OPENED = 'the page was only opened: what it shows after the action is proven by the test of the story, not here';

function evidence(kind: EvidenceKind, summary: string, ref?: string): QaEvidence {
  const item: QaEvidence = { kind, summary: clip(summary) };
  if (ref) item.ref = clip(ref);
  return item;
}

function browserEvidence(report: QaBrowserResult['criteria'][number] | undefined, fallback: string): QaEvidence[] {
  if (!report) return [evidence('log', fallback)];
  const items: QaEvidence[] = [
    evidence('browser', report.evidence.reason || report.evidence.log || `${report.id} ${report.result}`, report.id),
  ];
  if (report.evidence.screenshot) {
    items.push(evidence('screenshot', `${report.id} screenshot`, report.evidence.screenshot));
  }
  if (report.evidence.console_errors.length || report.evidence.network_errors.length) {
    items.push(evidence(
      'log',
      [...report.evidence.console_errors, ...report.evidence.network_errors].join('; ') || 'browser error log',
      report.id,
    ));
  }
  return items;
}

function loadEvidence(suite: LoadSuiteSummary): QaEvidence[] {
  if (!suite.runs.length) return [evidence('log', 'load checks produced no runs')];
  return suite.runs.map((run) => {
    const kind: EvidenceKind = run.mode === 'smoke' ? 'smoke' : 'load';
    if (run.verdict === 'blocked') {
      return evidence(kind, `${run.mode} blocked: ${run.blocked_reason ?? 'blocked'}`, suite.target_url);
    }
    return evidence(
      kind,
      `${run.mode} p95=${run.latency_ms.p95}ms (threshold ${run.thresholds.p95_ms}ms) error_rate=${run.error_rate} (threshold ${run.thresholds.error_rate}) verdict=${run.verdict}`,
      suite.target_url,
    );
  });
}

export function storyNumber(ref: string | undefined, fallback: number): number {
  const m = /(\d+)/.exec(ref ?? '');
  if (m) return Number(m[1]);
  return fallback;
}

export function assembleQaResult(input: {
  story: number;
  repo: string;
  pr: number;
  head_sha: string;
  criteria: AcceptanceCriterion[];
  browser: QaBrowserResult;
  load: LoadSuiteSummary;
}): QaResult {
  const browserById = new Map(input.browser.criteria.map((c) => [c.id, c]));
  const criteria: QaCriterion[] = input.criteria.map((ac) => {
    const kind = classifyCriterion(ac);
    const text = clip(criterionText(ac));
    if (kind === 'browser') {
      const report = browserById.get(ac.id);
      const failed = !report || report.result !== 'pass' || input.browser.verdict === 'blocked';
      return {
        id: ac.id,
        criterion: text,
        result: failed ? 'fail' : 'pass',
        evidence: [
          ...browserEvidence(report, input.browser.blocked_reason ?? 'browser check did not run'),
          ...(!failed && onlyOpened(ac) ? [evidence('other', ONLY_OPENED)] : []),
        ],
      };
    }
    if (kind === 'load') {
      const failed = input.load.verdict !== 'pass';
      return {
        id: ac.id,
        criterion: text,
        result: failed ? 'fail' : 'pass',
        evidence: loadEvidence(input.load),
      };
    }
    return {
      id: ac.id,
      criterion: text,
      result: 'fail',
      evidence: [evidence('other', 'Tessa has no independent browser or load check for this criterion')],
    };
  });
  return {
    schema: 'qa-result',
    story: input.story,
    repo: input.repo,
    pr: input.pr,
    head_sha: input.head_sha,
    overall: criteria.every((c) => c.result === 'pass') ? 'pass' : 'fail',
    criteria,
  };
}

export const COMBINED_COMMENT_MARKER = 'tessa-qa-result:';

export function renderCombinedComment(result: QaResult, extras: { target_url: string; browser: QaBrowserResult; load: LoadSuiteSummary }): string {
  const lines = [
    `<!-- ${COMBINED_COMMENT_MARKER} ${result.head_sha} -->`,
    '## Tessa QA result',
    '',
    `**Overall:** ${result.overall}`,
    `**Head:** \`${result.head_sha}\``,
    `**Preview:** ${extras.target_url}`,
    `**Story:** #${result.story}`,
    '',
    '| Criterion | Result | Evidence |',
    '|---|---|---|',
  ];
  for (const c of result.criteria) {
    const summary = c.evidence.map((e) => `${e.kind}: ${e.summary}`).join('; ');
    lines.push(`| ${c.id} | ${c.result} | ${summary.replace(/\|/g, '\\|')} |`);
  }
  lines.push('', 'Browser verdict: **' + extras.browser.verdict + '**. Load verdict: **' + extras.load.verdict + '**.');
  lines.push('', '```json', JSON.stringify(result, null, 2), '```', '');
  lines.push('_Tessa does not merge, deploy, edit the code under test, or judge review._', '');
  return lines.join('\n');
}
