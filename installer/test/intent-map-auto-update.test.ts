import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from '../src/definition.ts';
import { forgetIntentMapLookups, resolveIntentMap, vendoredCommit } from '../../fleet/intent-map-source.ts';
import { FakeFactory } from './fake-factory.ts';

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

/** A local clone of the vendored skill, whose main can be moved to a newer commit. */
function localSource(): { dir: string; head: string; newer: string } {
  const dir = mkdtempSync(join(tmpdir(), 'intent-map-src-'));
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  cpSync(join(REPO_ROOT, 'skills', 'intent-map'), dir, { recursive: true });
  rmSync(join(dir, 'SOURCE.md'));
  execFileSync('git', ['-C', dir, 'add', '-A'], { env: gitEnv });
  execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'vendored'], { env: gitEnv });
  const head = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'SKILL.md'), readFileSync(join(dir, 'SKILL.md'), 'utf8') + '\n<!-- newer -->\n');
  execFileSync('git', ['-C', dir, 'commit', '-q', '-am', 'newer'], { env: gitEnv });
  const newer = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', dir, 'reset', '-q', '--hard', head]);
  return { dir, head, newer };
}

async function cli(args: string[], env: Record<string, string>) {
  return await new Promise<{ status: number | null; out: string }>((resolve) => {
    const c = spawn(process.execPath, args, {
      cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FACTORY_TOKEN: 'test-admin-token', FACTORY_OPERATOR_TOKEN: '', ...env },
    });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    c.on('close', (status) => resolve({ status, out }));
  });
}

test('the vendored intent map is recorded in SOURCE.md', () => {
  assert.match(vendoredCommit(), /^[0-9a-f]{7,40}$/);
});

test('a newer main is downloaded and used; when the source cannot be read, the downloaded copy is kept', async () => {
  const src = localSource();
  const home = mkdtempSync(join(tmpdir(), 'intent-map-home-'));
  forgetIntentMapLookups();
  // Nothing newer: the source main is the vendored content only if commits match, which they do not here,
  // so the first commit is downloaded.
  let r = await resolveIntentMap({ env: { BCL_FLEET_HOME: home, BCL_INTENT_MAP_SOURCE: src.dir }, maxAgeMs: 0 });
  assert.equal(r.copy.commit, src.head);
  assert.equal(r.copy.origin, 'downloaded');
  execFileSync('git', ['-C', src.dir, 'reset', '-q', '--hard', src.newer]);
  r = await resolveIntentMap({ env: { BCL_FLEET_HOME: home, BCL_INTENT_MAP_SOURCE: src.dir }, maxAgeMs: 0 });
  assert.equal(r.copy.commit, src.newer);
  assert.match(readFileSync(join(r.copy.dir, 'SKILL.md'), 'utf8'), /<!-- newer -->/);
  r = await resolveIntentMap({ env: { BCL_FLEET_HOME: home, BCL_INTENT_MAP_SOURCE: join(src.dir, 'missing') }, maxAgeMs: 0 });
  assert.equal(r.copy.commit, src.newer);
  assert.equal(r.upToDate, false);
  assert.match(r.problem ?? '', /could not read main/);
});

test('install, upgrade and status report the latest intent map, and Archie ends with intent-map', async () => {
  const src = localSource();
  execFileSync('git', ['-C', src.dir, 'reset', '-q', '--hard', src.newer]);
  const home = mkdtempSync(join(tmpdir(), 'intent-map-install-'));
  const factory = new FakeFactory({});
  await factory.listen();
  try {
    const env = { BCL_FLEET_HOME: home, BCL_INTENT_MAP_SOURCE: src.dir };
    const first = await cli(['fleet/cli.ts', factory.url], env);
    assert.match(first.out, new RegExp(`Intent Map skill \\(Archie\\): intent-map 3\\.0\\.0 from the intent-map repository at ${src.newer.slice(0, 7)} \\(latest on main, downloaded`), first.out);
    assert.match(first.out, /Intent Map factory package: .*intent-map-3\.0\.0\.tar\.gz/);
    assert.deepEqual(factory.agents.get('acme-archie')?.skills, [{ id: 'intent-map', version: '3.0.0' }]);
    const up = await cli(['installer/src/cli.ts', 'fleet', 'upgrade', '--url', factory.url, '--yes'], env);
    assert.match(up.out, new RegExp(`Intent Map skill \\(Archie\\): .* at ${src.newer.slice(0, 7)}`), up.out);
    const st = await cli(['installer/src/cli.ts', 'fleet', 'status', '--url', factory.url, '--json'], env);
    const payload = JSON.parse(st.out.slice(st.out.indexOf('{')));
    assert.equal(payload.intentMap.commit, src.newer);
    assert.equal(payload.intentMap.upToDate, true);
    assert.equal(existsSync(payload.intentMap.package), true);
  } finally {
    await factory.close();
  }
});
