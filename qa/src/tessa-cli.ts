// Usage:
//   node src/tessa-cli.ts --story <story.md> --story-number <n> --target-url <url>
//     --allowed-hosts <h1,h2> --repo <org/repo> --pr <n> --head-sha <40 hex>
//     [--load-url <url>] [--out <dir>] [--allow-private-network] [--production true|false]
//   node src/tessa-cli.ts --product <id> --story <story.md> --story-number <n>
//     --repo <org/repo> --pr <n> --head-sha <40 hex> [--environment <name>] [--state-dir <dir>] [--out <dir>]
// With --product, Tessa tests the test environment Thanos deployed for that product (docs/thanos-environments.md
// section 6) instead of a preview URL given by hand, and fails every criterion, saying why, when no matching
// environment is recorded.
// Prints the contract qa-result and Flo's gate decision. Never prints a token.

import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { flowQaStory } from './flow.ts';
import { productionFlag } from './flags.ts';
import { runTessaOnEnvironment } from './environment.ts';
import { defaultStateDir } from './setup.ts';
import type { TargetKind } from './types.ts';

const argv = process.argv.slice(2);
const flags = new Map<string, string>();
let allow_private_network = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === '--allow-private-network') allow_private_network = true;
  else if (a.startsWith('--')) flags.set(a, argv[++i] ?? '');
}
const production = productionFlag(flags.get('--production'));

function need(name: string): string {
  const v = flags.get(name);
  if (!v) {
    console.error(`missing ${name}`);
    process.exit(2);
  }
  return v;
}

const storyPath = need('--story');
const product = flags.get('--product');
const target_url = product ? '' : need('--target-url');
const allowed_hosts = product ? [] : need('--allowed-hosts').split(',').map((s) => s.trim()).filter(Boolean);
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
if (product) {
  const envRun = await runTessaOnEnvironment({
    stateDir: resolve(flags.get('--state-dir') ?? defaultStateDir()),
    product,
    environment: flags.get('--environment') || undefined,
    storyMarkdown: readFileSync(storyPath, 'utf8'),
    story,
    repo,
    pr,
    head_sha,
    artifact_dir: out,
    allow_private_network,
    production,
  });
  const gate = await import(new URL('../../portal/src/qa/gate.ts', import.meta.url).href) as {
    gateQaResult: (input: { result: unknown; current_head_sha?: string }) => { action: string };
  };
  const decision = gate.gateQaResult({ result: envRun.result, current_head_sha: head_sha });
  console.log(JSON.stringify({ environment: envRun.environment, result: envRun.result, decision }, null, 2));
  process.exit(decision.action === 'hold' ? 1 : 0);
}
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
  allow_private_network,
  production,
  artifact_dir: out,
});

console.log(JSON.stringify({ result: outcome.tessa.result, decision: outcome.decision }, null, 2));
process.exit(outcome.decision.action === 'hold' ? 1 : 0);
