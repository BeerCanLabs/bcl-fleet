#!/usr/bin/env node
// Standalone entry and factory command-module entry.
//   node src/cli.ts fleet install --url <factory>
//   node src/cli.ts install --url <factory>
// The factory CLI loads run(argv, io, ctx) for `factory fleet ...`.

import { pathToFileURL } from 'node:url';
import { runFleet, run, type CommandCtx, type CommandIo } from './command.ts';
import { readlinePrompts } from './prompts.ts';

export { run };

function stripFleet(argv: string[]): string[] {
  return argv[0] === 'fleet' ? argv.slice(1) : argv;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const io: CommandIo = { stdout: process.stdout, stderr: process.stderr, stdin: process.stdin };
  const ctx: CommandCtx = {};
  if (process.stdin.isTTY && process.stdout.isTTY) ctx.prompts = readlinePrompts(process.stdin, process.stdout);
  const code = await runFleet(stripFleet(process.argv.slice(2)), io, ctx);
  process.exit(code);
}
