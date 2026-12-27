// Usage:
//   node src/cli.ts --story <story.md> --target-url <url> --allowed-hosts <h1,h2>
//     --repo <org/repo> --pr <n> --head-sha <40 hex> [--target-kind preview|non-prod]
//     [--out <dir>] [--post] [--check-timeout <s>] [--run-timeout <s>]
//     [--allow-private-network] [--production true|false]
//
// Exit 0 on pass, 1 on fail or blocked, 2 on usage error. Never prints a token.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderComment } from './comment.ts';
import { hasGitHubToken, livePoster, postEvidenceComment } from './github.ts';
import { runBrowserChecks } from './runner.ts';
import { productionFlag } from './flags.ts';
import { DEFAULT_CHECK_TIMEOUT_SECONDS, DEFAULT_RUN_TIMEOUT_SECONDS, type TargetKind } from './types.ts';

const argv = process.argv.slice(2);
const flags = new Map<string, string>();
const bools = new Set<string>();
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === '--post' || a === '--allow-private-network') bools.add(a);
  else if (a.startsWith('--')) flags.set(a, argv[++i] ?? '');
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
const target_kind = (flags.get('--target-kind') ?? 'preview') as TargetKind;
const out = resolve(flags.get('--out') ?? 'qa-artifacts');
const check_timeout_seconds = Number(flags.get('--check-timeout') ?? DEFAULT_CHECK_TIMEOUT_SECONDS);
const run_timeout_seconds = Number(flags.get('--run-timeout') ?? DEFAULT_RUN_TIMEOUT_SECONDS);

if (!Number.isInteger(pr) || pr < 1) {
  console.error('pr must be a positive integer');
  process.exit(2);
}
if (!/^[0-9a-f]{40}$/.test(head_sha)) {
  console.error('head-sha must be a 40-character lowercase hex SHA');
  process.exit(2);
}

mkdirSync(out, { recursive: true });
const result = await runBrowserChecks({
  repo,
  pr,
  head_sha,
  storyMarkdown: readFileSync(storyPath, 'utf8'),
  target_url,
  target_kind,
  allowed_hosts,
  allow_private_network: bools.has('--allow-private-network'),
  production: productionFlag(flags.get('--production')),
  artifact_dir: out,
  check_timeout_seconds,
  run_timeout_seconds,
});
const comment = renderComment(result);
writeFileSync(resolve(out, 'comment.md'), comment);
writeFileSync(resolve(out, 'qa-result.json'), JSON.stringify(result, null, 2));

console.log(`verdict ${result.verdict}`);
for (const c of result.criteria) console.log(`${c.id} ${c.result}`);

if (bools.has('--post')) {
  if (!hasGitHubToken()) {
    console.error(' --post needs GITHUB_TOKEN or GH_TOKEN in the environment');
    process.exit(2);
  }
  const posted = await postEvidenceComment(livePoster, repo, pr, head_sha, comment);
  console.log(posted.updated ? `updated ${posted.url}` : `posted ${posted.url}`);
}

process.exit(result.verdict === 'pass' ? 0 : 1);
