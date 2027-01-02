// Content that changes without a version bump fails here (installer/src/content-lock.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { contentLockIssues, currentContent, loadContentLock, recordContent } from '../src/content-lock.ts';
import { fleetSkillPackage, packageHashes, plainGzip, readManifest, skillDir } from '../src/skill-package.ts';
import { buildDefinition, loadPublishedDefinition, REPO_ROOT } from '../src/definition.ts';

test('the definition and every fleet skill hold what was recorded for their version', () => {
  assert.deepEqual(contentLockIssues(loadContentLock(), currentContent()), []);
  // The published artifact is the definition that was recorded.
  assert.deepEqual(contentLockIssues(loadContentLock(), currentContent(REPO_ROOT, loadPublishedDefinition())), []);
});

test('a skill that changes under the same version is found, and cannot be recorded', () => {
  const root = mkdtempSync(join(tmpdir(), 'content-lock-'));
  cpSync(join(REPO_ROOT, 'skills'), join(root, 'skills'), { recursive: true });
  cpSync(join(REPO_ROOT, 'factory'), join(root, 'factory'), { recursive: true });
  const lockFile = join(root, 'content-lock.json');
  recordContent(currentContent(root), lockFile);
  appendFileSync(join(root, 'skills', 'board-ops', 'README.md'), '\nOne more line.\n');
  assert.match(contentLockIssues(loadContentLock(lockFile), currentContent(root)).join('\n'), /skill board-ops@\S+ changed without a version bump/);
  assert.throws(() => recordContent(currentContent(root), lockFile), /without a version bump/);

  const yaml = join(root, 'skills', 'board-ops', 'skill.yaml');
  writeFileSync(yaml, readFileSync(yaml, 'utf8').replace(/^version: .*$/m, 'version: 9.0.0'));
  assert.doesNotThrow(() => recordContent(currentContent(root), lockFile));

  // The intent map package takes its version from the upstream commit, so what the fleet adds to it has a revision of its own.
  appendFileSync(join(root, 'factory', 'intent-map', 'intent_map.py'), '\n# One more line.\n');
  assert.match(contentLockIssues(loadContentLock(lockFile), currentContent(root)).join('\n'), /factory\/intent-map package revision@4 changed without a version bump/);
  const manifest = join(root, 'factory', 'intent-map', 'skill.yaml');
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace('# Package revision: 4', '# Package revision: 5'));
  assert.doesNotThrow(() => recordContent(currentContent(root), lockFile));
});

test('what a test run leaves in a skill\'s folder is not in its package', () => {
  const root = mkdtempSync(join(tmpdir(), 'content-lock-'));
  for (const dir of ['skills', 'factory']) cpSync(join(REPO_ROOT, dir), join(root, dir), { recursive: true });
  const before = currentContent(root);
  for (const dir of ['skills/board-ops', 'factory/intent-map']) for (const left of ['.pytest_cache', '__pycache__']) {
    mkdirSync(join(root, dir, left, 'v'), { recursive: true });
    writeFileSync(join(root, dir, left, 'v', 'nodeids.txt'), 'x');
  }
  assert.deepEqual(currentContent(root), before);
});

test('a soul text that changes under the same definition version is found', () => {
  const def = buildDefinition({ commit: 'abcdef1' });
  def.roles[0]!.soul += ' Always.';
  assert.match(contentLockIssues(loadContentLock(), currentContent(REPO_ROOT, def)).join('\n'), /fleet definition \S+ changed without a version bump/);
});

test('the lock names each package by the hash the factory gives it, and the same content always gives the same bytes', () => {
  const lock = loadContentLock();
  const pkg = fleetSkillPackage({ id: 'flow-ops', version: readManifest(skillDir('flow-ops')).version! })!;
  const key = `flow-ops@${readManifest(skillDir('flow-ops')).version}`;
  assert.equal(lock.packages[key], createHash('sha256').update(pkg).digest('hex'), 'what a factory computes of the upload');
  // No compressor is in the bytes, so another version of Node or zlib gives the same.
  const tar = gunzipSync(pkg);
  assert.ok(pkg.length > tar.length, 'the archive is in the file as it is');
  assert.ok(pkg.includes(tar.subarray(0, 512)));
  const mid = randomBytes(200_000);
  for (const data of [Buffer.alloc(0), Buffer.from('x'), mid.subarray(0, 65_535), mid.subarray(0, 65_536), mid]) assert.deepEqual(gunzipSync(plainGzip(data)), data);

  // As it was packed before, a compressor was in it: both hashes are the fleet's own, also where the files are not (the portal).
  const before = createHash('sha256').update(gzipSync(tar)).digest('hex');
  assert.ok(lock.packagesBefore[key]);
  assert.deepEqual(packageHashes({ id: 'flow-ops', version: key.split('@')[1]! }), [lock.packages[key], lock.packagesBefore[key]]);
  assert.ok(packageHashes({ id: 'flow-ops', version: key.split('@')[1]! }, pkg).includes(before), 'also with another compressor than the lock\'s');
  assert.deepEqual(packageHashes({ id: 'flow-ops', version: '0.0.0' }), []);
  // Another compressor is no change of the content.
  assert.deepEqual(contentLockIssues({ ...lock, packagesBefore: { ...lock.packagesBefore, [key]: '0'.repeat(64) } }, currentContent()), []);

  const other = { ...lock, packages: { ...lock.packages, [key]: '0'.repeat(64) } };
  assert.match(contentLockIssues(other, currentContent()).join('\n'), new RegExp(`package of skill ${key.replaceAll('.', '\\.')} changed without a version bump`));
});
