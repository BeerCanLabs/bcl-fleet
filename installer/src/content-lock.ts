// What the definition and each fleet skill said at each version (installer/artifacts/content-lock.json). Content
// that changes without a new version is not picked up by installed fleets or by the factory's skill catalog, whose
// versions are immutable, so a test compares the repository with this file.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packageRevision } from '../../fleet/intent-map-source.ts';
import { GCP_THANOS_SKILL } from './cloud.ts';
import { buildDefinition, INSTALLER_ROOT, INTENT_MAP_SKILL, REPO_ROOT } from './definition.ts';
import { packageContentHash, packSkillDir, readManifest, skillDir } from './skill-package.ts';
import type { FleetDefinition } from './types.ts';

export interface ContentLock {
  definition: Record<string, string>;
  skills: Record<string, string>;
}

export const CONTENT_LOCK_PATH = join(INSTALLER_ROOT, 'artifacts', 'content-lock.json');

/**
 * The definition's content, without the commit it was built from and without the intent map's version, which
 * follows the vendored copy (scripts/sync-intent-map.mjs) and is checked by the sync's own --check.
 */
export function definitionContentHash(def: FleetDefinition): string {
  const { bclFleetCommit: _commit, ...content } = def;
  const roles = content.roles.map((r) => ({ ...r, skills: r.skills.map((s) => (s.id === INTENT_MAP_SKILL.id ? { id: s.id } : s)) }));
  return `sha256:${createHash('sha256').update(JSON.stringify({ ...content, roles })).digest('hex')}`;
}

/** What the fleet adds to the intent map package, without the lines a sync rewrites. The rest of that package follows its commit. */
function intentMapPart(root: string): string {
  const dir = join(root, 'factory', 'intent-map');
  const hash = createHash('sha256');
  for (const f of readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith('.')).map((e) => e.name).sort()) {
    const text = readFileSync(join(dir, f), 'utf8');
    hash.update(`${f}\0`).update(f === 'skill.yaml' ? text.replace(/^(version: |# Upstream label: ).*$/gm, '$1').replace(/(BeerCanLabs\/intent-map at )[0-9a-f]{7,40}/, '$1') : text);
  }
  return `sha256:${hash.digest('hex')}`;
}

/** The definition and fleet skills as they are in `root` now. Of the intent map, only what the fleet adds to its package. */
export function currentContent(root = REPO_ROOT, def: FleetDefinition = buildDefinition({ commit: 'content-lock' })): ContentLock {
  const ids = [...new Set([...def.roles.flatMap((r) => r.skills.map((s) => s.id)), GCP_THANOS_SKILL])].filter((id) => id !== INTENT_MAP_SKILL.id).sort();
  const skills: Record<string, string> = {};
  for (const id of ids) {
    const dir = skillDir(id, root);
    skills[`${id}@${readManifest(dir).version}`] = packageContentHash(packSkillDir(dir));
  }
  skills[`factory/intent-map package revision@${packageRevision(root)}`] = intentMapPart(root);
  return { definition: { [def.version]: definitionContentHash(def) }, skills };
}

/** Each thing whose content is not what the lock holds for its version. */
export function contentLockIssues(lock: ContentLock, now: ContentLock): string[] {
  const issues: string[] = [];
  for (const [kind, label] of [['definition', 'fleet definition'], ['skills', 'skill']] as const) {
    for (const [key, hash] of Object.entries(now[kind])) {
      const locked = lock[kind][key];
      if (locked === undefined) issues.push(`${label} ${key} is not in the content lock: run node installer/src/definition-cli.ts`);
      else if (locked !== hash) issues.push(`${label} ${key} changed without a version bump: raise its version, then run node installer/src/definition-cli.ts`);
    }
  }
  return issues;
}

export function loadContentLock(path = CONTENT_LOCK_PATH): ContentLock {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as ContentLock : { definition: {}, skills: {} };
}

/** Adds new versions to the lock. A version already locked keeps its content: changed content is refused. */
export function recordContent(now: ContentLock, path = CONTENT_LOCK_PATH): void {
  const lock = loadContentLock(path);
  const changed = contentLockIssues(lock, now).filter((i) => i.includes('without a version bump'));
  if (changed.length) throw new Error(changed.join('\n'));
  const next: ContentLock = { definition: { ...lock.definition, ...now.definition }, skills: { ...lock.skills, ...now.skills } };
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
}
