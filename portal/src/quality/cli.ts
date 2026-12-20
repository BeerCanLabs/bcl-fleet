// Usage: node portal/src/quality/cli.ts --product <id> --team <team.yaml> [--config overrides.yaml]
//          [--epic <epic.md> --map <epic-map.yaml> --map-label <label|none> --map-approved-version <n>]
//          <story.md> [<story.md> ...]
// Checks each story against that product's Ready rules. Exit 0 only when every story is Ready.

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { resolveConfig, validateConfig, type ConfigOverrides } from '../config/schema.ts';
import { parseEpicMap } from '../epicmap/validate.ts';
import { parseFrontMatter, type EpicContext } from '../dor/validate.ts';
import type { TeamMember } from '../approval/count.ts';
import { checkStories, type StoryToCheck } from './loop.ts';

const argv = process.argv.slice(2);
const flags = new Map<string, string>();
const stories: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a.startsWith('--')) flags.set(a, argv[++i] ?? '');
  else stories.push(a);
}

const productId = flags.get('--product') ?? '';
const teamPath = flags.get('--team');
if (!productId || !teamPath || stories.length === 0) {
  console.error('usage: node src/quality/cli.ts --product <id> --team <team.yaml> [--config overrides.yaml] [--epic <epic.md> --map <epic-map.yaml> --map-label <label|none> --map-approved-version <n>] <story.md>...');
  process.exit(2);
}

const config = resolveConfig(flags.get('--config') ? (parse(readFileSync(flags.get('--config')!, 'utf8')) as ConfigOverrides) : {});
const cfgErrors = validateConfig(config);
if (cfgErrors.length) {
  console.error(`config invalid:\n  ${cfgErrors.join('\n  ')}`);
  process.exit(2);
}

const team = parse(readFileSync(teamPath, 'utf8')) as TeamMember[];
if (!Array.isArray(team)) {
  console.error('team file must be a YAML list of {id, role}');
  process.exit(2);
}

const ctx: EpicContext = {};
if (flags.get('--epic')) {
  const epicMarkdown = readFileSync(flags.get('--epic')!, 'utf8');
  ctx.epic = parseFrontMatter(epicMarkdown);
  ctx.epic_markdown = epicMarkdown;
}
// Rev's two-pass review of the epic's current text (#79). Without it a story is not Ready.
if (flags.get('--epic-review-outcome') || flags.get('--epic-review-sha256')) {
  ctx.review = {
    outcome: flags.get('--epic-review-outcome') ?? '',
    text_sha256: flags.get('--epic-review-sha256') ?? '',
    author: flags.get('--epic-review-author') ?? 'rev',
  };
}
if (flags.get('--map')) ctx.map = parseEpicMap(readFileSync(flags.get('--map')!, 'utf8'));
const label = flags.get('--map-label');
ctx.approval = {
  label: label === 'epic-map:approved' || label === 'epic-map:proposed' ? label : null,
  approved_version: flags.has('--map-approved-version') ? Number(flags.get('--map-approved-version')) : null,
};

const inputs: StoryToCheck[] = stories.map((path) => ({ markdown: readFileSync(path, 'utf8'), ctx }));
const results = checkStories(inputs, { productId, config, team });
let allReady = true;
for (const r of results) {
  console.log(`${r.ref} ${r.ready ? 'READY' : 'NOT READY'}`);
  for (const e of r.errors) console.log(`  ERROR  ${e}`);
  for (const w of r.warnings) console.log(`  WARN   ${w}`);
  if (!r.ready) allReady = false;
}
process.exit(allReady ? 0 : 1);
