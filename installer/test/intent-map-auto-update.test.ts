import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from '../src/definition.ts';
import { downloadCommit, forgetIntentMapLookups, latestMainCommit, resolveIntentMap, vendoredCommit } from '../../fleet/intent-map-source.ts';
import { FakeFactory } from './fake-factory.ts';
import { skillVersion } from './skill-version.ts';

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
  let r = await resolveIntentMap({ env: { BCL_FLEET_HOME: home, BCL_INTENT_MAP_UPDATE: '', BCL_INTENT_MAP_SOURCE: src.dir }, maxAgeMs: 0 });
  assert.equal(r.copy.commit, src.head);
  assert.equal(r.copy.origin, 'downloaded');
  execFileSync('git', ['-C', src.dir, 'reset', '-q', '--hard', src.newer]);
  r = await resolveIntentMap({ env: { BCL_FLEET_HOME: home, BCL_INTENT_MAP_UPDATE: '', BCL_INTENT_MAP_SOURCE: src.dir }, maxAgeMs: 0 });
  assert.equal(r.copy.commit, src.newer);
  assert.match(readFileSync(join(r.copy.dir, 'SKILL.md'), 'utf8'), /<!-- newer -->/);
  r = await resolveIntentMap({ env: { BCL_FLEET_HOME: home, BCL_INTENT_MAP_UPDATE: '', BCL_INTENT_MAP_SOURCE: join(src.dir, 'missing') }, maxAgeMs: 0 });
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
    const env = { BCL_FLEET_HOME: home, BCL_INTENT_MAP_UPDATE: '', BCL_INTENT_MAP_SOURCE: src.dir };
    const first = await cli(['fleet/cli.ts', factory.url], env);
    assert.match(first.out, new RegExp(`Intent Map skill \\(Archie\\): intent-map 3\\.\\d{8}\\.\\d+ from the intent-map repository at ${src.newer.slice(0, 7)}, which calls itself 3\\.0\\.0 \\(latest on main, downloaded`), first.out);
    assert.match(first.out, /Intent Map factory package: .*intent-map-3\.\d{8}\.\d+\.tar\.gz/);
    const version = /intent-map-(3\.\d+\.\d+)\.tar\.gz/.exec(first.out)![1]!;
    assert.deepEqual(factory.agents.get('acme-archie')?.skills, [{ id: 'intent-map', version }, { id: 'plan-ops', version: skillVersion('plan-ops') }, { id: 'triage', version: skillVersion('triage') }, { id: 'rules', version: skillVersion('rules') }]);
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

test('when the latest cannot be read, a vendored copy synced after the download is used instead of the older download', async () => {
  const root = mkdtempSync(join(tmpdir(), 'intent-map-fleet-'));
  const fleet = join(root, 'fleet');
  cpSync(REPO_ROOT, fleet, {
    recursive: true,
    filter: (s) => !s.includes(`${join(REPO_ROOT, 'node_modules')}`) && !s.includes(`${join(REPO_ROOT, '.git')}`)
      && !s.includes(join(REPO_ROOT, 'installer', 'node_modules')) && !s.includes(join(REPO_ROOT, 'portal', 'node_modules')),
  });
  const src = localSource();
  execFileSync('git', ['-C', src.dir, 'reset', '-q', '--hard', src.newer]);
  const home = mkdtempSync(join(tmpdir(), 'intent-map-home-'));
  const resolve = (env: Record<string, string>) => {
    const code = "const m = await import('./fleet/intent-map-source.ts'); const r = await m.resolveIntentMap({ maxAgeMs: 0 });"
      + "console.log(JSON.stringify({ commit: r.copy.commit, origin: r.copy.origin, vendored: r.vendoredCommit }));";
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: fleet, encoding: 'utf8', env: { ...process.env, BCL_FLEET_HOME: home, ...env },
    });
    return JSON.parse(out.trim().split('\n').at(-1)!) as { commit: string; origin: string; vendored: string };
  };
  const first = resolve({ BCL_INTENT_MAP_UPDATE: '', BCL_INTENT_MAP_SOURCE: src.dir });
  assert.equal(first.commit, src.newer);
  assert.equal(first.origin, 'downloaded');
  // The repo is synced later to a commit newer than the download.
  writeFileSync(join(src.dir, 'SKILL.md'), readFileSync(join(src.dir, 'SKILL.md'), 'utf8') + '\n<!-- newest -->\n');
  execFileSync('git', ['-C', src.dir, 'commit', '-q', '-am', 'newest'], { env: gitEnv });
  const newest = execFileSync('git', ['-C', src.dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync(process.execPath, ['scripts/sync-intent-map.mjs', '--source', src.dir], { cwd: fleet, stdio: 'pipe' });
  const offline = resolve({ BCL_INTENT_MAP_UPDATE: '', BCL_INTENT_MAP_SOURCE: join(src.dir, 'missing') });
  assert.equal(offline.vendored.slice(0, 7), newest.slice(0, 7));
  assert.equal(offline.origin, 'vendored');
  assert.equal(offline.commit.slice(0, 7), newest.slice(0, 7));
});

test('a GitHub that stalls holds nothing up: the lookup and the download end with the time they have', { timeout: 20_000 }, async () => {
  const server = createServer((req, res) => {
    if (!req.url!.startsWith('/archive/')) return; // no answer at all
    res.writeHead(200, { 'content-type': 'application/gzip' });
    res.write('the first bytes, and no more');
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const started = performance.now();
  try {
    await assert.rejects(latestMainCommit({ BCL_INTENT_MAP_GIT_URL: `${base}/intent-map.git` }, fetch, Date.now() + 300), /could not read main/);
    const dest = join(mkdtempSync(join(tmpdir(), 'intent-map-stall-')), 'copy');
    await assert.rejects(downloadCommit('a'.repeat(40), dest, { BCL_INTENT_MAP_ARCHIVE_URL: `${base}/archive/{commit}` }, fetch, Date.now() + 300), /could not be reached/);
    assert.equal(existsSync(dest), false);
    // GitHub's API, which is asked when git gets no answer, stalls after it has begun to answer.
    const bin = mkdtempSync(join(tmpdir(), 'no-git-'));
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const stalls = ((_url, init) => fetch(`${base}/archive/x`, init)) as typeof fetch;
      await assert.rejects(latestMainCommit({}, stalls, Date.now() + 300), /could not be reached/);
    } finally { process.env.PATH = path; }
    assert.ok(performance.now() - started < 8_000, 'each step alone may take 10 seconds or more');
  } finally { server.closeAllConnections(); server.close(); }
});

test('sync --commit accepts a named commit on main', () => {
  const src = localSource();
  // --check exits 0 or 3; a bad --commit argument fails with exit 1.
  const r = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'sync-intent-map.mjs'), '--source', src.dir, '--commit', src.head, '--check'], {
    cwd: REPO_ROOT, encoding: 'utf8',
  });
  assert.equal([0, 3].includes(r.status ?? -1), true, `${r.status} ${r.stdout} ${r.stderr}`);
  assert.match(r.stdout, /vendored: [0-9a-f]{7,40}/);
});
