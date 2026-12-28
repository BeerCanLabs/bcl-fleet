#!/usr/bin/env node
// What the fleet's workflow in a product's repository runs for Thanos (.github/workflows/thanos-job.yml).
//   GITHUB_EVENT_PATH=<file> node thanos/agent-job.ts where|run|collect --state-dir <dir> --out <dir>
import { appendFileSync } from 'node:fs';
import { collect, givenRequest, refuse, runRequest, whereTo } from './src/agent-job.ts';

const [what, ...rest] = process.argv.slice(2);
const flag = (n: string) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
const [stateDir, out] = [flag('--state-dir'), flag('--out')];
if (!stateDir || !out || !['where', 'run', 'collect'].includes(what!)) { console.error('usage: agent-job.ts where|run|collect --state-dir <dir> --out <dir>'); process.exit(2); }
const env = process.env;
const request = givenRequest(env.GITHUB_EVENT_PATH);
if (what === 'where') {
  try { appendFileSync(env.GITHUB_OUTPUT!, whereTo(request, env.GITHUB_REPOSITORY)); } catch (e) { refuse(out, e); console.error((e as Error).message); process.exitCode = 2; }
} else if (what === 'collect') await collect({ stateDir, out });
else process.exitCode = await runRequest(request, { repo: env.GITHUB_REPOSITORY, stateDir, out });
