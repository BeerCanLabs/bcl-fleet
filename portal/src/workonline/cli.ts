// Usage:
//   node portal/src/workonline/cli.ts check <snapshot.json>
//   node portal/src/workonline/cli.ts resume <snapshot.json>
//   node portal/src/workonline/cli.ts require-push --remote <name|none> --can-push <true|false>
//   node portal/src/workonline/cli.ts check-docs
// Exit 0 when the check passes. Prints plain results; never prints secrets.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkRun, docsStateRules, requirePush, resumeFromGitHub, type RunSnapshot } from './check.ts';

const argv = process.argv.slice(2);
const cmd = argv[0];

function loadSnapshot(path: string | undefined): RunSnapshot {
  if (!path) {
    console.error('usage: node src/workonline/cli.ts <check|resume> <snapshot.json>');
    process.exit(2);
  }
  return JSON.parse(readFileSync(path, 'utf8')) as RunSnapshot;
}

if (cmd === 'require-push') {
  const remoteFlag = argv.indexOf('--remote');
  const canFlag = argv.indexOf('--can-push');
  const remoteRaw = remoteFlag >= 0 ? argv[remoteFlag + 1] : undefined;
  const canRaw = canFlag >= 0 ? argv[canFlag + 1] : undefined;
  if (!remoteRaw || (canRaw !== 'true' && canRaw !== 'false')) {
    console.error('usage: node src/workonline/cli.ts require-push --remote <name|none> --can-push <true|false>');
    process.exit(2);
  }
  const remote = remoteRaw === 'none' ? null : remoteRaw;
  const decision = requirePush(remote, canRaw === 'true');
  if (!decision.ok) {
    console.log(`STOP AND ASK  ${decision.reason}`);
    process.exit(1);
  }
  console.log('PUSH OK');
  process.exit(0);
}

if (cmd === 'check-docs') {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
  const files = {
    'process/work-online.md': readFileSync(join(root, 'process/work-online.md'), 'utf8'),
    'process/hard-rules.md': readFileSync(join(root, 'process/hard-rules.md'), 'utf8'),
  };
  const errors = docsStateRules(files);
  for (const e of errors) console.log(`ERROR  ${e}`);
  console.log(errors.length ? 'DOCS NOT OK' : 'DOCS OK');
  process.exit(errors.length ? 1 : 0);
}

if (cmd === 'resume') {
  const snapshot = loadSnapshot(argv[1]);
  const r = resumeFromGitHub(snapshot);
  for (const e of r.errors) console.log(`ERROR  ${e}`);
  for (const item of r.items) console.log(`#${item.number}  ${item.state}  next: ${item.next}  branch: ${item.branch}`);
  console.log(r.ok ? 'RESUME OK' : 'RESUME NOT OK');
  process.exit(r.ok ? 0 : 1);
}

if (cmd === 'check') {
  const snapshot = loadSnapshot(argv[1]);
  const r = checkRun(snapshot);
  if (!r.push.ok) console.log(`STOP AND ASK  ${r.push.reason}`);
  for (const m of r.board.mismatches) {
    console.log(`ERROR  #${m.number}: board column ${m.actual ?? '(none)'} does not match ${m.expected}`);
  }
  for (const e of r.resume.errors) console.log(`ERROR  ${e}`);
  console.log(r.ok ? 'RUN OK' : 'RUN NOT OK');
  process.exit(r.ok ? 0 : 1);
}

console.error('usage: node src/workonline/cli.ts <check|resume|require-push|check-docs> ...');
process.exit(2);
