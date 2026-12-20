/** Shared runner for the epic-map and initiative-map skills. JSON maps go through the same sdlc-map CLI local users run. */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type SkillKind = 'epic-map' | 'initiative-map';

const SKILLS_DIR = dirname(fileURLToPath(import.meta.url));

export function packageRoot(): string {
  return join(SKILLS_DIR, '..');
}

export function findSdlcMap(root = packageRoot()): string {
  const cli = join(root, 'sdlc-map');
  const design = join(root, 'packages/map-design-system/src/cli.ts');
  const theme = join(root, 'packages/map-design-system/themes/default.json');
  if (!existsSync(cli) || !existsSync(design) || !existsSync(theme)) {
    throw new Error('packaged skills must include the sdlc-map CLI and the map design system');
  }
  return cli;
}

function usage(kind: SkillKind): never {
  console.error(`usage: ${kind} <validate|render|upgrade> <dir-or-file> [--theme <file>] [--out <dir>]`);
  process.exit(2);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  return args[i + 1];
}

function walkJson(dir: string, out: string[]): void {
  for (const name of readdirSync(dir).sort()) {
    if (name === 'html' || name === 'node_modules' || name.startsWith('.')) continue;
    const abs = join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) walkJson(abs, out);
    else if (name.endsWith('.json')) out.push(abs);
  }
}

function mapKinds(target: string): string[] {
  const abs = resolve(target);
  const files: string[] = [];
  const st = statSync(abs);
  if (st.isFile()) files.push(abs);
  else walkJson(abs, files);
  const kinds: string[] = [];
  for (const file of files) {
    try {
      const data = JSON.parse(readFileSync(file, 'utf8')) as { kind?: unknown };
      if (data && (data.kind === 'epic-map' || data.kind === 'initiative-map')) kinds.push(data.kind);
    } catch {
      // sdlc-map validate reports parse errors
    }
  }
  return kinds;
}

function assertKind(kind: SkillKind, target: string): void {
  const kinds = mapKinds(target);
  if (!kinds.length) return;
  if (kind === 'epic-map' && kinds.includes('initiative-map')) {
    throw new Error('initiative maps use the initiative-map skill');
  }
  if (kind === 'initiative-map' && !kinds.includes('initiative-map')) {
    throw new Error('the initiative-map skill needs an initiative-map JSON file or a folder that contains one');
  }
}

function yamlCli(root: string): string | undefined {
  const cli = join(root, 'portal/src/epicmap/cli.ts');
  return existsSync(cli) ? cli : undefined;
}

function run(cmd: string, args: string[]): number {
  const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: 'inherit' });
  if (r.error) {
    console.error(r.error.message);
    return 1;
  }
  return r.status ?? 1;
}

function runCli(cli: string, args: string[]): number {
  return run('bash', [cli, ...args]);
}

export function runSkill(kind: SkillKind, argv: string[]): never {
  const [action, target, ...rest] = argv;
  if (!action || !target) usage(kind);
  const root = packageRoot();
  const yaml = /\.ya?ml$/i.test(target);

  if (yaml) {
    if (kind !== 'epic-map') {
      console.error('YAML epic maps use the epic-map skill');
      process.exit(1);
    }
    const cli = yamlCli(root);
    if (!cli) {
      console.error('YAML epic maps need the repo portal checker; JSON maps use sdlc-map');
      process.exit(1);
    }
    const yamlCmd = action === 'render' || action === 'build' ? 'render' : 'check';
    if (action !== 'validate' && action !== 'check' && action !== 'render' && action !== 'build') usage(kind);
    process.exit(run(process.execPath, [cli, yamlCmd, target, ...rest]));
  }

  if (action !== 'validate' && action !== 'check' && action !== 'render' && action !== 'build' && action !== 'upgrade') {
    usage(kind);
  }

  try {
    assertKind(kind, target);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }

  let cli: string;
  try {
    cli = findSdlcMap(root);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }

  const mapped = action === 'render' || action === 'build' ? 'build' : action === 'upgrade' ? 'upgrade' : 'validate';
  const args = [cli, mapped, target];
  const theme = flag(rest, '--theme');
  const out = flag(rest, '--out');
  if (theme) args.push('--theme', theme);
  if (out) args.push('--out', out);
  process.exit(runCli(cli, args.slice(1)));
}
