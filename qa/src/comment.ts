import { COMMENT_MARKER_PREFIX, type QaBrowserResult } from './types.ts';
import { assertNoSecrets } from './secrets.ts';

export function commentMarker(head_sha: string): string {
  return `<!-- ${COMMENT_MARKER_PREFIX} ${head_sha} -->`;
}

function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function renderComment(result: QaBrowserResult): string {
  const lines: string[] = [
    commentMarker(result.head_sha),
    '## Tessa browser checks',
    '',
    `**Verdict:** ${result.verdict}`,
    `**Head:** \`${result.head_sha}\``,
    `**Preview:** ${result.target_url}`,
    `**Story:** ${result.story}`,
    `**Kind:** ${result.target_kind}`,
    '',
  ];
  if (result.blocked_reason) {
    lines.push(`Blocked: ${result.blocked_reason}`, '');
  }
  lines.push('| Criterion | Result | Evidence |', '|---|---|---|');
  for (const c of result.criteria) {
    const bits: string[] = [];
    if (c.evidence.screenshot) bits.push(`screenshot \`${c.evidence.screenshot}\``);
    if (c.evidence.console_errors.length) bits.push(`${c.evidence.console_errors.length} console error(s)`);
    if (c.evidence.network_errors.length) bits.push(`${c.evidence.network_errors.length} network error(s)`);
    if (c.evidence.reason) bits.push(c.evidence.reason);
    if (!bits.length) bits.push(c.evidence.log || '—');
    lines.push(`| ${cell(c.id)} | ${c.result} | ${cell(bits.join('; '))} |`);
  }
  const failing = result.criteria.filter((c) => c.result === 'fail');
  if (failing.length) {
    lines.push('', '### Error logs', '');
    for (const c of failing) {
      lines.push(`#### ${c.id}`, '', '```', c.evidence.log || '(no log)', '```', '');
      if (c.evidence.console_errors.length) {
        lines.push('Console errors:', '', '```', ...c.evidence.console_errors, '```', '');
      }
      if (c.evidence.network_errors.length) {
        lines.push('Network errors:', '', '```', ...c.evidence.network_errors, '```', '');
      }
    }
  }
  lines.push('', `_Run ${result.started_at} → ${result.finished_at}. Tessa does not merge, deploy, or edit the code under test._`, '');
  const body = lines.join('\n');
  assertNoSecrets(body);
  return body;
}
