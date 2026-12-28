import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFINITION_VERSION, REPO_ROOT } from '../src/definition.ts';

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const PUBLISHED = join('installer', 'artifacts', `fleet-definition-${DEFINITION_VERSION}.json`);
/** The current definition version, written for a regular expression. */
const VERSION = DEFINITION_VERSION.replace(/\./g, '\\.');
const SKILL_YAML = join('adapters', 'github-issues', 'skill.yaml');

/** A copy of this repository that a sync may change, without .git or installed packages. */
function fleetCopy(): string {
  const root = mkdtempSync(join(tmpdir(), 'sync-def-fleet-'));
  const fleet = join(root, 'fleet');
  const skip = ['.git', 'node_modules'].flatMap((n) => ['', 'installer', 'portal', 'qa'].map((d) => join(REPO_ROOT, d, n)));
  cpSync(REPO_ROOT, fleet, { recursive: true, filter: (s) => !skip.includes(s) });
  return fleet;
}

/** A local clone of the vendored skill, whose main has one newer commit that sets the skill version. */
function localSource(version: string): { dir: string; head: string; newer: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sync-def-src-'));
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  cpSync(join(REPO_ROOT, 'skills', 'intent-map'), dir, { recursive: true });
  rmSync(join(dir, 'SOURCE.md'));
  execFileSync('git', ['-C', dir, 'add', '-A'], { env: gitEnv });
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'vendored'], { env: gitEnv });
  const head = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const yaml = join(dir, SKILL_YAML);
  writeFileSync(yaml, readFileSync(yaml, 'utf8').replace(/^version: .*$/m, `version: ${version}`) + '# newer commit\n');
  execFileSync('git', ['-C', dir, 'commit', '-q', '-am', `version ${version}`], { env: gitEnv });
  const newer = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  return { dir, head, newer };
}

function sync(fleet: string, src: string, ...args: string[]) {
  const r = spawnSync(process.execPath, [join(fleet, 'scripts', 'sync-intent-map.mjs'), '--source', src, ...args], {
    cwd: fleet, encoding: 'utf8',
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

function published(fleet: string) {
  return JSON.parse(readFileSync(join(fleet, PUBLISHED), 'utf8')) as {
    bclFleetCommit: string;
    roles: { role: string; skills: { id: string; version: string }[] }[];
  };
}

function publishedIntentMap(fleet: string): string | undefined {
  return published(fleet).roles.find((r) => r.role === 'archie')?.skills.find((s) => s.id === 'intent-map')?.version;
}

/** Whether the published definition equals what the builder in that copy builds, as definition.test.ts checks. */
function publishedMatchesBuilder(fleet: string): boolean {
  const code = "const m = await import(process.argv[1]); const p = m.loadPublishedDefinition();"
    + "const b = m.buildDefinition({ version: m.DEFINITION_VERSION, commit: p.bclFleetCommit });"
    + "console.log(JSON.stringify(p) === JSON.stringify(b) ? 'same' : 'different');";
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code,
    pathToFileURL(join(fleet, 'installer', 'src', 'definition.ts')).href], { cwd: fleet, encoding: 'utf8' });
  return out.trim() === 'same';
}

function setPublishedIntentMap(fleet: string, version: string) {
  const def = published(fleet);
  for (const s of def.roles.find((r) => r.role === 'archie')!.skills) if (s.id === 'intent-map') s.version = version;
  writeFileSync(join(fleet, PUBLISHED), `${JSON.stringify(def, null, 2)}\n`);
}

test('the repository as committed: the published definition agrees with the vendored intent map', () => {
  assert.equal(publishedMatchesBuilder(REPO_ROOT), true);
});

test('syncing to a newer intent map that bumps its version also updates the published fleet definition', () => {
  const fleet = fleetCopy();
  const src = localSource('3.1.0');
  const before = published(fleet).bclFleetCommit;
  const r = sync(fleet, src.dir);
  assert.equal(r.status, 0, r.out);
  assert.match(readFileSync(join(fleet, 'skills', 'intent-map', 'SOURCE.md'), 'utf8'), new RegExp(`intent-map at ${src.newer.slice(0, 7)}`));
  assert.match(readFileSync(join(fleet, 'installer', 'src', 'definition.ts'), 'utf8'), /INTENT_MAP_SKILL = \{ id: 'intent-map', version: '3\.1\.0'/);
  assert.match(readFileSync(join(fleet, 'factory', 'intent-map', 'skill.yaml'), 'utf8'), /^version: 3\.1\.0$/m);
  assert.equal(publishedIntentMap(fleet), '3.1.0');
  assert.equal(published(fleet).bclFleetCommit, before, 'bclFleetCommit is kept');
  assert.equal(publishedMatchesBuilder(fleet), true, 'the published definition matches the builder');
  const check = sync(fleet, src.dir, '--check');
  assert.equal(check.status, 0, check.out);
});

test('syncing to a newer intent map with the same version leaves the published fleet definition as it was', () => {
  const fleet = fleetCopy();
  const src = localSource('3.0.0');
  const before = readFileSync(join(fleet, PUBLISHED), 'utf8');
  const r = sync(fleet, src.dir);
  assert.equal(r.status, 0, r.out);
  assert.equal(readFileSync(join(fleet, PUBLISHED), 'utf8'), before);
  assert.equal(publishedMatchesBuilder(fleet), true);
});

test('--check detects a published fleet definition that disagrees with the vendored intent map, even when the vendored copy is the latest', () => {
  const fleet = fleetCopy();
  const src = localSource('3.0.0');
  execFileSync('git', ['-C', src.dir, 'reset', '-q', '--hard', src.head]);
  setPublishedIntentMap(fleet, '2.9.0');
  const r = sync(fleet, src.dir, '--check');
  assert.equal(r.status, 3, r.out);
  assert.match(r.out, new RegExp(`installer/artifacts/fleet-definition-${VERSION}\\.json lists intent-map 2\\.9\\.0 for Archie, but the vendored skill is intent-map 3\\.0\\.0`));
  assert.equal(publishedIntentMap(fleet), '2.9.0', '--check changes nothing');
});

test('after a sync left the published fleet definition behind, --check detects it and a sync brings it back in line', () => {
  const fleet = fleetCopy();
  const src = localSource('3.1.0');
  assert.equal(sync(fleet, src.dir).status, 0);
  // The state main left after syncing to a newer intent map version: the published definition still names 3.0.0.
  setPublishedIntentMap(fleet, '3.0.0');
  const check = sync(fleet, src.dir, '--check');
  assert.equal(check.status, 3, check.out);
  assert.match(check.out, new RegExp(`fleet-definition-${VERSION}\\.json lists intent-map 3\\.0\\.0 for Archie, but the vendored skill is intent-map 3\\.1\\.0`));
  const fix = sync(fleet, src.dir);
  assert.equal(fix.status, 0, fix.out);
  assert.equal(publishedIntentMap(fleet), '3.1.0');
  assert.equal(publishedMatchesBuilder(fleet), true);
  assert.equal(sync(fleet, src.dir, '--check').status, 0);
});

test('--check detects installer/src/definition.ts or the factory manifest naming another intent map commit', () => {
  const fleet = fleetCopy();
  const src = localSource('3.0.0');
  execFileSync('git', ['-C', src.dir, 'reset', '-q', '--hard', src.head]);
  const man = join(fleet, 'factory', 'intent-map', 'skill.yaml');
  writeFileSync(man, readFileSync(man, 'utf8').replace(/(BeerCanLabs\/intent-map at )[0-9a-f]{7,40}/, '$10000000'));
  const r = sync(fleet, src.dir, '--check');
  assert.equal(r.status, 3, r.out);
  assert.match(r.out, /factory\/intent-map\/skill\.yaml names intent-map 3\.0\.0 at 0000000/);
});
