#!/usr/bin/env node
// Single-command fleet install: node fleet/cli.ts <factory-url>
// No module-path setup and no extra flags. Sign-in is interactive when no token is already held.

import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { acceptFleetConfig, type FleetNameConfig } from './config.ts';
import { INSTALL_USAGE, installFleet } from './install.ts';

/** Optional local binding file. The install command itself takes only the factory URL. */
export function loadOptionalFleet(cwd = process.cwd()): FleetNameConfig | undefined {
  for (const name of ['fleet.json', 'sdlc.json']) {
    const path = `${cwd}/${name}`;
    if (!existsSync(path)) continue;
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'fleet' in raw) {
      return acceptFleetConfig((raw as { fleet: unknown }).fleet);
    }
    return acceptFleetConfig(raw);
  }
  return undefined;
}

export async function run(argv: string[], io: {
  stdout: { write: (s: string) => void };
  stderr: { write: (s: string) => void };
} = { stdout: process.stdout, stderr: process.stderr }): Promise<number> {
  const args = argv.filter((a) => a !== '--');
  if (args.length !== 1 || args[0] === '-h' || args[0] === '--help') {
    io.stderr.write(`${INSTALL_USAGE}\n`);
    return args[0] === '-h' || args[0] === '--help' ? 0 : 2;
  }
  if (args[0]?.startsWith('-')) {
    io.stderr.write(`${INSTALL_USAGE}\n`);
    return 2;
  }
  try {
    const result = await installFleet({
      factoryUrl: args[0]!,
      interactive: Boolean(process.stdin.isTTY),
      fleet: loadOptionalFleet(),
      io: {
        say: (t) => io.stdout.write(`${t}\n`),
        err: (t) => io.stderr.write(`${t}\n`),
      },
    });
    return result.code;
  } catch (e) {
    io.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exit(await run(process.argv.slice(2)));
}
