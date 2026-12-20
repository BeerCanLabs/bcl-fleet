// Usage:
//   node src/cli.ts tessa install --url http://127.0.0.1:PORT [--token <session>] [--plan-only]
//   node src/cli.ts tessa status --url http://127.0.0.1:PORT [--token <session>]
// Refuses a non-loopback factory unless --allow-live is set. This epic verifies against a double.

import { applyTessaInstall, planTessaInstall } from './tessa.ts';
import { httpTransport, readAgent } from './tessa-factory.ts';
import { assertInstallTarget } from './url.ts';
import { TESSA_DEFINITION } from './tessa-definition.ts';

const argv = process.argv.slice(2);
const flags = new Map<string, string>();
const bools = new Set<string>();
const pos: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === '--plan-only' || a === '--allow-live' || a === '--json') bools.add(a);
  else if (a.startsWith('--')) flags.set(a, argv[++i] ?? '');
  else pos.push(a);
}

const role = pos[0];
const cmd = pos[1];
const url = flags.get('--url');
if (role !== 'tessa' || (cmd !== 'install' && cmd !== 'status') || !url) {
  console.error('usage: node src/cli.ts tessa <install|status> --url <factory> [--token <session>] [--plan-only]');
  process.exit(2);
}

assertInstallTarget(url, bools.has('--allow-live'));
const token = flags.get('--token') ?? process.env.FACTORY_SESSION ?? 'double-session';
const transport = httpTransport(url.replace(/\/$/, ''), token);

if (cmd === 'status') {
  const agent = await readAgent(transport, TESSA_DEFINITION.identity);
  console.log(JSON.stringify({ installed: Boolean(agent), agent: agent ?? null, modelTier: null }, null, 2));
  process.exit(agent ? 0 : 1);
}

const plan = await planTessaInstall(transport);
if (bools.has('--plan-only')) {
  console.log(JSON.stringify(plan, null, 2));
  process.exit(0);
}
const result = await applyTessaInstall(transport);
console.log(JSON.stringify(result, null, 2));
