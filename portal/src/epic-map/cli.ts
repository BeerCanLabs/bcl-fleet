// Usage: node src/epic-map/cli.ts <epic.md> [--story <[id=]story.md[:status]> ...] [--status <id=done|in_progress|ready|planned> ...] [--config <product-config-overrides.yaml>] [--write]
// Prints the rendered Epic Map Markdown to stdout (or updates <epic.md> in place with --write) and exits 0.
// Exit 1 on validation/secret errors (never echoing secret values); exit 2 on usage or config errors.

import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parse } from 'yaml';
import { resolveConfig, validateConfig, type ConfigOverrides } from '../config/schema.ts';
import { SecretRejectedError } from '../secrets/detect.ts';
import {
  analyzeEpicMap,
  applyEpicMapToMarkdown,
  EpicMapError,
  epicSpecFromMarkdown,
  normalizeStoryRef,
  storyNodeFromMarkdown,
  type StoryNode,
  type StoryStatus,
} from './map.ts';

const VALID_STATUSES = new Set<StoryStatus>(['planned', 'ready', 'in_progress', 'done']);

function usage(): never {
  console.error(
    'usage: node src/epic-map/cli.ts <epic.md> [--story <[id=]story.md[:status]> ...] [--status <id=planned|ready|in_progress|done> ...] [--config <product-config-overrides.yaml>] [--write]',
  );
  process.exit(2);
}

const args = process.argv.slice(2);
let epicPath: string | undefined;
let configPath: string | undefined;
let writeInPlace = false;
const storyArgs: string[] = [];
const statusArgs: string[] = [];

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]!;
  if (arg === '--write') {
    writeInPlace = true;
  } else if (arg === '--config') {
    const next = args[i + 1];
    if (!next) usage();
    configPath = next;
    i += 1;
  } else if (arg === '--story') {
    const next = args[i + 1];
    if (!next) usage();
    storyArgs.push(next);
    i += 1;
  } else if (arg === '--status') {
    const next = args[i + 1];
    if (!next) usage();
    statusArgs.push(next);
    i += 1;
  } else if (arg.startsWith('-')) {
    usage();
  } else if (!epicPath) {
    epicPath = arg;
  } else {
    usage();
  }
}

if (!epicPath) usage();

const config = resolveConfig(configPath ? (parse(readFileSync(configPath, 'utf8')) as ConfigOverrides) : {});
const cfgErrors = validateConfig(config);
if (cfgErrors.length) {
  console.error(`config invalid:\n  ${cfgErrors.join('\n  ')}`);
  process.exit(2);
}

try {
  const epicMarkdown = readFileSync(epicPath, 'utf8');
  const epic = epicSpecFromMarkdown(epicMarkdown);
  const nodes = new Map<string, StoryNode>();

  for (const spec of storyArgs) {
    let rest = spec;
    let status: StoryStatus = 'planned';
    const statusMatch = /^(.*):(planned|ready|in_progress|done)$/.exec(rest);
    if (statusMatch) {
      rest = statusMatch[1]!;
      status = statusMatch[2] as StoryStatus;
    }
    const eqIdx = rest.indexOf('=');
    const id = eqIdx > 0 ? normalizeStoryRef(rest.slice(0, eqIdx)) : `#${basename(rest, '.md')}`;
    const filePath = eqIdx > 0 ? rest.slice(eqIdx + 1) : rest;
    const node = storyNodeFromMarkdown(id, readFileSync(filePath, 'utf8'), status);
    nodes.set(node.id, node);
  }

  for (const spec of statusArgs) {
    const eqIdx = spec.indexOf('=');
    if (eqIdx <= 0) usage();
    const id = normalizeStoryRef(spec.slice(0, eqIdx));
    const status = spec.slice(eqIdx + 1) as StoryStatus;
    if (!id || !VALID_STATUSES.has(status)) usage();
    const existing = nodes.get(id);
    if (existing) {
      existing.status = status;
    } else {
      nodes.set(id, { id, status });
    }
  }

  const result = analyzeEpicMap({ epic, stories: [...nodes.values()] }, config);
  for (const w of result.warnings) {
    console.error(`WARN   ${w}`);
  }

  if (writeInPlace) {
    const updated = applyEpicMapToMarkdown(epicMarkdown, result.markdown);
    writeFileSync(epicPath, updated, 'utf8');
    console.log(`UPDATED ${epicPath}`);
  } else {
    console.log(result.markdown);
  }
  process.exit(0);
} catch (err) {
  if (err instanceof EpicMapError || err instanceof SecretRejectedError) {
    console.error(`ERROR  ${err.message}`);
    process.exit(1);
  }
  console.error(`ERROR  ${(err as Error).message}`);
  process.exit(1);
}
