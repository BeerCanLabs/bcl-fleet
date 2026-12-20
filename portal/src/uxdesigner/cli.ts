// Usage:
//   node portal/src/uxdesigner/cli.ts demo [--config product-config.yaml]
//   node portal/src/uxdesigner/cli.ts wake [--config product-config.yaml] [--message text]
//   node portal/src/uxdesigner/cli.ts permissions
// demo enables fleet.uxDesigner with the model left unset, has Flow wake the agent, and prints the reply
// plus merge/deploy refusals. Exit 0 when the agent answers and cannot merge or deploy.

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { resolveConfig, validateConfig, type ConfigOverrides } from '../config/schema.ts';
import { flowWakeUxDesigner, liveDemo } from './flow.ts';
import { uxDesignerRights } from './permissions.ts';

const argv = process.argv.slice(2);
const flags = new Map<string, string>();
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a.startsWith('--')) flags.set(a, argv[++i] ?? '');
  else pos.push(a);
}
const cmd = pos[0];

function loadConfig(enableIfMissing: boolean) {
  const path = flags.get('--config');
  const overrides: ConfigOverrides = path ? (parse(readFileSync(path, 'utf8')) as ConfigOverrides) : {};
  if (enableIfMissing && overrides.fleet?.uxDesigner == null) {
    overrides.fleet = { ...(overrides.fleet ?? {}), uxDesigner: {} };
  }
  const config = resolveConfig(overrides);
  const errors = validateConfig(config);
  if (errors.length) {
    console.error(`config invalid:\n  ${errors.join('\n  ')}`);
    process.exit(2);
  }
  return config;
}

if (cmd === 'permissions') {
  console.log(JSON.stringify(uxDesignerRights(), null, 2));
  process.exit(0);
}

if (cmd === 'wake') {
  const config = loadConfig(false);
  const result = flowWakeUxDesigner({ config, message: flags.get('--message') || 'Are you live?' });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.woke && result.reply?.status === 'done' ? 0 : 1);
}

if (cmd === 'demo') {
  const config = loadConfig(true);
  const demo = liveDemo(config);
  console.log(JSON.stringify({
    demo: 'UX Designer agent is live',
    model: config.fleet.uxDesigner?.model ?? null,
    ...demo,
  }, null, 2));
  const ok = demo.wake.woke
    && demo.wake.started
    && demo.wake.skill === 'ux-designer'
    && demo.wake.reply?.status === 'done'
    && demo.wake.rights?.can_merge === false
    && demo.wake.rights?.can_deploy === false
    && demo.merge_attempt?.status === 'refused'
    && demo.deploy_attempt?.status === 'refused'
    && (config.fleet.uxDesigner?.model ?? null) === (demo.wake.model ?? null);
  process.exit(ok ? 0 : 1);
}

console.error('usage: node src/uxdesigner/cli.ts <demo|wake|permissions> [--config product-config.yaml] [--message text]');
process.exit(2);
