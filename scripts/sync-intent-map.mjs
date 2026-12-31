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
// A sync also records the intent map version and commit in installer/src/definition.ts and the factory manifest
// factory/intent-map/skill.yaml, and rewrites the published fleet definition
// installer/artifacts/fleet-definition-<current version>.json (which a fresh install reads first) from the builder, keeping the
// bclFleetCommit it records. When the vendored copy is already the latest but one of those files disagrees, a sync
// brings it back in line. --check also verifies those files agree with the vendored skill, and exits 3 when one does
// not, even when the vendored copy is the latest (docs/archie-intent-map.md, section 8). The version is the factory package's own:
// it comes from the commit's time, so it changes with every commit (fleet/intent-map-source.ts, packageVersion).
//
// Every file except SOURCE.md is the file at that commit, byte for byte, with the same executable bit, except for the
// changes in factory/intent-map/local-changes.patch, when that file exists. A sync applies them to the new files. When
// the new commit already has them it says so, and the patch file can be deleted. When they do not apply, the sync stops
// and changes nothing.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { packageVersion, skillLabel, vendoredCommitTime } from '../fleet/intent-map-source.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEST = join(ROOT, 'skills', 'intent-map');
const REPO = 'BeerCanLabs/intent-map';
const DEF_TS = join(ROOT, 'installer', 'src', 'definition.ts');
const MANIFEST = join(ROOT, 'factory', 'intent-map', 'skill.yaml');
const LOCAL_CHANGES = join(ROOT, 'factory', 'intent-map', 'local-changes.patch');
const DEFINITION_VERSION = /^export const DEFINITION_VERSION = '([^']+)';/m.exec(readFileSync(DEF_TS, 'utf8'))?.[1];
const PUBLISHED = join(ROOT, 'installer', 'artifacts', `fleet-definition-${DEFINITION_VERSION}.json`);
const PUBLISHED_NAME = `installer/artifacts/fleet-definition-${DEFINITION_VERSION}.json`;

function arg(name) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; }
function git(args, opts = {}) {
  const r = spawnSync('git', args, { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 200 * 1024 * 1024, ...opts });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || '').trim() || r.error?.message || ''}`);
  return r.stdout;
}

/** Applies the fleet's local changes to a fresh copy of the skill. Returns whether the copy then differs from upstream. */
function applyLocalChanges(tree) {
  if (!existsSync(LOCAL_CHANGES)) return false;
  const apply = (...args) => spawnSync('git', ['apply', ...args, LOCAL_CHANGES], { cwd: tree, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(tree) } });
  if (apply().status === 0) return true;
  if (apply('--check', '--reverse').status === 0) {
    console.log('this commit already has the changes in factory/intent-map/local-changes.patch: delete that file.');
    return false;
  }
  throw new Error('factory/intent-map/local-changes.patch does not apply to this commit; update the patch, then sync again. Nothing was changed');
}

export function recordedCommit() {
  const m = /BeerCanLabs\/intent-map at ([0-9a-f]{7,40})/.exec(readFileSync(join(DEST, 'SOURCE.md'), 'utf8'));
  return m ? m[1] : undefined;
}

function sourceNote(commit, committed, changed) {
  return `Vendored from BeerCanLabs/intent-map at ${commit} (committed ${committed}), the whole repository, unchanged${changed ? ' except for the local changes below' : ''}.
`
    + `Every file here except this SOURCE.md is the file at that commit, byte for byte, with the same executable bit${changed ? `,
except for the changes in factory/intent-map/local-changes.patch, which belong upstream (docs/archie-intent-map.md, section 9).
A sync applies that patch again; delete the patch once upstream has the changes` : ''}.
`
    + `Synced by scripts/sync-intent-map.mjs, which updates this copy to the latest main of BeerCanLabs/intent-map.
`
    + `The Product Portal draws its map pages with this copy (docs/archie-intent-map.md, section 11).
`
    + `The factory skill package for intent-map is built from this copy by scripts/pack-intent-map.mjs; the factory
`
    + `manifest, Python entry and test runner it adds live outside this folder, in factory/intent-map (docs/it/install-path.md).
`;
}

/** The version of the factory package built from the vendored copy. */
const vendoredVersion = () => packageVersion(vendoredCommitTime(DEST));

/** The intent map version and commit recorded in installer/src/definition.ts. */
function definitionTsPin() {
  const m = /export const INTENT_MAP_SKILL = \{ id: 'intent-map', version: '([^']*)', source: 'BeerCanLabs\/intent-map', commit: '([0-9a-f]{7,40})' \}/
    .exec(readFileSync(DEF_TS, 'utf8'));
  return { version: m?.[1], commit: m?.[2] };
}

/** The intent map version and commit recorded in the factory manifest. */
function manifestPin() {
  const text = readFileSync(MANIFEST, 'utf8');
  return {
    version: /^version:\s*"?([^\s"]*)"?\s*$/m.exec(text)?.[1],
    commit: /BeerCanLabs\/intent-map at ([0-9a-f]{7,40})/.exec(text)?.[1],
  };
}

/** The intent map version the published fleet definition lists for Archie. */
function publishedVersion() {
  const def = JSON.parse(readFileSync(PUBLISHED, 'utf8'));
  const archie = (def.roles ?? []).find((r) => r?.role === 'archie');
  return (archie?.skills ?? []).find((s) => s?.id === 'intent-map')?.version;
}

function sameCommit(a, b) {
  return Boolean(a && b) && (a.startsWith(b) || b.startsWith(a));
}

/**
 * The files that name the intent map and do not agree with the vendored skill's version and commit. The published
 * definition records only the version, not the intent map commit.
 */
function disagreements(version, commit) {
  const out = [];
  const ts = definitionTsPin();
  if (ts.version !== version || !sameCommit(ts.commit, commit)) {
    out.push(`installer/src/definition.ts names intent-map ${ts.version ?? '(none)'} at ${ts.commit ?? '(none)'}, but the vendored skill is intent-map ${version} at ${commit}`);
  }
  const man = manifestPin();
  if (man.version !== version || !sameCommit(man.commit, commit)) {
    out.push(`factory/intent-map/skill.yaml names intent-map ${man.version ?? '(none)'} at ${man.commit ?? '(none)'}, but the vendored skill is intent-map ${version} at ${commit}`);
  }
  const pub = publishedVersion();
  if (pub !== version) {
    out.push(`${PUBLISHED_NAME} lists intent-map ${pub ?? '(none)'} for Archie, but the vendored skill is intent-map ${version}`);
  }
  return out;
}

/** Record the commit and version where the fleet names them, including the published fleet definition. */
async function recordPins(commit7, version) {
  const def = readFileSync(DEF_TS, 'utf8');
  const defNew = def
    .replace(/(The intent map skill is vendored from BeerCanLabs\/intent-map at )[0-9a-f]{7,40}/, `$1${commit7}`)
    .replace(/(export const INTENT_MAP_SKILL = \{ id: 'intent-map', version: ')[^']*(', source: 'BeerCanLabs\/intent-map', commit: ')[0-9a-f]{7,40}/,
      `$1${version}$2${commit7}`);
  writeFileSync(DEF_TS, defNew);
  const man = readFileSync(MANIFEST, 'utf8')
    .replace(/(BeerCanLabs\/intent-map at )[0-9a-f]{7,40}/, `$1${commit7}`)
    .replace(/^# Upstream label: .*$/m, `# Upstream label: ${skillLabel(DEST)}`)
    .replace(/^version: .*$/m, `version: ${version}`);
  writeFileSync(MANIFEST, man);
  // Rewrite the published definition from the builder, keeping the bclFleetCommit it records, so the published
  // definition still matches the builder (installer/test/definition.test.ts).
  const published = JSON.parse(readFileSync(PUBLISHED, 'utf8'));
  const { buildDefinition } = await import(pathToFileURL(DEF_TS).href);
  const built = buildDefinition({ version: published.version ?? DEFINITION_VERSION, commit: published.bclFleetCommit });
  const text = `${JSON.stringify(built, null, 2)}\n`;
  if (text !== readFileSync(PUBLISHED, 'utf8')) writeFileSync(PUBLISHED, text);
  // The hash of the new package, so that an approval of it can be tied to this fleet (docs/it/install-path.md).
  const { currentContent, recordContent } = await import(pathToFileURL(join(ROOT, 'installer', 'src', 'content-lock.ts')).href);
  recordContent(currentContent(ROOT, built));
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
    const want = arg('--commit') ? git(['-C', clone, 'rev-parse', `${arg('--commit')}^{commit}`]).trim() : latest;
    // Only commits on main count as the intent map the fleet ships.
    const onMain = spawnSync('git', ['-C', clone, 'merge-base', '--is-ancestor', want, latest]).status === 0;
    if (!onMain) throw new Error(`${want} is not on main of ${REPO}`);
    const have = recordedCommit();
    const same = have && want.startsWith(have);
    console.log(`vendored: ${have ?? '(unknown)'}`);
    console.log(`latest main of ${REPO}: ${latest.slice(0, 7)}${want !== latest ? ` (asked for ${want.slice(0, 7)})` : ''}`);
    if (same) {
      const version = vendoredVersion();
      const drift = disagreements(version, have);
      if (!drift.length) { console.log('skills/intent-map is up to date.'); return 0; }
      for (const d of drift) console.log(d);
      if (check) { console.log('the fleet files that name the intent map do not agree with the vendored skill.'); return 3; }
      await recordPins(have.slice(0, 7), version);
      console.log(`updated the fleet files that name the intent map to intent-map ${version} at ${have.slice(0, 7)}.`);
      return 0;
    }
    if (check) {
      console.log('skills/intent-map is not the latest intent map.');
      const version = vendoredVersion();
      if (have) for (const d of disagreements(version, have)) console.log(d);
      return 3;
    }
    const tree = join(work, 'tree');
    const tar = spawnSync('git', ['-C', clone, 'archive', '--format=tar', want], { maxBuffer: 200 * 1024 * 1024 });
    if (tar.status !== 0) throw new Error('git archive failed');
    spawnSync('mkdir', ['-p', tree]);
    const x = spawnSync('tar', ['-xf', '-', '-C', tree], { input: tar.stdout });
    if (x.status !== 0) throw new Error('unpack failed');
    if (existsSync(join(tree, 'SOURCE.md'))) throw new Error(`${REPO} now has its own SOURCE.md; the fleet note would overwrite it`);
    const changed = applyLocalChanges(tree);
    for (const n of readdirSync(DEST)) rmSync(join(DEST, n), { recursive: true, force: true });
    for (const n of readdirSync(tree)) spawnSync('cp', ['-a', join(tree, n), join(DEST, n)]);
    const committed = new Date(Number(git(['-C', clone, 'show', '-s', '--format=%ct', want])) * 1000).toISOString().replace('.000Z', 'Z');
    writeFileSync(join(DEST, 'SOURCE.md'), sourceNote(want.slice(0, 7), committed, changed));
    const version = vendoredVersion();
    // Record the commit and version where the fleet names them, including the published fleet definition.
    await recordPins(want.slice(0, 7), version);
    console.log(`skills/intent-map updated to ${want.slice(0, 7)} (intent-map ${version}).`);
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main().then((c) => process.exit(c), (e) => { console.error(`sync-intent-map: ${e instanceof Error ? e.message : e}`); process.exit(1); });
