// Packs the intent map skill (skills/intent-map, vendored unchanged from BeerCanLabs/intent-map, or another
// copy of it such as the latest main downloaded at install time) as a factory skill package (factory
// docs/SKILLS.md, spec: 1).
//
// The skill's files go at the package root, with the fleet's local changes (factory/intent-map/local-changes.patch) when they
// apply, so a downloaded commit gives the same package as the same commit vendored. Beside them stand the factory manifest and Python entry the fleet adds
// (factory/intent-map). The factory skill check refuses the package because the skill names outside web
// addresses; putting the skill under vendor/ would hide it from that check, and vendor/ is for third-party
// dependencies, so the package does not do that (docs/it/install-path.md, "Archie's intent map skill package").
//
// Usage: node scripts/pack-intent-map.mjs [outDir=dist/packages] [--skill-dir <folder> --commit <sha> --version <version>]
//   ->  <outDir>/intent-map-<version>.tar.gz
//
// The version is the one packageVersion (fleet/intent-map-source.ts) gives the commit. For another folder than the vendored
// one it has to be named, as "factory fleet status --json" prints it.

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packageRevision, packageVersion, skillLabel, vendoredCommit, vendoredCommitTime } from '../fleet/intent-map-source.ts';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');

/** The skill's own files that go into the package. Its tests, which the factory runs, read README.md and LICENSE too. */
export const SKILL_FILES = ['SKILL.md', 'README.md', 'LICENSE', 'references', 'cli', 'core', 'render', 'schemas', 'tests', 'examples'];

const vendoredVersion = (root, dir) => packageVersion(vendoredCommitTime(dir), packageRevision(root));

function skip(src) {
  return !/(^|\/)(__pycache__|\.DS_Store)(\/|$)/.test(src) && !src.endsWith('.pyc');
}

/** Applies the fleet's local changes to a copy of the skill's files that may not have them. */
function withLocalChanges(dir, root) {
  const patch = join(root, 'factory', 'intent-map', 'local-changes.patch');
  if (existsSync(patch)) spawnSync('git', ['apply', patch], { cwd: dir, env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(dir) } });
}

/**
 * Writes the package tree into `outDir` (which must not exist) and returns it.
 * `skillDir` is the intent map skill copy to pack (default: skills/intent-map), and `commit` and `version` say which it is.
 */
export function packDir(outDir, root = ROOT, skillDir = join(root, 'skills', 'intent-map'), commit = vendoredCommit(skillDir), version = vendoredVersion(root, skillDir)) {
  if (existsSync(outDir)) throw new Error(`${outDir} already exists`);
  mkdirSync(outDir, { recursive: true });
  for (const f of SKILL_FILES) {
    if (existsSync(join(skillDir, f))) cpSync(join(skillDir, f), join(outDir, f), { recursive: true, filter: skip });
  }
  if (!existsSync(join(skillDir, 'SOURCE.md'))) withLocalChanges(outDir, root); // the vendored copy has them
  const manifest = readFileSync(join(root, 'factory', 'intent-map', 'skill.yaml'), 'utf8')
    .replace(/^version: .*$/m, `version: ${version}`)
    .replace(/^# Upstream label: .*$/m, `# Upstream label: ${skillLabel(skillDir)}`)
    .replace(/(BeerCanLabs\/intent-map at )[0-9a-f]{7,40}/, `$1${commit.slice(0, 7)}`);
  writeFileSync(join(outDir, 'skill.yaml'), manifest);
  cpSync(join(root, 'factory', 'intent-map', 'intent_map.py'), join(outDir, 'intent_map.py'));
  return outDir;
}

const gnuTar = () => /GNU tar/.test(spawnSync('tar', ['--version'], { encoding: 'utf8' }).stdout ?? '');

export function pack(outDir = join(ROOT, 'dist', 'packages'), root = ROOT, skillDir = join(root, 'skills', 'intent-map'), commit = vendoredCommit(skillDir), version = vendoredVersion(root, skillDir)) {
  const work = mkdtempSync(join(tmpdir(), 'pack-intent-map-'));
  try {
    const dir = packDir(join(work, 'intent-map'), root, skillDir, commit, version);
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
  console.log(pack(positional[0], ROOT, skillDir ? skillDir : undefined, opt('--commit'), opt('--version')));
}
