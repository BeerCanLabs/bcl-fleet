// Gate a qa-result the way Flow does.
// Usage: node src/qa/cli.ts <qa-result.json> [--head <sha>]

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { gateQaResult } from './gate.ts';

export function runGateCli(argv: string[]): { status: number; stdout: string } {
  const args = [...argv];
  let head: string | undefined;
  const headAt = args.indexOf('--head');
  if (headAt >= 0) {
    head = args[headAt + 1];
    args.splice(headAt, 2);
  }
  const file = args[0];
  if (!file) return { status: 2, stdout: 'usage: node src/qa/cli.ts <qa-result.json> [--head <sha>]\n' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch (err) {
    return { status: 1, stdout: JSON.stringify({ action: 'hold', reason: 'qa_result_invalid', errors: [(err as Error).message] }) + '\n' };
  }
  const decision = gateQaResult({ result: parsed, current_head_sha: head });
  const status = decision.action === 'hold' ? 1 : 0;
  return { status, stdout: JSON.stringify(decision, null, 2) + '\n' };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const out = runGateCli(process.argv.slice(2));
  process.stdout.write(out.stdout);
  process.exit(out.status);
}
