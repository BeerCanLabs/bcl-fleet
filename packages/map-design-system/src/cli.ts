// Usage:
//   sdlc-map validate <dir-or-file>
//   sdlc-map build <dir-or-file> [--theme <file>] [--out <dir>]
//   sdlc-map upgrade <dir-or-file> [--theme <file>] [--out <dir>]
// JSON map files are never rewritten.

import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { buildMaps, upgradeMaps, validateTarget } from './folder.ts';
import { DESIGN_SYSTEM_VERSION } from './version.ts';

function usage(): never {
  console.error('usage: sdlc-map <validate|build|upgrade> <dir-or-file> [--theme <file>] [--out <dir>]');
  process.exit(2);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  return args[i + 1];
}

function loadTheme(path: string | undefined): unknown {
  if (!path) return undefined;
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function defaultOut(target: string): string {
  const abs = resolve(target);
  const root = statSync(abs).isDirectory() ? abs : dirname(abs);
  return join(root, 'html');
}

const [cmd, target, ...rest] = process.argv.slice(2);
if ((cmd !== 'validate' && cmd !== 'build' && cmd !== 'upgrade') || !target) usage();

const theme = loadTheme(flag(rest, '--theme'));
const outDir = flag(rest, '--out') ?? defaultOut(target);

if (cmd === 'validate') {
  const result = validateTarget(target);
  for (const file of result.files) {
    for (const warning of file.check.warnings) console.log(`WARN   ${file.rel}: ${warning}`);
    if (file.check.ok) console.log(`OK     ${file.rel}`);
    else for (const err of file.check.errors) console.log(`ERROR  ${file.rel}: ${err}`);
  }
  for (const err of result.errors) {
    if (!result.files.some((f) => err.startsWith(`${f.rel}:`))) console.log(`ERROR  ${err}`);
  }
  console.log(result.ok ? 'MAPS OK' : 'MAPS NOT OK');
  process.exit(result.ok ? 0 : 1);
}

try {
  if (cmd === 'build') {
    const built = buildMaps(target, outDir, theme);
    for (const page of built.pages) console.log(`wrote ${page}`);
    console.log(`built ${built.pages.length} pages with design system ${built.version}`);
    process.exit(0);
  }
  const upgraded = upgradeMaps(target, outDir, theme);
  for (const page of upgraded.pages) console.log(`rebuilt ${page}`);
  console.log(`upgraded ${upgraded.pages.length} pages with design system ${DESIGN_SYSTEM_VERSION}`);
  console.log('JSON unchanged');
  process.exit(0);
} catch (e) {
  const errors = (e as Error & { errors?: string[] }).errors;
  if (errors) for (const err of errors) console.log(`ERROR  ${err}`);
  else console.log(`ERROR  ${(e as Error).message}`);
  console.log(cmd === 'upgrade' ? 'UPGRADE NOT OK' : 'BUILD NOT OK');
  process.exit(1);
}
