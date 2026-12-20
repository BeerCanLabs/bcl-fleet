// Score the UX checklist and format the pull request comment.
// Missing evidence fails the matching row. The merge gate is not consulted here.

import { assertNoSecrets } from '../secrets/detect.ts';
import {
  UX_CHECKLIST,
  type UxChecklistRow,
  type UxEvidence,
} from './checklist.ts';

export type UxVerdictOutcome = 'approve' | 'changes_requested';

export interface UxVerdict {
  outcome: UxVerdictOutcome;
  head_sha: string;
  rows: UxChecklistRow[];
  failed: UxChecklistRow[];
  comment: string;
}

function row(
  id: UxChecklistRow['id'],
  passed: boolean,
  evidence: string,
): UxChecklistRow {
  const def = UX_CHECKLIST.find((r) => r.id === id);
  if (!def) throw new Error(`unknown checklist row ${id}`);
  return { id, title: def.title, passed, evidence };
}

function browserRow(e: UxEvidence['browserTests']): UxChecklistRow {
  if (!e.ran) return row('browser-tests', false, e.details ?? 'browser tests were not run');
  if (!e.passed) return row('browser-tests', false, e.details ?? 'browser tests failed');
  return row('browser-tests', true, e.details ?? 'browser tests passed');
}

function screenshotRow(
  id: 'desktop-screenshot' | 'mobile-screenshot',
  e: UxEvidence['desktopScreenshots'],
  viewport: 'desktop' | 'mobile',
): UxChecklistRow {
  if (!e.captured) return row(id, false, e.details ?? `${viewport} screenshots were not captured`);
  if (!e.passed) return row(id, false, e.details ?? `${viewport} screenshots failed`);
  const paths = e.paths?.length ? ` (${e.paths.join(', ')})` : '';
  return row(id, true, e.details ?? `${viewport} screenshots captured${paths}`);
}

function a11yRow(e: UxEvidence['accessibility']): UxChecklistRow {
  if (!e.ran) return row('accessibility', false, e.details ?? 'accessibility check was not run');
  if (!e.passed) return row('accessibility', false, e.details ?? 'accessibility check failed');
  return row('accessibility', true, e.details ?? 'accessibility check passed');
}

export function scoreChecklist(evidence: UxEvidence): UxChecklistRow[] {
  return [
    browserRow(evidence.browserTests),
    screenshotRow('desktop-screenshot', evidence.desktopScreenshots, 'desktop'),
    screenshotRow('mobile-screenshot', evidence.mobileScreenshots, 'mobile'),
    a11yRow(evidence.accessibility),
  ];
}

export function formatUxVerdictComment(verdict: Omit<UxVerdict, 'comment'>): string {
  const lines: string[] = [];
  if (verdict.outcome === 'approve') {
    lines.push('## UX verdict: approve');
  } else {
    lines.push('## UX verdict: changes requested');
  }
  lines.push('');
  lines.push(`Head: \`${verdict.head_sha}\``);
  lines.push('');
  lines.push('Checklist:');
  for (const r of verdict.rows) {
    lines.push(`- [${r.passed ? 'x' : ' '}] ${r.title} (\`${r.id}\`): ${r.evidence}`);
  }
  if (verdict.failed.length) {
    lines.push('');
    lines.push('Failed checklist rows:');
    for (const r of verdict.failed) {
      lines.push(`- \`${r.id}\`: ${r.title}. ${r.evidence}`);
    }
  }
  lines.push('');
  lines.push("Rev's code review is separate and unchanged.");
  lines.push('Whether this verdict is required for merge or advisory is still open; this comment does not change the merge gate.');
  return lines.join('\n');
}

export function buildUxVerdict(headSha: string, evidence: UxEvidence): UxVerdict {
  if (!/^[0-9a-f]{40}$/.test(headSha)) throw new Error('head_sha must be a 40-character hex SHA');
  assertNoSecrets(evidence);
  const rows = scoreChecklist(evidence);
  const failed = rows.filter((r) => !r.passed);
  const outcome: UxVerdictOutcome = failed.length === 0 ? 'approve' : 'changes_requested';
  const partial = { outcome, head_sha: headSha, rows, failed };
  const comment = formatUxVerdictComment(partial);
  assertNoSecrets(comment);
  return { ...partial, comment };
}
