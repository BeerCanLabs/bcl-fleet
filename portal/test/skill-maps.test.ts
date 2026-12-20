import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PACK = join(ROOT, 'scripts/pack-skill.mjs');
const CLI = join(ROOT, 'sdlc-map');
const EPIC_SKILL = join(ROOT, 'skills/epic-map/cli.ts');
const INIT_SKILL = join(ROOT, 'skills/initiative-map/cli.ts');
const EPIC = join(ROOT, 'packages/map-design-system/examples/epic-42-map-design-system.json');
const MAPS = join(ROOT, 'packages/map-design-system/examples/onboarding-maps');

function run(cmd: string, args: string[], cwd = ROOT) {
  return spawnSync(cmd, args, { encoding: 'utf8', cwd });
}

function workdir(): string {
  return mkdtempSync(join(tmpdir(), 'skill-maps-'));
}

function htmlFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.endsWith('.html')).sort();
}

function visible(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>/g, '');
}

test('epic-map skill and local sdlc-map render the same epic page', () => {
  const dir = workdir();
  const skillOut = join(dir, 'skill');
  const localOut = join(dir, 'local');
  mkdirSync(skillOut);
  mkdirSync(localOut);
  const skill = run(process.execPath, [EPIC_SKILL, 'render', EPIC, '--out', skillOut]);
  const local = run('bash', [CLI, 'build', EPIC, '--out', localOut]);
  assert.equal(skill.status, 0, skill.stdout + skill.stderr);
  assert.equal(local.status, 0, local.stdout + local.stderr);
  const name = 'epic-42-map-design-system.html';
  const left = readFileSync(join(skillOut, name), 'utf8');
  const right = readFileSync(join(localOut, name), 'utf8');
  assert.equal(left, right);
  assert.match(left, /Select a demo to read it in the sidebar/);
  assert.match(left, /preventScroll: true/);
  assert.match(left, /Phase 1/);
  assert.doesNotMatch(visible(left), /\bLayer\b/);
});

test('initiative-map skill and local sdlc-map render the same linked pages', () => {
  const dir = workdir();
  const skillOut = join(dir, 'skill');
  const localOut = join(dir, 'local');
  mkdirSync(skillOut);
  mkdirSync(localOut);
  const skill = run(process.execPath, [INIT_SKILL, 'render', MAPS, '--out', skillOut]);
  const local = run('bash', [CLI, 'build', MAPS, '--out', localOut]);
  assert.equal(skill.status, 0, skill.stdout + skill.stderr);
  assert.equal(local.status, 0, local.stdout + local.stderr);
  assert.deepEqual(htmlFiles(skillOut), htmlFiles(localOut));
  for (const name of htmlFiles(localOut)) {
    assert.equal(readFileSync(join(skillOut, name), 'utf8'), readFileSync(join(localOut, name), 'utf8'), name);
  }
  const initiative = readFileSync(join(skillOut, 'initiative-onboarding-planning.html'), 'utf8');
  assert.match(initiative, /href="epic-42-map-design-system.html"/);
  assert.match(initiative, /Select an epic to open its epic map/);
  assert.match(initiative, /min-width: 1100px/);
  assert.match(initiative, /Phase 1/);
  assert.doesNotMatch(visible(initiative), /\bLayer\b/);
});

test('packaged epic-map and initiative-map skills include the design system and match local pages', () => {
  const dir = workdir();
  for (const skill of ['epic-map', 'initiative-map'] as const) {
    const unpacked = join(dir, skill);
    const packed = run(process.execPath, [PACK, skill, join(dir, 'tarballs')]);
    assert.equal(packed.status, 0, packed.stdout + packed.stderr);
    const tarball = packed.stdout.trim();
    assert.equal(existsSync(tarball), true);
    mkdirSync(unpacked);
    const untar = run('tar', ['-xzf', tarball, '-C', unpacked]);
    assert.equal(untar.status, 0, untar.stdout + untar.stderr);
    assert.equal(existsSync(join(unpacked, 'sdlc-map')), true);
    assert.equal(existsSync(join(unpacked, 'packages/map-design-system/src/cli.ts')), true);
    assert.equal(existsSync(join(unpacked, 'packages/map-design-system/src/html.ts')), true);
    assert.equal(existsSync(join(unpacked, 'packages/map-design-system/themes/default.json')), true);

    const target = skill === 'epic-map' ? EPIC : MAPS;
    const page = skill === 'epic-map' ? 'epic-42-map-design-system.html' : 'initiative-onboarding-planning.html';
    const packedCliOut = join(dir, `${skill}-packed-cli`);
    const packedSkillOut = join(dir, `${skill}-packed-skill`);
    const localOut = join(dir, `${skill}-local`);
    const packedCli = run('bash', [join(unpacked, 'sdlc-map'), 'build', target, '--out', packedCliOut], unpacked);
    const packedSkill = run(process.execPath, [join(unpacked, 'skills', skill, 'cli.ts'), 'render', target, '--out', packedSkillOut], unpacked);
    const local = run('bash', [CLI, 'build', target, '--out', localOut]);
    assert.equal(packedCli.status, 0, packedCli.stdout + packedCli.stderr);
    assert.equal(packedSkill.status, 0, packedSkill.stdout + packedSkill.stderr);
    assert.equal(local.status, 0, local.stdout + local.stderr);
    const localHtml = readFileSync(join(localOut, page), 'utf8');
    assert.equal(readFileSync(join(packedCliOut, page), 'utf8'), localHtml);
    assert.equal(readFileSync(join(packedSkillOut, page), 'utf8'), localHtml);
  }
});

test('epic-map skill still checks a YAML epic map in the repo', () => {
  const yaml = join(ROOT, 'process/templates/examples/epic-map-40.yaml');
  const r = run(process.execPath, [EPIC_SKILL, 'validate', yaml]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /MAP OK/);
});
