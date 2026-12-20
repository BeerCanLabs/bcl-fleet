// Packs the intent map skill (skills/intent-map, vendored unchanged from BeerCanLabs/intent-map, or another
// copy of it such as the latest main downloaded at install time) as a factory skill package (factory
// docs/SKILLS.md, spec: 1).
//
// The skill's files go unchanged under vendor/intent-map/: the factory skill check treats a top-level vendor/
// folder as vendored code and does not refuse the outside web addresses the unchanged skill names
// (json-schema.org in its schemas, www.w3.org in render/svg.py). The fleet adds skill.yaml, intent_map.py and
// test_vendored_intent_map.py, which runs the skill's own tests.
//
// Usage: node scripts/pack-intent-map.mjs [outDir=dist/packages] [--skill-dir <folder>] [--commit <sha>]
//   ->  <outDir>/intent-map-<version>.tar.gz

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

function skillVersionOf(skillDir) {
  const f = join(skillDir, 'adapters', 'github-issues', 'skill.yaml');
  if (!existsSync(f)) return undefined;
  return /^version:\s*"?([0-9][^\s"]*)"?\s*$/m.exec(readFileSync(f, 'utf8'))?.[1];
}

/**
 * Writes the package tree into `outDir` (which must not exist) and returns it.
 * `skillDir` is the intent map skill copy to pack (default: skills/intent-map).
 */
export function packDir(outDir, root = ROOT, skillDir = join(root, 'skills', 'intent-map'), commit) {
  if (existsSync(outDir)) throw new Error(`${outDir} already exists`);
  const vend = join(outDir, 'vendor', 'intent-map');
  mkdirSync(vend, { recursive: true });
  for (const f of SKILL_FILES) {
    if (existsSync(join(skillDir, f))) cpSync(join(skillDir, f), join(vend, f), { recursive: true, filter: skip });
  }
  let manifest = readFileSync(join(root, 'factory', 'intent-map', 'skill.yaml'), 'utf8');
  const v = skillVersionOf(skillDir);
  if (v) manifest = manifest.replace(/^version: .*$/m, `version: ${v}`);
  if (commit) manifest = manifest.replace(/(BeerCanLabs\/intent-map at )[0-9a-f]{7,40}/, `$1${commit.slice(0, 7)}`);
  writeFileSync(join(outDir, 'skill.yaml'), manifest);
  cpSync(join(root, 'factory', 'intent-map', 'intent_map.py'), join(outDir, 'intent_map.py'));
  cpSync(join(root, 'factory', 'intent-map', 'test_vendored_intent_map.py'), join(outDir, 'test_vendored_intent_map.py'));
  return outDir;
}

const gnuTar = () => /GNU tar/.test(spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout ?? '');

export function pack(outDir = join(ROOT, 'dist', 'packages'), root = ROOT, skillDir = join(root, 'skills', 'intent-map'), commit) {
  const work = mkdtempSync(join(tmpdir(), 'pack-intent-map-'));
  try {
    const dir = packDir(join(work, 'intent-map'), root, skillDir, commit);
    const version = skillVersionOf(skillDir) ?? versionOf(root);
    mkdirSync(outDir, { recursive: true });
    const file = join(outDir, `intent-map-${version}.tar.gz`);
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
  const args = process.argv.slice(2);
  const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
  const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
  const skillDir = opt('--skill-dir');
  console.log(pack(positional[0], ROOT, skillDir ? skillDir : undefined, opt('--commit')));
}
