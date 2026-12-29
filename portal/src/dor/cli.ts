// Usage: node portal/src/dor/cli.ts <story.md> [product-config-overrides.yaml]
//          --epic <epic.md> --map <epic-map.yaml> --map-label <epic-map:approved|epic-map:proposed|none> --map-approved-version <n>
//          --epic-review-outcome <pass_to_approval|send_back> --epic-review-sha256 <hex> --epic-review-author <rev>
//          --for-review   check that an epic may start its two-pass review (approval and review record not required)
//                         This tool cannot see the portal's records, so it always asks for the product lens. An epic of an
//                         approved intent map needs no signature: ask the portal (POST /api/products/:id/ready).
//          --team <team.yaml>
// Exit 0 when Ready, 1 when not. Prints errors and warnings; never prints file contents.
// The epic, the map and the approval (the epic issue's label and the version the product team approved) come from the
// harness; without them a story is never Ready. Without the product team, signatures do not count.

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { resolveConfig, validateConfig, type ConfigOverrides } from '../config/schema.ts';
import { parseEpicMap } from '../epicmap/validate.ts';
import { resolveFleetConfig, validateFleetConfig, type FleetConfig } from '../setup/fleet-config.ts';
import { checkEpicReadyForReview, checkStoryMarkdown, parseFrontMatter, type EpicContext } from './validate.ts';
import type { TeamMember } from '../approval/count.ts';

const argv = process.argv.slice(2);
const flags = new Map<string, string>();
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === '--for-review') flags.set(a, '1');
  else if (a.startsWith('--')) flags.set(a, argv[++i] ?? '');
  else pos.push(a);
}
const [storyPath, configPath] = pos;
if (!storyPath) {
  console.error('usage: node src/dor/cli.ts <story.md> [product-config-overrides.yaml] --epic <epic.md> --map <epic-map.yaml> --map-label <label|none> --map-approved-version <n> --team <team.yaml>');
  process.exit(2);
}
const config = resolveConfig(configPath ? (parse(readFileSync(configPath, 'utf8')) as ConfigOverrides) : {});
const cfgErrors = validateConfig(config);
if (cfgErrors.length) {
  console.error(`config invalid:\n  ${cfgErrors.join('\n  ')}`);
  process.exit(2);
}
const ctx: EpicContext = {};
if (flags.get('--epic')) {
  const epicMarkdown = readFileSync(flags.get('--epic')!, 'utf8');
  ctx.epic = parseFrontMatter(epicMarkdown);
  ctx.epic_markdown = epicMarkdown;
}
if (flags.get('--map')) ctx.map = parseEpicMap(readFileSync(flags.get('--map')!, 'utf8'));
if (flags.get('--epic-review-outcome') || flags.get('--epic-review-sha256')) {
  ctx.review = {
    outcome: flags.get('--epic-review-outcome') ?? '',
    text_sha256: flags.get('--epic-review-sha256') ?? '',
    author: flags.get('--epic-review-author') ?? 'rev',
  };
}
const label = flags.get('--map-label');
ctx.approval = {
  label: label === 'epic-map:approved' || label === 'epic-map:proposed' ? label : null,
  approved_version: flags.has('--map-approved-version') ? Number(flags.get('--map-approved-version')) : null,
};
let fleet: FleetConfig | undefined;
if (flags.get('--fleet')) {
  fleet = resolveFleetConfig(parse(readFileSync(flags.get('--fleet')!, 'utf8')) as Partial<FleetConfig>);
  const fleetErrors = validateFleetConfig(fleet);
  if (fleetErrors.length) {
    console.error(`fleet config invalid:\n  ${fleetErrors.join('\n  ')}`);
    process.exit(2);
  }
}
if (flags.get('--team')) {
  const team = parse(readFileSync(flags.get('--team')!, 'utf8')) as TeamMember[];
  if (!Array.isArray(team)) {
    console.error('team file must be a YAML list of {id, role}');
    process.exit(2);
  }
  ctx.team = team;
}
const markdown = readFileSync(storyPath, 'utf8');
if (!ctx.epic_markdown) {
  try {
    const header = parseFrontMatter(markdown);
    if (header.kind === 'epic') {
      ctx.epic = header;
      ctx.epic_markdown = markdown;
    }
  } catch { /* story check reports the parse error */ }
}
if (flags.has('--for-review')) {
  const header = parseFrontMatter(markdown);
  const r = checkEpicReadyForReview(header, config, ctx);
  for (const e of r.errors) console.log(`ERROR  ${e}`);
  for (const w of r.warnings) console.log(`WARN   ${w}`);
  console.log(r.ready ? 'READY FOR REVIEW' : 'NOT READY FOR REVIEW');
  process.exit(r.ready ? 0 : 1);
}
const r = checkStoryMarkdown(markdown, config, ctx, fleet);
for (const e of r.errors) console.log(`ERROR  ${e}`);
for (const w of r.warnings) console.log(`WARN   ${w}`);
console.log(r.ready ? 'READY' : 'NOT READY');
process.exit(r.ready ? 0 : 1);
