// Packs a fleet map skill with the sdlc-map CLI and the map design system.
// Usage: node scripts/pack-skill.mjs <epic-map|initiative-map> [outDir=dist/packages]
//   ->  <outDir>/<skill>-<version>.tar.gz
//
// It also keeps the modules that several gate skills share alike. A factory skill package is one folder and can import
// nothing outside it, so each skill holds its own copy of them.
// Usage: node scripts/pack-skill.mjs --sync-shared    copies each shared file from the skill that owns it

import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
export const MAP_SKILLS = ['epic-map', 'initiative-map'];

/** Shared file -> the copy to edit, and the skills that hold a copy of it. */
export const SHARED_FILES = {
  'fleet_markers.py': { from: 'skills/review/fleet_markers.py', to: ['tally', 'board-ops', 'flow-ops', 'qa', 'rules', 'self-check', 'plan-ops'] },
  'fleet_write.py': { from: 'skills/review/fleet_write.py', to: ['flow-ops', 'plan-ops', 'qa'] },
  'tally.py': { from: 'skills/tally/tally.py', to: ['review'] },
  'round_tally.py': { from: 'skills/tally/round_tally.py', to: ['review'] },
  'fleet_issues.py': { from: 'skills/flow-ops/fleet_issues.py', to: ['plan-ops'] },
  'epic_maps.py': { from: 'skills/flow-ops/epic_maps.py', to: ['plan-ops'] },
  'epic.schema.json': { from: 'process/templates/epic.schema.json', to: ['plan-ops'] },
  'story.schema.json': { from: 'process/templates/story.schema.json', to: ['plan-ops'] },
  'tests/fixtures/epic.md': { from: 'process/templates/epic.md', to: ['plan-ops'] },
  'tests/fixtures/story.md': { from: 'process/templates/story.md', to: ['plan-ops'] },
  'issue_text.py': { from: 'skills/board-ops/issue_text.py', to: ['plan-ops'] },
  'merge_rules.py': { from: 'skills/board-ops/merge_rules.py', to: ['flow-ops'] },
  'merge_gate.py': { from: 'skills/board-ops/merge_gate.py', to: ['flow-ops', 'review'] },
  'fleet_attempts.py': { from: 'skills/review/fleet_attempts.py', to: ['board-ops', 'flow-ops', 'qa', 'self-check'] },
  'rule_change.py': { from: 'skills/rules/rule_change.py', to: ['board-ops', 'flow-ops', 'self-check'] },
  'rule_sections.py': { from: 'skills/rules/rule_sections.py', to: ['board-ops', 'flow-ops', 'self-check'] },
  'fleet_epic.py': { from: 'skills/review/fleet_epic.py', to: ['tally'] },
  'fleet_findings.py': { from: 'skills/review/fleet_findings.py', to: ['tally'] },
  'tests/fixtures/merge_gate.json': { from: 'skills/board-ops/tests/fixtures/merge_gate.json', to: ['flow-ops'] },
  'tests/fixtures/qa_gate.json': { from: 'skills/qa/tests/fixtures/qa_gate.json', to: ['flow-ops'] },
  'tests/fake_github.py': { from: 'skills/review/tests/fake_github.py', to: ['board-ops', 'flow-ops', 'qa', 'rules', 'plan-ops'] },
  'tests/fake_hub.py': { from: 'skills/flow-ops/tests/fake_hub.py', to: ['plan-ops'] },
  'fleet_retry.py': { from: 'skills/review/fleet_retry.py', to: ['board-ops', 'flow-ops', 'qa', 'rules', 'self-check', 'plan-ops', 'cloud-deploy', 'aws-deploy', 'stories', 'triage', 'onboard-product'] },
  'fleet_github.py': { from: 'skills/review/fleet_github.py', to: ['board-ops', 'flow-ops', 'qa', 'rules', 'self-check', 'plan-ops'] },
  'fleet_portal.py': { from: 'skills/cloud-deploy/fleet_portal.py', to: ['aws-deploy', 'qa', 'review', 'stories', 'triage', 'flow-ops', 'plan-ops'] },
  'tests/test_fleet_portal.py': { from: 'skills/cloud-deploy/tests/test_fleet_portal.py', to: ['aws-deploy', 'qa', 'review', 'stories', 'triage', 'flow-ops', 'plan-ops'] },
  'fleet_workflows.py': { from: 'skills/onboard-product/fleet_workflows.py', to: ['cloud-deploy', 'aws-deploy', 'qa'] },
  'fleet_jobs.py': { from: 'skills/cloud-deploy/fleet_jobs.py', to: ['aws-deploy', 'qa'] },
  'thanos_jobs.py': { from: 'skills/cloud-deploy/thanos_jobs.py', to: ['aws-deploy'] },
  'tests/test_thanos_jobs.py': { from: 'skills/cloud-deploy/tests/test_thanos_jobs.py', to: ['aws-deploy'] },
  'tests/fake_jobs.py': { from: 'skills/cloud-deploy/tests/fake_jobs.py', to: ['aws-deploy', 'qa'] },
  'pin_check.py': { from: 'skills/review/pin_check.py', to: ['board-ops', 'flow-ops'] },
  'qa_gate.py': { from: 'skills/qa/qa_gate.py', to: ['board-ops', 'flow-ops'] },
  'qa-result.schema.json': { from: 'harness/schemas/qa-result.schema.json', to: ['qa', 'board-ops', 'flow-ops'] },
};

/** Paths of the copies that differ from their source, or are missing. With `write`, each is replaced by its source. */
export function staleShared(root = ROOT, write = false) {
  const stale = [];
  for (const [file, { from, to }] of Object.entries(SHARED_FILES)) {
    const source = readFileSync(join(root, from));
    for (const copy of to.map((skill) => `skills/${skill}/${file}`)) {
      if (existsSync(join(root, copy)) && readFileSync(join(root, copy)).equals(source)) continue;
      stale.push(copy);
      if (write) cpSync(join(root, from), join(root, copy));
    }
  }
  return stale;
}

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
  if (skill === '--sync-shared') {
    console.log(staleShared(ROOT, true).join('\n') || 'every copy is current');
    process.exit(0);
  }
  if (!skill) {
    console.error(`usage: node scripts/pack-skill.mjs <${MAP_SKILLS.join('|')}> [outDir=dist/packages]`);
    process.exit(2);
  }
  console.log(pack(skill, outDir));
}
