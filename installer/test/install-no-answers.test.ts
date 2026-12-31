// Map demo d7, "Install sets everything that needs no answer": node fleet/cli.ts, with no terminal and no answers,
// registers the six agents and the juror, gives each its routes and adopts its skills (registering the fleet's skill
// packages first), asks nothing about models, budget or GitHub Apps, and a second run changes nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INTENT_MAP_SKILL, loadPublishedDefinition, REPO_ROOT } from '../src/definition.ts';
import { FakeFactory, type FakeFactoryOptions } from './fake-factory.ts';
import { tempHome } from './helpers.ts';

const definition = loadPublishedDefinition();
const ids = definition.roles.map((r) => `acme-${r.role}`);

async function oneCommand(url: string, home: string, extra: Record<string, string> = {}) {
  return await new Promise<{ status: number | null; out: string }>((resolve) => {
    // No terminal: standard input is closed, so any question would fail the run instead of waiting.
    const c = spawn(process.execPath, ['fleet/cli.ts', url], {
      cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-admin-token', FACTORY_OPERATOR_TOKEN: '', BCL_INTENT_MAP_UPDATE: 'off', BCL_FACTORY_DEPLOYMENTS_DIR: `${home}/no-deployments`, ...extra },
    });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => c.kill('SIGKILL'), 60_000);
    c.on('close', (status) => { clearTimeout(timer); resolve({ status, out }); });
  });
}

async function withFake(opts: FakeFactoryOptions, fn: (f: FakeFactory) => Promise<void>) {
  const f = new FakeFactory({ realSkillShapes: true, ...opts });
  await f.listen();
  try { await fn(f); } finally { await f.close(); }
}

/** The questions the interactive installer asked before (prompts.ts), and any line that ends as a question does. */
const QUESTION = /\?\s*$|Model for |Company slug|Target repos|GitHub App installs for|[Bb]udget/m;

test('d7: one command on a factory with an empty skill catalog sets up agents, juror, routes and skills, and asks nothing', async () => {
  await withFake({}, async (f) => {
    assert.equal(f.catalogSkills.size, 0, 'the factory starts with no fleet skill');
    const home = tempHome();
    const first = await oneCommand(f.url, home);
    assert.notEqual(first.status, null, first.out);
    assert.notEqual(first.status, 1, first.out);
    assert.doesNotMatch(first.out, QUESTION);
    assert.doesNotMatch(first.out, /Factory model catalog/);

    assert.deepEqual([...f.agents.keys()].sort(), [...ids].sort());
    assert.ok(f.helpers.has('acme-juror'), 'juror helper registered');
    for (const role of definition.roles) {
      const a = f.agents.get(`acme-${role.role}`)!;
      const routes = (a.policy.routes as string[] | undefined) ?? [];
      assert.ok(routes.includes('github') && routes.includes('models'), `${a.id} routes ${routes.join(', ')}`);
      assert.deepEqual(a.skills.map((s) => `${s.id}@${s.version}`).sort(), role.skills.map((s) => `${s.id}@${s.version}`).sort(), a.id);
      // The install chooses no model: that is guided setup.
      assert.equal(a.models.currentModel, undefined, `${a.id} has no model from the install`);
    }
    const wanted = [...new Set(definition.roles.flatMap((r) => r.skills.map((s) => `${s.id}@${s.version}`)))].sort();
    assert.deepEqual([...f.catalogSkills.keys()].sort(), wanted, 'every skill the agents adopt was registered by the install');
    assert.equal(f.skillUploads.length, wanted.length, 'each skill version is registered once');
    assert.equal(f.writes.filter((w) => w.path.endsWith('/models')).length, 0, 'no model write');
    assert.match(first.out, /choose a model for acme-flow/);

    // Re-running changes nothing.
    const writes = f.writes.length;
    const again = await oneCommand(f.url, home);
    assert.notEqual(again.status, 1, again.out);
    assert.doesNotMatch(again.out, QUESTION);
    assert.deepEqual(f.writes.slice(writes), [], again.out);
    assert.equal(f.skillUploads.length, wanted.length);
  });
});

test('d7: on a factory where a new skill version waits for approval, the install registers each once and reports the adoptions as open steps', async () => {
  await withFake({ approveOnRegister: false }, async (f) => {
    const home = tempHome();
    const first = await oneCommand(f.url, home);
    assert.equal(first.status, 4, first.out);
    assert.ok([...f.catalogSkills.values()].every((s) => s === 'pending'));
    assert.match(first.out, /Open step: the factory refused the board-ops skill adoption on acme-flow \(HTTP 409, skill_not_approved\)\. Once the factory has checked it, fleet approve lists it for a factory admin to say yes to/);
    for (const id of ids) assert.deepEqual(f.agents.get(id)!.skills, []);
    const uploads = f.skillUploads.length;
    const again = await oneCommand(f.url, home);
    assert.equal(again.status, 4, again.out);
    assert.equal(f.skillUploads.length, uploads, 'a registered version is not sent again');
  });
});

test('d7: a skill registration the factory refuses (403, not allowed) is an open step, and the adoption it needs too; the install does not fail', async () => {
  await withFake({ refuseSkills: ['qa-load'], approveOnRegister: true }, async (f) => {
    const out = (await oneCommand(f.url, tempHome())).out;
    assert.match(out, /Open step: the factory did not register the qa-load@0\.1\.0 skill package \(HTTP 403, forbidden\)/);
    assert.match(out, /Open step: the factory refused the qa-load skill adoption on acme-tessa \(HTTP 404, not_found\)/);
    assert.ok(f.agents.get('acme-tessa')!.skills.some((s) => s.id === 'qa'), 'the other skills are adopted');
  });
});

test('review of #183: when the intent map copy in use is at another version, Archie adopts the version the install registers', async () => {
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
  // A local intent-map repository whose main is a newer copy that calls itself 3.1.0.
  const src = mkdtempSync(join(tmpdir(), 'intent-map-src-'));
  execFileSync('git', ['init', '-q', '-b', 'main', src]);
  cpSync(join(REPO_ROOT, 'skills', 'intent-map'), src, { recursive: true });
  rmSync(join(src, 'SOURCE.md'));
  const manifest = join(src, 'adapters', 'github-issues', 'skill.yaml');
  writeFileSync(manifest, readFileSync(manifest, 'utf8').replace(/^version: .*$/m, 'version: 3.1.0'));
  execFileSync('git', ['-C', src, 'add', '-A'], { env: gitEnv });
  execFileSync('git', ['-C', src, 'commit', '-q', '-m', 'intent-map 3.1.0'], { env: gitEnv });
  await withFake({}, async (f) => {
    const home = tempHome();
    const r = await oneCommand(f.url, home, { BCL_INTENT_MAP_UPDATE: '', BCL_INTENT_MAP_SOURCE: src });
    assert.notEqual(r.status, 1, r.out);
    const [, version] = /intent-map (3\.\d{8}\.\d+) from the intent-map repository at [0-9a-f]{7}, which calls itself 3\.1\.0/.exec(r.out)!;
    assert.notEqual(version, INTENT_MAP_SKILL.version);
    assert.equal(f.catalogSkills.get(`intent-map@${version}`), 'approved', r.out);
    assert.equal(f.catalogSkills.has(`intent-map@${INTENT_MAP_SKILL.version}`), false);
    assert.ok(f.agents.get('acme-archie')!.skills.some((s) => s.id === 'intent-map' && s.version === version), JSON.stringify(f.agents.get('acme-archie')!.skills));
    assert.doesNotMatch(r.out, /refused the intent-map skill adoption/);
  });
  rmSync(src, { recursive: true, force: true });
});
