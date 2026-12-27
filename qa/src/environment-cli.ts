// Usage:
//   node src/environment-cli.ts --product <id> --story <story.md> --repo <org/repo> --pr <n> --head-sha <40 hex>
//     [--environment <name>] [--story-number <n>] [--state-dir <dir>] [--out <dir>] [--health-path /health] [--api-path /api/notes]
//     [--allow-private-network] [--production true|false]
// Runs Tessa against the test environment Thanos deployed for the product and prints the qa-result.
// Exit 0 on overall pass, 1 otherwise.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runTessaOnEnvironment } from './environment.ts';
import { defaultStateDir } from './setup.ts';
import { productionFlag } from './flags.ts';

const argv = process.argv.slice(2);
const flags = new Map<string, string>();
let allow_private_network = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--allow-private-network') allow_private_network = true;
  else if (argv[i]!.startsWith('--')) flags.set(argv[i]!, argv[++i] ?? '');
}
function need(name: string): string {
  const v = flags.get(name);
  if (!v) { console.error(`missing ${name}`); process.exit(2); }
  return v;
}

const out = resolve(flags.get('--out') ?? 'qa-artifacts');
mkdirSync(out, { recursive: true });
const result = await runTessaOnEnvironment({
  stateDir: resolve(flags.get('--state-dir') ?? defaultStateDir()),
  product: need('--product'),
  environment: flags.get('--environment') || undefined,
  storyMarkdown: readFileSync(need('--story'), 'utf8'),
  story: Number(flags.get('--story-number') ?? '1'),
  repo: need('--repo'),
  pr: Number(need('--pr')),
  head_sha: need('--head-sha'),
  artifact_dir: out,
  health_path: flags.get('--health-path') || undefined,
  api_path: flags.get('--api-path') || undefined,
  allow_private_network,
  production: productionFlag(flags.get('--production')),
  post: (output) => {
    writeFileSync(join(out, 'qa-result.json'), JSON.stringify(output.result, null, 2));
    writeFileSync(join(out, 'comment.md'), output.comment);
    console.log(JSON.stringify({ environment: output.environment, result: output.result }, null, 2));
  },
});
process.exit(result.result.overall === 'pass' ? 0 : 1);
