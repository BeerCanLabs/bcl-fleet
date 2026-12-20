#!/usr/bin/env node
// Syncs the vendored intent map skill (skills/intent-map) to the latest main of BeerCanLabs/intent-map,
// unchanged, and records the commit (docs/it/install-path.md, "Intent Map as a core skill, and how it
// updates automatically").
//
// Usage:
//   node scripts/sync-intent-map.mjs            update skills/intent-map to the latest main
//   node scripts/sync-intent-map.mjs --check    only report; exit 3 when the vendored copy is not the latest
//   --source <folder>   read main from a local clone of BeerCanLabs/intent-map instead of GitHub
//   --commit <sha>      sync to this commit instead of the latest main
//
// It never changes a file of the skill: every file except SOURCE.md is the file at that commit, byte for byte,
// with the same executable bit.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEST = join(ROOT, 'skills', 'intent-map');
const REPO = 'BeerCanLabs/intent-map';

function arg(name) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; }
function git(args, opts = {}) {
  const r = spawnSync('git', args, { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 200 * 1024 * 1024, ...opts });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || '').trim() || r.error?.message || ''}`);
  return r.stdout;
}

export function recordedCommit() {
  const m = /BeerCanLabs\/intent-map at ([0-9a-f]{7,40})/.exec(readFileSync(join(DEST, 'SOURCE.md'), 'utf8'));
  return m ? m[1] : undefined;
}

function sourceNote(commit, date) {
  return `Vendored from BeerCanLabs/intent-map at ${commit} (${date}), the whole repository, unchanged.
`
    + `Every file here except this SOURCE.md is the file at that commit, byte for byte, with the same executable bit.
`
    + `Synced by scripts/sync-intent-map.mjs, which updates this copy to the latest main of BeerCanLabs/intent-map.
`
    + `The Product Portal sends SKILL.md to Archie with each PRD (docs/archie-intent-map.md).
`
    + `The factory skill package for intent-map is built from this copy by scripts/pack-intent-map.mjs; the factory
`
    + `manifest, Python entry and test runner it adds live outside this folder, in factory/intent-map (docs/it/install-path.md).
`;
}

function skillVersion(dir) {
  const m = /^version:\s*"?([0-9][^\s"]*)"?\s*$/m.exec(readFileSync(join(dir, 'adapters', 'github-issues', 'skill.yaml'), 'utf8'));
  return m ? m[1] : undefined;
}

async function main() {
  const check = process.argv.includes('--check');
  const source = arg('--source') ?? process.env.BCL_INTENT_MAP_SOURCE;
  const work = mkdtempSync(join(tmpdir(), 'sync-intent-map-'));
  try {
    const clone = join(work, 'repo');
    if (source) git(['clone', '-q', '--no-local', source, clone]);
    else git(['clone', '-q', `https://github.com/${REPO}.git`, clone]);
    const latest = git(['-C', clone, 'rev-parse', 'refs/remotes/origin/main']).trim();
    const want = arg('--commit') ? git(['-C', clone, 'rev-parse', `${arg('--commit')}^{commit'}`]).trim() : latest;
    // Only commits on main count as the intent map the fleet ships.
    const onMain = spawnSync('git', ['-C', clone, 'merge-base', '--is-ancestor', want, latest]).status === 0;
    if (!onMain) throw new Error(`${want} is not on main of ${REPO}`);
    const have = recordedCommit();
    const same = have && want.startsWith(have);
    console.log(`vendored: ${have ?? '(unknown)'}`);
    console.log(`latest main of ${REPO}: ${latest.slice(0, 7)}${want !== latest ? ` (asked for ${want.slice(0, 7)})` : ''}`);
    if (same) { console.log('skills/intent-map is up to date.'); return 0; }
    if (check) { console.log('skills/intent-map is not the latest intent map.'); return 3; }
    const tree = join(work, 'tree');
    const tar = spawnSync('git', ['-C', clone, 'archive', '--format=tar', want], { maxBuffer: 200 * 1024 * 1024 });
    if (tar.status !== 0) throw new Error('git archive failed');
    spawnSync('mkdir', ['-p', tree]);
    const x = spawnSync('tar', ['-xf', '-', '-C', tree], { input: tar.stdout });
    if (x.status !== 0) throw new Error('unpack failed');
    if (existsSync(join(tree, 'SOURCE.md'))) throw new Error(`${REPO} now has its own SOURCE.md; the fleet note would overwrite it`);
    for (const n of readdirSync(DEST)) rmSync(join(DEST, n), { recursive: true, force: true });
    for (const n of readdirSync(tree)) spawnSync('cp', ['-a', join(tree, n), join(DEST, n)]);
    const date = git(['-C', clone, 'show', '-s', '--format=%cs', want]).trim();
    writeFileSync(join(DEST, 'SOURCE.md'), sourceNote(want.slice(0, 7), date));
    const version = skillVersion(DEST);
    // Record the commit and version where the fleet names them.
    const defPath = join(ROOT, 'installer', 'src', 'definition.ts');
    const def = readFileSync(defPath, 'utf8');
    const defNew = def
      .replace(/(The intent map skill is vendored from BeerCanLabs\/intent-map at )[0-9a-f]{7,40}/, `$1${want.slice(0, 7)}`)
      .replace(/(export const INTENT_MAP_SKILL = \{ id: 'intent-map', version: ')[^']*(', source: 'BeerCanLabs\/intent-map', commit: ')[0-9a-f]{7,40}/,
        `$1${version}$2${want.slice(0, 7)}`);
    writeFileSync(defPath, defNew);
    const manifestPath = join(ROOT, 'factory', 'intent-map', 'skill.yaml');
    const man = readFileSync(manifestPath, 'utf8')
      .replace(/(BeerCanLabs\/intent-map at )[0-9a-f]{7,40}/, `$1${want.slice(0, 7)}`)
      .replace(/^version: .*$/m, `version: ${version}`);
    writeFileSync(manifestPath, man);
    console.log(`skills/intent-map updated to ${want.slice(0, 7)} (intent-map ${version}).`);
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main().then((c) => process.exit(c), (e) => { console.error(`sync-intent-map: ${e instanceof Error ? e.message : e}`); process.exit(1); });
