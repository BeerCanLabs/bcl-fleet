// Packs the intent map skill (skills/intent-map, vendored unchanged from BeerCanLabs/intent-map at 09fc35e)
// as a factory skill package (factory docs/SKILLS.md, spec: 1).
// Usage: node scripts/pack-intent-map.mjs [outDir=dist/packages]
//   ->  <outDir>/intent-map-3.0.0.tar.gz

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');

/** The skill's own files that go into the package, unchanged. */
export const SKILL_FILES = ['SKILL.md', 'references', 'cli', 'core', 'render', 'schemas', 'tests', 'examples'];

function skip(src) {
  return !/(^|\/)(__pycache__|\.DS_Store)(\/|$)/.test(src) && !src.endsWith('.pyc');
}

export function versionOf(root = ROOT) {
  const m = /^version:\s*"?([0-9][^\s"]*)"?\s*$/m.exec(readFileSync(join(root, 'factory', 'intent-map', 'skill.yaml'), 'utf8'));
  if (!m) throw new Error('factory/intent-map/skill.yaml has no version');
  return m[1];
}

/** Writes the package tree into `outDir` (which must not exist) and returns it. */
export function packDir(outDir, root = ROOT) {
  if (existsSync(outDir)) throw new Error(`${outDir} already exists`);
  mkdirSync(outDir, { recursive: true });
  for (const f of SKILL_FILES) cpSync(join(root, 'skills', 'intent-map', f), join(outDir, f), { recursive: true, filter: skip });
  cpSync(join(root, 'factory', 'intent-map', 'skill.yaml'), join(outDir, 'skill.yaml'));
  cpSync(join(root, 'factory', 'intent-map', 'intent_map.py'), join(outDir, 'intent_map.py'));
  return outDir;
}

const gnuTar = () => /GNU tar/.test(spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout ?? '');

export function pack(outDir = join(ROOT, 'dist', 'packages'), root = ROOT) {
  const work = mkdtempSync(join(tmpdir(), 'pack-intent-map-'));
  try {
    const dir = packDir(join(work, 'intent-map'), root);
    mkdirSync(outDir, { recursive: true });
    const file = join(outDir, `intent-map-${versionOf(root)}.tar.gz`);
    const r = spawnSync('tar', [
      '-czf', file,
      ...(gnuTar() ? ['--owner=0', '--group=0', '--sort=name', '--format=ustar'] : ['--uid', '0', '--gid', '0', '--format', 'ustar']),
      '-C', dir, '.',
    ], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`tar failed: ${r.stderr || r.error}`);
    return file;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && basename(process.argv[1]) === 'pack-intent-map.mjs') {
  console.log(pack(process.argv[2]));
}
