// Packs a fleet map skill with the sdlc-map CLI and the map design system.
// Usage: node scripts/pack-skill.mjs <epic-map|initiative-map> [outDir=dist/packages]
//   ->  <outDir>/<skill>-<version>.tar.gz

import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
export const MAP_SKILLS = ['epic-map', 'initiative-map'];

const DESIGN_SYSTEM_FILES = [
  'packages/map-design-system/package.json',
  'packages/map-design-system/src',
  'packages/map-design-system/themes',
  'skills/intent-map/schemas',
];

function skip(src) {
  return !/(^|\/)(node_modules|examples|html)(\/|$)/.test(src);
}

export function versionOf(skill, root = ROOT) {
  const m = /^version:\s*"?([0-9][0-9A-Za-z.+-]*)"?\s*$/m.exec(readFileSync(join(root, 'skills', skill, 'skill.yaml'), 'utf8'));
  if (!m) throw new Error(`${skill}: skill.yaml has no version`);
  return m[1];
}

function copyInto(root, from, destRoot) {
  const dest = join(destRoot, from);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(join(root, from), dest, { recursive: true, filter: skip });
}

/** Writes the package tree for `skill` into `outDir` (which must not exist) and returns it. */
export function packDir(skill, outDir, root = ROOT) {
  if (!MAP_SKILLS.includes(skill)) throw new Error(`unknown skill: ${skill}`);
  const src = join(root, 'skills', skill);
  if (!existsSync(join(src, 'skill.yaml')) || !existsSync(join(src, 'SKILL.md')) || !existsSync(join(src, 'cli.ts'))) {
    throw new Error(`${skill}: skill.yaml, SKILL.md, and cli.ts are required`);
  }
  if (existsSync(outDir)) throw new Error(`${outDir} already exists`);
  mkdirSync(outDir, { recursive: true });
  cpSync(src, join(outDir, 'skills', skill), { recursive: true, filter: skip });
  cpSync(join(src, 'SKILL.md'), join(outDir, 'SKILL.md'));
  cpSync(join(src, 'skill.yaml'), join(outDir, 'skill.yaml'));
  cpSync(join(root, 'skills/map-skill.ts'), join(outDir, 'skills/map-skill.ts'));
  cpSync(join(root, 'sdlc-map'), join(outDir, 'sdlc-map'));
  chmodSync(join(outDir, 'sdlc-map'), 0o755);
  for (const file of DESIGN_SYSTEM_FILES) copyInto(root, file, outDir);
  return outDir;
}

const gnuTar = () => /GNU tar/.test(spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout ?? '');
const tarArgs = (file, dir) => [
  '-czf', file,
  ...(gnuTar() ? ['--owner=0', '--group=0', '--sort=name'] : ['--uid', '0', '--gid', '0']),
  '-C', dir, '.',
];

export function pack(skill, outDir = join(ROOT, 'dist', 'packages'), root = ROOT) {
  const work = mkdtempSync(join(tmpdir(), 'pack-'));
  try {
    const dir = packDir(skill, join(work, skill), root);
    mkdirSync(outDir, { recursive: true });
    const file = join(outDir, `${skill}-${versionOf(skill, root)}.tar.gz`);
    const r = spawnSync('tar', tarArgs(file, dir), { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`tar failed: ${r.stderr || r.error}`);
    return file;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && basename(process.argv[1]) === 'pack-skill.mjs') {
  const [skill, outDir] = process.argv.slice(2);
  if (!skill) {
    console.error(`usage: node scripts/pack-skill.mjs <${MAP_SKILLS.join('|')}> [outDir=dist/packages]`);
    process.exit(2);
  }
  console.log(pack(skill, outDir));
}
