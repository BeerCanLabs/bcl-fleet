import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { jsonHashes } from '../../packages/map-design-system/src/folder.ts';
import { DESIGN_SYSTEM_VERSION } from '../../packages/map-design-system/src/version.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLI = join(ROOT, 'packages/map-design-system/src/cli.ts');
const SRC = join(ROOT, 'packages/map-design-system/examples/onboarding-maps');

function run(args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

function workdir(): { maps: string; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'sdlc-map-'));
  const maps = join(dir, 'maps');
  const out = join(dir, 'html');
  mkdirSync(maps);
  cpSync(SRC, maps, { recursive: true });
  return { maps, out };
}

function visible(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>/g, '');
}

test('sdlc-map validate accepts the onboarding maps folder', () => {
  const { maps } = workdir();
  const r = run(['validate', maps]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /MAPS OK/);
  assert.match(r.stdout, /initiative-onboarding-planning.json/);
});

test('sdlc-map validate fails a broken map and a missing epic map', () => {
  const { maps } = workdir();
  writeFileSync(join(maps, 'broken.json'), '{"kind":"epic-map"}\n');
  const broken = run(['validate', maps]);
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /MAPS NOT OK/);

  const { maps: maps2 } = workdir();
  writeFileSync(join(maps2, 'epic-25-portal-setup.json'), '');
  const missing = run(['validate', maps2]);
  assert.equal(missing.status, 1);
});

test('sdlc-map build writes linked initiative and epic pages', () => {
  const { maps, out } = workdir();
  const r = run(['build', maps, '--out', out]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const initiative = readFileSync(join(out, 'initiative-onboarding-planning.html'), 'utf8');
  const epic = readFileSync(join(out, 'epic-25-portal-setup.html'), 'utf8');
  assert.match(initiative, /href="epic-25-portal-setup.html"/);
  assert.match(initiative, /href="epic-42-map-design-system.html"/);
  assert.match(initiative, /href="epic-17-small-work.html"/);
  assert.match(initiative, /href="epic-18-grooming.html"/);
  assert.match(initiative, /href="epic-40-engagement-loop.html"/);
  assert.match(initiative, /Select an epic to open its epic map/);
  assert.match(initiative, /aria-label="Breadcrumb"/);
  assert.match(initiative, /ArrowRight/);
  assert.match(initiative, /min-width: 1100px/);
  assert.match(initiative, /minmax\(760px, 1fr\) 340px/);
  assert.match(epic, /href="initiative-onboarding-planning.html"/);
  assert.match(epic, /Product onboarding and planning/);
  assert.match(epic, /Select a demo to read it in the sidebar/);
  assert.match(epic, /position: sticky/);
  assert.match(epic, /preventScroll: true/);
  assert.doesNotMatch(visible(initiative), /\bLayer\b/);
  assert.doesNotMatch(visible(epic), /\bLayer\b/);
  assert.match(initiative, new RegExp(`data-design-system="${DESIGN_SYSTEM_VERSION}"`));
  assert.ok(!/\s(src|href)="https?:/.test(initiative));
});

test('sdlc-map upgrade rebuilds pages and leaves JSON unchanged', () => {
  const { maps, out } = workdir();
  const before = jsonHashes(maps);
  const built = run(['build', maps, '--out', out]);
  assert.equal(built.status, 0, built.stdout + built.stderr);
  writeFileSync(join(out, 'initiative-onboarding-planning.html'), '<!DOCTYPE html><html><body>stale</body></html>\n');
  const upgraded = run(['upgrade', maps, '--out', out]);
  assert.equal(upgraded.status, 0, upgraded.stdout + upgraded.stderr);
  assert.match(upgraded.stdout, /JSON unchanged/);
  assert.match(upgraded.stdout, new RegExp(`design system ${DESIGN_SYSTEM_VERSION}`));
  const html = readFileSync(join(out, 'initiative-onboarding-planning.html'), 'utf8');
  assert.match(html, /Product onboarding and planning/);
  assert.doesNotMatch(html, /stale/);
  assert.deepEqual(jsonHashes(maps), before);
});

test('the same maps and theme build byte-identical pages', () => {
  const a = workdir();
  const b = workdir();
  assert.equal(run(['build', a.maps, '--out', a.out]).status, 0);
  assert.equal(run(['build', b.maps, '--out', b.out]).status, 0);
  const left = readFileSync(join(a.out, 'epic-42-map-design-system.html'), 'utf8');
  const right = readFileSync(join(b.out, 'epic-42-map-design-system.html'), 'utf8');
  assert.equal(left, right);
});
