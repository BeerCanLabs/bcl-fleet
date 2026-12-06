// Usage: node portal/src/dor/cli.ts <story.md> [product-config-overrides.yaml]
// Exit 0 when Ready, 1 when not. Prints errors and warnings; never prints file contents.

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { resolveConfig, validateConfig, type ConfigOverrides } from '../config/schema.ts';
import { checkStoryMarkdown } from './validate.ts';

const [storyPath, configPath] = process.argv.slice(2);
if (!storyPath) {
  console.error('usage: node src/dor/cli.ts <story.md> [product-config-overrides.yaml]');
  process.exit(2);
}
const config = resolveConfig(configPath ? (parse(readFileSync(configPath, 'utf8')) as ConfigOverrides) : {});
const cfgErrors = validateConfig(config);
if (cfgErrors.length) {
  console.error(`config invalid:\n  ${cfgErrors.join('\n  ')}`);
  process.exit(2);
}
const r = checkStoryMarkdown(readFileSync(storyPath, 'utf8'), config);
for (const e of r.errors) console.log(`ERROR  ${e}`);
for (const w of r.warnings) console.log(`WARN   ${w}`);
console.log(r.ready ? 'READY' : 'NOT READY');
process.exit(r.ready ? 0 : 1);
