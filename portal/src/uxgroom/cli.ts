// Usage:
//   node portal/src/uxgroom/cli.ts classify <story.md> [product-config.yaml]
//   node portal/src/uxgroom/cli.ts groom    <story.md> [product-config.yaml]
//   node portal/src/uxgroom/cli.ts check    <story.md> [product-config.yaml]
// Pass --ux-designer to treat fleet.uxDesigner as set when no config file is given.
// groom prints the story markdown. classify and check print a one-line result. Exit 0 on success.

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { resolveConfig, validateConfig, uxDesignerConfigured, type ConfigOverrides } from '../config/schema.ts';
import { parseFrontMatter } from '../dor/validate.ts';
import { addsNewScreen, applyUxGrooming, checkUxGrooming, shouldWakeUxDesigner } from './groom.ts';

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const pos = argv.filter((a) => !a.startsWith('--'));
const [cmd, storyPath, configPath] = pos;
if (!cmd || !storyPath || !['classify', 'groom', 'check'].includes(cmd)) {
  console.error('usage: node src/uxgroom/cli.ts <classify|groom|check> <story.md> [product-config.yaml] [--ux-designer]');
  process.exit(2);
}

const overrides: ConfigOverrides = configPath ? (parse(readFileSync(configPath, 'utf8')) as ConfigOverrides) : {};
if (flags.has('--ux-designer')) overrides.fleet = { ...(overrides.fleet ?? {}), uxDesigner: true };
const config = resolveConfig(overrides);
const cfgErrors = validateConfig(config);
if (cfgErrors.length) {
  console.error(`config invalid:\n  ${cfgErrors.join('\n  ')}`);
  process.exit(2);
}

const markdown = readFileSync(storyPath, 'utf8');
const header = parseFrontMatter(markdown);

if (cmd === 'classify') {
  const wake = shouldWakeUxDesigner(header, config);
  console.log(JSON.stringify({
    uxDesigner: uxDesignerConfigured(config),
    new_screen: addsNewScreen(header),
    wake,
  }));
  process.exit(0);
}

if (cmd === 'groom') {
  const r = applyUxGrooming(markdown, config);
  if (!r.woke) {
    console.error(`skipped: ${r.skipped}`);
    process.stdout.write(markdown);
    process.exit(0);
  }
  process.stdout.write(r.markdown);
  process.exit(0);
}

const errors = checkUxGrooming(header, config);
for (const e of errors) console.log(`ERROR  ${e}`);
console.log(errors.length ? 'UX GROOMING INCOMPLETE' : 'UX GROOMING OK');
process.exit(errors.length ? 1 : 0);
