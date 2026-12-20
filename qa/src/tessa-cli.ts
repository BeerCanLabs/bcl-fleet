// Usage:
//   node src/tessa-cli.ts --story <story.md> --story-number <n> --target-url <url>
//     --allowed-hosts <h1,h2> --repo <org/repo> --pr <n> --head-sha <40 hex>
//     [--load-url <url>] [--out <dir>]
// Prints the contract qa-result and Flow's gate decision. Never prints a token.

import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { flowQaStory } from './flow.ts';
import type { TargetKind } from './types.ts';

const argv = process.argv.slice(2);
const flags = new Map<string, string>();
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a.startsWith('--')) flags.set(a, argv[++i] ?? '');
}

function need(name: string): string {
  const v = flags.get(name);
  if (!v) {
    console.error(`missing ${name}`);
    process.exit(2);
  }
  return v;
}

const storyPath = need('--story');
const target_url = need('--target-url');
const allowed_hosts = need('--allowed-hosts').split(',').map((s) => s.trim()).filter(Boolean);
const repo = need('--repo');
const pr = Number(need('--pr'));
const head_sha = need('--head-sha');
const story = Number(flags.get('--story-number') ?? '21');
const target_kind = (flags.get('--target-kind') ?? 'preview') as TargetKind;
const out = resolve(flags.get('--out') ?? 'qa-artifacts');
const load_url = flags.get('--load-url');

if (!Number.isInteger(pr) || pr < 1) {
  console.error('pr must be a positive integer');
  process.exit(2);
}
if (!/^[0-9a-f]{40}$/.test(head_sha)) {
  console.error('head-sha must be a 40-character lowercase hex SHA');
  process.exit(2);
}

mkdirSync(out, { recursive: true });
const outcome = await flowQaStory({
  repo,
  pr,
  head_sha,
  story,
  storyMarkdown: readFileSync(storyPath, 'utf8'),
  target_url,
  load_url: load_url || undefined,
  target_kind,
  allowed_hosts,
  artifact_dir: out,
});

console.log(JSON.stringify({ result: outcome.tessa.result, decision: outcome.decision }, null, 2));
process.exit(outcome.decision.action === 'hold' ? 1 : 0);
