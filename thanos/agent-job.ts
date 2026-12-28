#!/usr/bin/env node
// What the fleet's workflow in a product's repository runs for Thanos (jobs/workflows/fleet-thanos.yml).
//   REQUEST=<json> node thanos/agent-job.ts run|collect --state-dir <dir> --out <dir>
import { collect, runRequest } from './src/agent-job.ts';

const [what, ...rest] = process.argv.slice(2);
const flag = (n: string) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
const [stateDir, out] = [flag('--state-dir'), flag('--out')];
if (!stateDir || !out || (what !== 'run' && what !== 'collect')) { console.error('usage: agent-job.ts run|collect --state-dir <dir> --out <dir>'); process.exit(2); }
const { REQUEST, ...env } = process.env;
process.env = env; // the request goes to no other program
if (what === 'collect') await collect({ stateDir, out });
else process.exitCode = await runRequest(REQUEST, { repo: env.GITHUB_REPOSITORY, stateDir, out });
