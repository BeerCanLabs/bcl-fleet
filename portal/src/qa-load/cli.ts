// Usage:
//   node portal/src/qa-load/cli.ts run --url <preview> --mode smoke|load|performance --allow-host <host>
//   node portal/src/qa-load/cli.ts suite --url <preview> --allow-host <host> [--repo owner/name --pr N --sha SHA --post]
// Prints the structured summary. --post writes the PR comment when GITHUB_TOKEN is set; the token is never printed.

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { resolveConfig, validateConfig, type ConfigOverrides } from '../config/schema.ts';
import { defaultsFromConfig, LOAD_MODES, type LoadMode } from './defaults.ts';
import { runMode, runSuite } from './index.ts';
import { postSummary } from './post.ts';
import { publicSummary, renderComment } from './summary.ts';

const argv = process.argv.slice(2);
const flags = new Map<string, string[]>();
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a.startsWith('--')) {
    const key = a.slice(2);
    const next = argv[i + 1];
    const value = next && !next.startsWith('--') ? argv[++i]! : 'true';
    flags.set(key, [...(flags.get(key) ?? []), value]);
  } else pos.push(a);
}

const cmd = pos[0];
const url = flags.get('url')?.[0];
const allowed = flags.get('allow-host') ?? [];
if (!cmd || !url || (cmd !== 'run' && cmd !== 'suite')) {
  console.error('usage: node src/qa-load/cli.ts <run|suite> --url <preview> --allow-host <host> [--mode smoke|load|performance] [--p95-ms N] [--error-rate N] [--repo owner/name --pr N --sha SHA --post]');
  process.exit(2);
}

const configPath = flags.get('config')?.[0];
const config = resolveConfig(configPath ? (parse(readFileSync(configPath, 'utf8')) as ConfigOverrides) : {});
const cfgErrors = validateConfig(config);
if (cfgErrors.length) {
  console.error(`config invalid:\n  ${cfgErrors.join('\n  ')}`);
  process.exit(2);
}
const defaults = defaultsFromConfig(config.qa.load);
const allowedHosts = allowed.length ? allowed : config.qa.load.allowed_hosts;

const thresholds = {
  p95_ms: flags.get('p95-ms')?.[0] ? Number(flags.get('p95-ms')![0]) : undefined,
  error_rate: flags.get('error-rate')?.[0] ? Number(flags.get('error-rate')![0]) : undefined,
};

const common = {
  target_url: url,
  allowed_hosts: allowedHosts,
  defaults,
  thresholds,
  vus: flags.get('vus')?.[0] ? Number(flags.get('vus')![0]) : undefined,
  duration_seconds: flags.get('duration')?.[0] ? Number(flags.get('duration')![0]) : undefined,
  rps: flags.get('rps')?.[0] ? Number(flags.get('rps')![0]) : undefined,
};

const repo = flags.get('repo')?.[0];
const pr = flags.get('pr')?.[0] ? Number(flags.get('pr')![0]) : undefined;
const sha = flags.get('sha')?.[0];

let suite;
if (cmd === 'run') {
  const mode = (flags.get('mode')?.[0] ?? 'smoke') as LoadMode;
  if (!LOAD_MODES.includes(mode)) {
    console.error(`unknown mode ${mode}`);
    process.exit(2);
  }
  const run = await runMode({ ...common, mode });
  suite = { target_url: url, head_sha: sha, repo, pr, runs: [run], verdict: run.verdict };
} else {
  suite = await runSuite({ ...common, head_sha: sha, repo, pr });
}

const comment = renderComment(suite);
console.log(JSON.stringify(publicSummary(suite), null, 2));

if (flags.has('post')) {
  if (!repo || !pr) {
    console.error('--post requires --repo and --pr');
    process.exit(2);
  }
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    console.error('GITHUB_TOKEN is not set; comment body follows');
    console.log(comment);
    process.exit(2);
  }
  const posted = await postSummary({ repo, pr, body: comment, token });
  console.error(posted.updated ? `updated ${posted.comment_url}` : `posted ${posted.comment_url}`);
}

process.exit(suite.verdict === 'pass' ? 0 : 1);
